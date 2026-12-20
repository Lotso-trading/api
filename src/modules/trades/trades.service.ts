import type { ExecutedTrade, TradesQuery } from "@lotso-trading/shared";
import { Inject, Injectable, type OnModuleInit, Optional } from "@nestjs/common";
import { ModuleRef } from "@nestjs/core";
import { InjectModel } from "@nestjs/mongoose";
import type { Model } from "mongoose";
import { PolymarketMetadataService } from "../../common/services/polymarket-metadata.service.ts";
import { WEB_NOTIFICATIONS_SERVICE_TOKEN } from "../../common/tokens/service.tokens.ts";
import {
    buildDryRunFilter,
    isDryRunRecord,
    matchesActiveExecutionMode,
    resolveEffectiveDryRun,
} from "../../common/utils/execution-mode.util.ts";
import {
    buildPaginatedResponse,
    escapeRegex,
    normalizePagination,
} from "../../common/utils/pagination.util.ts";
import { type ConfigDocument, ConfigModel } from "../../database/schemas/config.schema.ts";
import { type TargetDocument, TargetModel } from "../../database/schemas/target.schema.ts";
import { type TradeDocument, TradeModel } from "../../database/schemas/trade.schema.ts";
import {
    type WhaleTradeDocument,
    WhaleTradeModel,
} from "../../database/schemas/whale-trade.schema.ts";
import { EventsGateway } from "../gateway/events.gateway.ts";
import { PositionsService } from "../positions/positions.service.ts";
import type { WebNotificationsService } from "../web-notifications/web-notifications.service.ts";

const ALLOWED_SORT_FIELDS: Record<TradesQuery["sortBy"], string> = {
    executedAt: "executedAt",
    costUsdc: "costUsdc",
    shares: "shares",
    executedPrice: "executedPrice",
    slippagePercent: "slippagePercent",
};

@Injectable()
export class TradesService implements OnModuleInit {
    private moduleRefResolved = false;

    constructor(
        @InjectModel(TradeModel.name)
        private readonly tradeModel: Model<TradeDocument>,
        @InjectModel(TargetModel.name)
        private readonly targetModel: Model<TargetDocument>,
        private readonly positionsService: PositionsService,
        private readonly eventsGateway: EventsGateway,
        @Optional()
        @InjectModel(ConfigModel.name)
        private readonly configModel?: Model<ConfigDocument>,
        @Optional()
        @InjectModel(WhaleTradeModel.name)
        private readonly whaleTradeModel?: Model<WhaleTradeDocument>,
        @Optional()
        private readonly metadataService?: PolymarketMetadataService,
        @Optional()
        @Inject(WEB_NOTIFICATIONS_SERVICE_TOKEN)
        private webNotificationsService?: Pick<WebNotificationsService, "notifyTradeEvent">,
        @Optional()
        @Inject(ModuleRef)
        private readonly moduleRef?: ModuleRef
    ) {}

    onModuleInit(): void {
        this.resolveWebNotificationsService();
    }

    private resolveWebNotificationsService():
        | Pick<WebNotificationsService, "notifyTradeEvent">
        | undefined {
        if (!this.webNotificationsService && !this.moduleRefResolved && this.moduleRef) {
            this.moduleRefResolved = true;
            try {
                this.webNotificationsService = this.moduleRef.get<
                    Pick<WebNotificationsService, "notifyTradeEvent">
                >(WEB_NOTIFICATIONS_SERVICE_TOKEN, { strict: false });
            } catch {
                // WebNotificationsModule non monté dans ce contexte
            }
        }
        return this.webNotificationsService;
    }

