import {
    DEFAULT_RISK_CONFIG,
    type PerformanceDashboardQueryParsed,
    type PerformanceDashboardResponse,
    type PeriodGranularity,
    type PeriodSummaryItem,
    type PeriodSummaryQueryParsed,
    type PeriodSummaryResponse,
    type RiskConfig,
} from "@lotso-trading/shared";
import { Injectable, Optional } from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import type { Model } from "mongoose";
import {
    PolymarketMetadataService,
    type PositionMetadataFields,
} from "../../common/services/polymarket-metadata.service.ts";
import {
    buildDryRunFilter,
    resolveEffectiveDryRun,
} from "../../common/utils/execution-mode.util.ts";
import { buildPaginatedResponse, normalizePagination } from "../../common/utils/pagination.util.ts";
import {
    buildPerformanceDashboard,
    downsamplePerformancePoints,
} from "../../common/utils/performance-downsampler.util.ts";
import {
    buildPerformanceTimeline,
    type PerformanceEventKind,
    type PerformancePoint,
    type TimelinePositionDoc,
    type TimelineTargetDoc,
    type TimelineTradeDoc,
    type TimelineWhaleTradeDoc,
} from "../../common/utils/performance-history.util.ts";
import {
    buildTimestampMsExpr,
    CLOSED_POSITION_STATS_ACCUMULATORS,
    formatClosedPositionsTotals,
    type RawClosedStatsDoc,
} from "../../common/utils/position-stats.util.ts";
import { type ConfigDocument, ConfigModel } from "../../database/schemas/config.schema.ts";
import { type PositionDocument, PositionModel } from "../../database/schemas/position.schema.ts";
import { type TargetDocument, TargetModel } from "../../database/schemas/target.schema.ts";
import { type TradeDocument, TradeModel } from "../../database/schemas/trade.schema.ts";
import {
    type WhaleTradeDocument,
    WhaleTradeModel,
} from "../../database/schemas/whale-trade.schema.ts";
import { EventsGateway } from "../gateway/events.gateway.ts";

export type { PerformanceEventKind, PerformancePoint };

export interface GlobalMetrics {
    totalTradedVolumeUsdc: number;
    totalCopiedTrades: number;
    totalRejectedTrades: number;
    activePositionsCount: number;
    closedPositionsCount: number;
    initialCapitalUsdc: number;
    totalInvestedUsdc: number;
    currentPositionsValueUsdc: number;
    unrealizedPnlUsdc: number;
    realizedPnlUsdc: number;
    dailyRealizedPnlUsdc: number;
    peakRealizedPnlUsdc: number;
    totalSettledPayoutUsdc: number;
    availableCashUsdc: number;
    totalPortfolioValueUsdc: number;
    activeTargetsCount: number;
}

const GRANULARITY_DATE_FORMAT: Record<PeriodGranularity, string> = {
    day: "%Y-%m-%d",
    week: "%G-W%V",
    month: "%Y-%m",
    year: "%Y",
};

function resolveSafeTimeZone(rawTz?: string): string {
    const candidate = rawTz?.trim() || "UTC";
    try {
        new Intl.DateTimeFormat("fr-FR", { timeZone: candidate });
        return candidate;
    } catch {
        return "UTC";
    }
}

function getIsoWeekDateRange(isoYear: number, isoWeek: number): { start: Date; end: Date } {
    const jan4 = new Date(Date.UTC(isoYear, 0, 4));
    const jan4Day = jan4.getUTCDay() || 7;
    const week1Monday = new Date(jan4.getTime() - (jan4Day - 1) * 86_400_000);
    const start = new Date(week1Monday.getTime() + (isoWeek - 1) * 7 * 86_400_000);
    const end = new Date(start.getTime() + 6 * 86_400_000 + 86_399_999);
    return { start, end };
}

