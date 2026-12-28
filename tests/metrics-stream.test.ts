import { assertEquals, assertExists } from "jsr:@std/assert@1";
import {
    DEFAULT_RISK_CONFIG,
    type PerformanceDashboardQueryParsed,
    type RiskConfig,
} from "@lotso-trading/shared";
import type { Model } from "mongoose";
import { buildPerformanceDashboard } from "../src/common/utils/performance-downsampler.util.ts";
import {
    buildPerformanceTimeline,
    type TimelinePositionDoc,
    type TimelineTargetDoc,
    type TimelineTradeDoc,
    type TimelineWhaleTradeDoc,
} from "../src/common/utils/performance-history.util.ts";
import {
    buildPerformanceDashboardsStreaming,
    type StreamPass1WhaleTradeDoc,
} from "../src/common/utils/performance-stream-builder.util.ts";
import type { ConfigDocument } from "../src/database/schemas/config.schema.ts";
import type { PositionDocument } from "../src/database/schemas/position.schema.ts";
import type { TargetDocument } from "../src/database/schemas/target.schema.ts";
import type { TradeDocument } from "../src/database/schemas/trade.schema.ts";
import type { WhaleTradeDocument } from "../src/database/schemas/whale-trade.schema.ts";
import { RedisCacheService } from "../src/modules/cache/redis-cache.service.ts";
import type { EventsGateway } from "../src/modules/gateway/events.gateway.ts";
import {
    buildPerformanceDashboardCacheKey,
    MetricsService,
} from "../src/modules/metrics/metrics.service.ts";

async function* toAsyncIterable<T>(items: readonly T[]): AsyncIterable<T> {
    for (const item of items) {
        yield item;
    }
}

