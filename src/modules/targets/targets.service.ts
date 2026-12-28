import {
    type AddTargetRawInput,
    DEFAULT_TARGET_NOTIFICATION_CONFIG,
    type MinTradeBehavior,
    type OrderExecutionType,
    type SellExitStrategy,
    type SizeMultiplierTier,
    type SizingMode,
    type TargetCircuitBreakerModeState,
    type TargetCircuitBreakerState,
    type TargetNotificationConfig,
    type TargetScoringSnapshot,
    TargetScoringSnapshotSchema,
    type TargetTrader,
    type UpdateTargetInput,
} from "@lotso-trading/shared";
import {
    BadRequestException,
    Inject,
    Injectable,
    NotFoundException,
    Optional,
} from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import type { Model } from "mongoose";
import { LOGS_SERVICE_TOKEN } from "../../common/tokens/service.tokens.ts";
import {
    decryptSecret,
    deriveEncryptionKey,
    encryptSecret,
} from "../../common/utils/crypto-secrets.util.ts";
import { findByIdOrThrow } from "../../common/utils/entity-lookup.util.ts";
import {
    buildDryRunFilter,
    resolveEffectiveDryRun,
} from "../../common/utils/execution-mode.util.ts";
import { normalizePemString } from "../../common/utils/jwt.util.ts";
import {
    formatDateAsPeriodKey,
    formatPeriodBucket,
    GRANULARITY_DATE_FORMAT,
    isValidPeriodKeyForGranularity,
    resolveSafeTimeZone,
} from "../../common/utils/period-bucket.util.ts";
import {
    buildTimestampMsExpr,
    CLOSED_LOSS_EXPR,
    CLOSED_POSITION_STATS_ACCUMULATORS,
    CLOSED_WIN_EXPR,
} from "../../common/utils/position-stats.util.ts";
import {
    buildTargetPeriodStatsRows,
    type RawPeriodSummaryCountRow,
    type RawTargetPeriodPositionRow,
    type RawTargetPeriodTradeRow,
    type TargetAvailablePeriod,
    type TargetsPeriodStatsQuery,
    type TargetsPeriodStatsResponse,
} from "../../common/utils/targets-period-stats.util.ts";
import { getAuthConfig } from "../../config/env.config.ts";
import { type PositionDocument, PositionModel } from "../../database/schemas/position.schema.ts";
import { type TargetDocument, TargetModel } from "../../database/schemas/target.schema.ts";
import { type TradeDocument, TradeModel } from "../../database/schemas/trade.schema.ts";
import { EventsGateway } from "../gateway/events.gateway.ts";
import type { CreateSystemLogInput, LogsService } from "../logs/logs.service.ts";

export const TARGETS_ENCRYPTION_OPTIONS = "TARGETS_ENCRYPTION_OPTIONS";

export interface TargetsEncryptionOptions {
    readonly configEncryptionKey?: string;
    readonly jwtPrivateKey?: string;
    readonly encryptionKeyBytes?: Uint8Array;
}

interface AggregatedTargetStats {
    realizedPnlUsdc: number;
    wonTrades: number;
    lostTrades: number;
    winRatePercent: number;
}

const NULLABLE_TARGET_FIELDS = [
    "proxyAddress",
    "maxUsdcPerTrade",
    "sizingModeOverride",
    "balancePercentPerTrade",
    "fixedAmountUsdc",
    "whaleProportionPercent",
    "maxSlippagePercent",
    "maxNegativeSlippagePercent",
    "rejectWhenOrderbookUnavailable",
    "maxExposureUsdc",
    "minTradeSizeUsdc",
    "minTradeBehavior",
    "minWhaleTradeUsdc",
    "buyCooldownSeconds",
    "allowMarketAccumulation",
    "copySellOrders",
    "sellExitStrategy",
    "sellExitPercent",
    "autoRedeemEnabled",
    "minPrice",
    "maxPrice",
    "maxResolutionDays",
    "maxSignalAgeSeconds",
    "maxSpreadPoints",
    "minOrderbookLiquidityPercent",
    "maxConsecutiveTargetFailures",
    "targetFailureCooldownMinutes",
    "adaptiveMinPercent",
    "adaptiveMaxPercent",
    "adaptiveThresholdUsdc",
    "sizeTiers",
    "orderExecutionType",
    "makerPostOnly",
    "makerPriceOffsetTicks",
    "makerRestTimeoutSeconds",
    "takeProfitPercent",
    "stopLossPercent",
    "trailingStopPercent",
    "maxHoldHours",
] as const;

function emptyCircuitBreakerModeState(): TargetCircuitBreakerModeState {
    return {
        consecutiveFailures: 0,
        autoPaused: false,
    };
}

function normalizeCircuitBreakerModeState(raw: unknown): TargetCircuitBreakerModeState {
    if (!raw || typeof raw !== "object") {
        return emptyCircuitBreakerModeState();
    }
    const obj = raw as Record<string, unknown>;
    return {
        consecutiveFailures: Math.max(0, Number(obj.consecutiveFailures ?? 0)),
        ...(typeof obj.pausedUntil === "number" ? { pausedUntil: obj.pausedUntil } : {}),
        ...(typeof obj.lastFailureReason === "string"
            ? { lastFailureReason: obj.lastFailureReason }
            : {}),
        ...(typeof obj.lastFailureAt === "number" ? { lastFailureAt: obj.lastFailureAt } : {}),
        autoPaused: Boolean(obj.autoPaused),
    };
}