function formatPeriodBucket(
    periodKey: string,
    granularity: PeriodGranularity
): { periodLabel: string; startTimestamp: number; endTimestamp: number } {
    if (granularity === "day") {
        const [y, m, d] = periodKey.split("-").map(Number);
        const start = new Date(Date.UTC(y || 1970, (m || 1) - 1, d || 1, 0, 0, 0, 0));
        const end = new Date(Date.UTC(y || 1970, (m || 1) - 1, d || 1, 23, 59, 59, 999));
        const label = start.toLocaleDateString("fr-FR", {
            day: "numeric",
            month: "short",
            year: "numeric",
            timeZone: "UTC",
        });
        return { periodLabel: label, startTimestamp: start.getTime(), endTimestamp: end.getTime() };
    }

    if (granularity === "week") {
        const match = /^(\d{4})-W(\d{2})$/.exec(periodKey);
        if (match) {
            const year = Number(match[1]);
            const week = Number(match[2]);
            const { start, end } = getIsoWeekDateRange(year, week);
            const startStr = start.toLocaleDateString("fr-FR", {
                day: "numeric",
                month: "short",
                timeZone: "UTC",
            });
            const endStr = end.toLocaleDateString("fr-FR", {
                day: "numeric",
                month: "short",
                timeZone: "UTC",
            });
            return {
                periodLabel: `S${String(week).padStart(2, "0")} ${year} (${startStr} – ${endStr})`,
                startTimestamp: start.getTime(),
                endTimestamp: end.getTime(),
            };
        }
    }

    if (granularity === "month") {
        const [y, m] = periodKey.split("-").map(Number);
        const start = new Date(Date.UTC(y || 1970, (m || 1) - 1, 1, 0, 0, 0, 0));
        const end = new Date(Date.UTC(y || 1970, m || 1, 0, 23, 59, 59, 999));
        const rawLabel = start.toLocaleDateString("fr-FR", {
            month: "long",
            year: "numeric",
            timeZone: "UTC",
        });
        const label = rawLabel.charAt(0).toUpperCase() + rawLabel.slice(1);
        return { periodLabel: label, startTimestamp: start.getTime(), endTimestamp: end.getTime() };
    }

    const year = Number(periodKey) || 1970;
    const start = new Date(Date.UTC(year, 0, 1, 0, 0, 0, 0));
    const end = new Date(Date.UTC(year, 11, 31, 23, 59, 59, 999));
    return {
        periodLabel: String(year),
        startTimestamp: start.getTime(),
        endTimestamp: end.getTime(),
    };
}

interface PeriodPositionAggRow extends RawClosedStatsDoc {
    _id: string;
}

interface PeriodTradeAggRow {
    _id: string;
    tradesCount: number;
}

const CACHE_INVALIDATING_EVENTS = new Set([
    "trade:created",
    "whale-trade:created",
    "position:closed",
    "positions:cleared",
    "simulation:reset",
    "config:updated",
]);

interface CachedPerformanceBase {
    readonly isDryRun: boolean;
    readonly rawPoints: PerformancePoint[];
    readonly targets: TimelineTargetDoc[];
    readonly initialCapital: number;
    readonly expiresAt: number;
}

function withOptionalSelect<T>(query: T, projection: Record<string, 0 | 1>): T {
    const candidate = query as { select?: (p: Record<string, 0 | 1>) => T };
    if (typeof candidate?.select === "function") {
        return candidate.select(projection);
    }
    return query;
}

@Injectable()
export class MetricsService {
    private cachedPerformanceBase: CachedPerformanceBase | null = null;
    private inFlightPerformanceBase: Promise<CachedPerformanceBase> | null = null;
    private readonly performanceCacheTtlMs = 30_000;

    constructor(
        @InjectModel(TradeModel.name)
        private readonly tradeModel: Model<TradeDocument>,
        @InjectModel(PositionModel.name)
        private readonly positionModel: Model<PositionDocument>,
        @InjectModel(TargetModel.name)
        private readonly targetModel: Model<TargetDocument>,
        @InjectModel(ConfigModel.name)
        private readonly configModel: Model<ConfigDocument>,
        private readonly eventsGateway: EventsGateway,
        @Optional()
        @InjectModel(WhaleTradeModel.name)
        private readonly whaleTradeModel?: Model<WhaleTradeDocument>,
        @Optional()
        private readonly metadataService?: PolymarketMetadataService
    ) {
        if (typeof this.eventsGateway?.onBroadcast === "function") {
            this.eventsGateway.onBroadcast((evt: string) => {
                if (CACHE_INVALIDATING_EVENTS.has(evt)) {
                    this.invalidatePerformanceCache();
                }
            });
        }
    }