Deno.test("buildPerformanceDashboardsStreaming - parité avec buildPerformanceTimeline + buildPerformanceDashboard", async () => {
    const nowMs = Date.UTC(2026, 11, 20, 14, 0, 0);
    const h = 3_600_000;
    const targets: TimelineTargetDoc[] = [
        { address: "0xWhaleA", alias: "Alpha" },
        { address: "0xWhaleB", alias: "Beta" },
    ];
    const whaleTrades: TimelineWhaleTradeDoc[] = [
        {
            detectedTradeId: "wt-1",
            targetAddress: "0xWhaleA",
            conditionId: "cond-1",
            marketQuestion: "Will A win?",
            outcomeLabel: "Yes",
            side: "BUY",
            price: 0.4,
            sizeShares: 100,
            sizeUsdc: 40,
            detectedAt: nowMs - 10 * h,
            botAction: "REPLICATED",
            botTradeId: "tr-1",
            resolutionStatus: "RESOLVED_WIN",
            payoutPricePerShare: 1,
            resolvedAt: nowMs - 5 * h,
        },
        {
            detectedTradeId: "wt-2",
            targetAddress: "0xWhaleB",
            conditionId: "cond-2",
            marketQuestion: "Will B win?",
            outcomeLabel: "No",
            side: "BUY",
            price: 0.6,
            sizeShares: 50,
            sizeUsdc: 30,
            detectedAt: nowMs - 8 * h,
            botAction: "REJECTED",
            rejectionReason: "SLIPPAGE_TROP_ELEVE",
            rejectionCategory: "SLIPPAGE",
            intendedOrderUsdc: 20,
            intendedShares: 33.33,
            resolutionStatus: "RESOLVED_LOSS",
            payoutPricePerShare: 0,
            resolvedAt: nowMs - 4 * h,
        },
        {
            detectedTradeId: "wt-3",
            targetAddress: "0xWhaleA",
            conditionId: "cond-3",
            marketQuestion: "Will C win?",
            outcomeLabel: "Yes",
            side: "BUY",
            price: 0.5,
            sizeShares: 20,
            sizeUsdc: 10,
            detectedAt: nowMs - 2 * h,
            botAction: "REJECTED",
            rejectionReason: "CAPITAL_INSUFFISANT",
            rejectionCategory: "CAPITAL_BALANCE",
            intendedOrderUsdc: 10,
            intendedShares: 20,
            resolutionStatus: "RESOLVED_WIN",
            payoutPricePerShare: 1,
            resolvedAt: nowMs - 30 * 60_000,
        },
        {
            detectedTradeId: "wt-4",
            targetAddress: "0xWhaleB",
            conditionId: "cond-4",
            marketQuestion: "Open market?",
            outcomeLabel: "Yes",
            side: "BUY",
            price: 0.5,
            sizeShares: 40,
            sizeUsdc: 20,
            detectedAt: nowMs - 45 * 60_000,
            botAction: "SKIPPED_SELL",
            resolutionStatus: "OPEN",
            currentMarketPrice: 0.75,
        },
    ];

    const filledTrades: TimelineTradeDoc[] = [
        {
            tradeId: "tr-1",
            detectedTradeId: "wt-1",
            targetAddress: "0xWhaleA",
            conditionId: "cond-1",
            outcomeLabel: "Yes",
            marketQuestion: "Will A win?",
            side: "BUY",
            executedPrice: 0.4,
            shares: 25,
            costUsdc: 10,
            status: "FILLED",
            executedAt: nowMs - 10 * h + 1_000,
        },
        {
            tradeId: "tr-orphan",
            targetAddress: "0xWhaleA",
            conditionId: "cond-1",
            outcomeLabel: "Yes",
            marketQuestion: "Will A win?",
            side: "BUY",
            executedPrice: 0.45,
            shares: 10,
            costUsdc: 4.5,
            status: "FILLED",
            executedAt: nowMs - 9 * h,
        },
    ];

    const closedPositions: TimelinePositionDoc[] = [
        {
            conditionId: "cond-1",
            outcomeLabel: "Yes",
            marketQuestion: "Will A win?",
            targetAddress: "0xWhaleA",
            status: "CLOSED",
            closeReason: "RESOLVED_WIN",
            totalShares: 35,
            totalInvestedUsdc: 14.5,
            settledPayoutUsdc: 35,
            realizedPnlUsdc: 20.5,
            closedAt: nowMs - 5 * h,
        },
    ];

    const openPositions: TimelinePositionDoc[] = [
        {
            conditionId: "cond-4",
            outcomeLabel: "Yes",
            marketQuestion: "Open market?",
            targetAddress: "0xWhaleB",
            status: "OPEN",
            totalShares: 10,
            totalInvestedUsdc: 5,
            currentMarketPrice: 0.75,
            currentMarketValueUsdc: 7.5,
        },
    ];

    const initialCapital = 100;
    const riskConfig: RiskConfig = {
        ...DEFAULT_RISK_CONFIG,
        dryRun: true,
        simulatedBalanceUsdc: initialCapital,
    };

    const rawPoints = buildPerformanceTimeline({
        targets,
        trades: filledTrades,
        closedPositions,
        openPositions,
        whaleTrades,
        initialCapital,
        riskConfig,
        nowMs,
    });

    const queries: PerformanceDashboardQueryParsed[] = [
        { period: "ALL", targetAddress: "ALL", maxPoints: 200, maxMarkers: 60 },
        { period: "24H", targetAddress: "ALL", maxPoints: 200, maxMarkers: 60 },
        { period: "1H", targetAddress: "ALL", maxPoints: 200, maxMarkers: 60 },
        {
            period: "ALL",
            targetAddress: "0xWhaleB",
            categories: "SLIPPAGE",
            maxPoints: 200,
            maxMarkers: 60,
        },
    ];

    const streamed = await buildPerformanceDashboardsStreaming({
        targets,
        filledTrades,
        legacyRejectedTrades: [],
        closedPositions,
        openPositions,
        initialCapital,
        riskConfig,
        nowMs,
        queries: queries.map((query, idx) => ({ key: `q${idx}`, query })),
        openPass1WhaleCursor: () =>
            toAsyncIterable<StreamPass1WhaleTradeDoc>(
                whaleTrades.map((wt) => ({
                    detectedTradeId: wt.detectedTradeId,
                    botAction: wt.botAction,
                    targetAddress: wt.targetAddress,
                    conditionId: wt.conditionId,
                    outcomeLabel: wt.outcomeLabel,
                    side: wt.side,
                    price: wt.price,
                    detectedAt: wt.detectedAt,
                    resolutionStatus: wt.resolutionStatus,
                    payoutPricePerShare: wt.payoutPricePerShare,
                    currentMarketPrice: wt.currentMarketPrice,
                    resolvedAt: wt.resolvedAt,
                }))
            ),
        openPass2WhaleCursor: () => toAsyncIterable(whaleTrades),
    });

    assertEquals(streamed.totalRawPoints, rawPoints.length);

    for (let i = 0; i < queries.length; i++) {
        const q = queries[i];
        if (!q) continue;
        const expected = buildPerformanceDashboard({
            rawPoints,
            targets,
            query: q,
            initialCapital,
            nowMs,
        });
        const actual = streamed.snapshots.get(`q${i}`);
        assertExists(actual);
        assertEquals(actual.totalRawPoints, expected.totalRawPoints, `q${i} totalRawPoints`);
        assertEquals(actual.rejectionSummary, expected.rejectionSummary, `q${i} rejectionSummary`);
        assertEquals(actual.whaleBreakdown, expected.whaleBreakdown, `q${i} whaleBreakdown`);
        assertEquals(
            actual.series[actual.series.length - 1],
            expected.series[expected.series.length - 1],
            `q${i} final series point`
        );
        assertEquals(
            actual.markers.map((m) => m.key),
            expected.markers.map((m) => m.key),
            `q${i} marker keys`
        );
    }
});