    async findAll(query: TradesQuery): Promise<{
        items: ExecutedTrade[];
        total: number;
        page: number;
        limit: number;
        totalPages: number;
    }> {
        const filter: Record<string, unknown> = {};
        if (query.status) filter.status = query.status;
        if (query.targetAddress) filter.targetAddress = query.targetAddress.toLowerCase();
        if (query.side) filter.side = query.side;

        if (query.isDryRun === "DRY_RUN") {
            filter.isDryRun = true;
        } else if (query.isDryRun === "LIVE") {
            filter.isDryRun = false;
        }

        if (query.search && query.search.trim().length > 0) {
            const regex = new RegExp(escapeRegex(query.search.trim()), "i");
            filter.$or = [
                { marketQuestion: regex },
                { eventTitle: regex },
                { groupItemTitle: regex },
                { marketSlug: regex },
                { outcomeLabel: regex },
                { rejectionReason: regex },
            ];
        }

        const { page, limit, skip } = normalizePagination(query.page, query.limit, 20, 100);
        const sortField = ALLOWED_SORT_FIELDS[query.sortBy] ?? "executedAt";
        const sortDirection = query.sortOrder === "asc" ? 1 : -1;
        const sortSpec: Record<string, 1 | -1> =
            sortField === "executedAt"
                ? { executedAt: sortDirection }
                : { [sortField]: sortDirection, executedAt: -1 };

        const [docs, total] = await Promise.all([
            this.tradeModel.find(filter).sort(sortSpec).skip(skip).limit(limit).lean().exec(),
            this.tradeModel.countDocuments(filter).exec(),
        ]);

        if (this.metadataService) {
            this.metadataService.applyCachedMetadata(docs);
            this.metadataService.scheduleBackgroundEnrichment(docs, this.tradeModel);
        }

        return buildPaginatedResponse(
            docs.map((doc) => this.mapToExecutedTrade(doc)),
            total,
            page,
            limit
        );
    }

    async hasExecutedTrade(
        detectedTradeId?: string,
        transactionHash?: string,
        isDryRun?: boolean,
        targetAddress?: string,
        assetAddress?: string
    ): Promise<{ exists: boolean }> {
        const normalizedTarget = targetAddress?.trim().toLowerCase();
        const normalizedAsset = assetAddress?.trim().toLowerCase();
        const orClauses: Record<string, unknown>[] = [];
        if (detectedTradeId && detectedTradeId.trim().length > 0) {
            orClauses.push({ detectedTradeId: detectedTradeId.trim() });
        }
        if (transactionHash && transactionHash.trim().length > 0) {
            orClauses.push({
                transactionHash: transactionHash.trim(),
                ...(normalizedAsset ? { assetAddress: normalizedAsset } : {}),
            });
        }
        if (orClauses.length === 0) {
            return { exists: false };
        }

        const effectiveDryRun =
            typeof isDryRun === "boolean" ? isDryRun : resolveEffectiveDryRun(this.eventsGateway);
        const filter: Record<string, unknown> = {
            $or: orClauses,
            status: { $in: ["FILLED", "EXECUTING", "VALIDATED"] },
            ...(normalizedTarget ? { targetAddress: normalizedTarget } : {}),
            ...buildDryRunFilter(effectiveDryRun),
        };

        const count =
            typeof this.tradeModel.countDocuments === "function"
                ? await this.tradeModel.countDocuments(filter).exec()
                : (await this.tradeModel.findOne(filter).lean().exec())
                  ? 1
                  : 0;

        return { exists: count > 0 };
    }

