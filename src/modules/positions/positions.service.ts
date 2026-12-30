import {
    type ClosedPositionsQuery,
    type ClosedPositionsTotals,
    type ClosePositionInput,
    DEFAULT_TARGET_NOTIFICATION_CONFIG,
    type ExecutedTrade,
    type OpenPosition,
    type SyncRequestResponse,
    type TargetNotificationConfig,
} from "@lotso-trading/shared";
import { Inject, Injectable, NotFoundException, type OnModuleInit, Optional } from "@nestjs/common";
import { ModuleRef } from "@nestjs/core";
import { InjectModel } from "@nestjs/mongoose";
import type { Model } from "mongoose";
import {
    PolymarketMetadataService,
    type ResolvedMarketMetadata,
} from "../../common/services/polymarket-metadata.service.ts";
import {
    TARGETS_SERVICE_TOKEN,
    WEB_NOTIFICATIONS_SERVICE_TOKEN,
} from "../../common/tokens/service.tokens.ts";
import { findByIdOrThrow } from "../../common/utils/entity-lookup.util.ts";
import {
    buildDryRunFilter,
    isDryRunRecord,
    matchesActiveExecutionMode,
    resolveEffectiveDryRun,
} from "../../common/utils/execution-mode.util.ts";
import { buildPaginatedResponse, normalizePagination } from "../../common/utils/pagination.util.ts";
import {
    buildTimestampMsExpr,
    CLOSED_CANCELLED_MATCH,
    CLOSED_LOSS_MATCH,
    CLOSED_POSITION_STATS_ACCUMULATORS,
    CLOSED_WIN_MATCH,
    formatClosedPositionsTotals,
    type RawClosedStatsDoc,
} from "../../common/utils/position-stats.util.ts";
import { type PositionDocument, PositionModel } from "../../database/schemas/position.schema.ts";
import { type TargetDocument, TargetModel } from "../../database/schemas/target.schema.ts";
import { EventsGateway } from "../gateway/events.gateway.ts";
import { DiscordNotifierService } from "../notifications/discord-notifier.service.ts";
import type { TargetsService } from "../targets/targets.service.ts";
import type {
    TargetNotificationContext,
    WebNotificationsService,
} from "../web-notifications/web-notifications.service.ts";

@Injectable()
export class PositionsService implements OnModuleInit {
    private readonly metadataService: PolymarketMetadataService;
    private moduleRefResolved = false;

    constructor(
        @InjectModel(PositionModel.name)
        private readonly positionModel: Model<PositionDocument>,
        @InjectModel(TargetModel.name)
        private readonly targetModel: Model<TargetDocument>,
        private readonly eventsGateway: EventsGateway,
        private readonly discordNotifier: DiscordNotifierService,
        @Optional() metadataService?: PolymarketMetadataService,
        @Optional()
        @Inject(WEB_NOTIFICATIONS_SERVICE_TOKEN)
        private webNotificationsService?: Pick<
            WebNotificationsService,
            "notifyPositionClosed" | "notifyPositionRedeemed" | "evaluateDailySummaryAndThresholds"
        >,
        @Optional()
        @Inject(TARGETS_SERVICE_TOKEN)
        private targetsService?: Pick<TargetsService, "findAllForBot" | "findByAddressForBot">,
        @Optional()
        @Inject(ModuleRef)
        private readonly moduleRef?: ModuleRef
    ) {
        this.metadataService = metadataService ?? new PolymarketMetadataService();
    }

    private resolveOptionalDependencies(): void {
        if (this.moduleRefResolved || !this.moduleRef) return;
        this.moduleRefResolved = true;

        if (!this.webNotificationsService) {
            try {
                this.webNotificationsService = this.moduleRef.get<
                    Pick<
                        WebNotificationsService,
                        | "notifyPositionClosed"
                        | "notifyPositionRedeemed"
                        | "evaluateDailySummaryAndThresholds"
                    >
                >(WEB_NOTIFICATIONS_SERVICE_TOKEN, { strict: false });
            } catch {
                // WebNotificationsModule non monté dans ce contexte
            }
        }

        if (!this.targetsService) {
            try {
                this.targetsService = this.moduleRef.get<
                    Pick<TargetsService, "findAllForBot" | "findByAddressForBot">
                >(TARGETS_SERVICE_TOKEN, { strict: false });
            } catch {
                // TargetsModule non monté dans ce contexte
            }
        }
    }

    private getDryRunFilter(isDryRunOverride?: boolean): Record<string, unknown> {
        const effectiveDryRun =
            isDryRunOverride !== undefined
                ? isDryRunOverride
                : resolveEffectiveDryRun(this.eventsGateway);
        return buildDryRunFilter(effectiveDryRun);
    }

    onModuleInit(): void {
        this.resolveOptionalDependencies();
        // Assainissement et rétro-résolution des métadonnées (dates, eventSlug) au démarrage uniquement.
        // La vérification des marchés clôturés/résolus est exclusivement de la responsabilité du service Bot.
        this.metadataService
            .sanitizeCorruptedEventSlugs(this.positionModel)
            .then(() => this.metadataService.sanitizeCorruptedEndDates(this.positionModel))
            .then(() => this.metadataService.backfillMissingMetadata(this.positionModel))
            .catch((err: unknown) => {
                console.warn("[PositionsService] Erreur assainissement/backfill metadata:", err);
            });
    }

    async sanitizeCorruptedEventSlugs(): Promise<number> {
        return await this.metadataService.sanitizeCorruptedEventSlugs(this.positionModel);
    }