const NOTIFICATION_BOOLEAN_FIELDS = [
    "webEnabled",
    "discordEnabled",
    "notifyOnBuy",
    "notifyOnSell",
    "notifyOnReject",
    "notifyOnClose",
] as const;

@Injectable()
export class TargetsService {
    private encryptionKeyPromise: Promise<Uint8Array> | null = null;

    constructor(
        @InjectModel(TargetModel.name)
        private readonly targetModel: Model<TargetDocument>,
        @InjectModel(PositionModel.name)
        private readonly positionModel: Model<PositionDocument>,
        private readonly eventsGateway: EventsGateway,
        @Optional()
        @Inject(LOGS_SERVICE_TOKEN)
        private readonly logsService?: Pick<LogsService, "record">,
        @Optional()
        @Inject(TARGETS_ENCRYPTION_OPTIONS)
        private readonly encryptionOptions?: TargetsEncryptionOptions,
        @Optional()
        @InjectModel(TradeModel.name)
        private readonly tradeModel?: Model<TradeDocument>
    ) {}

    private getEncryptionKey(): Promise<Uint8Array> {
        if (this.encryptionOptions?.encryptionKeyBytes) {
            return Promise.resolve(this.encryptionOptions.encryptionKeyBytes);
        }
        if (!this.encryptionKeyPromise) {
            const explicitKey =
                this.encryptionOptions?.configEncryptionKey?.trim() ||
                Deno.env.get("CONFIG_ENCRYPTION_KEY")?.trim() ||
                undefined;
            let jwtPrivateKeyPem = normalizePemString(
                this.encryptionOptions?.jwtPrivateKey ?? Deno.env.get("JWT_PRIVATE_KEY") ?? ""
            );
            if (!explicitKey && !jwtPrivateKeyPem) {
                try {
                    jwtPrivateKeyPem = getAuthConfig().jwtPrivateKey;
                } catch {
                    jwtPrivateKeyPem = "";
                }
            }
            this.encryptionKeyPromise = deriveEncryptionKey(explicitKey, jwtPrivateKeyPem).catch(
                (err) => {
                    this.encryptionKeyPromise = null;
                    throw err;
                }
            );
        }
        return this.encryptionKeyPromise;
    }

    private async safeRecordLog(input: CreateSystemLogInput): Promise<void> {
        if (!this.logsService) return;
        try {
            await this.logsService.record(input);
        } catch (err: unknown) {
            console.warn(
                "[TargetsService] Échec d'enregistrement dans LogsService:",
                err instanceof Error ? err.message : String(err)
            );
        }
    }

    private async getTargetsStatsAggregated(): Promise<Map<string, AggregatedTargetStats>> {
        const statsMap = new Map<string, AggregatedTargetStats>();
        try {
            const dryFilter = buildDryRunFilter(resolveEffectiveDryRun(this.eventsGateway));
            const results = await this.positionModel.aggregate([
                { $match: { status: "CLOSED", ...dryFilter } },
                {
                    $group: {
                        _id: { $toLower: "$targetAddress" },
                        realizedPnlUsdc: { $sum: "$realizedPnlUsdc" },
                        wonTrades: {
                            $sum: {
                                $cond: [CLOSED_WIN_EXPR, 1, 0],
                            },
                        },
                        lostTrades: {
                            $sum: {
                                $cond: [CLOSED_LOSS_EXPR, 1, 0],
                            },
                        },
                    },
                },
            ]);

            for (const row of results) {
                if (!row._id) continue;
                const won = Number(row.wonTrades || 0);
                const lost = Number(row.lostTrades || 0);
                const total = won + lost;
                statsMap.set(String(row._id), {
                    realizedPnlUsdc: Math.round(Number(row.realizedPnlUsdc || 0) * 100) / 100,
                    wonTrades: won,
                    lostTrades: lost,
                    winRatePercent: total > 0 ? Math.round((won / total) * 1000) / 10 : 0,
                });
            }
        } catch (err: unknown) {
            console.warn("[TargetsService] Erreur lors de l'agrégation des stats cibles:", err);
        }
        return statsMap;
    }

    async findAll(): Promise<TargetTrader[]> {
        const [docs, statsMap] = await Promise.all([
            this.targetModel.find().lean().exec(),
            this.getTargetsStatsAggregated(),
        ]);
        return docs.map((doc) =>
            this.mapToTrader(doc, statsMap.get(String(doc.address).toLowerCase()))
        );
    }