    invalidatePerformanceCache(): void {
        this.cachedPerformanceBase = null;
    }

    async broadcastMetrics(): Promise<GlobalMetrics> {
        const metrics = await this.getMetrics();
        this.eventsGateway.broadcast("metrics:updated", metrics);
        return metrics;
    }

    async getMetrics(): Promise<GlobalMetrics> {
        const now = new Date();
        const startOfUtcDayMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
        const isDryRun = resolveEffectiveDryRun(this.eventsGateway);
        const dryFilter = buildDryRunFilter(isDryRun);

        const [tradeAgg, positionAgg, closedAgg, activeTargetsCount, rejectedCount, configDoc] =
            await Promise.all([
                this.tradeModel.aggregate([
                    { $match: { status: "FILLED", ...dryFilter } },
                    {
                        $group: {
                            _id: null,
                            totalVolume: { $sum: "$costUsdc" },
                            totalTrades: { $sum: 1 },
                        },
                    },
                ]),
                this.positionModel.aggregate([
                    {
                        $match: {
                            status: { $ne: "CLOSED" },
                            totalShares: { $gt: 0 },
                            ...dryFilter,
                        },
                    },
                    {
                        $group: {
                            _id: null,
                            totalInvested: { $sum: "$totalInvestedUsdc" },
                            totalCurrentValue: { $sum: "$currentMarketValueUsdc" },
                            totalUnrealizedPnl: { $sum: "$unrealizedPnlUsdc" },
                            count: { $sum: 1 },
                        },
                    },
                ]),
                this.positionModel.aggregate([
                    { $match: { status: "CLOSED", ...dryFilter } },
                    {
                        $group: {
                            _id: null,
                            totalRealizedPnl: { $sum: "$realizedPnlUsdc" },
                            dailyRealizedPnl: {
                                $sum: {
                                    $cond: [
                                        {
                                            $gte: [
                                                buildTimestampMsExpr("$closedAt", "$updatedAt"),
                                                startOfUtcDayMs,
                                            ],
                                        },
                                        "$realizedPnlUsdc",
                                        0,
                                    ],
                                },
                            },
                            totalSettledPayout: { $sum: "$settledPayoutUsdc" },
                            count: { $sum: 1 },
                        },
                    },
                ]),
                this.targetModel.countDocuments({ enabled: true }).exec(),
                this.tradeModel.countDocuments({ status: "REJECTED", ...dryFilter }).exec(),
                this.configModel.findOne({ key: "singleton" }).lean().exec(),
            ]);

        const tradeStats = tradeAgg[0] || { totalVolume: 0, totalTrades: 0 };
        const positionStats = positionAgg[0] || {
            totalInvested: 0,
            totalCurrentValue: 0,
            totalUnrealizedPnl: 0,
            count: 0,
        };
        const closedStats = closedAgg[0] || {
            totalRealizedPnl: 0,
            dailyRealizedPnl: 0,
            totalSettledPayout: 0,
            count: 0,
        };

        const totalInvestedUsdc = Number(positionStats.totalInvested || 0);
        const realizedPnlUsdc = Number(closedStats.totalRealizedPnl || 0);
        const dailyRealizedPnlUsdc = Number(closedStats.dailyRealizedPnl || 0);

        let initialCapitalUsdc: number;
        let availableCashUsdc: number;
        let peakRealizedPnlUsdc: number;

        if (!isDryRun) {
            const liveBalance =
                typeof configDoc?.liveBalanceUsdc === "number" &&
                Number.isFinite(configDoc.liveBalanceUsdc)
                    ? configDoc.liveBalanceUsdc
                    : 0;
            availableCashUsdc = Math.max(0, liveBalance);

            const storedLiveInitial =
                typeof configDoc?.liveInitialCapitalUsdc === "number" &&
                Number.isFinite(configDoc.liveInitialCapitalUsdc) &&
                configDoc.liveInitialCapitalUsdc > 0
                    ? configDoc.liveInitialCapitalUsdc
                    : undefined;
            initialCapitalUsdc =
                storedLiveInitial ??
                Math.round((availableCashUsdc + totalInvestedUsdc) * 100) / 100;

            const storedLivePeak =
                typeof configDoc?.livePeakRealizedPnlUsdc === "number" &&
                Number.isFinite(configDoc.livePeakRealizedPnlUsdc)
                    ? configDoc.livePeakRealizedPnlUsdc
                    : undefined;
            peakRealizedPnlUsdc = Math.max(0, storedLivePeak ?? 0, realizedPnlUsdc);
            if (
                (storedLivePeak === undefined || peakRealizedPnlUsdc > storedLivePeak) &&
                typeof this.configModel?.updateOne === "function"
            ) {
                await this.configModel
                    .updateOne(
                        { key: "singleton" },
                        { $max: { livePeakRealizedPnlUsdc: peakRealizedPnlUsdc } }
                    )
                    .exec()
                    .catch((err: unknown) => {
                        console.warn(
                            "[MetricsService] Échec mise à jour livePeakRealizedPnlUsdc:",
                            err
                        );
                    });
            }
        } else {
            initialCapitalUsdc = Number(
                configDoc?.simulatedBalanceUsdc ??
                    Number(Deno.env.get("SIMULATED_BALANCE_USDC")) ??
                    1000.0
            );
            const storedPeak =
                typeof configDoc?.peakRealizedPnlUsdc === "number" &&
                Number.isFinite(configDoc.peakRealizedPnlUsdc)
                    ? configDoc.peakRealizedPnlUsdc
                    : undefined;
            peakRealizedPnlUsdc = Math.max(0, storedPeak ?? 0, realizedPnlUsdc);
            if (
                (storedPeak === undefined || peakRealizedPnlUsdc > storedPeak) &&
                typeof this.configModel?.updateOne === "function"
            ) {
                await this.configModel
                    .updateOne({ key: "singleton" }, { $max: { peakRealizedPnlUsdc } })
                    .exec()
                    .catch((err: unknown) => {
                        console.warn(
                            "[MetricsService] Échec mise à jour peakRealizedPnlUsdc:",
                            err
                        );
                    });
            }
            availableCashUsdc = Math.max(
                0,
                initialCapitalUsdc - totalInvestedUsdc + realizedPnlUsdc
            );
        }
        const currentPositionsValueUsdc = Number(positionStats.totalCurrentValue || 0);
        const totalPortfolioValueUsdc = availableCashUsdc + currentPositionsValueUsdc;

        return {
            totalTradedVolumeUsdc: Number(tradeStats.totalVolume || 0),
            totalCopiedTrades: Number(tradeStats.totalTrades || 0),
            totalRejectedTrades: rejectedCount,
            activePositionsCount: positionStats.count || 0,
            closedPositionsCount: closedStats.count || 0,
            initialCapitalUsdc,
            totalInvestedUsdc,
            currentPositionsValueUsdc,
            unrealizedPnlUsdc: Number(positionStats.totalUnrealizedPnl || 0),
            realizedPnlUsdc,
            dailyRealizedPnlUsdc,
            peakRealizedPnlUsdc,
            totalSettledPayoutUsdc: Number(closedStats.totalSettledPayout || 0),
            availableCashUsdc,
            totalPortfolioValueUsdc,
            activeTargetsCount,
        };
    }