    async sanitizeCorruptedEndDates(): Promise<number> {
        return await this.metadataService.sanitizeCorruptedEndDates(this.positionModel);
    }

    async resolveMarketMetadata(
        conditionId: string,
        marketSlug?: string,
        assetAddress?: string
    ): Promise<ResolvedMarketMetadata> {
        return await this.metadataService.resolveMarketMetadata(
            conditionId,
            marketSlug,
            assetAddress
        );
    }

    async resolveMarketEndDate(
        conditionId: string,
        marketSlug?: string,
        assetAddress?: string
    ): Promise<string | undefined> {
        return await this.metadataService.resolveMarketEndDate(
            conditionId,
            marketSlug,
            assetAddress
        );
    }

    private async resolveTargetNotificationContext(address?: string): Promise<{
        alias?: string;
        notifications?: TargetNotificationConfig;
        target?: TargetNotificationContext;
    }> {
        if (!address) return {};
        const normalizedAddr = address.toLowerCase();
        this.resolveOptionalDependencies();

        if (this.targetsService) {
            try {
                const target =
                    typeof this.targetsService.findByAddressForBot === "function"
                        ? await this.targetsService.findByAddressForBot(normalizedAddr)
                        : typeof this.targetsService.findAllForBot === "function"
                          ? (await this.targetsService.findAllForBot()).find(
                                (t) => t.address.toLowerCase() === normalizedAddr
                            )
                          : undefined;
                if (target) {
                    return {
                        alias: target.alias,
                        notifications: target.notifications,
                        target,
                    };
                }
            } catch {
                // Fallback sur targetModel si TargetsService indisponible ou en erreur
            }
        }

        if (!this.targetModel || typeof this.targetModel.findOne !== "function") {
            return {};
        }

        try {
            const doc = (await this.targetModel
                .findOne({ address: normalizedAddr })
                .lean()
                .exec()) as Record<string, unknown> | null;
            if (!doc) return {};

            const alias = typeof doc.alias === "string" ? doc.alias : undefined;
            const rawNotif =
                doc.notifications && typeof doc.notifications === "object"
                    ? (doc.notifications as Record<string, unknown>)
                    : undefined;
            const notifications: TargetNotificationConfig | undefined = rawNotif
                ? {
                      webEnabled:
                          typeof rawNotif.webEnabled === "boolean"
                              ? rawNotif.webEnabled
                              : DEFAULT_TARGET_NOTIFICATION_CONFIG.webEnabled,
                      discordEnabled:
                          typeof rawNotif.discordEnabled === "boolean"
                              ? rawNotif.discordEnabled
                              : DEFAULT_TARGET_NOTIFICATION_CONFIG.discordEnabled,
                      notifyOnBuy:
                          typeof rawNotif.notifyOnBuy === "boolean"
                              ? rawNotif.notifyOnBuy
                              : DEFAULT_TARGET_NOTIFICATION_CONFIG.notifyOnBuy,
                      notifyOnSell:
                          typeof rawNotif.notifyOnSell === "boolean"
                              ? rawNotif.notifyOnSell
                              : DEFAULT_TARGET_NOTIFICATION_CONFIG.notifyOnSell,
                      notifyOnReject:
                          typeof rawNotif.notifyOnReject === "boolean"
                              ? rawNotif.notifyOnReject
                              : DEFAULT_TARGET_NOTIFICATION_CONFIG.notifyOnReject,
                      notifyOnClose:
                          typeof rawNotif.notifyOnClose === "boolean"
                              ? rawNotif.notifyOnClose
                              : DEFAULT_TARGET_NOTIFICATION_CONFIG.notifyOnClose,
                  }
                : undefined;

            return {
                alias,
                notifications,
                target: { alias, ...(notifications ? { notifications } : {}) },
            };
        } catch {
            return {};
        }
    }

    private triggerClosedNotifications(
        mapped: OpenPosition,
        targetContext: {
            alias?: string;
            notifications?: TargetNotificationConfig;
            target?: TargetNotificationContext;
        }
    ): void {
        try {
            void Promise.resolve(
                this.discordNotifier.sendClosedPositionAlert(
                    mapped,
                    targetContext.alias,
                    targetContext.notifications
                )
            ).catch((err: unknown) =>
                console.warn("[PositionsService] Alerte Discord asynchrone ignorée:", err)
            );
        } catch (err: unknown) {
            console.warn("[PositionsService] Alerte Discord asynchrone ignorée:", err);
        }

        this.resolveOptionalDependencies();
        const webNotif = this.webNotificationsService;
        if (!webNotif) return;

        const tasks: Promise<unknown>[] = [];
        if (typeof webNotif.notifyPositionClosed === "function") {
            tasks.push(
                Promise.resolve().then(() =>
                    webNotif.notifyPositionClosed(mapped, targetContext.target)
                )
            );
        }
        if (typeof webNotif.evaluateDailySummaryAndThresholds === "function") {
            tasks.push(Promise.resolve().then(() => webNotif.evaluateDailySummaryAndThresholds()));
        }
        if (tasks.length === 0) return;

        void Promise.allSettled(tasks).then((results) => {
            for (const res of results) {
                if (res.status === "rejected") {
                    console.warn(
                        "[PositionsService] Notification web clôture asynchrone ignorée:",
                        res.reason
                    );
                }
            }
        });
    }