    /**
     * Agrège les performances (PnL réalisé, W/L, taux de victoire, volume et trades)
     * par baleine sur une période calendaire (`day`, `week`, `month`, `year`) dans le fuseau demandé.
     */
    async getPeriodStats(
        query: TargetsPeriodStatsQuery,
        referenceDate: Date = new Date()
    ): Promise<TargetsPeriodStatsResponse> {
        const granularity = query.granularity;
        const timezone = resolveSafeTimeZone(query.tz);
        const dateFormat = GRANULARITY_DATE_FORMAT[granularity];
        const currentPeriodKey = formatDateAsPeriodKey(referenceDate, granularity, timezone);
        const selectedPeriodKey = isValidPeriodKeyForGranularity(query.periodKey, granularity)
            ? query.periodKey
            : currentPeriodKey;
        const dryFilter = buildDryRunFilter(resolveEffectiveDryRun(this.eventsGateway));

        const [posFacetRows, tradeFacetRows] = await Promise.all([
            this.positionModel.aggregate<{
                byTarget: RawTargetPeriodPositionRow[];
                periods: RawPeriodSummaryCountRow[];
            }>([
                { $match: { status: "CLOSED", ...dryFilter } },
                {
                    $addFields: {
                        effectiveTsMs: buildTimestampMsExpr("$closedAt", "$updatedAt"),
                    },
                },
                {
                    $addFields: {
                        periodKey: {
                            $dateToString: {
                                format: dateFormat,
                                date: { $toDate: "$effectiveTsMs" },
                                timezone,
                            },
                        },
                    },
                },
                {
                    $facet: {
                        byTarget: [
                            { $match: { periodKey: selectedPeriodKey } },
                            {
                                $group: {
                                    _id: { $toLower: "$targetAddress" },
                                    ...CLOSED_POSITION_STATS_ACCUMULATORS,
                                },
                            },
                        ],
                        periods: [
                            {
                                $group: {
                                    _id: "$periodKey",
                                    netPnl: { $sum: { $ifNull: ["$realizedPnlUsdc", 0] } },
                                    count: { $sum: 1 },
                                },
                            },
                        ],
                    },
                },
            ]),
            this.tradeModel
                ? this.tradeModel.aggregate<{
                      byTarget: RawTargetPeriodTradeRow[];
                      periods: RawPeriodSummaryCountRow[];
                  }>([
                      { $match: { status: "FILLED", ...dryFilter } },
                      {
                          $addFields: {
                              effectiveTsMs: buildTimestampMsExpr("$executedAt", "$executedAt"),
                          },
                      },
                      {
                          $addFields: {
                              periodKey: {
                                  $dateToString: {
                                      format: dateFormat,
                                      date: { $toDate: "$effectiveTsMs" },
                                      timezone,
                                  },
                              },
                          },
                      },
                      {
                          $facet: {
                              byTarget: [
                                  { $match: { periodKey: selectedPeriodKey } },
                                  {
                                      $group: {
                                          _id: { $toLower: "$targetAddress" },
                                          tradesCount: { $sum: 1 },
                                          volumeUsdc: { $sum: { $ifNull: ["$costUsdc", 0] } },
                                      },
                                  },
                              ],
                              periods: [
                                  {
                                      $group: {
                                          _id: "$periodKey",
                                          tradesCount: { $sum: 1 },
                                      },
                                  },
                              ],
                          },
                      },
                  ])
                : Promise.resolve([]),
        ]);

        const posFacet = posFacetRows[0] ?? { byTarget: [], periods: [] };
        const tradeFacet = tradeFacetRows[0] ?? { byTarget: [], periods: [] };

        const { items, totals } = buildTargetPeriodStatsRows(
            posFacet.byTarget,
            tradeFacet.byTarget
        );

        const posPeriodsMap = new Map<string, { netPnlUsdc: number; closedCount: number }>();
        for (const row of posFacet.periods) {
            if (!row._id) continue;
            posPeriodsMap.set(String(row._id), {
                netPnlUsdc: Math.round(Number(row.netPnl || 0) * 100) / 100,
                closedCount: Math.max(0, Math.round(Number(row.count || 0))),
            });
        }

        const tradePeriodsMap = new Map<string, number>();
        for (const row of tradeFacet.periods) {
            if (!row._id) continue;
            tradePeriodsMap.set(
                String(row._id),
                Math.max(0, Math.round(Number(row.tradesCount || 0)))
            );
        }

        const allPeriodKeys = new Set<string>([
            ...posPeriodsMap.keys(),
            ...tradePeriodsMap.keys(),
            currentPeriodKey,
            selectedPeriodKey,
        ]);

        const availablePeriods: TargetAvailablePeriod[] = Array.from(allPeriodKeys)
            .sort((a, b) => b.localeCompare(a))
            .map((key) => {
                const bucket = formatPeriodBucket(key, granularity);
                const posInfo = posPeriodsMap.get(key);
                return {
                    periodKey: key,
                    periodLabel: bucket.periodLabel,
                    startTimestamp: bucket.startTimestamp,
                    endTimestamp: bucket.endTimestamp,
                    netPnlUsdc: posInfo?.netPnlUsdc ?? 0,
                    closedCount: posInfo?.closedCount ?? 0,
                    tradesCount: tradePeriodsMap.get(key) ?? 0,
                };
            });

        const selectedBucket = formatPeriodBucket(selectedPeriodKey, granularity);

        return {
            granularity,
            periodKey: selectedPeriodKey,
            periodLabel: selectedBucket.periodLabel,
            currentPeriodKey,
            startTimestamp: selectedBucket.startTimestamp,
            endTimestamp: selectedBucket.endTimestamp,
            totals,
            items,
            availablePeriods,
        };
    }