Deno.test("MetricsService - utilise le streaming cursor sans matérialiser whaleTrades via .exec()", async () => {
    const now = Date.now();
    let whaleExecCalls = 0;
    let whaleCursorCalls = 0;

    const makeQuery = <T>(rows: T, opts?: { onExec?: () => void; onCursor?: () => void }) => {
        const q = {
            select: () => q,
            sort: () => q,
            lean: () => q,
            exec: () => {
                opts?.onExec?.();
                return Promise.resolve(rows);
            },
            cursor: () => {
                opts?.onCursor?.();
                return toAsyncIterable(Array.isArray(rows) ? rows : []);
            },
        };
        return q;
    };

    const whaleRows = [
        {
            detectedTradeId: "wt-s1",
            botAction: "REJECTED",
            targetAddress: "0xabc",
            conditionId: "c-1",
            outcomeLabel: "Yes",
            side: "BUY",
            price: 0.5,
            sizeShares: 10,
            sizeUsdc: 5,
            detectedAt: now - 10_000,
            resolutionStatus: "OPEN",
        },
    ];

    const tradeModel = {
        find: () => makeQuery([]),
        aggregate: () => Promise.resolve([]),
        countDocuments: () => ({ exec: () => Promise.resolve(0) }),
    } as unknown as Model<TradeDocument>;
    const positionModel = {
        find: () => makeQuery([]),
        aggregate: () => Promise.resolve([]),
    } as unknown as Model<PositionDocument>;
    const targetModel = {
        find: () => makeQuery([{ address: "0xabc", alias: "WhaleABC" }]),
        countDocuments: () => ({ exec: () => Promise.resolve(1) }),
    } as unknown as Model<TargetDocument>;
    const configModel = {
        findOne: () => makeQuery({ key: "singleton", simulatedBalanceUsdc: 100 }),
        updateOne: () => ({ exec: () => Promise.resolve({}) }),
    } as unknown as Model<ConfigDocument>;
    const whaleTradeModel = {
        find: () =>
            makeQuery(whaleRows, {
                onExec: () => {
                    whaleExecCalls++;
                },
                onCursor: () => {
                    whaleCursorCalls++;
                },
            }),
    } as unknown as Model<WhaleTradeDocument>;

    const gateway = {
        isDryRun: () => true,
        getCachedDryRun: () => true,
        broadcast: () => undefined,
        onBroadcast: () => () => undefined,
    } as unknown as EventsGateway;

    const cache = new RedisCacheService({ redisUrl: "" });
    const service = new MetricsService(
        tradeModel,
        positionModel,
        targetModel,
        configModel,
        gateway,
        whaleTradeModel,
        undefined,
        cache
    );

    await service.triggerBackgroundRefresh("test-stream");

    assertEquals(whaleExecCalls, 0);
    assertEquals(whaleCursorCalls, 2); // Pass 1 + Pass 2

    const cachedAll = await cache.getJson(
        buildPerformanceDashboardCacheKey(true, {
            period: "ALL",
            targetAddress: "ALL",
            maxPoints: 200,
            maxMarkers: 60,
        })
    );
    assertExists(cachedAll);
    service.onModuleDestroy();
    await cache.onModuleDestroy();
});