    private async updateTargetClosedStats(
        targetAddress: string | undefined,
        realizedPnlUsdc: number,
        outcome: "WIN" | "LOSS" | "CANCELLED"
    ): Promise<void> {
        if (!targetAddress) return;
        const incPayload: Record<string, number> = {
            "stats.realizedPnlUsdc": realizedPnlUsdc,
        };
        if (outcome === "WIN") {
            incPayload["stats.wonTrades"] = 1;
        } else if (outcome === "LOSS") {
            incPayload["stats.lostTrades"] = 1;
        }

        await this.targetModel
            .updateOne({ address: targetAddress.toLowerCase() }, { $inc: incPayload })
            .catch((err: unknown) =>
                console.warn("[PositionsService] Erreur mise à jour stats cible sur clôture:", err)
            );
    }

    /**
     * Demande au service Bot (via WebSocket) de lancer immédiatement une vérification des résolutions.
     * L'API n'interroge jamais Polymarket pour détecter si une position est clôturée.
     */
    requestPositionSync(): SyncRequestResponse {
        const requestedAt = Date.now();
        const botOnline = this.eventsGateway.isBotConnected();
        if (!botOnline) {
            return {
                requested: false,
                botOnline: false,
                message:
                    "Le bot est hors ligne : impossible de lancer une vérification de résolution pour le moment.",
                requestedAt,
            };
        }

        const sent = this.eventsGateway.sendToBots("bot:check-resolutions", { requestedAt });
        return {
            requested: sent,
            botOnline: true,
            message: sent
                ? "Demande de vérification transmise au bot. Les résultats apparaîtront automatiquement."
                : "Aucune session WebSocket bot disponible pour traiter la demande.",
            requestedAt,
        };
    }

    /**
     * Persiste la clôture d'une position détectée et transmise par le Bot.
     * Atomique et idempotente : plusieurs appels concurrents ne ferment la position qu'une seule fois.
     */
    async closePosition(
        conditionId: string,
        dto: ClosePositionInput,
        isDryRunOverride?: boolean
    ): Promise<OpenPosition | null> {
        const dryFilter =
            isDryRunOverride !== undefined
                ? buildDryRunFilter(isDryRunOverride)
                : !dto.positionId
                  ? this.getDryRunFilter()
                  : {};
        const lookupFilter: Record<string, unknown> = {
            conditionId,
            status: { $ne: "CLOSED" },
            ...dryFilter,
        };
        if (dto.positionId) {
            lookupFilter.positionId = dto.positionId;
        } else if (dto.assetAddress) {
            lookupFilter.assetAddress = dto.assetAddress.toLowerCase();
        }

        const existing = await this.positionModel.findOne(lookupFilter);

        if (!existing) {
            return null;
        }

        const isWin = dto.closeReason === "RESOLVED_WIN";
        const isCancelled = dto.closeReason === "RESOLVED_CANCELLED";
        const cancelPayoutPrice = dto.payoutPricePerShare ?? 0.5;
        const settledPayoutUsdc =
            dto.settledPayoutUsdc !== undefined
                ? Number(dto.settledPayoutUsdc.toFixed(2))
                : isWin
                  ? Number(existing.totalShares.toFixed(2))
                  : isCancelled
                    ? Number((existing.totalShares * cancelPayoutPrice).toFixed(2))
                    : 0;
        const realizedPnlUsdc = Number((settledPayoutUsdc - existing.totalInvestedUsdc).toFixed(2));
        const closedAt = dto.closedAt ?? Date.now();

        const closedMarketPrice =
            dto.closeReason === "RESOLVED_WIN"
                ? 1.0
                : dto.closeReason === "RESOLVED_LOSS"
                  ? 0.0
                  : isCancelled
                    ? cancelPayoutPrice
                    : existing.totalShares > 0
                      ? Math.min(
                            1,
                            Math.max(
                                0,
                                Number((settledPayoutUsdc / existing.totalShares).toFixed(4))
                            )
                        )
                      : 0.0;

        const updatedDoc = await this.positionModel.findOneAndUpdate(
            {
                _id: existing._id,
                status: { $ne: "CLOSED" },
            },
            {
                $set: {
                    status: "CLOSED",
                    closeReason: dto.closeReason,
                    settledPayoutUsdc,
                    realizedPnlUsdc,
                    currentMarketPrice: closedMarketPrice,
                    currentMarketValueUsdc: settledPayoutUsdc,
                    unrealizedPnlUsdc: 0,
                    unrealizedPnlPercent: 0,
                    ...(dto.endDate && !existing.endDate ? { endDate: dto.endDate } : {}),
                    closedAt,
                    updatedAt: closedAt,
                },
            },
            { returnDocument: "after" }
        );

        if (!updatedDoc) {
            return null;
        }

        const mapped = this.mapToPosition(updatedDoc.toObject());
        const closedPayload = {
            conditionId: updatedDoc.conditionId,
            positionId: updatedDoc.positionId,
            closeReason: dto.closeReason,
            settledPayoutUsdc,
            realizedPnlUsdc,
            position: mapped,
        };
        const matchesActiveMode = matchesActiveExecutionMode(mapped.isDryRun, this.eventsGateway);
        if (matchesActiveMode) {
            this.eventsGateway.broadcast("position:closed", closedPayload);
        } else {
            this.eventsGateway.sendToBots?.("position:closed", closedPayload);
        }

        const targetOutcome: "WIN" | "LOSS" | "CANCELLED" = isCancelled
            ? "CANCELLED"
            : isWin || realizedPnlUsdc > 0
              ? "WIN"
              : "LOSS";

        if (matchesActiveMode) {
            await this.updateTargetClosedStats(
                updatedDoc.targetAddress,
                realizedPnlUsdc,
                targetOutcome
            );
        }

        const targetContext = await this.resolveTargetNotificationContext(updatedDoc.targetAddress);
        this.triggerClosedNotifications(mapped, targetContext);

        return mapped;
    }