    /**
     * Retourne toutes les baleines cibles pour le runtime bot avec les webhooks Discord dédiés déchiffrés.
     */
    async findAllForBot(): Promise<TargetTrader[]> {
        const [docs, statsMap] = await Promise.all([
            this.targetModel.find().lean().exec(),
            this.getTargetsStatsAggregated(),
        ]);

        return await this.decryptTargetsWithStats(
            docs as unknown as Array<Record<string, unknown>>,
            statsMap
        );
    }

    /**
     * Retourne une baleine cible par adresse avec son webhook Discord dédié déchiffré pour le runtime notifications/bot.
     */
    async findByAddressForBot(address: string): Promise<TargetTrader | null> {
        const doc = await this.targetModel
            .findOne({ address: address.toLowerCase() })
            .lean()
            .exec();
        if (!doc) return null;

        const statsMap = await this.getTargetsStatsAggregated();
        const [mapped] = await this.decryptTargetsWithStats(
            [doc as unknown as Record<string, unknown>],
            statsMap
        );
        return mapped ?? null;
    }

    private async decryptTargetsWithStats(
        docs: Array<Record<string, unknown>>,
        statsMap: Map<string, AggregatedTargetStats>
    ): Promise<TargetTrader[]> {
        const hasAnyEncryptedWebhook = docs.some((doc) =>
            Boolean(this.extractEncryptedWebhook(doc))
        );

        let keyBytes: Uint8Array | null = null;
        let keyUnavailable = false;
        if (hasAnyEncryptedWebhook) {
            try {
                keyBytes = await this.getEncryptionKey();
            } catch {
                keyUnavailable = true;
                console.warn(
                    "[TargetsService] Clé de déchiffrement indisponible pour les webhooks Discord baleines."
                );
                await this.safeRecordLog({
                    level: "ERROR",
                    source: "API",
                    category: "TARGET_WEBHOOK_DECRYPT_FAILED",
                    message:
                        "Impossible de dériver la clé de déchiffrement pour les webhooks Discord des baleines.",
                });
            }
        }

        const results: TargetTrader[] = [];
        for (const rawDoc of docs) {
            const cipher = this.extractEncryptedWebhook(rawDoc);
            let decryptedWebhookUrl: string | undefined;

            if (cipher && !keyUnavailable && keyBytes) {
                try {
                    decryptedWebhookUrl = decryptSecret(cipher, keyBytes);
                } catch {
                    const address = String(rawDoc.address ?? "");
                    console.warn(
                        `[TargetsService] Échec de déchiffrement du webhook Discord pour la cible ${address}`
                    );
                    await this.safeRecordLog({
                        level: "WARN",
                        source: "API",
                        category: "TARGET_WEBHOOK_DECRYPT_FAILED",
                        message:
                            "Impossible de déchiffrer le webhook Discord dédié d'une baleine cible (clé modifiée ou donnée altérée).",
                        ...(address ? { targetAddress: address } : {}),
                    });
                }
            }

            results.push(
                this.mapToTrader(
                    rawDoc,
                    statsMap.get(String(rawDoc.address).toLowerCase()),
                    decryptedWebhookUrl
                )
            );
        }

        return results;
    }

    async findById(id: string): Promise<TargetTrader> {
        const doc = await findByIdOrThrow(
            this.targetModel,
            id,
            `Baleine cible introuvable avec l'ID ${id}`
        );
        const statsMap = await this.getTargetsStatsAggregated();
        return this.mapToTrader(doc, statsMap.get(String(doc.address).toLowerCase()));
    }

    async findByAddress(address: string): Promise<TargetTrader | null> {
        const doc = await this.targetModel
            .findOne({ address: address.toLowerCase() })
            .lean()
            .exec();
        if (!doc) return null;
        const statsMap = await this.getTargetsStatsAggregated();
        return this.mapToTrader(doc, statsMap.get(String(doc.address).toLowerCase()));
    }

