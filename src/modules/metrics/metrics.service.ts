import {
    DEFAULT_RISK_CONFIG,
    type PerformanceDashboardQueryParsed,
    type PerformanceDashboardResponse,
    type PerformanceWindow,
    type PeriodSummaryItem,
    type PeriodSummaryQueryParsed,
    type PeriodSummaryResponse,
    type RiskConfig,
} from "@lotso-trading/shared";
import { Injectable, type OnModuleDestroy, type OnModuleInit, Optional } from "@nestjs/common";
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
    parseRejectionCategoriesFilter,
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
    buildPerformanceDashboardsStreaming,
    type MarketResolutionSnapshot,
    type PrecomputedPass1Summary,
    type StreamPass1WhaleTradeDoc,
} from "../../common/utils/performance-stream-builder.util.ts";
import {
    formatPeriodBucket,
    GRANULARITY_DATE_FORMAT,
    resolveSafeTimeZone,
} from "../../common/utils/period-bucket.util.ts";
import {
    buildTimestampMsExpr,
    CLOSED_POSITION_STATS_ACCUMULATORS,
    formatClosedPositionsTotals,
    type RawClosedStatsDoc,
} from "../../common/utils/position-stats.util.ts";
import { type CacheAndMetricsConfig, getCacheAndMetricsConfig } from "../../config/env.config.ts";
import { type ConfigDocument, ConfigModel } from "../../database/schemas/config.schema.ts";
import { type PositionDocument, PositionModel } from "../../database/schemas/position.schema.ts";
import { type TargetDocument, TargetModel } from "../../database/schemas/target.schema.ts";
import { type TradeDocument, TradeModel } from "../../database/schemas/trade.schema.ts";
import {
    type WhaleTradeDocument,
    WhaleTradeModel,
} from "../../database/schemas/whale-trade.schema.ts";
import { RedisCacheService } from "../cache/redis-cache.service.ts";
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
    consecutiveWins: number;
    consecutiveLosses: number;
}

interface PeriodPositionAggRow extends RawClosedStatsDoc {
    _id: string;
}

interface PeriodTradeAggRow {
    _id: string;
    tradesCount: number;
}

export interface PerformanceCacheMeta {
    readonly updatedAt: string;
    readonly refreshDurationMs: number;
    readonly totalRawPoints: number;
}

export type MetricsCacheStatus = "HIT" | "MISS" | "BYPASS";

export interface CachedResultWithMeta<T> {
    readonly data: T;
    readonly cacheStatus: MetricsCacheStatus;
    readonly updatedAt?: string;
}

const PERF_CACHE_KEY_PREFIX = "lotso:perf:v1:";
const METRICS_CACHE_KEY_PREFIX = "lotso:metrics:v1:";
const DEFAULT_PRECOMPUTE_PERIODS: readonly PerformanceWindow[] = ["1H", "24H", "3J", "1M", "ALL"];
const DEFAULT_DASHBOARD_MAX_POINTS = 200;
const DEFAULT_DASHBOARD_MAX_MARKERS = 60;
const MAX_ACTIVE_CUSTOM_QUERIES = 10;
const ACTIVE_QUERY_IDLE_TTL_MS = 10 * 60 * 1_000;
const MAX_COMPACT_SNAPSHOT_ENTRIES = 64;
const IMMEDIATE_REFRESH_DEBOUNCE_MS = 250;
const DIRTY_REFRESH_BACKOFF_MULTIPLIER = 4;
const ALL_REJECTION_CATEGORIES_COUNT = 5;

const LEGACY_CACHE_INVALIDATING_EVENTS = new Set([
    "trade:created",
    "whale-trade:created",
    "position:closed",
    "positions:cleared",
    "simulation:reset",
    "config:updated",
]);

const IMMEDIATE_INVALIDATE_EVENTS = new Set(["simulation:reset", "config:updated"]);

const DIRTY_MARK_EVENTS = new Set([
    "whale-trade:created",
    "trade:created",
    "position:closed",
    "positions:cleared",
]);

interface CachedPerformanceBase {
    readonly isDryRun: boolean;
    readonly rawPoints: PerformancePoint[];
    readonly targets: TimelineTargetDoc[];
    readonly initialCapital: number;
    readonly expiresAt: number;
}

interface CompactSnapshotEntry {
    readonly data: PerformanceDashboardResponse;
    readonly updatedAt?: string;
    readonly expiresAt: number;
}

interface ActiveQueryEntry {
    readonly query: PerformanceDashboardQueryParsed;
    lastUsedAt: number;
}

function unrefTimer(timer: ReturnType<typeof setInterval> | ReturnType<typeof setTimeout>): void {
    if (typeof timer === "number" && typeof Deno?.unrefTimer === "function") {
        Deno.unrefTimer(timer);
        return;
    }
    if (timer && typeof (timer as { unref?: () => void }).unref === "function") {
        (timer as { unref: () => void }).unref();
    }
}

export function normalizeDashboardCategoriesKey(raw?: string): string {
    if (!raw || raw.trim() === "") {
        return "ALL";
    }
    const parsed = parseRejectionCategoriesFilter(raw);
    if (parsed.size === 0) {
        return "NONE";
    }
    if (parsed.size >= ALL_REJECTION_CATEGORIES_COUNT) {
        return "ALL";
    }
    return Array.from(parsed).sort().join(",");
}

export function normalizeDashboardTargetKey(targetAddress: string): string {
    const trimmed = targetAddress.trim();
    if (!trimmed || trimmed.toUpperCase() === "ALL") {
        return "ALL";
    }
    return trimmed.toLowerCase();
}

export function buildPerformanceDashboardCacheKey(
    isDryRun: boolean,
    query: PerformanceDashboardQueryParsed
): string {
    const mode = isDryRun ? "dry" : "live";
    const target = normalizeDashboardTargetKey(query.targetAddress);
    const categoriesKey = normalizeDashboardCategoriesKey(query.categories);
    return `${PERF_CACHE_KEY_PREFIX}${mode}:dash:${query.period}:${target}:${categoriesKey}:${query.maxPoints}:${query.maxMarkers}`;
}

export function buildGlobalMetricsCacheKey(isDryRun: boolean): string {
    return `${METRICS_CACHE_KEY_PREFIX}${isDryRun ? "dry" : "live"}:global`;
}

export function buildPerformanceMetaCacheKey(isDryRun: boolean): string {
    return `${PERF_CACHE_KEY_PREFIX}${isDryRun ? "dry" : "live"}:meta`;
}