    async findAll(isDryRunOverride?: boolean): Promise<OpenPosition[]> {
        const docs = await this.positionModel
            .find({
                status: { $ne: "CLOSED" },
                totalShares: { $gt: 0 },
                ...this.getDryRunFilter(isDryRunOverride),
            })
            .sort({ updatedAt: -1 })
            .lean()
            .exec();

        this.metadataService.applyCachedMetadata(docs);
        this.metadataService.scheduleBackgroundEnrichment(docs, this.positionModel);
        return docs.map((doc) => this.mapToPosition(doc));
    }

    async findClosed(): Promise<OpenPosition[]> {
        const docs = await this.positionModel
            .find({ status: "CLOSED", ...this.getDryRunFilter() })
            .sort({ closedAt: -1, updatedAt: -1 })
            .limit(100)
            .lean()
            .exec();

        this.metadataService.applyCachedMetadata(docs);
        this.metadataService.scheduleBackgroundEnrichment(docs, this.positionModel);
        return docs.map((doc) => this.mapToPosition(doc));
    }

    async getClosedSummary(since?: number): Promise<ClosedPositionsTotals> {
        const matchQuery: Record<string, unknown> = {
            status: "CLOSED",
            ...this.getDryRunFilter(),
        };
        if (since && since > 0) {
            const sinceMs = since < 100_000_000_000 ? since * 1000 : since;
            matchQuery.$expr = {
                $gte: [buildTimestampMsExpr("$closedAt", "$updatedAt"), sinceMs],
            };
        }

        const [statsDoc] = (await this.positionModel.aggregate([
            { $match: matchQuery },
            {
                $group: {
                    _id: null,
                    ...CLOSED_POSITION_STATS_ACCUMULATORS,
                },
            },
        ])) as RawClosedStatsDoc[];

        return formatClosedPositionsTotals(statsDoc);
    }

    async findUnredeemedWinningPositions(isDryRunOverride?: boolean): Promise<OpenPosition[]> {
        const docs = await this.positionModel
            .find({
                status: "CLOSED",
                ...this.getDryRunFilter(isDryRunOverride),
                closeReason: { $in: ["RESOLVED_WIN", "RESOLVED_CANCELLED"] },
                settledPayoutUsdc: { $gt: 0 },
                $or: [
                    { settleTxHash: { $exists: false } },
                    { settleTxHash: "" },
                    { settleTxHash: null },
                ],
            })
            .sort({ closedAt: -1, updatedAt: -1 })
            .lean()
            .exec();

        return docs.map((doc) => this.mapToPosition(doc));
    }

    async recordPositionRedeemed(
        conditionId: string,
        txHash: string,
        isDryRunOverride?: boolean
    ): Promise<OpenPosition> {
        const now = Date.now();
        const dryFilter = this.getDryRunFilter(isDryRunOverride);
        let updated: Record<string, unknown> | null = null;

        if (typeof this.positionModel.updateMany === "function") {
            const updateRes = await this.positionModel.updateMany(
                {
                    conditionId,
                    status: "CLOSED",
                    ...dryFilter,
                    closeReason: { $in: ["RESOLVED_WIN", "RESOLVED_CANCELLED"] },
                    settledPayoutUsdc: { $gt: 0 },
                    $or: [
                        { settleTxHash: { $exists: false } },
                        { settleTxHash: "" },
                        { settleTxHash: null },
                    ],
                },
                {
                    $set: {
                        settleTxHash: txHash,
                        updatedAt: now,
                    },
                }
            );

            if (
                (updateRes?.modifiedCount ?? 0) > 0 &&
                typeof this.positionModel.findOne === "function"
            ) {
                const doc = await this.positionModel
                    .findOne({ conditionId, status: "CLOSED", settleTxHash: txHash, ...dryFilter })
                    .sort({ closedAt: -1, updatedAt: -1 })
                    .lean()
                    .exec();
                updated = (doc as unknown as Record<string, unknown> | null) ?? null;
            }
        }

        if (!updated && typeof this.positionModel.findOneAndUpdate === "function") {
            const doc = await this.positionModel
                .findOneAndUpdate(
                    { conditionId, status: "CLOSED", ...dryFilter },
                    {
                        $set: {
                            settleTxHash: txHash,
                            updatedAt: now,
                        },
                    },
                    { returnDocument: "after" }
                )
                .lean()
                .exec();
            updated = (doc as unknown as Record<string, unknown> | null) ?? null;
        }

        if (!updated) {
            throw new NotFoundException(
                `Position non trouvée pour conditionId=${conditionId} lors de l'enregistrement du rachat`
            );
        }

        const mapped = this.mapToPosition(updated);
        if (matchesActiveExecutionMode(mapped.isDryRun, this.eventsGateway)) {
            this.eventsGateway.broadcast("position:redeemed", {
                conditionId,
                positionId: mapped.id,
                txHash,
                settledPayoutUsdc: mapped.settledPayoutUsdc,
                position: mapped,
            });
        }

        this.resolveOptionalDependencies();
        const webNotif = this.webNotificationsService;
        if (webNotif && typeof webNotif.notifyPositionRedeemed === "function") {
            const targetContext = await this.resolveTargetNotificationContext(mapped.targetAddress);
            try {
                void Promise.resolve(
                    webNotif.notifyPositionRedeemed(mapped, txHash, targetContext.target)
                ).catch((err: unknown) =>
                    console.warn(
                        "[PositionsService] Notification web redeem asynchrone ignorée:",
                        err
                    )
                );
            } catch (err: unknown) {
                console.warn("[PositionsService] Notification web redeem asynchrone ignorée:", err);
            }
        }

        return mapped;
    }