    async create(dto: AddTargetRawInput): Promise<TargetTrader> {
        const existing = await this.findByAddress(dto.address);
        if (existing) {
            throw new BadRequestException(`Une cible avec l'adresse ${dto.address} existe déjà`);
        }

        const notifInput = dto.notifications;
        const rawWebhook =
            typeof notifInput?.discordWebhookUrl === "string"
                ? notifInput.discordWebhookUrl.trim()
                : "";
        let discordWebhookUrlEncrypted: string | undefined;
        if (rawWebhook.length > 0) {
            const keyBytes = await this.getEncryptionKey();
            discordWebhookUrlEncrypted = encryptSecret(rawWebhook, keyBytes);
        }

        const notificationsDoc = {
            webEnabled: notifInput?.webEnabled ?? DEFAULT_TARGET_NOTIFICATION_CONFIG.webEnabled,
            discordEnabled:
                notifInput?.discordEnabled ?? DEFAULT_TARGET_NOTIFICATION_CONFIG.discordEnabled,
            notifyOnBuy: notifInput?.notifyOnBuy ?? DEFAULT_TARGET_NOTIFICATION_CONFIG.notifyOnBuy,
            notifyOnSell:
                notifInput?.notifyOnSell ?? DEFAULT_TARGET_NOTIFICATION_CONFIG.notifyOnSell,
            notifyOnReject:
                notifInput?.notifyOnReject ?? DEFAULT_TARGET_NOTIFICATION_CONFIG.notifyOnReject,
            notifyOnClose:
                notifInput?.notifyOnClose ?? DEFAULT_TARGET_NOTIFICATION_CONFIG.notifyOnClose,
            ...(discordWebhookUrlEncrypted ? { discordWebhookUrlEncrypted } : {}),
        };

        const created = new this.targetModel({
            address: dto.address.toLowerCase(),
            proxyAddress: dto.proxyAddress?.toLowerCase(),
            username: dto.username,
            alias: dto.alias,
            enabled: dto.enabled,
            maxUsdcPerTrade: dto.maxUsdcPerTrade,
            weightMultiplier: dto.weightMultiplier,
            sizingModeOverride: dto.sizingModeOverride,
            balancePercentPerTrade: dto.balancePercentPerTrade,
            fixedAmountUsdc: dto.fixedAmountUsdc,
            whaleProportionPercent: dto.whaleProportionPercent,
            maxSlippagePercent: dto.maxSlippagePercent,
            maxNegativeSlippagePercent: dto.maxNegativeSlippagePercent,
            rejectWhenOrderbookUnavailable: dto.rejectWhenOrderbookUnavailable,
            maxExposureUsdc: dto.maxExposureUsdc,
            minTradeSizeUsdc: dto.minTradeSizeUsdc,
            minTradeBehavior: dto.minTradeBehavior,
            minWhaleTradeUsdc: dto.minWhaleTradeUsdc,
            buyCooldownSeconds: dto.buyCooldownSeconds,
            allowMarketAccumulation: dto.allowMarketAccumulation,
            copySellOrders: dto.copySellOrders,
            sellExitStrategy: dto.sellExitStrategy,
            sellExitPercent: dto.sellExitPercent,
            autoRedeemEnabled: dto.autoRedeemEnabled,
            minPrice: dto.minPrice,
            maxPrice: dto.maxPrice,
            maxResolutionDays: dto.maxResolutionDays,
            maxSignalAgeSeconds: dto.maxSignalAgeSeconds,
            maxSpreadPoints: dto.maxSpreadPoints,
            minOrderbookLiquidityPercent: dto.minOrderbookLiquidityPercent,
            maxConsecutiveTargetFailures: dto.maxConsecutiveTargetFailures,
            targetFailureCooldownMinutes: dto.targetFailureCooldownMinutes,
            adaptiveMinPercent: dto.adaptiveMinPercent,
            adaptiveMaxPercent: dto.adaptiveMaxPercent,
            adaptiveThresholdUsdc: dto.adaptiveThresholdUsdc,
            sizeTiers: dto.sizeTiers,
            orderExecutionType: dto.orderExecutionType,
            makerPostOnly: dto.makerPostOnly,
            makerPriceOffsetTicks: dto.makerPriceOffsetTicks,
            makerRestTimeoutSeconds: dto.makerRestTimeoutSeconds,
            takeProfitPercent: dto.takeProfitPercent,
            stopLossPercent: dto.stopLossPercent,
            trailingStopPercent: dto.trailingStopPercent,
            maxHoldHours: dto.maxHoldHours,
            autoScoringExcluded: Boolean(dto.autoScoringExcluded),
            simulationMode: Boolean(dto.simulationMode),
            notifications: notificationsDoc,
            stats: {
                totalCopiedTrades: 0,
                totalCopiedVolumeUsdc: 0,
                realizedPnlUsdc: 0,
                winRatePercent: 0,
            },
        });

        const saved = await created.save();
        const result = this.mapToTrader(saved.toObject());
        this.eventsGateway.broadcast("target:created", result);
        return result;
    }

    async update(id: string, dto: UpdateTargetInput): Promise<TargetTrader> {
        const setFields: Record<string, unknown> = {
            ...(dto.alias !== undefined && { alias: dto.alias }),
            ...(dto.username !== undefined && { username: dto.username }),
            ...(dto.enabled !== undefined && { enabled: dto.enabled }),
            ...(dto.weightMultiplier !== undefined && {
                weightMultiplier: dto.weightMultiplier,
            }),
            ...(dto.autoScoringExcluded !== undefined && {
                autoScoringExcluded: dto.autoScoringExcluded,
            }),
            ...(dto.simulationMode !== undefined && {
                simulationMode: dto.simulationMode,
            }),
        };
        const unsetFields: Record<string, string> = {};

        for (const field of NULLABLE_TARGET_FIELDS) {
            const val = dto[field];
            if (val === null) {
                unsetFields[field] = "";
            } else if (val !== undefined) {
                setFields[field] =
                    field === "proxyAddress" && typeof val === "string" ? val.toLowerCase() : val;
            }
        }

        if (dto.notifications === null) {
            unsetFields.notifications = "";
        } else if (dto.notifications !== undefined) {
            for (const field of NOTIFICATION_BOOLEAN_FIELDS) {
                const val = dto.notifications[field];
                if (typeof val === "boolean") {
                    setFields[`notifications.${field}`] = val;
                }
            }
            const rawWebhook = dto.notifications.discordWebhookUrl;
            if (rawWebhook === null) {
                unsetFields["notifications.discordWebhookUrlEncrypted"] = "";
            } else if (typeof rawWebhook === "string") {
                const trimmed = rawWebhook.trim();
                if (trimmed.length > 0) {
                    const keyBytes = await this.getEncryptionKey();
                    setFields["notifications.discordWebhookUrlEncrypted"] = encryptSecret(
                        trimmed,
                        keyBytes
                    );
                }
            }
        }

        const updateOp: Record<string, unknown> = {};
        if (Object.keys(setFields).length > 0) {
            updateOp.$set = setFields;
        }
        if (Object.keys(unsetFields).length > 0) {
            updateOp.$unset = unsetFields;
        }

        const updated =
            Object.keys(updateOp).length === 0 && typeof this.targetModel.findById === "function"
                ? await findByIdOrThrow(
                      this.targetModel,
                      id,
                      `Baleine cible introuvable avec l'ID ${id}`
                  )
                : await this.targetModel
                      .findByIdAndUpdate(id, updateOp, { returnDocument: "after" })
                      .lean()
                      .exec();

        if (!updated) {
            throw new NotFoundException(`Baleine cible introuvable avec l'ID ${id}`);
        }

        const statsMap = await this.getTargetsStatsAggregated();
        const result = this.mapToTrader(
            updated,
            statsMap.get(String(updated.address).toLowerCase())
        );
        this.eventsGateway.broadcast("target:updated", result);
        return result;
    }