function isDefaultDashboardQuery(query: PerformanceDashboardQueryParsed): boolean {
    return (
        normalizeDashboardTargetKey(query.targetAddress) === "ALL" &&
        normalizeDashboardCategoriesKey(query.categories) === "ALL" &&
        query.maxPoints === DEFAULT_DASHBOARD_MAX_POINTS &&
        query.maxMarkers === DEFAULT_DASHBOARD_MAX_MARKERS
    );
}

function buildCustomQuerySignature(query: PerformanceDashboardQueryParsed): string {
    const target = normalizeDashboardTargetKey(query.targetAddress);
    const categoriesKey = normalizeDashboardCategoriesKey(query.categories);
    return `${query.period}:${target}:${categoriesKey}:${query.maxPoints}:${query.maxMarkers}`;
}

function withOptionalSelect<T>(query: T, projection: Record<string, 0 | 1>): T {
    const candidate = query as { select?: (p: Record<string, 0 | 1>) => T };
    if (typeof candidate?.select === "function") {
        return candidate.select(projection);
    }
    return query;
}

const STREAM_CURSOR_BATCH_SIZE = 10_000;

interface CloseableAsyncCursor<T> extends AsyncIterable<T> {
    close?: () => Promise<unknown>;
}

function querySupportsCursor(query: unknown): boolean {
    const candidate = query as { cursor?: unknown };
    return typeof candidate?.cursor === "function";
}

async function* iterateLeanCursor<T>(
    createCursor: () => CloseableAsyncCursor<T>
): AsyncIterable<T> {
    const cursor = createCursor();
    try {
        for await (const doc of cursor) {
            yield doc;
        }
    } finally {
        if (typeof cursor.close === "function") {
            await cursor.close().catch(() => undefined);
        }
    }
}

const WHALE_PASS1_PROJECTION: Record<string, 0 | 1> = {
    _id: 0,
    detectedTradeId: 1,
    botAction: 1,
    targetAddress: 1,
    conditionId: 1,
    outcomeLabel: 1,
    side: 1,
    price: 1,
    detectedAt: 1,
    resolutionStatus: 1,
    payoutPricePerShare: 1,
    currentMarketPrice: 1,
    resolvedAt: 1,
};

const WHALE_PASS2_SLIM_PROJECTION: Record<string, 0 | 1> = {
    _id: 0,
    detectedTradeId: 1,
    targetAddress: 1,
    conditionId: 1,
    outcomeLabel: 1,
    side: 1,
    price: 1,
    sizeShares: 1,
    sizeUsdc: 1,
    detectedAt: 1,
    botAction: 1,
    rejectionCategory: 1,
    intendedOrderUsdc: 1,
    intendedShares: 1,
    intendedPrice: 1,
    resolutionStatus: 1,
};

const WHALE_PASS2_PROJECTION: Record<string, 0 | 1> = {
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
};

@Injectable()
export class MetricsService implements OnModuleInit, OnModuleDestroy {
    private cachedPerformanceBase: CachedPerformanceBase | null = null;
    private readonly inFlightPerformanceBaseByMode = new Map<
        boolean,
        Promise<CachedPerformanceBase>
    >();
    private readonly inFlightDashboardSnapshots = new Map<
        string,
        Promise<PerformanceDashboardResponse>
    >();
    private readonly inFlightGlobalMetrics = new Map<boolean, Promise<GlobalMetrics>>();
    private readonly compactDashboardSnapshots = new Map<string, CompactSnapshotEntry>();
    private readonly lastMetaByMode = new Map<boolean, PerformanceCacheMeta>();
    private readonly lastModeAccessAt = new Map<boolean, number>();
    private readonly activeDashboardQueries = new Map<string, ActiveQueryEntry>();
    private readonly dashboardRefreshListeners = new Set<
        (meta: PerformanceCacheMeta & { isDryRun: boolean }) => void
    >();

    private readonly performanceCacheTtlMs = 30_000;
    private readonly cacheConfig: CacheAndMetricsConfig;