    async findClosedPaginated(query: ClosedPositionsQuery): Promise<{
        items: OpenPosition[];
        total: number;
        page: number;
        limit: number;
        totalPages: number;
        totals: ClosedPositionsTotals;
    }> {
        const { page, limit, skip } = normalizePagination(
            query.page ? Number(query.page) : undefined,
            query.limit ? Number(query.limit) : undefined,
            20,
            100
        );

        const matchQuery: Record<string, unknown> = {
            status: "CLOSED",
            ...this.getDryRunFilter(),
        };
        if (query.status === "WIN") {
            Object.assign(matchQuery, CLOSED_WIN_MATCH);
        } else if (query.status === "LOSS") {
            Object.assign(matchQuery, CLOSED_LOSS_MATCH);
        } else if (query.status === "CANCELLED") {
            Object.assign(matchQuery, CLOSED_CANCELLED_MATCH);
        }

        const since = query.since ? Number(query.since) : undefined;
        if (since && since > 0) {
            const sinceMs = since < 100_000_000_000 ? since * 1000 : since;
            matchQuery.$expr = {
                $gte: [buildTimestampMsExpr("$closedAt", "$updatedAt"), sinceMs],
            };
        }

        const [aggregationResult] = await this.positionModel.aggregate([
            { $match: matchQuery },
            {
                $facet: {
                    items: [
                        { $sort: { closedAt: -1, updatedAt: -1 } },
                        { $skip: skip },
                        { $limit: limit },
                    ],
                    stats: [
                        {
                            $group: {
                                _id: null,
                                ...CLOSED_POSITION_STATS_ACCUMULATORS,
                            },
                        },
                    ],
                },
            },
        ]);

        const rawItems = (aggregationResult?.items || []) as PositionDocument[];
        this.metadataService.applyCachedMetadata(rawItems);
        this.metadataService.scheduleBackgroundEnrichment(rawItems, this.positionModel);

        const totals = formatClosedPositionsTotals(
            aggregationResult?.stats?.[0] as RawClosedStatsDoc | undefined
        );

        return buildPaginatedResponse(
            rawItems.map((doc) => this.mapToPosition(doc)),
            totals.count,
            page,
            limit,
            { totals }
        );
    }

    async findById(id: string): Promise<OpenPosition> {
        const doc = await findByIdOrThrow(
            this.positionModel,
            id,
            `Position introuvable avec l'ID ${id}`
        );
        return this.mapToPosition(doc);
    }

    async findByMarket(conditionId: string, assetAddress: string): Promise<OpenPosition | null> {
        const doc = await this.positionModel
            .findOne({
                conditionId,
                assetAddress: assetAddress.toLowerCase(),
                ...this.getDryRunFilter(),
            })
            .lean()
            .exec();
        return doc ? this.mapToPosition(doc) : null;
    }