    async delete(id: string): Promise<boolean> {
        const result = await this.targetModel.findByIdAndDelete(id).exec();
        if (!result) {
            throw new NotFoundException(`Baleine cible introuvable avec l'ID ${id}`);
        }
        this.eventsGateway.broadcast("target:deleted", { id });
        return true;
    }

    async recordCircuitBreakerFailure(
        address: string,
        input: {
            isDryRun: boolean;
            reason: string;
            maxConsecutiveFailures: number;
            cooldownMinutes: number;
        }
    ): Promise<TargetTrader> {
        const normalizedAddr = address.trim().toLowerCase();
        const existing = await this.targetModel.findOne({ address: normalizedAddr }).lean().exec();
        if (!existing) {
            throw new NotFoundException(`Baleine cible introuvable avec l'adresse ${address}`);
        }

        const modeKey = input.isDryRun ? "dryRun" : "live";
        const currentRawCb = (existing as unknown as { circuitBreaker?: Record<string, unknown> })
            .circuitBreaker;
        const currentModeState = normalizeCircuitBreakerModeState(currentRawCb?.[modeKey]);
        const nextFailures = currentModeState.consecutiveFailures + 1;
        const now = Date.now();
        const shouldTrip = nextFailures >= Math.max(1, input.maxConsecutiveFailures);
        const nextModeState: TargetCircuitBreakerModeState = {
            consecutiveFailures: nextFailures,
            lastFailureReason: input.reason,
            lastFailureAt: now,
            autoPaused: shouldTrip,
            ...(shouldTrip
                ? { pausedUntil: now + Math.max(1, input.cooldownMinutes) * 60_000 }
                : currentModeState.pausedUntil !== undefined
                  ? { pausedUntil: currentModeState.pausedUntil }
                  : {}),
        };

        const updated = await this.targetModel
            .findOneAndUpdate(
                { address: normalizedAddr },
                { $set: { [`circuitBreaker.${modeKey}`]: nextModeState } },
                { returnDocument: "after" }
            )
            .lean()
            .exec();
        if (!updated) {
            throw new NotFoundException(`Baleine cible introuvable avec l'adresse ${address}`);
        }

        const statsMap = await this.getTargetsStatsAggregated();
        const result = this.mapToTrader(updated, statsMap.get(normalizedAddr));
        this.eventsGateway.broadcast("target:updated", result);

        if (shouldTrip) {
            await this.safeRecordLog({
                level: "WARN",
                source: "API",
                category: "CIRCUIT_BREAKER_TRIPPED",
                message: `Circuit breaker déclenché pour ${result.alias} (${modeKey.toUpperCase()}, ${nextFailures} échecs consécutifs, cooldown ${input.cooldownMinutes} min): ${input.reason}`,
            });
        }

        return result;
    }

    async recordCircuitBreakerSuccess(
        address: string,
        input: { isDryRun: boolean }
    ): Promise<TargetTrader | null> {
        const normalizedAddr = address.trim().toLowerCase();
        const existing = await this.targetModel.findOne({ address: normalizedAddr }).lean().exec();
        if (!existing) return null;

        const modeKey = input.isDryRun ? "dryRun" : "live";
        const currentRawCb = (existing as unknown as { circuitBreaker?: Record<string, unknown> })
            .circuitBreaker;
        const currentModeState = normalizeCircuitBreakerModeState(currentRawCb?.[modeKey]);
        if (
            currentModeState.consecutiveFailures === 0 &&
            !currentModeState.autoPaused &&
            currentModeState.pausedUntil === undefined
        ) {
            return null;
        }

        const updated = await this.targetModel
            .findOneAndUpdate(
                { address: normalizedAddr },
                { $set: { [`circuitBreaker.${modeKey}`]: emptyCircuitBreakerModeState() } },
                { returnDocument: "after" }
            )
            .lean()
            .exec();
        if (!updated) return null;

        const statsMap = await this.getTargetsStatsAggregated();
        const result = this.mapToTrader(updated, statsMap.get(normalizedAddr));
        this.eventsGateway.broadcast("target:updated", result);
        return result;
    }