Deno.test("buildPerformanceDashboardsStreaming - résout le PnL baleine avec casse conditionId différente et timestamps en secondes", async () => {
    const nowSec = Math.floor(Date.UTC(2026, 11, 20, 14, 0, 0) / 1000);
    const nowMs = nowSec * 1000;
    const whaleTrades: TimelineWhaleTradeDoc[] = [
        {
            detectedTradeId: "wt-case-1",
            targetAddress: "0xWhaleA",
            conditionId: "0xAbCdEf",
            outcomeLabel: "Yes",
            side: "BUY",
            price: 0.5,
            sizeShares: 100,
            sizeUsdc: 50,
            detectedAt: nowSec - 3600,
            botAction: "REJECTED",
            resolutionStatus: "OPEN",
        },
    ];
    const closedPositions: TimelinePositionDoc[] = [
        {
            conditionId: "0xabcdef",
            outcomeLabel: "Yes",
            status: "CLOSED",
            closeReason: "RESOLVED_WIN",
            totalShares: 10,
            settledPayoutUsdc: 10,
            realizedPnlUsdc: 5,
            closedAt: nowSec - 600,
        },
    ];
    const res = await buildPerformanceDashboardsStreaming({
        targets: [{ address: "0xWhaleA", alias: "Alpha" }],
        filledTrades: [],
        legacyRejectedTrades: [],
        closedPositions,
        openPositions: [],
        initialCapital: 100,
        nowMs,
        queries: [
            {
                key: "all",
                query: { period: "ALL", targetAddress: "ALL", maxPoints: 200, maxMarkers: 60 },
            },
        ],
        openPass1WhaleCursor: () =>
            toAsyncIterable<StreamPass1WhaleTradeDoc>(
                whaleTrades.map((wt) => ({
                    detectedTradeId: wt.detectedTradeId,
                    botAction: wt.botAction,
                    targetAddress: wt.targetAddress,
                    conditionId: wt.conditionId,
                    outcomeLabel: wt.outcomeLabel,
                    side: wt.side,
                    price: wt.price,
                    detectedAt: wt.detectedAt,
                    resolutionStatus: wt.resolutionStatus,
                }))
            ),
        openPass2WhaleCursor: () => toAsyncIterable(whaleTrades),
    });

    const snap = res.snapshots.get("all");
    assertExists(snap);
    assertEquals(snap.whaleBreakdown[0]?.whalePnlUsdc, 50);
    assertEquals(snap.series[snap.series.length - 1]?.whalePnlUsdc, 50);
});

Deno.test("buildPerformanceDashboardsStreaming - precomputedPass1 saute openPass1WhaleCursor et enrichMarkerMetadata reste paresseux", async () => {
    const nowMs = Date.UTC(2026, 11, 20, 14, 0, 0);
    const whaleTrades: TimelineWhaleTradeDoc[] = Array.from({ length: 120 }, (_, i) => ({
        detectedTradeId: `wt-lazy-${i}`,
        targetAddress: "0xWhaleA",
        conditionId: `cond-${i}`,
        marketQuestion: `Q${i}`,
        outcomeLabel: "Yes",
        side: "BUY" as const,
        price: 0.5,
        sizeShares: 10,
        sizeUsdc: 5,
        detectedAt: nowMs - (120 - i) * 60_000,
        botAction: "REJECTED" as const,
        rejectionCategory: "SLIPPAGE" as const,
        intendedOrderUsdc: 5,
        intendedShares: 10,
        resolutionStatus: "OPEN" as const,
    }));

    let pass1Calls = 0;
    let enrichCalls = 0;
    const lastBuyTsByWhaleBucket = new Map<string, number>();
    for (const wt of whaleTrades) {
        lastBuyTsByWhaleBucket.set(
            `${wt.targetAddress.toLowerCase()}::${wt.conditionId.toLowerCase()}::yes`,
            wt.detectedAt
        );
    }

    const res = await buildPerformanceDashboardsStreaming({
        targets: [{ address: "0xWhaleA", alias: "Alpha" }],
        filledTrades: [],
        legacyRejectedTrades: [],
        closedPositions: [],
        openPositions: [],
        initialCapital: 100,
        nowMs,
        precomputedPass1: {
            earliestEventTs: nowMs - 120 * 60_000,
            replicatedDetectedIds: new Set<string>(),
            resolutionByMarket: new Map(),
            currentPriceByMarket: new Map(),
            lastBuyTsByWhaleBucket,
        },
        enrichMarkerMetadata: () => {
            enrichCalls++;
        },
        queries: [
            {
                key: "1h",
                query: { period: "1H", targetAddress: "ALL", maxPoints: 200, maxMarkers: 12 },
            },
            {
                key: "all",
                query: { period: "ALL", targetAddress: "ALL", maxPoints: 200, maxMarkers: 12 },
            },
        ],
        openPass1WhaleCursor: () => {
            pass1Calls++;
            return toAsyncIterable<StreamPass1WhaleTradeDoc>([]);
        },
        openPass2WhaleCursor: () => toAsyncIterable(whaleTrades),
    });

    assertEquals(pass1Calls, 0);
    // 120 events x 2 accumulators = 240 potentiels appels ; avec matérialisation paresseuse, très largement inférieur
    assertEquals(enrichCalls <= 48, true);
    assertEquals(res.snapshots.get("1h")?.markers.length, 12);
    assertEquals(res.snapshots.get("all")?.markers.length, 12);
    assertEquals(res.totalRawPoints, 121);
});