    async recordTrade(trade: ExecutedTrade): Promise<ExecutedTrade> {
        const tradeIsDryRun = isDryRunRecord(trade.isDryRun);
        const normalizedTarget = trade.targetAddress.toLowerCase();
        const normalizedAsset = trade.assetAddress?.toLowerCase();
        // Vérification anti-doublon isolée par mode d'exécution, baleine et issue
        const existing = await this.tradeModel
            .findOne({
                ...buildDryRunFilter(tradeIsDryRun),
                $or: [
                    { tradeId: trade.id },
                    {
                        detectedTradeId: trade.detectedTradeId,
                        targetAddress: normalizedTarget,
                    },
                    ...(trade.transactionHash
                        ? [
                              {
                                  transactionHash: trade.transactionHash,
                                  targetAddress: normalizedTarget,
                                  ...(normalizedAsset ? { assetAddress: normalizedAsset } : {}),
                                  side: trade.side,
                              },
                          ]
                        : []),
                ],
            })
            .lean()
            .exec();

        if (existing) {
            return this.mapToExecutedTrade(existing);
        }

        const tradeOpts = trade as ExecutedTrade & {
            groupItemTitle?: string;
            eventTitle?: string;
            outcomeOptions?: string[];
        };
        let resolvedEventSlug = trade.eventSlug;
        let resolvedMarketQuestion = trade.marketQuestion;
        let resolvedOutcomeLabel = trade.outcomeLabel;
        let resolvedGroupItemTitle = tradeOpts.groupItemTitle;
        let resolvedEventTitle = tradeOpts.eventTitle;
        let resolvedOutcomeOptions = tradeOpts.outcomeOptions;
        let resolvedEndDate = trade.endDate;

        if (
            this.metadataService &&
            trade.conditionId &&
            trade.conditionId !== "0x" &&
            (!resolvedGroupItemTitle || !resolvedEventTitle || !resolvedOutcomeLabel)
        ) {
            const meta = await this.metadataService.resolveMarketMetadata(
                trade.conditionId,
                trade.marketSlug,
                trade.assetAddress
            );
            resolvedEventSlug = resolvedEventSlug || meta.eventSlug;
            resolvedMarketQuestion = resolvedMarketQuestion || meta.marketQuestion;
            resolvedGroupItemTitle = resolvedGroupItemTitle || meta.groupItemTitle;
            resolvedEventTitle = resolvedEventTitle || meta.eventTitle;
            resolvedOutcomeOptions = resolvedOutcomeOptions || meta.outcomeOptions;
            resolvedOutcomeLabel = meta.outcomeLabel || resolvedOutcomeLabel;
            resolvedEndDate = resolvedEndDate || meta.endDate;
        }

        const created = new this.tradeModel({
            tradeId: trade.id,
            detectedTradeId: trade.detectedTradeId,
            targetAddress: trade.targetAddress.toLowerCase(),
            conditionId: trade.conditionId,
            assetAddress: trade.assetAddress?.toLowerCase(),
            marketSlug: trade.marketSlug,
            eventSlug: resolvedEventSlug,
            ...(resolvedEventTitle ? { eventTitle: resolvedEventTitle } : {}),
            ...(resolvedGroupItemTitle ? { groupItemTitle: resolvedGroupItemTitle } : {}),
            ...(resolvedOutcomeOptions?.length ? { outcomeOptions: resolvedOutcomeOptions } : {}),
            marketQuestion: resolvedMarketQuestion,
            outcomeLabel: resolvedOutcomeLabel,
            ...(resolvedEndDate ? { endDate: resolvedEndDate } : {}),
            side: trade.side,
            targetPrice: trade.targetPrice,
            executedPrice: trade.executedPrice,
            slippagePercent: trade.slippagePercent,
            shares: trade.shares,
            costUsdc: trade.costUsdc,
            orderId: trade.orderId,
            transactionHash: trade.transactionHash,
            status: trade.status,
            rejectionReason: trade.rejectionReason,
            rejectionCategory: trade.rejectionCategory,
            whaleShares: trade.whaleShares,
            whaleSizeUsdc: trade.whaleSizeUsdc,
            intendedOrderUsdc: trade.intendedOrderUsdc,
            intendedShares: trade.intendedShares,
            ...(trade.exitReason ? { exitReason: trade.exitReason } : {}),
            ...(trade.orderExecutionType ? { orderExecutionType: trade.orderExecutionType } : {}),
            isDryRun: tradeIsDryRun,
            executedAt: trade.executedAt,
        });

        const saved = await created.save();
        const result = this.mapToExecutedTrade(saved.toObject());
        const matchesActiveMode = matchesActiveExecutionMode(result.isDryRun, this.eventsGateway);

        // Si le trade a été rempli (FILLED), mettre à jour la position et les stats de la cible
        if (trade.status === "FILLED") {
            if (trade.side === "BUY") {
                await this.positionsService.recordBuy(trade, {
                    marketSlug: trade.marketSlug,
                    eventSlug: resolvedEventSlug,
                    eventTitle: resolvedEventTitle,
                    groupItemTitle: resolvedGroupItemTitle,
                    outcomeOptions: resolvedOutcomeOptions,
                    marketQuestion: resolvedMarketQuestion,
                    outcomeLabel: resolvedOutcomeLabel,
                    endDate: resolvedEndDate,
                });
            } else if (trade.side === "SELL") {
                await this.positionsService.recordSell(trade);
            }

            if (matchesActiveMode) {
                await this.targetModel.findOneAndUpdate(
                    { address: trade.targetAddress.toLowerCase() },
                    {
                        $inc: {
                            "stats.totalCopiedTrades": 1,
                            "stats.totalCopiedVolumeUsdc": trade.costUsdc,
                        },
                    }
                );
            }
        }

        if (matchesActiveMode) {
            this.eventsGateway.broadcast("trade:created", result);
        }

        const webNotif = this.resolveWebNotificationsService();
        if (webNotif && typeof webNotif.notifyTradeEvent === "function") {
            try {
                void Promise.resolve(webNotif.notifyTradeEvent(result)).catch((err: unknown) => {
                    console.warn("[TradesService] Notification web asynchrone ignorée:", err);
                });
            } catch (err: unknown) {
                console.warn("[TradesService] Notification web asynchrone ignorée:", err);
            }
        }

        return result;
    }