    async resetCircuitBreaker(id: string): Promise<TargetTrader> {
        const resetState: TargetCircuitBreakerState = {
            live: emptyCircuitBreakerModeState(),
            dryRun: emptyCircuitBreakerModeState(),
        };
        const updated = await this.targetModel
            .findByIdAndUpdate(
                id,
                { $set: { circuitBreaker: resetState } },
                { returnDocument: "after" }
            )
            .lean()
            .exec();
        if (!updated) {
            throw new NotFoundException(`Baleine cible introuvable avec l'ID ${id}`);
        }
        const statsMap = await this.getTargetsStatsAggregated();
        const result = this.mapToTrader(
            updated,
            statsMap.get(String(updated.address).toLowerCase())
        );
        this.eventsGateway.broadcast("target:updated", result);
        return result;
    }

    private extractEncryptedWebhook(doc: Record<string, unknown>): string | undefined {
        const rawNotif =
            doc.notifications && typeof doc.notifications === "object"
                ? (doc.notifications as Record<string, unknown>)
                : undefined;
        const cipher = rawNotif?.discordWebhookUrlEncrypted;
        return typeof cipher === "string" && cipher.trim().length > 0 ? cipher.trim() : undefined;
    }

    public mapRawTargetToTrader(
        rawDoc: unknown,
        aggregatedStats?: AggregatedTargetStats
    ): TargetTrader {
        return this.mapToTrader(rawDoc, aggregatedStats);
    }