    private cacheGeneration = 0;
    private pendingInvalidation: Promise<void> | null = null;
    private refreshTimer: ReturnType<typeof setInterval> | null = null;
    private debounceRefreshTimer: ReturnType<typeof setTimeout> | null = null;
    private dirtyRefreshTimer: ReturnType<typeof setTimeout> | null = null;
    private isRefreshing = false;
    private refreshPending = false;
    private activeRefreshPromise: Promise<void> | null = null;
    private dirty = false;
    private dirtyRevision = 0;
    private lastRefreshCompletedAt = 0;
    private lastRefreshDurationMs = 0;
    private destroyed = false;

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
        private readonly metadataService?: PolymarketMetadataService,
        @Optional()
        private readonly cacheService?: RedisCacheService
    ) {
        this.cacheConfig = getCacheAndMetricsConfig();

        if (typeof this.eventsGateway?.onBroadcast === "function") {
            this.eventsGateway.onBroadcast((evt: string) => {
                if (!this.cacheService) {
                    if (LEGACY_CACHE_INVALIDATING_EVENTS.has(evt)) {
                        this.invalidatePerformanceCache();
                    }
                    return;
                }

                if (IMMEDIATE_INVALIDATE_EVENTS.has(evt)) {
                    this.invalidatePerformanceCache();
                    if (this.cacheConfig.metricsRefreshEnabled && !this.destroyed) {
                        this.scheduleImmediateRefresh(evt);
                    }
                    return;
                }

                if (DIRTY_MARK_EVENTS.has(evt)) {
                    this.markPerformanceCacheDirty();
                }
            });
        }
    }

    onModuleInit(): void {
        if (!this.cacheService || !this.cacheConfig.metricsRefreshEnabled || this.destroyed) {
            return;
        }

        // Warm-up non-bloquant au démarrage
        void this.triggerBackgroundRefresh("startup");

        if (this.refreshTimer === null) {
            this.refreshTimer = setInterval(() => {
                if (!this.hasActiveDashboardViewer()) {
                    return;
                }
                void this.triggerBackgroundRefresh("interval");
            }, this.cacheConfig.metricsRefreshIntervalMs);
            unrefTimer(this.refreshTimer);
        }
    }

    onModuleDestroy(): void {
        this.destroyed = true;
        if (this.refreshTimer !== null) {
            clearInterval(this.refreshTimer);
            this.refreshTimer = null;
        }
        if (this.debounceRefreshTimer !== null) {
            clearTimeout(this.debounceRefreshTimer);
            this.debounceRefreshTimer = null;
        }
        if (this.dirtyRefreshTimer !== null) {
            clearTimeout(this.dirtyRefreshTimer);
            this.dirtyRefreshTimer = null;
        }
    }

    onDashboardCacheRefreshed(
        listener: (meta: PerformanceCacheMeta & { isDryRun: boolean }) => void
    ): () => void {
        this.dashboardRefreshListeners.add(listener);
        return () => {
            this.dashboardRefreshListeners.delete(listener);
        };
    }

    private notifyDashboardCacheRefreshed(
        meta: PerformanceCacheMeta & { isDryRun: boolean }
    ): void {
        for (const listener of this.dashboardRefreshListeners) {
            try {
                listener(meta);
            } catch (err: unknown) {
                console.warn("[MetricsService] Erreur listener dashboardCacheRefreshed:", err);
            }
        }
    }

    private getGlobalMetricsTtlSeconds(): number {
        return Math.max(15, Math.min(this.cacheConfig.metricsCacheTtlSeconds, 60));
    }

    private recordModeAccess(isDryRun: boolean): void {
        this.lastModeAccessAt.set(isDryRun, Date.now());
    }

    private hasActiveDashboardViewer(): boolean {
        if (
            typeof this.eventsGateway?.hasConnectedDashboards === "function" &&
            this.eventsGateway.hasConnectedDashboards()
        ) {
            return true;
        }
        const now = Date.now();
        for (const accessedAt of this.lastModeAccessAt.values()) {
            if (now - accessedAt <= ACTIVE_QUERY_IDLE_TTL_MS) {
                return true;
            }
        }
        return false;
    }

    registerActiveDashboardQuery(query: PerformanceDashboardQueryParsed): void {
        if (isDefaultDashboardQuery(query)) {
            return;
        }
        const now = Date.now();
        this.pruneActiveDashboardQueries(now);
        const signature = buildCustomQuerySignature(query);
        const existing = this.activeDashboardQueries.get(signature);
        if (existing) {
            existing.lastUsedAt = now;
            return;
        }
        if (this.activeDashboardQueries.size >= MAX_ACTIVE_CUSTOM_QUERIES) {
            let oldestKey: string | undefined;
            let oldestTs = Number.POSITIVE_INFINITY;
            for (const [key, entry] of this.activeDashboardQueries.entries()) {
                if (entry.lastUsedAt < oldestTs) {
                    oldestTs = entry.lastUsedAt;
                    oldestKey = key;
                }
            }
            if (oldestKey !== undefined) {
                this.activeDashboardQueries.delete(oldestKey);
            }
        }
        this.activeDashboardQueries.set(signature, {
            query: {
                period: query.period,
                targetAddress: normalizeDashboardTargetKey(query.targetAddress),
                ...(query.categories !== undefined
                    ? {
                          categories:
                              normalizeDashboardCategoriesKey(query.categories) === "ALL"
                                  ? undefined
                                  : normalizeDashboardCategoriesKey(query.categories),
                      }
                    : {}),
                maxPoints: query.maxPoints,
                maxMarkers: query.maxMarkers,
            },
            lastUsedAt: now,
        });
    }

    private pruneActiveDashboardQueries(now: number): void {
        for (const [key, entry] of this.activeDashboardQueries.entries()) {
            if (now - entry.lastUsedAt > ACTIVE_QUERY_IDLE_TTL_MS) {
                this.activeDashboardQueries.delete(key);
            }
        }
    }

    private storeCompactSnapshot(
        key: string,
        data: PerformanceDashboardResponse,
        updatedAt: string | undefined,
        ttlSeconds: number
    ): void {
        const now = Date.now();
        this.compactDashboardSnapshots.delete(key);
        if (this.compactDashboardSnapshots.size >= MAX_COMPACT_SNAPSHOT_ENTRIES) {
            for (const [existingKey, entry] of this.compactDashboardSnapshots.entries()) {
                if (entry.expiresAt <= now) {
                    this.compactDashboardSnapshots.delete(existingKey);
                }
            }
            while (this.compactDashboardSnapshots.size >= MAX_COMPACT_SNAPSHOT_ENTRIES) {
                const oldestKey = this.compactDashboardSnapshots.keys().next().value;
                if (oldestKey === undefined) break;
                this.compactDashboardSnapshots.delete(oldestKey);
            }
        }
        this.compactDashboardSnapshots.set(key, {
            data,
            ...(updatedAt !== undefined ? { updatedAt } : {}),
            expiresAt: now + ttlSeconds * 1_000,
        });
    }

    private markPerformanceCacheDirty(): void {
        this.dirty = true;
        this.dirtyRevision++;

        if (!this.cacheConfig.metricsRefreshEnabled || this.destroyed) {
            return;
        }
        if (!this.hasActiveDashboardViewer()) {
            return;
        }
        if (this.dirtyRefreshTimer !== null) {
            return;
        }

        // Respecte l'intervalle configuré et applique un back-off proportionnel à la durée
        // du dernier scan afin d'éviter de saturer l'event loop partagée avec le bot.
        const minIntervalMs = Math.max(
            this.cacheConfig.metricsRefreshIntervalMs,
            this.lastRefreshDurationMs * DIRTY_REFRESH_BACKOFF_MULTIPLIER
        );
        const elapsed =
            this.lastRefreshCompletedAt > 0
                ? Date.now() - this.lastRefreshCompletedAt
                : minIntervalMs;
        const delayMs =
            elapsed >= minIntervalMs
                ? IMMEDIATE_REFRESH_DEBOUNCE_MS
                : Math.max(IMMEDIATE_REFRESH_DEBOUNCE_MS, minIntervalMs - elapsed);

        this.dirtyRefreshTimer = setTimeout(() => {
            this.dirtyRefreshTimer = null;
            if (!this.destroyed && this.dirty && this.hasActiveDashboardViewer()) {
                void this.triggerBackgroundRefresh("dirty-throttle");
            }
        }, delayMs);
        unrefTimer(this.dirtyRefreshTimer);
    }

    private scheduleImmediateRefresh(reason: string): void {
        if (this.debounceRefreshTimer !== null) {
            clearTimeout(this.debounceRefreshTimer);
        }
        this.debounceRefreshTimer = setTimeout(() => {
            this.debounceRefreshTimer = null;
            if (!this.destroyed) {
                void this.triggerBackgroundRefresh(`event:${reason}`);
            }
        }, IMMEDIATE_REFRESH_DEBOUNCE_MS);
        unrefTimer(this.debounceRefreshTimer);
    }

    invalidatePerformanceCache(): void {
        this.cacheGeneration++;
        this.cachedPerformanceBase = null;
        this.inFlightPerformanceBaseByMode.clear();
        this.inFlightDashboardSnapshots.clear();
        this.inFlightGlobalMetrics.clear();
        this.compactDashboardSnapshots.clear();
        this.lastMetaByMode.clear();

        if (this.cacheService) {
            if (this.isRefreshing) {
                this.refreshPending = true;
            }
            const cleanup = Promise.all([
                this.cacheService.delByPrefix(PERF_CACHE_KEY_PREFIX),
                this.cacheService.delByPrefix(METRICS_CACHE_KEY_PREFIX),
            ])
                .then(() => undefined)
                .catch((err: unknown) => {
                    console.warn("[MetricsService] Échec invalidation cache Redis:", err);
                })
                .finally(() => {
                    if (this.pendingInvalidation === cleanup) {
                        this.pendingInvalidation = null;
                    }
                });
            this.pendingInvalidation = cleanup;
        }
    }

    triggerBackgroundRefresh(reason = "manual"): Promise<void> {
        if (!this.cacheService || this.destroyed) {
            return Promise.resolve();
        }
        if (this.isRefreshing) {
            this.refreshPending = true;
            return this.activeRefreshPromise ?? Promise.resolve();
        }

        this.isRefreshing = true;
        const run = (async () => {
            let currentReason = reason;
            try {
                do {
                    this.refreshPending = false;
                    await this.executeRefreshCycle(currentReason);
                    currentReason = "pending-rerun";
                } while (this.refreshPending && !this.destroyed);
            } finally {
                this.isRefreshing = false;
                this.activeRefreshPromise = null;
            }
        })();

        this.activeRefreshPromise = run;
        return run;
    }

    private async executeRefreshCycle(reason: string): Promise<void> {
        if (!this.cacheService || this.destroyed) return;

        if (this.pendingInvalidation) {
            await this.pendingInvalidation;
        }

        const startGen = this.cacheGeneration;
        const cycleDirtyRev = this.dirtyRevision;
        const startedAt = Date.now();
        const activeDryRun = resolveEffectiveDryRun(this.eventsGateway);
        const modesToRefresh: boolean[] = [activeDryRun];

        const otherMode = !activeDryRun;
        const otherModeLastAccess = this.lastModeAccessAt.get(otherMode);
        if (otherModeLastAccess && Date.now() - otherModeLastAccess <= ACTIVE_QUERY_IDLE_TTL_MS) {
            modesToRefresh.push(otherMode);
        }

        const ttlSeconds = this.cacheConfig.metricsCacheTtlSeconds;
        const globalTtlSeconds = this.getGlobalMetricsTtlSeconds();

        try {
            for (const isDryRun of modesToRefresh) {
                if (this.destroyed || this.cacheGeneration !== startGen) {
                    return;
                }

                this.pruneActiveDashboardQueries(Date.now());
                const queriesToBuild: PerformanceDashboardQueryParsed[] = [
                    ...DEFAULT_PRECOMPUTE_PERIODS.map((period) => ({
                        period,
                        targetAddress: "ALL",
                        maxPoints: DEFAULT_DASHBOARD_MAX_POINTS,
                        maxMarkers: DEFAULT_DASHBOARD_MAX_MARKERS,
                    })),
                    ...Array.from(this.activeDashboardQueries.values(), (entry) => entry.query),
                ];

                let builtSnapshots: Array<{
                    key: string;
                    snapshot: PerformanceDashboardResponse;
                }>;
                let totalRawPoints: number;

                if (this.canStreamWhaleTrades(isDryRun)) {
                    const streamed = await this.computePerformanceDashboardsStreaming(
                        isDryRun,
                        queriesToBuild
                    );
                    builtSnapshots = queriesToBuild.map((query) => {
                        const key = buildPerformanceDashboardCacheKey(isDryRun, query);
                        const snapshot = streamed.snapshots.get(key);
                        if (!snapshot) {
                            throw new Error(`Snapshot manquant pour la clé ${key}`);
                        }
                        return { key, snapshot };
                    });
                    totalRawPoints = streamed.totalRawPoints;
                } else {
                    const base = await this.getOrComputePerformanceBase(isDryRun);
                    builtSnapshots = queriesToBuild.map((query) => ({
                        key: buildPerformanceDashboardCacheKey(isDryRun, query),
                        snapshot: buildPerformanceDashboard({
                            rawPoints: base.rawPoints,
                            targets: base.targets,
                            query,
                            initialCapital: base.initialCapital,
                        }),
                    }));
                    totalRawPoints = base.rawPoints.length;
                }

                if (this.destroyed || this.cacheGeneration !== startGen) {
                    return;
                }

                const globalMetrics = await this.computeGlobalMetrics(isDryRun);

                if (this.destroyed || this.cacheGeneration !== startGen) {
                    return;
                }

                const updatedAt = new Date().toISOString();
                const meta: PerformanceCacheMeta = {
                    updatedAt,
                    refreshDurationMs: Date.now() - startedAt,
                    totalRawPoints,
                };

                await Promise.all([
                    ...builtSnapshots.map(({ key, snapshot }) =>
                        this.cacheService?.setJson(key, snapshot, ttlSeconds)
                    ),
                    this.cacheService.setJson(
                        buildGlobalMetricsCacheKey(isDryRun),
                        globalMetrics,
                        globalTtlSeconds
                    ),
                    this.cacheService.setJson(
                        buildPerformanceMetaCacheKey(isDryRun),
                        meta,
                        ttlSeconds
                    ),
                ]);

                if (this.destroyed || this.cacheGeneration !== startGen) {
                    return;
                }

                for (const { key, snapshot } of builtSnapshots) {
                    this.storeCompactSnapshot(key, snapshot, updatedAt, ttlSeconds);
                }
                this.lastMetaByMode.set(isDryRun, meta);
                this.notifyDashboardCacheRefreshed({ ...meta, isDryRun });
            }

            const refreshDurationMs = Date.now() - startedAt;
            this.lastRefreshCompletedAt = Date.now();
            this.lastRefreshDurationMs = refreshDurationMs;
            if (this.dirtyRevision === cycleDirtyRev) {
                this.dirty = false;
            }
        } catch (err: unknown) {
            console.warn(
                `[MetricsService] Échec rafraîchissement cache métriques (${reason}):`,
                err instanceof Error ? err.message : String(err)
            );
        }
    }

    async broadcastMetrics(): Promise<GlobalMetrics> {
        const metrics = await this.getMetrics();
        this.eventsGateway.broadcast("metrics:updated", metrics);
        return metrics;
    }

    async getMetrics(isDryRunOverride?: boolean): Promise<GlobalMetrics> {
        return (await this.getMetricsWithMeta(isDryRunOverride)).data;
    }

    async getMetricsWithMeta(
        isDryRunOverride?: boolean
    ): Promise<CachedResultWithMeta<GlobalMetrics>> {
        const isDryRun =
            isDryRunOverride !== undefined
                ? isDryRunOverride
                : resolveEffectiveDryRun(this.eventsGateway);

        if (!this.cacheService) {
            const data = await this.computeGlobalMetrics(isDryRun);
            return { data, cacheStatus: "BYPASS" };
        }

        this.recordModeAccess(isDryRun);
        if (this.pendingInvalidation) {
            await this.pendingInvalidation;
        }

        const key = buildGlobalMetricsCacheKey(isDryRun);
        const cached = await this.cacheService.getJson<GlobalMetrics>(key);
        if (cached !== null) {
            return {
                data: cached,
                cacheStatus: "HIT",
                updatedAt: this.lastMetaByMode.get(isDryRun)?.updatedAt,
            };
        }

        const existingFlight = this.inFlightGlobalMetrics.get(isDryRun);
        if (existingFlight) {
            const data = await existingFlight;
            return {
                data,
                cacheStatus: "MISS",
                updatedAt: this.lastMetaByMode.get(isDryRun)?.updatedAt,
            };
        }

        const startGen = this.cacheGeneration;
        const flight = this.computeGlobalMetrics(isDryRun)
            .then(async (computed) => {
                if (this.cacheService && this.cacheGeneration === startGen && !this.destroyed) {
                    await this.cacheService.setJson(
                        key,
                        computed,
                        this.getGlobalMetricsTtlSeconds()
                    );
                }
                return computed;
            })
            .finally(() => {
                if (this.inFlightGlobalMetrics.get(isDryRun) === flight) {
                    this.inFlightGlobalMetrics.delete(isDryRun);
                }
            });

        this.inFlightGlobalMetrics.set(isDryRun, flight);
        const data = await flight;
        return {
            data,
            cacheStatus: "MISS",
            updatedAt: this.lastMetaByMode.get(isDryRun)?.updatedAt,
        };
    }

    private async computeGlobalMetrics(isDryRun: boolean): Promise<GlobalMetrics> {
        const now = new Date();
        const startOfUtcDayMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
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
                configDoc?.simulatedBalanceUsdc ?? DEFAULT_RISK_CONFIG.simulatedBalanceUsdc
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
        const streaks = await this.computeClosedStreaks(dryFilter);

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
            consecutiveWins: streaks.consecutiveWins,
            consecutiveLosses: streaks.consecutiveLosses,
        };
    }

    private async computeClosedStreaks(
        dryFilter: Record<string, unknown>
    ): Promise<{ consecutiveWins: number; consecutiveLosses: number }> {
        if (typeof this.positionModel?.find !== "function") {
            return { consecutiveWins: 0, consecutiveLosses: 0 };
        }
        try {
            const rawQuery = this.positionModel.find({
                status: "CLOSED",
                ...dryFilter,
            });
            const queryObj = rawQuery as unknown as {
                sort?: (s: unknown) => unknown;
                select?: (p: unknown) => unknown;
                limit?: (n: number) => unknown;
                lean?: () => { exec?: () => Promise<Array<Record<string, unknown>>> };
                exec?: () => Promise<Array<Record<string, unknown>>>;
            };
            if (typeof queryObj.sort !== "function") {
                return { consecutiveWins: 0, consecutiveLosses: 0 };
            }
            let cursor: unknown = queryObj.sort({ closedAt: -1, updatedAt: -1 });
            if (
                cursor &&
                typeof (cursor as { select?: (p: unknown) => unknown }).select === "function"
            ) {
                cursor = (cursor as { select: (p: unknown) => unknown }).select({
                    closeReason: 1,
                    realizedPnlUsdc: 1,
                });
            }
            if (
                cursor &&
                typeof (cursor as { limit?: (n: number) => unknown }).limit === "function"
            ) {
                cursor = (cursor as { limit: (n: number) => unknown }).limit(100);
            }
            if (cursor && typeof (cursor as { lean?: () => unknown }).lean === "function") {
                cursor = (cursor as { lean: () => unknown }).lean();
            }
            const docs =
                cursor &&
                typeof (cursor as { exec?: () => Promise<Array<Record<string, unknown>>> }).exec ===
                    "function"
                    ? await (
                          cursor as { exec: () => Promise<Array<Record<string, unknown>>> }
                      ).exec()
                    : Array.isArray(cursor)
                      ? (cursor as Array<Record<string, unknown>>)
                      : [];
            if (!Array.isArray(docs) || docs.length === 0) {
                return { consecutiveWins: 0, consecutiveLosses: 0 };
            }

            let streakKind: "WIN" | "LOSS" | null = null;
            let count = 0;
            for (const doc of docs) {
                const reason = doc.closeReason ? String(doc.closeReason) : "";
                if (reason === "RESOLVED_CANCELLED") continue;
                const isWin = reason === "RESOLVED_WIN" || Number(doc.realizedPnlUsdc ?? 0) > 0;
                const currentKind: "WIN" | "LOSS" = isWin ? "WIN" : "LOSS";
                if (streakKind === null) {
                    streakKind = currentKind;
                    count = 1;
                } else if (streakKind === currentKind) {
                    count++;
                } else {
                    break;
                }
            }
            return streakKind === "WIN"
                ? { consecutiveWins: count, consecutiveLosses: 0 }
                : streakKind === "LOSS"
                  ? { consecutiveWins: 0, consecutiveLosses: count }
                  : { consecutiveWins: 0, consecutiveLosses: 0 };
        } catch {
            return { consecutiveWins: 0, consecutiveLosses: 0 };
        }
    }

    private canStreamWhaleTrades(isDryRun: boolean): boolean {
        if (!this.whaleTradeModel || typeof this.whaleTradeModel.find !== "function") {
            return false;
        }
        try {
            const dryFilter = buildDryRunFilter(isDryRun);
            const probe = withOptionalSelect(this.whaleTradeModel.find({ ...dryFilter }), {
                _id: 0,
            }).lean();
            return querySupportsCursor(probe);
        } catch {
            return false;
        }
    }

    private async loadSharedPerformanceInputs(isDryRun: boolean) {
        const dryFilter = buildDryRunFilter(isDryRun);
        const tradeProjection: Record<string, 0 | 1> = {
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
        };

        const [
            targets,
            filledTrades,
            legacyRejectedTrades,
            closedPositions,
            openPositions,
            configDoc,
        ] = await Promise.all([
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
                this.tradeModel.find({ status: "FILLED", ...dryFilter }),
                tradeProjection
            )
                .sort({ executedAt: 1 })
                .lean()
                .exec(),
            withOptionalSelect(
                this.tradeModel.find({
                    status: "REJECTED",
                    ...dryFilter,
                    $or: [
                        { detectedTradeId: { $exists: false } },
                        { detectedTradeId: null },
                        { detectedTradeId: "" },
                    ],
                }),
                tradeProjection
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
            : Number(configDoc?.simulatedBalanceUsdc ?? DEFAULT_RISK_CONFIG.simulatedBalanceUsdc);

        const riskConfig: RiskConfig = {
            ...DEFAULT_RISK_CONFIG,
            ...(configDoc ? (configDoc as unknown as Partial<RiskConfig>) : {}),
            dryRun: isDryRun,
            simulatedBalanceUsdc: initialCapital,
        };

        if (this.metadataService) {
            this.metadataService.applyCachedMetadata(
                filledTrades as unknown as PositionMetadataFields[]
            );
            this.metadataService.applyCachedMetadata(
                legacyRejectedTrades as unknown as PositionMetadataFields[]
            );
            this.metadataService.applyCachedMetadata(
                closedPositions as unknown as PositionMetadataFields[]
            );
            this.metadataService.applyCachedMetadata(
                openPositions as unknown as PositionMetadataFields[]
            );
        }

        return {
            targets: targets as unknown as TimelineTargetDoc[],
            filledTrades: filledTrades as unknown as TimelineTradeDoc[],
            legacyRejectedTrades: legacyRejectedTrades as unknown as TimelineTradeDoc[],
            closedPositions: closedPositions as unknown as TimelinePositionDoc[],
            openPositions: openPositions as unknown as TimelinePositionDoc[],
            initialCapital,
            riskConfig,
        };
    }

    private async computePrecomputedPass1(
        model: Model<WhaleTradeDocument>,
        dryFilter: Record<string, unknown>
    ): Promise<PrecomputedPass1Summary> {
        interface AggResRow {
            _id: { c?: string; o?: string };
            status?: string;
            payout?: number;
            resolvedAt?: unknown;
        }
        interface AggLastBuyRow {
            _id: { t?: string; c?: string; o?: string };
            maxTs?: number;
        }
        interface AggPriceRow {
            _id: { c?: string; o?: string };
            p?: number;
        }

        const toMsLocal = (raw: unknown): number => {
            if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
                return raw < 100_000_000_000 ? raw * 1000 : raw;
            }
            if (raw instanceof Date) return raw.getTime();
            if (typeof raw === "string") {
                const parsed = Date.parse(raw);
                return Number.isFinite(parsed) ? parsed : 0;
            }
            return 0;
        };

        const [resRows, lastBuyRows, priceRows, replicatedDocs, oldestDocs] = await Promise.all([
            model.aggregate<AggResRow>([
                {
                    $match: {
                        ...dryFilter,
                        conditionId: { $exists: true, $ne: "" },
                        resolutionStatus: { $exists: true, $ne: "OPEN" },
                    },
                },
                {
                    $group: {
                        _id: { c: "$conditionId", o: { $ifNull: ["$outcomeLabel", "Yes"] } },
                        status: { $first: "$resolutionStatus" },
                        payout: { $first: "$payoutPricePerShare" },
                        resolvedAt: { $first: "$resolvedAt" },
                    },
                },
            ]),
            model.aggregate<AggLastBuyRow>([
                {
                    $match: {
                        ...dryFilter,
                        side: "BUY",
                        conditionId: { $exists: true, $ne: "" },
                        detectedAt: { $gt: 0 },
                    },
                },
                {
                    $group: {
                        _id: {
                            t: "$targetAddress",
                            c: "$conditionId",
                            o: { $ifNull: ["$outcomeLabel", "Yes"] },
                        },
                        maxTs: { $max: "$detectedAt" },
                    },
                },
            ]),
            model.aggregate<AggPriceRow>(
                [
                    {
                        $match: {
                            ...dryFilter,
                            conditionId: { $exists: true, $ne: "" },
                            $or: [
                                { currentMarketPrice: { $gt: 0, $lt: 1 } },
                                { price: { $gt: 0, $lt: 1 } },
                            ],
                        },
                    },
                    { $sort: { detectedAt: -1 } },
                    {
                        $group: {
                            _id: { c: "$conditionId", o: { $ifNull: ["$outcomeLabel", "Yes"] } },
                            p: {
                                $first: {
                                    $cond: [
                                        {
                                            $and: [
                                                { $gt: ["$currentMarketPrice", 0] },
                                                { $lt: ["$currentMarketPrice", 1] },
                                            ],
                                        },
                                        "$currentMarketPrice",
                                        "$price",
                                    ],
                                },
                            },
                        },
                    },
                ],
                { allowDiskUse: true }
            ),
            withOptionalSelect(model.find({ ...dryFilter, botAction: "REPLICATED" }), {
                _id: 0,
                detectedTradeId: 1,
            })
                .lean()
                .exec(),
            withOptionalSelect(model.find({ ...dryFilter }), { _id: 0, detectedAt: 1 })
                .sort({ detectedAt: 1 })
                .limit(1)
                .lean()
                .exec(),
        ]);

        const resolutionByMarket = new Map<string, MarketResolutionSnapshot>();
        for (const r of resRows) {
            const c = r._id?.c?.trim().toLowerCase();
            if (!c || !r.status || r.status === "OPEN") continue;
            const o = (r._id?.o || "Yes").trim().toLowerCase();
            const key = `${c}::${o}`;
            if (resolutionByMarket.has(key)) continue;
            const payout =
                r.payout !== undefined && r.payout !== null
                    ? Number(r.payout)
                    : r.status === "RESOLVED_WIN"
                      ? 1
                      : r.status === "RESOLVED_LOSS"
                        ? 0
                        : 0.5;
            resolutionByMarket.set(key, {
                status: r.status as MarketResolutionSnapshot["status"],
                payoutPricePerShare: payout,
                resolvedAt: toMsLocal(r.resolvedAt),
            });
        }

        const lastBuyTsByWhaleBucket = new Map<string, number>();
        for (const r of lastBuyRows) {
            const t = r._id?.t?.trim().toLowerCase();
            const c = r._id?.c?.trim().toLowerCase();
            const ts = toMsLocal(r.maxTs);
            if (!t || !c || ts <= 0) continue;
            const o = (r._id?.o || "Yes").trim().toLowerCase();
            const key = `${t}::${c}::${o}`;
            const prev = lastBuyTsByWhaleBucket.get(key) ?? 0;
            if (ts > prev) lastBuyTsByWhaleBucket.set(key, ts);
        }

        const currentPriceByMarket = new Map<string, number>();
        for (const r of priceRows) {
            const c = r._id?.c?.trim().toLowerCase();
            const price = Number(r.p ?? 0);
            if (!c || !(price > 0 && price < 1)) continue;
            const o = (r._id?.o || "Yes").trim().toLowerCase();
            currentPriceByMarket.set(`${c}::${o}`, price);
        }

        const replicatedDetectedIds = new Set<string>();
        for (const d of replicatedDocs) {
            const id = (d as { detectedTradeId?: string }).detectedTradeId;
            if (id) replicatedDetectedIds.add(id);
        }

        const oldestTs = toMsLocal(
            (oldestDocs[0] as { detectedAt?: unknown } | undefined)?.detectedAt
        );

        return {
            earliestEventTs: oldestTs,
            replicatedDetectedIds,
            resolutionByMarket,
            currentPriceByMarket,
            lastBuyTsByWhaleBucket,
        };
    }

    private async hydrateWhaleMarkerDetails(
        model: Model<WhaleTradeDocument>,
        snapshots: Map<string, PerformanceDashboardResponse>
    ): Promise<void> {
        const ids = new Set<string>();
        const extractId = (key: string, kind: string): string | null => {
            if (!key.startsWith("wt_")) return null;
            const suffix = `_${kind}`;
            if (!key.endsWith(suffix)) return null;
            const id = key.slice(3, key.length - suffix.length);
            return id || null;
        };

        for (const snap of snapshots.values()) {
            for (const marker of snap.markers) {
                if (marker.kind === "REJECTED" || marker.kind === "WHALE_ONLY") {
                    const id = extractId(marker.key, marker.kind);
                    if (id) ids.add(id);
                }
            }
        }
        if (ids.size === 0) return;

        const docs = await withOptionalSelect(
            model.find({ detectedTradeId: { $in: Array.from(ids) } }),
            {
                _id: 0,
                detectedTradeId: 1,
                conditionId: 1,
                marketQuestion: 1,
                eventTitle: 1,
                groupItemTitle: 1,
                outcomeLabel: 1,
                rejectionReason: 1,
            }
        )
            .lean()
            .exec();

        const byId = new Map<
            string,
            {
                conditionId?: string;
                marketQuestion?: string;
                eventTitle?: string;
                groupItemTitle?: string;
                outcomeLabel?: string;
                rejectionReason?: string;
            }
        >();
        for (const raw of docs) {
            const d = raw as {
                detectedTradeId?: string;
                conditionId?: string;
                marketQuestion?: string;
                eventTitle?: string;
                groupItemTitle?: string;
                outcomeLabel?: string;
                rejectionReason?: string;
            };
            if (!d.detectedTradeId) continue;
            if (this.metadataService) {
                this.metadataService.applyCachedMetadata([d as PositionMetadataFields]);
            }
            byId.set(d.detectedTradeId, d);
        }

        for (const snap of snapshots.values()) {
            for (const marker of snap.markers) {
                if (marker.kind !== "REJECTED" && marker.kind !== "WHALE_ONLY") continue;
                const id = extractId(marker.key, marker.kind);
                if (!id) continue;
                const detail = byId.get(id);
                if (!detail) continue;
                const m = marker as typeof marker & {
                    groupItemTitle?: string;
                    eventTitle?: string;
                };
                if (detail.marketQuestion) m.marketQuestion = detail.marketQuestion;
                if (detail.outcomeLabel) m.outcomeLabel = detail.outcomeLabel;
                if (detail.groupItemTitle) m.groupItemTitle = detail.groupItemTitle;
                if (detail.eventTitle) m.eventTitle = detail.eventTitle;
                if (detail.rejectionReason) m.rejectionReason = detail.rejectionReason;
            }
        }
    }

    private async computePerformanceDashboardsStreaming(
        isDryRun: boolean,
        queries: readonly PerformanceDashboardQueryParsed[]
    ) {
        const model = this.whaleTradeModel;
        if (!model) {
            throw new Error("whaleTradeModel indisponible pour le streaming");
        }
        const dryFilter = buildDryRunFilter(isDryRun);
        const useAggPass1 = typeof model.aggregate === "function";
        const tStart = Date.now();

        const [shared, precomputedPass1] = await Promise.all([
            this.loadSharedPerformanceInputs(isDryRun),
            useAggPass1
                ? this.computePrecomputedPass1(model, dryFilter)
                : Promise.resolve(undefined),
        ]);
        const pass1DoneAt = Date.now();

        const result = await buildPerformanceDashboardsStreaming({
            targets: shared.targets,
            filledTrades: shared.filledTrades,
            legacyRejectedTrades: shared.legacyRejectedTrades,
            closedPositions: shared.closedPositions,
            openPositions: shared.openPositions,
            initialCapital: shared.initialCapital,
            riskConfig: shared.riskConfig,
            precomputedPass1,
            queries: queries.map((query) => ({
                key: buildPerformanceDashboardCacheKey(isDryRun, query),
                query,
            })),
            enrichMarkerMetadata: this.metadataService
                ? (item) => {
                      this.metadataService?.applyCachedMetadata([item as PositionMetadataFields]);
                  }
                : undefined,
            openPass1WhaleCursor: () =>
                iterateLeanCursor<StreamPass1WhaleTradeDoc>(() => {
                    const q = withOptionalSelect(
                        model.find({ ...dryFilter }),
                        WHALE_PASS1_PROJECTION
                    ).lean() as unknown as {
                        cursor(opts: {
                            batchSize: number;
                        }): CloseableAsyncCursor<StreamPass1WhaleTradeDoc>;
                    };
                    return q.cursor({ batchSize: STREAM_CURSOR_BATCH_SIZE });
                }),
            openPass2WhaleCursor: () =>
                iterateLeanCursor<TimelineWhaleTradeDoc>(() => {
                    const q = withOptionalSelect(
                        model.find({ ...dryFilter }),
                        useAggPass1 ? WHALE_PASS2_SLIM_PROJECTION : WHALE_PASS2_PROJECTION
                    )
                        .sort({ detectedAt: 1 })
                        .lean() as unknown as {
                        cursor(opts: {
                            batchSize: number;
                        }): CloseableAsyncCursor<TimelineWhaleTradeDoc>;
                    };
                    return q.cursor({ batchSize: STREAM_CURSOR_BATCH_SIZE });
                }),
        });
        const pass2DoneAt = Date.now();

        if (useAggPass1) {
            await this.hydrateWhaleMarkerDetails(model, result.snapshots);
        }
        const hydrateDoneAt = Date.now();
        console.log(
            `[MetricsService] Stream refresh: pass1=${pass1DoneAt - tStart}ms pass2=${pass2DoneAt - pass1DoneAt}ms hydrate=${hydrateDoneAt - pass2DoneAt}ms points=${result.totalRawPoints}`
        );

        return result;
    }

    private async computePerformanceBaseData(isDryRun: boolean): Promise<CachedPerformanceBase> {
        const dryFilter = buildDryRunFilter(isDryRun);
        const tradeStatusFilter = this.whaleTradeModel
            ? {
                  $or: [
                      { status: "FILLED" as const },
                      {
                          status: "REJECTED" as const,
                          $or: [
                              { detectedTradeId: { $exists: false } },
                              { detectedTradeId: null },
                              { detectedTradeId: "" },
                          ],
                      },
                  ],
              }
            : { status: { $in: ["FILLED" as const, "REJECTED" as const] } };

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
                withOptionalSelect(this.tradeModel.find({ ...tradeStatusFilter, ...dryFilter }), {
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
                })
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
            : Number(configDoc?.simulatedBalanceUsdc ?? DEFAULT_RISK_CONFIG.simulatedBalanceUsdc);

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

    private async getOrComputePerformanceBase(isDryRun: boolean): Promise<CachedPerformanceBase> {
        const existingFlight = this.inFlightPerformanceBaseByMode.get(isDryRun);
        if (existingFlight) {
            return await existingFlight;
        }
        const startGen = this.cacheGeneration;
        const flight = this.computePerformanceBaseData(isDryRun)
            .then((data) => {
                if (!this.cacheService && this.cacheGeneration === startGen) {
                    this.cachedPerformanceBase = data;
                }
                return data;
            })
            .finally(() => {
                if (this.inFlightPerformanceBaseByMode.get(isDryRun) === flight) {
                    this.inFlightPerformanceBaseByMode.delete(isDryRun);
                }
            });
        this.inFlightPerformanceBaseByMode.set(isDryRun, flight);
        return await flight;
    }

    private async getCachedPerformanceBase(): Promise<CachedPerformanceBase> {
        const now = Date.now();
        const isDryRun = resolveEffectiveDryRun(this.eventsGateway);
        if (
            !this.cacheService &&
            this.cachedPerformanceBase &&
            this.cachedPerformanceBase.isDryRun === isDryRun &&
            this.cachedPerformanceBase.expiresAt > now
        ) {
            return this.cachedPerformanceBase;
        }
        return await this.getOrComputePerformanceBase(isDryRun);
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
        return (await this.getPerformanceDashboardWithMeta(query)).data;
    }

    async getPerformanceDashboardWithMeta(
        query: PerformanceDashboardQueryParsed
    ): Promise<CachedResultWithMeta<PerformanceDashboardResponse>> {
        if (!this.cacheService) {
            const base = await this.getCachedPerformanceBase();
            const data = buildPerformanceDashboard({
                rawPoints: base.rawPoints,
                targets: base.targets,
                query,
                initialCapital: base.initialCapital,
            });
            return { data, cacheStatus: "BYPASS" };
        }

        const isDryRun = resolveEffectiveDryRun(this.eventsGateway);
        this.recordModeAccess(isDryRun);
        this.registerActiveDashboardQuery(query);

        if (this.pendingInvalidation) {
            await this.pendingInvalidation;
        }

        const key = buildPerformanceDashboardCacheKey(isDryRun, query);
        const cached = await this.cacheService.getJson<PerformanceDashboardResponse>(key);
        if (cached !== null) {
            return {
                data: cached,
                cacheStatus: "HIT",
                updatedAt: this.lastMetaByMode.get(isDryRun)?.updatedAt,
            };
        }

        if (!this.cacheService.isRedisConnected()) {
            const compact = this.compactDashboardSnapshots.get(key);
            if (compact && compact.expiresAt > Date.now()) {
                return {
                    data: compact.data,
                    cacheStatus: "HIT",
                    updatedAt: compact.updatedAt ?? this.lastMetaByMode.get(isDryRun)?.updatedAt,
                };
            }
        }

        const existingFlight = this.inFlightDashboardSnapshots.get(key);
        if (existingFlight) {
            const data = await existingFlight;
            return {
                data,
                cacheStatus: "MISS",
                updatedAt: this.lastMetaByMode.get(isDryRun)?.updatedAt,
            };
        }

        const startGen = this.cacheGeneration;
        const flight = (
            this.canStreamWhaleTrades(isDryRun)
                ? this.computePerformanceDashboardsStreaming(isDryRun, [query]).then((res) => {
                      const snapshot = res.snapshots.get(key);
                      if (!snapshot) {
                          throw new Error(`Snapshot manquant pour la clé ${key}`);
                      }
                      return snapshot;
                  })
                : this.getOrComputePerformanceBase(isDryRun).then((base) =>
                      buildPerformanceDashboard({
                          rawPoints: base.rawPoints,
                          targets: base.targets,
                          query,
                          initialCapital: base.initialCapital,
                      })
                  )
        )
            .then(async (snapshot) => {
                if (this.cacheService && this.cacheGeneration === startGen && !this.destroyed) {
                    const ttlSeconds = this.cacheConfig.metricsCacheTtlSeconds;
                    await this.cacheService.setJson(key, snapshot, ttlSeconds);
                    this.storeCompactSnapshot(
                        key,
                        snapshot,
                        this.lastMetaByMode.get(isDryRun)?.updatedAt,
                        ttlSeconds
                    );
                }
                return snapshot;
            })
            .finally(() => {
                if (this.inFlightDashboardSnapshots.get(key) === flight) {
                    this.inFlightDashboardSnapshots.delete(key);
                }
            });

        this.inFlightDashboardSnapshots.set(key, flight);
        const data = await flight;
        return {
            data,
            cacheStatus: "MISS",
            updatedAt: this.lastMetaByMode.get(isDryRun)?.updatedAt,
        };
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