    async resetSimulation(): Promise<{ success: boolean; deletedTradesCount: number }> {
        const simulationFilter = buildDryRunFilter(true);
        const deleteRes = await this.tradeModel.deleteMany(simulationFilter).exec();
        if (this.whaleTradeModel && typeof this.whaleTradeModel.deleteMany === "function") {
            await this.whaleTradeModel.deleteMany(simulationFilter).exec();
        }
        await this.positionsService.clearPositions(true);
        await this.targetModel
            .updateMany(
                {},
                {
                    $set: {
                        "stats.totalCopiedTrades": 0,
                        "stats.totalCopiedVolumeUsdc": 0,
                        "stats.realizedPnlUsdc": 0,
                        "stats.winRatePercent": 0,
                        "stats.wonTrades": 0,
                        "stats.lostTrades": 0,
                    },
                }
            )
            .exec();

        if (this.configModel && typeof this.configModel.updateOne === "function") {
            await this.configModel
                .updateOne({ key: "singleton" }, { $set: { peakRealizedPnlUsdc: 0 } })
                .exec();
        }

        this.eventsGateway.broadcast("simulation:reset", { timestamp: Date.now() });
        return {
            success: true,
            deletedTradesCount: deleteRes.deletedCount || 0,
        };
    }

    private mapToExecutedTrade(rawDoc: unknown): ExecutedTrade {
        const doc = rawDoc as Record<string, unknown>;
        return {
            id: String(doc.tradeId ?? doc._id),
            detectedTradeId: String(doc.detectedTradeId),
            targetAddress: String(doc.targetAddress),
            conditionId: String(doc.conditionId),
            assetAddress: doc.assetAddress ? String(doc.assetAddress) : undefined,
            marketSlug: doc.marketSlug ? String(doc.marketSlug) : undefined,
            eventSlug: doc.eventSlug ? String(doc.eventSlug) : undefined,
            marketQuestion: doc.marketQuestion ? String(doc.marketQuestion) : undefined,
            outcomeLabel: doc.outcomeLabel ? String(doc.outcomeLabel) : undefined,
            ...(doc.groupItemTitle ? { groupItemTitle: String(doc.groupItemTitle) } : {}),
            ...(doc.eventTitle ? { eventTitle: String(doc.eventTitle) } : {}),
            ...(Array.isArray(doc.outcomeOptions) && doc.outcomeOptions.length > 0
                ? { outcomeOptions: doc.outcomeOptions.map(String) }
                : {}),
            side: doc.side as ExecutedTrade["side"],
            targetPrice: Number(doc.targetPrice),
            executedPrice: Number(doc.executedPrice),
            slippagePercent: Number(doc.slippagePercent),
            shares: Number(doc.shares),
            costUsdc: Number(doc.costUsdc),
            orderId: doc.orderId ? String(doc.orderId) : undefined,
            transactionHash: doc.transactionHash ? String(doc.transactionHash) : undefined,
            status: doc.status as ExecutedTrade["status"],
            rejectionReason: doc.rejectionReason ? String(doc.rejectionReason) : undefined,
            rejectionCategory: doc.rejectionCategory
                ? (doc.rejectionCategory as ExecutedTrade["rejectionCategory"])
                : undefined,
            whaleShares: doc.whaleShares !== undefined ? Number(doc.whaleShares) : undefined,
            whaleSizeUsdc: doc.whaleSizeUsdc !== undefined ? Number(doc.whaleSizeUsdc) : undefined,
            intendedOrderUsdc:
                doc.intendedOrderUsdc !== undefined ? Number(doc.intendedOrderUsdc) : undefined,
            intendedShares:
                doc.intendedShares !== undefined ? Number(doc.intendedShares) : undefined,
            ...(doc.exitReason
                ? { exitReason: String(doc.exitReason) as ExecutedTrade["exitReason"] }
                : {}),
            ...(doc.orderExecutionType
                ? {
                      orderExecutionType: String(
                          doc.orderExecutionType
                      ) as ExecutedTrade["orderExecutionType"],
                  }
                : {}),
            isDryRun: doc.isDryRun !== false,
            executedAt: Number(doc.executedAt),
        };
    }
}