    private mapToTrader(
        rawDoc: unknown,
        aggregatedStats?: AggregatedTargetStats,
        decryptedWebhookUrl?: string
    ): TargetTrader {
        const doc = rawDoc as Record<string, unknown>;
        const baseStats = (doc.stats as TargetTrader["stats"]) || {
            totalCopiedTrades: 0,
            totalCopiedVolumeUsdc: 0,
            realizedPnlUsdc: 0,
            winRatePercent: 0,
        };

        const stats: TargetTrader["stats"] = {
            totalCopiedTrades: Number(baseStats.totalCopiedTrades || 0),
            totalCopiedVolumeUsdc: Number(baseStats.totalCopiedVolumeUsdc || 0),
            realizedPnlUsdc: aggregatedStats
                ? aggregatedStats.realizedPnlUsdc
                : Number(baseStats.realizedPnlUsdc || 0),
            winRatePercent: aggregatedStats
                ? aggregatedStats.winRatePercent
                : Number(baseStats.winRatePercent || 0),
            wonTrades: aggregatedStats?.wonTrades ?? Number(baseStats.wonTrades || 0),
            lostTrades: aggregatedStats?.lostTrades ?? Number(baseStats.lostTrades || 0),
        };

        const readOptionalNumber = (value: unknown): number | undefined =>
            value !== undefined && value !== null ? Number(value) : undefined;
        const readOptionalBoolean = (value: unknown): boolean | undefined =>
            typeof value === "boolean" ? value : undefined;

        const rawNotif =
            doc.notifications && typeof doc.notifications === "object"
                ? (doc.notifications as Record<string, unknown>)
                : undefined;
        const encryptedWebhook = this.extractEncryptedWebhook(doc);

        const notifications: TargetNotificationConfig = {
            webEnabled:
                typeof rawNotif?.webEnabled === "boolean"
                    ? rawNotif.webEnabled
                    : DEFAULT_TARGET_NOTIFICATION_CONFIG.webEnabled,
            discordEnabled:
                typeof rawNotif?.discordEnabled === "boolean"
                    ? rawNotif.discordEnabled
                    : DEFAULT_TARGET_NOTIFICATION_CONFIG.discordEnabled,
            notifyOnBuy:
                typeof rawNotif?.notifyOnBuy === "boolean"
                    ? rawNotif.notifyOnBuy
                    : DEFAULT_TARGET_NOTIFICATION_CONFIG.notifyOnBuy,
            notifyOnSell:
                typeof rawNotif?.notifyOnSell === "boolean"
                    ? rawNotif.notifyOnSell
                    : DEFAULT_TARGET_NOTIFICATION_CONFIG.notifyOnSell,
            notifyOnReject:
                typeof rawNotif?.notifyOnReject === "boolean"
                    ? rawNotif.notifyOnReject
                    : DEFAULT_TARGET_NOTIFICATION_CONFIG.notifyOnReject,
            notifyOnClose:
                typeof rawNotif?.notifyOnClose === "boolean"
                    ? rawNotif.notifyOnClose
                    : DEFAULT_TARGET_NOTIFICATION_CONFIG.notifyOnClose,
            hasCustomDiscordWebhook: Boolean(encryptedWebhook),
            ...(decryptedWebhookUrl ? { discordWebhookUrl: decryptedWebhookUrl } : {}),
        };

        return {
            id: String(doc._id ?? doc.id),
            address: String(doc.address),
            proxyAddress: doc.proxyAddress ? String(doc.proxyAddress) : undefined,
            username: doc.username ? String(doc.username) : undefined,
            alias: String(doc.alias),
            enabled: Boolean(doc.enabled),
            maxUsdcPerTrade: readOptionalNumber(doc.maxUsdcPerTrade),
            weightMultiplier: Number(doc.weightMultiplier ?? 1.0),
            sizingModeOverride: doc.sizingModeOverride
                ? (String(doc.sizingModeOverride) as SizingMode)
                : undefined,
            balancePercentPerTrade: readOptionalNumber(doc.balancePercentPerTrade),
            fixedAmountUsdc: readOptionalNumber(doc.fixedAmountUsdc),
            whaleProportionPercent: readOptionalNumber(doc.whaleProportionPercent),
            maxSlippagePercent: readOptionalNumber(doc.maxSlippagePercent),
            maxNegativeSlippagePercent: readOptionalNumber(doc.maxNegativeSlippagePercent),
            rejectWhenOrderbookUnavailable: readOptionalBoolean(doc.rejectWhenOrderbookUnavailable),
            maxExposureUsdc: readOptionalNumber(doc.maxExposureUsdc),
            minTradeSizeUsdc: readOptionalNumber(doc.minTradeSizeUsdc),
            minTradeBehavior: doc.minTradeBehavior
                ? (String(doc.minTradeBehavior) as MinTradeBehavior)
                : undefined,
            minWhaleTradeUsdc: readOptionalNumber(doc.minWhaleTradeUsdc),
            buyCooldownSeconds: readOptionalNumber(doc.buyCooldownSeconds),
            allowMarketAccumulation: readOptionalBoolean(doc.allowMarketAccumulation),
            copySellOrders: readOptionalBoolean(doc.copySellOrders),
            sellExitStrategy: doc.sellExitStrategy
                ? (String(doc.sellExitStrategy) as SellExitStrategy)
                : undefined,
            sellExitPercent: readOptionalNumber(doc.sellExitPercent),
            autoRedeemEnabled: readOptionalBoolean(doc.autoRedeemEnabled),
            minPrice: readOptionalNumber(doc.minPrice),
            maxPrice: readOptionalNumber(doc.maxPrice),
            maxResolutionDays: readOptionalNumber(doc.maxResolutionDays),
            maxSignalAgeSeconds: readOptionalNumber(doc.maxSignalAgeSeconds),
            maxSpreadPoints: readOptionalNumber(doc.maxSpreadPoints),
            minOrderbookLiquidityPercent: readOptionalNumber(doc.minOrderbookLiquidityPercent),
            maxConsecutiveTargetFailures: readOptionalNumber(doc.maxConsecutiveTargetFailures),
            targetFailureCooldownMinutes: readOptionalNumber(doc.targetFailureCooldownMinutes),
            adaptiveMinPercent: readOptionalNumber(doc.adaptiveMinPercent),
            adaptiveMaxPercent: readOptionalNumber(doc.adaptiveMaxPercent),
            adaptiveThresholdUsdc: readOptionalNumber(doc.adaptiveThresholdUsdc),
            sizeTiers: Array.isArray(doc.sizeTiers)
                ? (doc.sizeTiers as SizeMultiplierTier[])
                : undefined,
            orderExecutionType: doc.orderExecutionType
                ? (String(doc.orderExecutionType) as OrderExecutionType)
                : undefined,
            makerPostOnly: readOptionalBoolean(doc.makerPostOnly),
            makerPriceOffsetTicks: readOptionalNumber(doc.makerPriceOffsetTicks),
            makerRestTimeoutSeconds: readOptionalNumber(doc.makerRestTimeoutSeconds),
            takeProfitPercent: readOptionalNumber(doc.takeProfitPercent),
            stopLossPercent: readOptionalNumber(doc.stopLossPercent),
            trailingStopPercent: readOptionalNumber(doc.trailingStopPercent),
            maxHoldHours: readOptionalNumber(doc.maxHoldHours),
            autoScoringExcluded:
                typeof doc.autoScoringExcluded === "boolean" ? doc.autoScoringExcluded : undefined,
            simulationMode: typeof doc.simulationMode === "boolean" ? doc.simulationMode : false,
            notifications,
            ...(doc.circuitBreaker && typeof doc.circuitBreaker === "object"
                ? {
                      circuitBreaker: {
                          live: normalizeCircuitBreakerModeState(
                              (doc.circuitBreaker as Record<string, unknown>).live
                          ),
                          dryRun: normalizeCircuitBreakerModeState(
                              (doc.circuitBreaker as Record<string, unknown>).dryRun
                          ),
                      },
                  }
                : {}),
            ...(doc.scoring && typeof doc.scoring === "object"
                ? (() => {
                      const parsed = TargetScoringSnapshotSchema.safeParse(doc.scoring);
                      return parsed.success
                          ? { scoring: parsed.data as TargetScoringSnapshot }
                          : {};
                  })()
                : {}),
            stats,
            createdAt: doc.createdAt instanceof Date ? doc.createdAt.getTime() : Date.now(),
            updatedAt: doc.updatedAt instanceof Date ? doc.updatedAt.getTime() : Date.now(),
        };
    }
}