    private async computePerformanceBaseData(): Promise<CachedPerformanceBase> {
        const isDryRun = resolveEffectiveDryRun(this.eventsGateway);
        const dryFilter = buildDryRunFilter(isDryRun);

        const [targets, trades, closedPositions, openPositions, configDoc, whaleTrades] =
            await Promise.all([
                withOptionalSelect(this.targetModel.find({}), {
                    _id: 0,
                    address: 1,
                    alias: 1,
                    weightMultiplier: 1,
                    maxUsdcPerTrade: 1,
                    sizingModeOverride: 1,
                    fixedAmountUsdc: 1,
                    maxExposureUsdc: 1,
                    minWhaleTradeUsdc: 1,
                    copySellOrders: 1,
                    minPrice: 1,
                    maxPrice: 1,
                })
                    .lean()
                    .exec(),
                withOptionalSelect(
                    this.tradeModel.find({ status: { $in: ["FILLED", "REJECTED"] }, ...dryFilter }),
                    {
                        _id: 0,
                        tradeId: 1,
                        detectedTradeId: 1,
                        targetAddress: 1,
                        conditionId: 1,
                        assetAddress: 1,
                        outcomeLabel: 1,
                        groupItemTitle: 1,
                        eventTitle: 1,
                        marketQuestion: 1,
                        side: 1,
                        executedPrice: 1,
                        targetPrice: 1,
                        shares: 1,
                        costUsdc: 1,
                        status: 1,
                        rejectionReason: 1,
                        rejectionCategory: 1,
                        whaleShares: 1,
                        whaleSizeUsdc: 1,
                        intendedOrderUsdc: 1,
                        intendedShares: 1,
                        executedAt: 1,
                    }
                )
                    .sort({ executedAt: 1 })
                    .lean()
                    .exec(),
                withOptionalSelect(this.positionModel.find({ status: "CLOSED", ...dryFilter }), {
                    _id: 0,
                    conditionId: 1,
                    assetAddress: 1,
                    outcomeLabel: 1,
                    groupItemTitle: 1,
                    eventTitle: 1,
                    marketQuestion: 1,
                    targetAddress: 1,
                    status: 1,
                    closeReason: 1,
                    totalShares: 1,
                    totalInvestedUsdc: 1,
                    settledPayoutUsdc: 1,
                    realizedPnlUsdc: 1,
                    closedAt: 1,
                    updatedAt: 1,
                })
                    .lean()
                    .exec(),
                withOptionalSelect(
                    this.positionModel.find({
                        status: { $ne: "CLOSED" },
                        totalShares: { $gt: 0 },
                        ...dryFilter,
                    }),
                    {
                        _id: 0,
                        conditionId: 1,
                        assetAddress: 1,
                        outcomeLabel: 1,
                        groupItemTitle: 1,
                        eventTitle: 1,
                        marketQuestion: 1,
                        targetAddress: 1,
                        status: 1,
                        totalShares: 1,
                        totalInvestedUsdc: 1,
                        currentMarketPrice: 1,
                        currentMarketValueUsdc: 1,
                    }
                )
                    .lean()
                    .exec(),
                this.configModel.findOne({ key: "singleton" }).lean().exec(),
                this.whaleTradeModel
                    ? withOptionalSelect(this.whaleTradeModel.find({ ...dryFilter }), {
                          _id: 0,
                          detectedTradeId: 1,
                          targetAddress: 1,
                          conditionId: 1,
                          assetAddress: 1,
                          marketQuestion: 1,
                          eventTitle: 1,
                          groupItemTitle: 1,
                          outcomeLabel: 1,
                          side: 1,
                          price: 1,
                          sizeShares: 1,
                          sizeUsdc: 1,
                          detectedAt: 1,
                          botAction: 1,
                          botTradeId: 1,
                          botCostUsdc: 1,
                          botShares: 1,
                          botExecutedPrice: 1,
                          rejectionReason: 1,
                          rejectionCategory: 1,
                          intendedOrderUsdc: 1,
                          intendedShares: 1,
                          intendedPrice: 1,
                          resolutionStatus: 1,
                          payoutPricePerShare: 1,
                          currentMarketPrice: 1,
                          resolvedAt: 1,
                      })
                          .sort({ detectedAt: 1 })
                          .lean()
                          .exec()
                    : Promise.resolve([]),
            ]);

        const openInvested = openPositions.reduce(
            (sum, p) => sum + Number((p as { totalInvestedUsdc?: number }).totalInvestedUsdc || 0),
            0
        );
        const initialCapital = !isDryRun
            ? Number(
                  configDoc?.liveInitialCapitalUsdc && configDoc.liveInitialCapitalUsdc > 0
                      ? configDoc.liveInitialCapitalUsdc
                      : Number(configDoc?.liveBalanceUsdc || 0) + openInvested
              )
            : Number(
                  configDoc?.simulatedBalanceUsdc ??
                      Number(Deno.env.get("SIMULATED_BALANCE_USDC")) ??
                      1000.0
              );

        const riskConfig: RiskConfig = {
            ...DEFAULT_RISK_CONFIG,
            ...(configDoc ? (configDoc as unknown as Partial<RiskConfig>) : {}),
            dryRun: isDryRun,
            simulatedBalanceUsdc: initialCapital,
        };

        if (this.metadataService) {
            this.metadataService.applyCachedMetadata(trades as unknown as PositionMetadataFields[]);
            this.metadataService.applyCachedMetadata(
                closedPositions as unknown as PositionMetadataFields[]
            );
            this.metadataService.applyCachedMetadata(
                openPositions as unknown as PositionMetadataFields[]
            );
            this.metadataService.applyCachedMetadata(
                whaleTrades as unknown as PositionMetadataFields[]
            );
        }

        const timelineTargets = targets as unknown as TimelineTargetDoc[];
        const rawPoints = buildPerformanceTimeline({
            targets: timelineTargets,
            trades: trades as unknown as readonly TimelineTradeDoc[],
            closedPositions: closedPositions as unknown as readonly TimelinePositionDoc[],
            openPositions: openPositions as unknown as readonly TimelinePositionDoc[],
            whaleTrades: whaleTrades as unknown as readonly TimelineWhaleTradeDoc[],
            initialCapital,
            riskConfig,
        });

        return {
            isDryRun,
            rawPoints,
            targets: timelineTargets,
            initialCapital,
            expiresAt: Date.now() + this.performanceCacheTtlMs,
        };
    }