    async recordBuy(
        trade: ExecutedTrade,
        marketInfo?: {
            marketSlug?: string;
            eventSlug?: string;
            eventTitle?: string;
            groupItemTitle?: string;
            outcomeOptions?: string[];
            marketQuestion?: string;
            outcomeLabel?: string;
            endDate?: string;
        }
    ): Promise<OpenPosition> {
        const tradeMeta = trade as ExecutedTrade & {
            groupItemTitle?: string;
            eventTitle?: string;
            outcomeOptions?: string[];
        };
        const targetAssetAddress = (trade.assetAddress || trade.conditionId).toLowerCase();
        const tradeIsDryRun = isDryRunRecord(trade.isDryRun);
        const existing = await this.positionModel.findOne({
            conditionId: trade.conditionId,
            assetAddress: targetAssetAddress,
            status: { $ne: "CLOSED" },
            ...buildDryRunFilter(tradeIsDryRun),
        });

        let savedDoc: PositionDocument;

        if (!existing) {
            const positionId = `pos_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
            const providedEventSlug = marketInfo?.eventSlug || trade.eventSlug;
            const providedGroupItemTitle = marketInfo?.groupItemTitle || tradeMeta.groupItemTitle;
            const providedEventTitle = marketInfo?.eventTitle || tradeMeta.eventTitle;
            const providedOutcomeOptions = marketInfo?.outcomeOptions || tradeMeta.outcomeOptions;
            const needsMetadataLookup =
                !marketInfo?.endDate ||
                !providedEventSlug ||
                (!providedGroupItemTitle && !providedEventTitle);
            const resolvedMeta = needsMetadataLookup
                ? await this.resolveMarketMetadata(
                      trade.conditionId,
                      marketInfo?.marketSlug,
                      trade.assetAddress
                  )
                : {};
            const resolvedEndDate = marketInfo?.endDate || resolvedMeta.endDate;
            const resolvedEventSlug = providedEventSlug || resolvedMeta.eventSlug;
            const resolvedGroupItemTitle = providedGroupItemTitle || resolvedMeta.groupItemTitle;
            const resolvedEventTitle = providedEventTitle || resolvedMeta.eventTitle;
            const resolvedOutcomeOptions = providedOutcomeOptions || resolvedMeta.outcomeOptions;
            const resolvedOutcomeLabel =
                resolvedMeta.outcomeLabel ||
                marketInfo?.outcomeLabel ||
                trade.outcomeLabel ||
                "Yes";

            const newPos = new this.positionModel({
                positionId,
                conditionId: trade.conditionId,
                assetAddress: targetAssetAddress,
                marketSlug: marketInfo?.marketSlug || "market",
                eventSlug: resolvedEventSlug,
                ...(resolvedEventTitle ? { eventTitle: resolvedEventTitle } : {}),
                ...(resolvedGroupItemTitle ? { groupItemTitle: resolvedGroupItemTitle } : {}),
                ...(resolvedOutcomeOptions?.length
                    ? { outcomeOptions: resolvedOutcomeOptions }
                    : {}),
                marketQuestion:
                    marketInfo?.marketQuestion ||
                    resolvedMeta.marketQuestion ||
                    "Polymarket Question",
                outcomeLabel: resolvedOutcomeLabel,
                endDate: resolvedEndDate,
                status: "OPEN",
                totalShares: trade.shares,
                avgEntryPrice: trade.executedPrice,
                totalInvestedUsdc: trade.costUsdc,
                currentMarketPrice: trade.executedPrice,
                currentMarketValueUsdc: trade.costUsdc,
                unrealizedPnlUsdc: 0,
                unrealizedPnlPercent: 0,
                peakMarketPrice: trade.executedPrice,
                peakMarketPriceAt: trade.executedAt,
                targetAddress: trade.targetAddress.toLowerCase(),
                openedAt: trade.executedAt,
                updatedAt: trade.executedAt,
                isDryRun: tradeIsDryRun,
            });
            savedDoc = await newPos.save();
        } else {
            const newTotalShares = existing.totalShares + trade.shares;
            const newTotalInvested = existing.totalInvestedUsdc + trade.costUsdc;
            const newAvgPrice =
                newTotalShares > 0 ? newTotalInvested / newTotalShares : existing.avgEntryPrice;

            existing.totalShares = newTotalShares;
            existing.totalInvestedUsdc = newTotalInvested;
            existing.avgEntryPrice = newAvgPrice;
            existing.currentMarketPrice = trade.executedPrice;
            const prevPeak = Number(existing.peakMarketPrice ?? existing.avgEntryPrice ?? 0);
            if (trade.executedPrice >= prevPeak) {
                existing.peakMarketPrice = trade.executedPrice;
                existing.peakMarketPriceAt = trade.executedAt;
            }
            existing.currentMarketValueUsdc = newTotalShares * trade.executedPrice;
            existing.unrealizedPnlUsdc = existing.currentMarketValueUsdc - newTotalInvested;
            existing.unrealizedPnlPercent =
                newTotalInvested > 0 ? (existing.unrealizedPnlUsdc / newTotalInvested) * 100 : 0;
            existing.updatedAt = trade.executedAt;

            const isCorruptedExistingSlug = this.metadataService.isCorruptedEventSlug(
                existing.eventSlug,
                marketInfo?.marketSlug || existing.marketSlug
            );
            const missingOptionContext = !existing.eventTitle || !existing.groupItemTitle;
            if (
                !existing.endDate ||
                !existing.eventSlug ||
                isCorruptedExistingSlug ||
                missingOptionContext
            ) {
                const resolved = await this.resolveMarketMetadata(
                    trade.conditionId,
                    marketInfo?.marketSlug,
                    trade.assetAddress
                );
                if (!existing.endDate && (marketInfo?.endDate || resolved.endDate)) {
                    existing.endDate = marketInfo?.endDate || resolved.endDate;
                }
                if (
                    (!existing.eventSlug || isCorruptedExistingSlug) &&
                    (marketInfo?.eventSlug || trade.eventSlug || resolved.eventSlug)
                ) {
                    existing.eventSlug =
                        marketInfo?.eventSlug || trade.eventSlug || resolved.eventSlug;
                }
                if (
                    !existing.eventTitle &&
                    (marketInfo?.eventTitle || tradeMeta.eventTitle || resolved.eventTitle)
                ) {
                    existing.eventTitle =
                        marketInfo?.eventTitle || tradeMeta.eventTitle || resolved.eventTitle;
                }
                if (
                    !existing.groupItemTitle &&
                    (marketInfo?.groupItemTitle ||
                        tradeMeta.groupItemTitle ||
                        resolved.groupItemTitle)
                ) {
                    existing.groupItemTitle =
                        marketInfo?.groupItemTitle ||
                        tradeMeta.groupItemTitle ||
                        resolved.groupItemTitle;
                }
                if (
                    (!existing.outcomeOptions || existing.outcomeOptions.length === 0) &&
                    (marketInfo?.outcomeOptions ||
                        tradeMeta.outcomeOptions ||
                        resolved.outcomeOptions)
                ) {
                    existing.outcomeOptions =
                        marketInfo?.outcomeOptions ||
                        tradeMeta.outcomeOptions ||
                        resolved.outcomeOptions;
                }
                if (
                    resolved.outcomeLabel &&
                    resolved.outcomeLabel.toLowerCase() !== existing.outcomeLabel.toLowerCase()
                ) {
                    existing.outcomeLabel = resolved.outcomeLabel;
                }
                if (
                    !existing.eventTitle &&
                    (marketInfo?.eventTitle || tradeMeta.eventTitle || resolved.eventTitle)
                ) {
                    existing.eventTitle =
                        marketInfo?.eventTitle || tradeMeta.eventTitle || resolved.eventTitle;
                }
                if (
                    !existing.groupItemTitle &&
                    (marketInfo?.groupItemTitle ||
                        tradeMeta.groupItemTitle ||
                        resolved.groupItemTitle)
                ) {
                    existing.groupItemTitle =
                        marketInfo?.groupItemTitle ||
                        tradeMeta.groupItemTitle ||
                        resolved.groupItemTitle;
                }
                if (
                    (!existing.outcomeOptions || existing.outcomeOptions.length === 0) &&
                    (marketInfo?.outcomeOptions ||
                        tradeMeta.outcomeOptions ||
                        resolved.outcomeOptions)
                ) {
                    existing.outcomeOptions =
                        marketInfo?.outcomeOptions ||
                        tradeMeta.outcomeOptions ||
                        resolved.outcomeOptions;
                }
                if (
                    resolved.outcomeLabel &&
                    resolved.outcomeLabel.toLowerCase() !== existing.outcomeLabel.toLowerCase()
                ) {
                    existing.outcomeLabel = resolved.outcomeLabel;
                }
            }
            savedDoc = await existing.save();
        }

        const result = this.mapToPosition(savedDoc.toObject());
        if (matchesActiveExecutionMode(result.isDryRun, this.eventsGateway)) {
            this.eventsGateway.broadcast("position:updated", result);
        }
        return result;
    }

    async recordSell(trade: ExecutedTrade): Promise<OpenPosition | null> {
        const query: Record<string, unknown> = {
            conditionId: trade.conditionId,
            status: { $ne: "CLOSED" },
            ...buildDryRunFilter(isDryRunRecord(trade.isDryRun)),
        };
        if (trade.assetAddress) {
            query.assetAddress = trade.assetAddress.toLowerCase();
        }
        if (trade.targetAddress) {
            query.targetAddress = trade.targetAddress.toLowerCase();
        }
        const existing = await this.positionModel.findOne(query);

        if (!existing) return null;

        const remainingShares = Math.max(0, existing.totalShares - trade.shares);
        if (remainingShares === 0) {
            const proceeds = Math.round(trade.costUsdc * 100) / 100;
            const realizedPnlUsdc = proceeds - existing.totalInvestedUsdc;
            const effectiveCloseReason = trade.exitReason ?? "WHALE_SELL";
            const settleTxHash =
                effectiveCloseReason === "RESOLVED_WIN"
                    ? trade.transactionHash || "clob_exit"
                    : undefined;

            const updated = await this.positionModel.findOneAndUpdate(
                {
                    _id: existing._id,
                    status: { $ne: "CLOSED" },
                },
                {
                    $set: {
                        status: "CLOSED",
                        closeReason: effectiveCloseReason,
                        settledPayoutUsdc: proceeds,
                        realizedPnlUsdc: Number(realizedPnlUsdc.toFixed(2)),
                        ...(settleTxHash ? { settleTxHash } : {}),
                        currentMarketPrice: trade.executedPrice,
                        currentMarketValueUsdc: proceeds,
                        unrealizedPnlUsdc: 0,
                        unrealizedPnlPercent: 0,
                        closedAt: trade.executedAt,
                        updatedAt: trade.executedAt,
                    },
                },
                { returnDocument: "after" }
            );

            if (!updated) return null;

            const mapped = this.mapToPosition(updated.toObject());
            const closedPayload = {
                conditionId: trade.conditionId,
                positionId: updated.positionId,
                closeReason: effectiveCloseReason,
                settledPayoutUsdc: proceeds,
                realizedPnlUsdc: updated.realizedPnlUsdc,
                position: mapped,
            };
            const matchesActiveMode = matchesActiveExecutionMode(
                mapped.isDryRun,
                this.eventsGateway
            );
            if (matchesActiveMode) {
                this.eventsGateway.broadcast("position:closed", closedPayload);
                await this.updateTargetClosedStats(
                    updated.targetAddress,
                    updated.realizedPnlUsdc ?? 0,
                    (updated.realizedPnlUsdc ?? 0) > 0 ? "WIN" : "LOSS"
                );
            } else {
                this.eventsGateway.sendToBots?.("position:closed", closedPayload);
            }

            const targetContext = await this.resolveTargetNotificationContext(
                updated.targetAddress
            );
            this.triggerClosedNotifications(mapped, targetContext);
            return null;
        }

        const ratioRemaining = remainingShares / existing.totalShares;
        existing.totalShares = remainingShares;
        existing.totalInvestedUsdc = existing.totalInvestedUsdc * ratioRemaining;
        existing.currentMarketPrice = trade.executedPrice;
        existing.currentMarketValueUsdc = remainingShares * trade.executedPrice;
        existing.unrealizedPnlUsdc = existing.currentMarketValueUsdc - existing.totalInvestedUsdc;
        existing.unrealizedPnlPercent =
            existing.totalInvestedUsdc > 0
                ? (existing.unrealizedPnlUsdc / existing.totalInvestedUsdc) * 100
                : 0;
        existing.updatedAt = trade.executedAt;

        const saved = await existing.save();
        const result = this.mapToPosition(saved.toObject());
        if (matchesActiveExecutionMode(result.isDryRun, this.eventsGateway)) {
            this.eventsGateway.broadcast("position:updated", result);
        }
        return result;
    }

    async updateMarkPrices(
        items: ReadonlyArray<{
            conditionId: string;
            assetAddress: string;
            isDryRun: boolean;
            currentMarketPrice: number;
            peakMarketPrice: number;
            peakMarketPriceAt: number;
        }>
    ): Promise<{ updatedCount: number }> {
        let updatedCount = 0;
        const now = Date.now();

        for (const item of items) {
            const normalizedAsset = item.assetAddress.toLowerCase();
            const existing = await this.positionModel.findOne({
                conditionId: item.conditionId,
                assetAddress: normalizedAsset,
                status: { $ne: "CLOSED" },
                ...buildDryRunFilter(item.isDryRun),
            });
            if (!existing) continue;

            const prevPeak = Number(
                existing.peakMarketPrice ?? existing.avgEntryPrice ?? item.currentMarketPrice
            );
            const nextPeak = Math.max(prevPeak, item.peakMarketPrice, item.currentMarketPrice);
            const nextPeakAt =
                nextPeak > prevPeak
                    ? item.peakMarketPriceAt
                    : (existing.peakMarketPriceAt ?? item.peakMarketPriceAt);

            const totalShares = Number(existing.totalShares || 0);
            const totalInvested = Number(existing.totalInvestedUsdc || 0);
            const currentValue = totalShares * item.currentMarketPrice;
            const unrealizedPnl = currentValue - totalInvested;
            const unrealizedPct = totalInvested > 0 ? (unrealizedPnl / totalInvested) * 100 : 0;

            const updated = await this.positionModel.findOneAndUpdate(
                { _id: existing._id, status: { $ne: "CLOSED" } },
                {
                    $set: {
                        currentMarketPrice: item.currentMarketPrice,
                        currentMarketValueUsdc: currentValue,
                        unrealizedPnlUsdc: unrealizedPnl,
                        unrealizedPnlPercent: unrealizedPct,
                        peakMarketPrice: nextPeak,
                        peakMarketPriceAt: nextPeakAt,
                        updatedAt: now,
                    },
                },
                { returnDocument: "after" }
            );
            if (updated) {
                updatedCount++;
                const mapped = this.mapToPosition(
                    typeof (updated as unknown as { toObject?: () => unknown }).toObject ===
                        "function"
                        ? (updated as unknown as { toObject: () => unknown }).toObject()
                        : updated
                );
                if (matchesActiveExecutionMode(mapped.isDryRun, this.eventsGateway)) {
                    this.eventsGateway.broadcast("position:updated", mapped);
                }
            }
        }

        return { updatedCount };
    }

    async clearPositions(onlyDryRun = true): Promise<void> {
        const filter = onlyDryRun ? { isDryRun: { $ne: false } } : {};
        await this.positionModel.deleteMany(filter);
        this.eventsGateway.broadcast("positions:cleared", {});
    }

    private mapToPosition(rawDoc: unknown): OpenPosition {
        const doc = rawDoc as Record<string, unknown>;
        const statusVal = doc.status === "CLOSED" ? "CLOSED" : "OPEN";
        const closeReasonVal = doc.closeReason ? String(doc.closeReason) : undefined;

        return {
            id: String(doc.positionId ?? doc._id),
            conditionId: String(doc.conditionId),
            assetAddress: String(doc.assetAddress),
            marketSlug: String(doc.marketSlug),
            eventSlug: doc.eventSlug ? String(doc.eventSlug) : undefined,
            marketQuestion: String(doc.marketQuestion),
            outcomeLabel: String(doc.outcomeLabel),
            ...(doc.groupItemTitle ? { groupItemTitle: String(doc.groupItemTitle) } : {}),
            ...(doc.eventTitle ? { eventTitle: String(doc.eventTitle) } : {}),
            ...(Array.isArray(doc.outcomeOptions) && doc.outcomeOptions.length > 0
                ? { outcomeOptions: doc.outcomeOptions.map(String) }
                : {}),
            endDate: doc.endDate ? String(doc.endDate) : undefined,
            status: statusVal,
            closeReason: closeReasonVal as OpenPosition["closeReason"],
            settledPayoutUsdc:
                doc.settledPayoutUsdc !== undefined && doc.settledPayoutUsdc !== null
                    ? Number(doc.settledPayoutUsdc)
                    : undefined,
            realizedPnlUsdc:
                doc.realizedPnlUsdc !== undefined && doc.realizedPnlUsdc !== null
                    ? Number(doc.realizedPnlUsdc)
                    : undefined,
            settleTxHash: doc.settleTxHash ? String(doc.settleTxHash) : undefined,
            closedAt: doc.closedAt ? Number(doc.closedAt) : undefined,
            totalShares: Number(doc.totalShares),
            avgEntryPrice: Number(doc.avgEntryPrice),
            totalInvestedUsdc: Number(doc.totalInvestedUsdc),
            currentMarketPrice: Number(doc.currentMarketPrice),
            currentMarketValueUsdc: Number(doc.currentMarketValueUsdc),
            unrealizedPnlUsdc: Number(doc.unrealizedPnlUsdc),
            unrealizedPnlPercent: Number(doc.unrealizedPnlPercent),
            ...(doc.peakMarketPrice !== undefined && doc.peakMarketPrice !== null
                ? { peakMarketPrice: Number(doc.peakMarketPrice) }
                : {}),
            ...(doc.peakMarketPriceAt !== undefined && doc.peakMarketPriceAt !== null
                ? { peakMarketPriceAt: Number(doc.peakMarketPriceAt) }
                : {}),
            targetAddress: String(doc.targetAddress),
            openedAt: Number(doc.openedAt),
            updatedAt: Number(doc.updatedAt),
            ...(doc.isDryRun !== undefined && doc.isDryRun !== null
                ? { isDryRun: Boolean(doc.isDryRun) }
                : {}),
        };
    }
}