    private async getCachedPerformanceBase(): Promise<CachedPerformanceBase> {
        const now = Date.now();
        const isDryRun = resolveEffectiveDryRun(this.eventsGateway);
        if (
            this.cachedPerformanceBase &&
            this.cachedPerformanceBase.isDryRun === isDryRun &&
            this.cachedPerformanceBase.expiresAt > now
        ) {
            return this.cachedPerformanceBase;
        }
        if (this.inFlightPerformanceBase) {
            return await this.inFlightPerformanceBase;
        }
        this.inFlightPerformanceBase = this.computePerformanceBaseData()
            .then((data) => {
                this.cachedPerformanceBase = data;
                return data;
            })
            .finally(() => {
                this.inFlightPerformanceBase = null;
            });
        return await this.inFlightPerformanceBase;
    }

    async getPerformanceHistory(): Promise<PerformancePoint[]> {
        const base = await this.getCachedPerformanceBase();
        return base.rawPoints;
    }

    async getPerformanceHistoryDownsampled(maxPoints = 300): Promise<PerformancePoint[]> {
        const base = await this.getCachedPerformanceBase();
        return downsamplePerformancePoints(base.rawPoints, maxPoints);
    }

    async getPerformanceDashboard(
        query: PerformanceDashboardQueryParsed
    ): Promise<PerformanceDashboardResponse> {
        const base = await this.getCachedPerformanceBase();
        return buildPerformanceDashboard({
            rawPoints: base.rawPoints,
            targets: base.targets,
            query,
            initialCapital: base.initialCapital,
        });
    }

    async getPeriodSummary(query: PeriodSummaryQueryParsed): Promise<PeriodSummaryResponse> {
        const granularity = query.granularity;
        const timezone = resolveSafeTimeZone(query.tz);
        const dateFormat = GRANULARITY_DATE_FORMAT[granularity];
        const { page, limit, skip } = normalizePagination(query.page, query.limit, 20, 100);
        const dryFilter = buildDryRunFilter(resolveEffectiveDryRun(this.eventsGateway));

        const [positionRows, tradeRows] = await Promise.all([
            this.positionModel.aggregate<PeriodPositionAggRow>([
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
                    $group: {
                        _id: "$periodKey",
                        ...CLOSED_POSITION_STATS_ACCUMULATORS,
                    },
                },
            ]),
            this.tradeModel.aggregate<PeriodTradeAggRow>([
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
                    $group: {
                        _id: "$periodKey",
                        tradesCount: { $sum: 1 },
                    },
                },
            ]),
        ]);

        const tradeCountMap = new Map<string, number>();
        for (const tr of tradeRows) {
            if (tr._id) {
                tradeCountMap.set(tr._id, Number(tr.tradesCount || 0));
            }
        }

        const posRowMap = new Map<string, PeriodPositionAggRow>();
        for (const pr of positionRows) {
            if (pr._id) {
                posRowMap.set(pr._id, pr);
            }
        }

        const allKeys = new Set<string>([...posRowMap.keys(), ...tradeCountMap.keys()]);

        const allPeriods: PeriodSummaryItem[] = [];
        const globalAccumulator: RawClosedStatsDoc = {
            count: 0,
            totalInvested: 0,
            totalPayout: 0,
            totalGains: 0,
            totalLosses: 0,
            netPnl: 0,
            totalShares: 0,
            winCount: 0,
            lossCount: 0,
            cancelledCount: 0,
        };

        for (const periodKey of allKeys) {
            const rawStats = posRowMap.get(periodKey);
            const formatted = formatClosedPositionsTotals(rawStats);
            const bucket = formatPeriodBucket(periodKey, granularity);

            globalAccumulator.count = (globalAccumulator.count || 0) + formatted.count;
            globalAccumulator.totalInvested =
                (globalAccumulator.totalInvested || 0) + formatted.totalInvested;
            globalAccumulator.totalPayout =
                (globalAccumulator.totalPayout || 0) + formatted.totalPayout;
            globalAccumulator.totalGains =
                (globalAccumulator.totalGains || 0) + formatted.totalGains;
            globalAccumulator.totalLosses =
                (globalAccumulator.totalLosses || 0) + formatted.totalLosses;
            globalAccumulator.netPnl = (globalAccumulator.netPnl || 0) + formatted.netPnl;
            globalAccumulator.totalShares =
                (globalAccumulator.totalShares || 0) + formatted.totalShares;
            globalAccumulator.winCount = (globalAccumulator.winCount || 0) + formatted.winCount;
            globalAccumulator.lossCount = (globalAccumulator.lossCount || 0) + formatted.lossCount;
            globalAccumulator.cancelledCount =
                (globalAccumulator.cancelledCount || 0) + (formatted.cancelledCount || 0);

            allPeriods.push({
                periodKey,
                periodLabel: bucket.periodLabel,
                startTimestamp: bucket.startTimestamp,
                endTimestamp: bucket.endTimestamp,
                tradesCount: tradeCountMap.get(periodKey) ?? 0,
                ...formatted,
            });
        }

        const totals = formatClosedPositionsTotals(globalAccumulator);

        let bestPeriod: PeriodSummaryItem | null = null;
        let worstPeriod: PeriodSummaryItem | null = null;
        for (const item of allPeriods) {
            if (item.count === 0) continue;
            if (!bestPeriod || item.netPnl > bestPeriod.netPnl) {
                bestPeriod = item;
            }
            if (!worstPeriod || item.netPnl < worstPeriod.netPnl) {
                worstPeriod = item;
            }
        }

        const periodsWithClosures = allPeriods.filter((p) => p.count > 0);
        const avgNetPnlPerPeriod =
            periodsWithClosures.length > 0
                ? Math.round((totals.netPnl / periodsWithClosures.length) * 100) / 100
                : 0;

        const dir = query.sortOrder === "asc" ? 1 : -1;
        allPeriods.sort((a, b) => {
            let cmp = 0;
            switch (query.sortBy) {
                case "period":
                    cmp = a.periodKey.localeCompare(b.periodKey);
                    break;
                case "count":
                    cmp = a.count - b.count;
                    break;
                case "winRate":
                    cmp = a.winRate - b.winRate;
                    break;
                case "totalInvested":
                    cmp = a.totalInvested - b.totalInvested;
                    break;
                case "netPnl":
                    cmp = a.netPnl - b.netPnl;
                    break;
                case "roiPercent":
                    cmp = a.roiPercent - b.roiPercent;
                    break;
            }
            if (cmp !== 0) return cmp * dir;
            return b.periodKey.localeCompare(a.periodKey);
        });

        const pagedItems = allPeriods.slice(skip, skip + limit);
        return buildPaginatedResponse(pagedItems, allPeriods.length, page, limit, {
            granularity,
            totals,
            bestPeriod,
            worstPeriod,
            avgNetPnlPerPeriod,
        });
    }
}
