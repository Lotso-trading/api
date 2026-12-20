import "reflect-metadata";
import { assertEquals, assertLess } from "jsr:@std/assert";
import type { Model } from "mongoose";
import { PolymarketMetadataService } from "../src/common/services/polymarket-metadata.service.ts";
import {
    ExtendedAddTargetInputSchema,
    ExtendedUpdateRiskConfigInputSchema,
    ExtendedUpdateTargetInputSchema,
} from "../src/common/utils/risk-extension.util.ts";
import type { ConfigDocument } from "../src/database/schemas/config.schema.ts";
import { type PositionDocument, PositionSchema } from "../src/database/schemas/position.schema.ts";
import type { TargetDocument } from "../src/database/schemas/target.schema.ts";
import { type TradeDocument, TradeSchema } from "../src/database/schemas/trade.schema.ts";
import {
    type WhaleTradeDocument,
    WhaleTradeSchema,
} from "../src/database/schemas/whale-trade.schema.ts";
import { BotConfigService } from "../src/modules/config/config.service.ts";
import { EventsGateway } from "../src/modules/gateway/events.gateway.ts";
import { MetricsService } from "../src/modules/metrics/metrics.service.ts";
import type { DiscordNotifierService } from "../src/modules/notifications/discord-notifier.service.ts";
import { PositionsService } from "../src/modules/positions/positions.service.ts";
import { TargetsService } from "../src/modules/targets/targets.service.ts";
import { WhaleTradesService } from "../src/modules/whale-trades/whale-trades.service.ts";

function hasIndexKeys(
    schemaIndexes: Array<[Record<string, unknown>, Record<string, unknown>]>,
    expectedKeys: Record<string, number>
): boolean {
    const expectedJson = JSON.stringify(expectedKeys);
    return schemaIndexes.some(([keys]) => JSON.stringify(keys) === expectedJson);
}

Deno.test("Schémas MongoDB - contiennent les index composés requis sur positions, trades et whale_trades", () => {
    const posIndexes = PositionSchema.indexes();
    assertEquals(
        hasIndexKeys(posIndexes, { status: 1, isDryRun: 1, closedAt: -1, updatedAt: -1 }),
        true
    );
    assertEquals(
        hasIndexKeys(posIndexes, { isDryRun: 1, status: 1, totalShares: 1, updatedAt: -1 }),
        true
    );
    assertEquals(
        hasIndexKeys(posIndexes, {
            status: 1,
            closeReason: 1,
            settleTxHash: 1,
            isDryRun: 1,
            updatedAt: -1,
        }),
        true
    );

    const tradeIndexes = TradeSchema.indexes();
    assertEquals(hasIndexKeys(tradeIndexes, { isDryRun: 1, status: 1, executedAt: -1 }), true);
    assertEquals(hasIndexKeys(tradeIndexes, { isDryRun: 1, executedAt: -1 }), true);
    assertEquals(hasIndexKeys(tradeIndexes, { detectedTradeId: 1, isDryRun: 1, status: 1 }), true);

    const whaleIndexes = WhaleTradeSchema.indexes();
    assertEquals(hasIndexKeys(whaleIndexes, { isDryRun: 1, detectedAt: 1 }), true);
    assertEquals(
        hasIndexKeys(whaleIndexes, { resolutionStatus: 1, isDryRun: 1, detectedAt: -1 }),
        true
    );
});

Deno.test("PolymarketMetadataService & PositionsService - GET /positions est non-bloquant, déduplique inFlight et hydrate depuis le cache", async () => {
    const originalFetch = globalThis.fetch;
    const cid = "0x1111222233334444555566667777888899990000aaaabbbbccccddddeeeeffff";
    const cid2 = "0xaaaabbbbccccddddeeeeffff1111222233334444555566667777888899990000";
    let fetchCount = 0;
    const dbUpdates: Array<{ filter: unknown; set: Record<string, string> }> = [];
    const pendingTimerIds: Array<ReturnType<typeof setTimeout>> = [];

    globalThis.fetch = ((url: string | URL | Request) => {
        fetchCount++;
        const urlStr = String(url);
        return new Promise<Response>((resolve) => {
            const id = setTimeout(() => {
                if (urlStr.includes("gamma-api.polymarket.com/markets?condition_ids=")) {
                    resolve(
                        new Response(
                            JSON.stringify([
                                {
                                    conditionId: cid,
                                    endDate: "2026-12-30T18:00:00Z",
                                    events: [{ slug: "fast-event-slug" }],
                                },
                                {
                                    conditionId: cid2,
                                    endDate: "2026-12-31T18:00:00Z",
                                    events: [{ slug: "fast-event-slug-2" }],
                                },
                            ]),
                            { status: 200 }
                        )
                    );
                } else {
                    resolve(new Response("Not Found", { status: 404 }));
                }
            }, 80);
            pendingTimerIds.push(id);
        });
    }) as typeof fetch;

    try {
        const metadataService = new PolymarketMetadataService();

        // 1. Single-flight sur 5 appels parallèles pour le même conditionId (1 CLOB + 1 Gamma max)
        const parallelResults = await Promise.all([
            metadataService.resolveMarketMetadata(cid),
            metadataService.resolveMarketMetadata(cid),
            metadataService.resolveMarketMetadata(cid),
            metadataService.resolveMarketMetadata(cid),
            metadataService.resolveMarketMetadata(cid),
        ]);
        assertEquals(fetchCount, 2);
        for (const r of parallelResults) {
            assertEquals(r.eventSlug, "fast-event-slug");
            assertEquals(r.endDate, "2026-12-30T18:00:00Z");
        }

        // 2. Test GET /positions non-bloquant sur un autre conditionId non encore en cache
        const storedDoc: Record<string, unknown> = {
            _id: "507f1f77bcf86cd799439011",
            positionId: "pos_nonblock_1",
            conditionId: cid2,
            assetAddress: "0x1111111111111111111111111111111111111111",
            marketSlug: "slug-test",
            marketQuestion: "Fast GET?",
            outcomeLabel: "Yes",
            status: "OPEN",
            totalShares: 10,
            avgEntryPrice: 0.5,
            totalInvestedUsdc: 5,
            currentMarketPrice: 0.5,
            currentMarketValueUsdc: 5,
            unrealizedPnlUsdc: 0,
            unrealizedPnlPercent: 0,
            targetAddress: "0x2005d16a84ceefa912d4e380cd32e7ff827875ea",
            openedAt: 1730000000000,
            updatedAt: 1730000000000,
        };

        const mockPositionModel = {
            find: () => ({
                sort: () => ({
                    lean: () => ({
                        exec: () => Promise.resolve([{ ...storedDoc }]),
                    }),
                }),
            }),
            updateOne: (filter: unknown, update: { $set: Record<string, string> }) => {
                dbUpdates.push({ filter, set: update.$set });
                Object.assign(storedDoc, update.$set);
                return Promise.resolve({ modifiedCount: 1 });
            },
        };

        const positionsService = new PositionsService(
            mockPositionModel as unknown as Model<PositionDocument>,
            {} as unknown as Model<TargetDocument>,
            { broadcast: () => {}, getBotDryRun: () => true } as unknown as EventsGateway,
            {} as unknown as DiscordNotifierService,
            metadataService
        );

        const t0 = performance.now();
        const firstRead = await positionsService.findAll();
        const elapsedMs = performance.now() - t0;

        // Ne bloque pas sur les 2x80ms = 160ms d'I/O Polymarket
        assertLess(elapsedMs, 50);
        assertEquals(firstRead.length, 1);

        // Attente explicite du worker de fond pour vérifier la persistance et la propreté des timers
        await metadataService.flushBackgroundEnrichment();
        assertEquals(dbUpdates.length, 1);
        assertEquals(dbUpdates[0]?.set.eventSlug, "fast-event-slug-2");

        // Lecture suivante : zéro nouvel appel réseau, hydratation immédiate
        const fetchBeforeSecond = fetchCount;
        const secondRead = await positionsService.findAll();
        assertEquals(fetchCount, fetchBeforeSecond);
        assertEquals(secondRead[0]?.eventSlug, "fast-event-slug-2");
    } finally {
        for (const id of pendingTimerIds) clearTimeout(id);
        globalThis.fetch = originalFetch;
    }
});

Deno.test("PositionsService.closePosition - n'attend pas un webhook Discord lent", async () => {
    let resolveDiscord: (() => void) | null = null;
    let discordCalled = 0;

    const mockPos = {
        _id: "pos_fast_close",
        positionId: "pos_fast_close",
        conditionId: "0x1234",
        assetAddress: "0x1111111111111111111111111111111111111111",
        marketSlug: "slug-fast",
        marketQuestion: "Fast close?",
        outcomeLabel: "Yes",
        status: "OPEN",
        totalShares: 10,
        avgEntryPrice: 0.5,
        totalInvestedUsdc: 5,
        currentMarketPrice: 0.5,
        currentMarketValueUsdc: 5,
        unrealizedPnlUsdc: 0,
        unrealizedPnlPercent: 0,
        targetAddress: "0x2005d16a84ceefa912d4e380cd32e7ff827875ea",
        openedAt: 1730000000000,
        updatedAt: 1730000000000,
    };

    const mockPositionModel = {
        findOne: () => Promise.resolve(mockPos),
        findOneAndUpdate: (_filter: unknown, update: { $set: Record<string, unknown> }) =>
            Promise.resolve({
                ...mockPos,
                ...update.$set,
                toObject: () => ({ ...mockPos, ...update.$set }),
            }),
    };
    const mockTargetModel = {
        findOne: () => ({ lean: () => ({ exec: () => Promise.resolve({ alias: "RN1" }) }) }),
        updateOne: () => Promise.resolve({ modifiedCount: 1 }),
    };
    const slowNotifier = {
        sendClosedPositionAlert: () => {
            discordCalled++;
            return new Promise<void>((resolve) => {
                resolveDiscord = resolve;
            });
        },
    } as unknown as DiscordNotifierService;

    const service = new PositionsService(
        mockPositionModel as unknown as Model<PositionDocument>,
        mockTargetModel as unknown as Model<TargetDocument>,
        { broadcast: () => {}, getBotDryRun: () => true } as unknown as EventsGateway,
        slowNotifier
    );

    const t0 = performance.now();
    const closed = await service.closePosition("0x1234", {
        closeReason: "RESOLVED_WIN",
        settledPayoutUsdc: 10,
    });
    const elapsedMs = performance.now() - t0;

    assertEquals(closed?.status, "CLOSED");
    assertEquals(discordCalled, 1);
    assertLess(elapsedMs, 50);

    (resolveDiscord as (() => void) | null)?.();
});

Deno.test("MetricsService.getPerformanceHistory (?raw=true) - réutilise le cache 30s et s'invalide sur WS", async () => {
    let tradeFindCalls = 0;

    const mockTargetModel = {
        find: () => ({ lean: () => ({ exec: () => Promise.resolve([]) }) }),
    };
    const mockTradeModel = {
        find: () => {
            tradeFindCalls++;
            return {
                sort: () => ({
                    lean: () => ({
                        exec: () => Promise.resolve([]),
                    }),
                }),
            };
        },
    };
    const mockPositionModel = {
        find: () => ({ lean: () => ({ exec: () => Promise.resolve([]) }) }),
    };
    const mockConfigModel = {
        findOne: () => ({
            lean: () => ({ exec: () => Promise.resolve({ simulatedBalanceUsdc: 1000 }) }),
        }),
    };

    const gateway = new EventsGateway();
    const service = new MetricsService(
        mockTradeModel as unknown as Model<TradeDocument>,
        mockPositionModel as unknown as Model<PositionDocument>,
        mockTargetModel as unknown as Model<TargetDocument>,
        mockConfigModel as unknown as Model<ConfigDocument>,
        gateway
    );

    await service.getPerformanceHistory();
    await service.getPerformanceHistory();
    assertEquals(tradeFindCalls, 1);

    gateway.broadcast("position:closed", { conditionId: "0x1" });
    await service.getPerformanceHistory();
    assertEquals(tradeFindCalls, 2);
});

Deno.test("WhaleTradesService.syncResolutions (bulkWrite) & TargetsService isolation isDryRun", async () => {
    let capturedBulkOps: unknown[] = [];
    let capturedUnresolvedFilter: Record<string, unknown> = {};

    const mockWhaleModel = {
        find: (filter: Record<string, unknown>) => {
            if (filter.conditionId) {
                return {
                    lean: () => ({
                        exec: () =>
                            Promise.resolve([
                                { _id: "w1", conditionId: "cond_1", outcomeLabel: "Yes" },
                                { _id: "w2", conditionId: "cond_1", outcomeLabel: "No" },
                            ]),
                    }),
                };
            }
            capturedUnresolvedFilter = filter;
            return {
                sort: () => ({
                    limit: () => ({
                        lean: () => ({ exec: () => Promise.resolve([]) }),
                    }),
                }),
            };
        },
        bulkWrite: (ops: unknown[]) => {
            capturedBulkOps = ops;
            return Promise.resolve({ modifiedCount: ops.length });
        },
    };

    const gateway = {
        broadcast: () => {},
        getBotDryRun: () => false,
    } as unknown as EventsGateway;

    const whaleService = new WhaleTradesService(
        mockWhaleModel as unknown as Model<WhaleTradeDocument>,
        gateway
    );

    await whaleService.findUnresolvedMarkets(10);
    assertEquals(capturedUnresolvedFilter.isDryRun, false);

    const syncRes = await whaleService.syncResolutions({
        items: [
            {
                conditionId: "cond_1",
                isClosed: true,
                resolutionType: "WIN_LOSS",
                winningOutcome: "Yes",
            },
            {
                conditionId: "cond_2",
                isClosed: false,
                currentMarketPrice: 0.72,
            },
        ],
    });
    assertEquals(syncRes.updatedCount, 3);
    assertEquals(capturedBulkOps.length, 3);

    // TargetsService isole l'agrégation selon le mode actif (Live ici)
    let capturedTargetAggMatch: Record<string, unknown> = {};
    const targetsService = new TargetsService(
        {
            find: () => ({ lean: () => ({ exec: () => Promise.resolve([]) }) }),
        } as unknown as Model<TargetDocument>,
        {
            aggregate: (pipeline: Array<{ $match: Record<string, unknown> }>) => {
                capturedTargetAggMatch = pipeline[0]?.$match ?? {};
                return Promise.resolve([]);
            },
        } as unknown as Model<PositionDocument>,
        gateway
    );
    await targetsService.findAll();
    assertEquals(capturedTargetAggMatch.status, "CLOSED");
    assertEquals(capturedTargetAggMatch.isDryRun, false);
});

Deno.test("WhaleTradesService.findUnresolvedMarkets - agrège par marché et effectue une rotation round-robin sans famine", async () => {
    const aggRows = [
        {
            conditionId: "0xfuture2028",
            outcomeLabel: "Yes",
            marketSlug: "future-2028",
            endDate: "2028-01-01T00:00:00Z",
            minDetectedAt: 1000,
        },
        {
            conditionId: "0xpast2026a",
            outcomeLabel: "Yes",
            marketSlug: "past-a",
            endDate: "2026-12-05T00:00:00Z",
            minDetectedAt: 2000,
        },
        {
            conditionId: "0xpast2026b",
            outcomeLabel: "No",
            marketSlug: "past-b",
            endDate: "2026-12-06T00:00:00Z",
            minDetectedAt: 3000,
        },
        {
            conditionId: "0x03111111111111111111111111111100000000000000000000000000",
            outcomeLabel: "Yes",
            marketSlug: "parlay-ignored",
            endDate: "2026-12-04T00:00:00Z",
            minDetectedAt: 500,
        },
    ];

    const mockWhaleModel = {
        aggregate: () => ({
            exec: () => Promise.resolve(aggRows),
        }),
    };

    const whaleService = new WhaleTradesService(
        mockWhaleModel as unknown as Model<WhaleTradeDocument>,
        { broadcast: () => {}, getBotDryRun: () => true } as unknown as EventsGateway
    );

    // 1er appel (limit=2) : priorise les marchés échus les plus anciens (past2026a, past2026b), exclut le parlay
    const firstBatch = await whaleService.findUnresolvedMarkets(2);
    assertEquals(
        firstBatch.map((m) => m.conditionId),
        ["0xpast2026a", "0xpast2026b"]
    );

    // 2e appel (limit=2) : rotation sans famine vers le marché non encore vérifié (future2028) puis reprise
    const secondBatch = await whaleService.findUnresolvedMarkets(2);
    assertEquals(secondBatch[0]?.conditionId, "0xfuture2028");
});

Deno.test("BotConfigService.recordHeartbeat - n'émet config:updated qu'aux dashboards et uniquement en cas de changement d'état", async () => {
    const broadcasts: Array<{ event: string; payload: unknown }> = [];
    const dashboardEvents: Array<{ event: string; payload: unknown }> = [];
    let botVersion: string | null = null;
    let botDryRun: boolean | null = null;
    const presenceListeners: Array<(isOnline: boolean) => void> = [];
    const dryRunListeners: Array<(dryRun: boolean | null) => void> = [];

    const gatewayMock = {
        onBotPresenceChange: (cb: (isOnline: boolean) => void) => {
            presenceListeners.push(cb);
        },
        onBotDryRunChange: (cb: (dryRun: boolean | null) => void) => {
            dryRunListeners.push(cb);
        },
        isBotConnected: () => true,
        getBotVersion: () => botVersion,
        setBotVersion: (v: string | null) => {
            botVersion = v;
        },
        getBotDryRun: () => botDryRun,
        setBotDryRun: (d: boolean | null) => {
            botDryRun = d;
            for (const listener of dryRunListeners) listener(d);
        },
        getConfiguredDryRun: () => false,
        setConfiguredDryRun: () => {},
        broadcast: (event: string, payload: unknown) => {
            broadcasts.push({ event, payload });
        },
        sendToDashboards: (event: string, payload: unknown) => {
            dashboardEvents.push({ event, payload });
        },
    };

    const configDoc: Record<string, unknown> = {
        key: "singleton",
        dryRun: false,
        liveBalanceUsdc: 100,
        liveInitialCapitalUsdc: 100,
    };

    const mockConfigModel = {
        findOne: () => ({
            lean: () => ({ exec: () => Promise.resolve(configDoc) }),
        }),
        updateOne: (_filter: unknown, update: { $set?: Record<string, unknown> }) => {
            if (update.$set) Object.assign(configDoc, update.$set);
            return { exec: () => Promise.resolve({ modifiedCount: 1 }) };
        },
    };

    let metricsBroadcasts = 0;
    const metricsMock = {
        broadcastMetrics: () => {
            metricsBroadcasts++;
            return Promise.resolve();
        },
    };

    const service = new BotConfigService(
        mockConfigModel as unknown as Model<ConfigDocument>,
        gatewayMock as unknown as EventsGateway,
        metricsMock as unknown as MetricsService
    );

    // 1. Premier heartbeat (passage online + dryRun=false + version) -> notifie dashboards uniquement
    await service.recordHeartbeat("1.2.0", false, 100);
    assertEquals(broadcasts.length, 0);
    assertEquals(dashboardEvents.filter((e) => e.event === "config:updated").length >= 1, true);

    const countAfterFirst = dashboardEvents.length;
    const metricsAfterFirst = metricsBroadcasts;

    // 2. Heartbeats répétés sans changement -> 0 émission supplémentaire (aucune boucle possible)
    await service.recordHeartbeat("1.2.0", false, 100);
    await service.recordHeartbeat("1.2.0", false, 100);
    for (const listener of presenceListeners) listener(true);
    assertEquals(broadcasts.length, 0);
    assertEquals(dashboardEvents.length, countAfterFirst);
    assertEquals(metricsBroadcasts, metricsAfterFirst);

    // 3. Changement réel de solde Live -> notifie dashboards + métriques, jamais broadcast bot
    await service.recordHeartbeat("1.2.0", false, 125);
    assertEquals(broadcasts.length, 0);
    assertEquals(dashboardEvents.length, countAfterFirst + 1);
    assertEquals(metricsBroadcasts, metricsAfterFirst + 1);
});

Deno.test("PositionsService - ne convertit pas isDryRun: null en false (mapping et clôture dry-run legacy)", async () => {
    const cidLegacy = "0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef";
    const cidLive = "0xcafebabecafebabecafebabecafebabecafebabecafebabecafebabecafebabe";
    const docs: Array<Record<string, unknown>> = [
        {
            _id: "507f1f77bcf86cd799439021",
            positionId: "pos_legacy_null",
            conditionId: cidLegacy,
            assetAddress: "0x1111111111111111111111111111111111111111",
            marketSlug: "legacy-null-market",
            marketQuestion: "Legacy Null Market?",
            outcomeLabel: "Yes",
            status: "OPEN",
            totalShares: 10,
            avgEntryPrice: 0.5,
            totalInvestedUsdc: 5,
            currentMarketPrice: 0.5,
            currentMarketValueUsdc: 5,
            unrealizedPnlUsdc: 0,
            unrealizedPnlPercent: 0,
            targetAddress: "0x2005d16a84ceefa912d4e380cd32e7ff827875ea",
            openedAt: 1730000000000,
            updatedAt: 1730000000000,
            isDryRun: null,
        },
        {
            _id: "507f1f77bcf86cd799439022",
            positionId: "pos_strict_live",
            conditionId: cidLive,
            assetAddress: "0x2222222222222222222222222222222222222222",
            marketSlug: "live-market",
            marketQuestion: "Live Market?",
            outcomeLabel: "Yes",
            status: "OPEN",
            totalShares: 10,
            avgEntryPrice: 0.5,
            totalInvestedUsdc: 5,
            currentMarketPrice: 0.5,
            currentMarketValueUsdc: 5,
            unrealizedPnlUsdc: 0,
            unrealizedPnlPercent: 0,
            targetAddress: "0x2005d16a84ceefa912d4e380cd32e7ff827875ea",
            openedAt: 1730000000000,
            updatedAt: 1730000000000,
            isDryRun: false,
        },
    ];

    const matchesDryFilter = (docVal: unknown, filterVal: unknown): boolean => {
        if (filterVal === false) return docVal === false;
        if (
            typeof filterVal === "object" &&
            filterVal !== null &&
            "$ne" in filterVal &&
            (filterVal as { $ne: unknown }).$ne === false
        ) {
            return docVal !== false;
        }
        return true;
    };

    const capturedFilters: Array<Record<string, unknown>> = [];
    const mockPositionModel = {
        find: (query: Record<string, unknown>) => ({
            sort: () => ({
                lean: () => ({
                    exec: () =>
                        Promise.resolve(
                            docs.filter(
                                (d) =>
                                    d.status !== "CLOSED" &&
                                    matchesDryFilter(d.isDryRun, query.isDryRun)
                            )
                        ),
                }),
            }),
        }),
        findOne: (query: Record<string, unknown>) => {
            capturedFilters.push(query);
            const match = docs.find(
                (d) =>
                    d.conditionId === query.conditionId &&
                    d.positionId === query.positionId &&
                    d.status !== "CLOSED" &&
                    matchesDryFilter(d.isDryRun, query.isDryRun)
            );
            return Promise.resolve(match ? { ...match } : null);
        },
        findOneAndUpdate: (
            query: Record<string, unknown>,
            update: { $set: Record<string, unknown> }
        ) => {
            const target = docs.find((d) => d._id === query._id && d.status !== "CLOSED");
            if (!target) return Promise.resolve(null);
            Object.assign(target, update.$set);
            return Promise.resolve({
                ...target,
                toObject: () => ({ ...target }),
            });
        },
    };

    const mockTargetModel = {
        findOne: () => ({
            lean: () => ({ exec: () => Promise.resolve(null) }),
        }),
        updateOne: () => Promise.resolve({ modifiedCount: 1 }),
    };

    const positionsService = new PositionsService(
        mockPositionModel as unknown as Model<PositionDocument>,
        mockTargetModel as unknown as Model<TargetDocument>,
        {
            broadcast: () => {},
            sendToBots: () => {},
            getBotDryRun: () => true,
            getConfiguredDryRun: () => true,
        } as unknown as EventsGateway,
        { sendClosedPositionAlert: () => Promise.resolve() } as unknown as DiscordNotifierService,
        {
            applyCachedMetadata: () => {},
            scheduleBackgroundEnrichment: () => {},
        } as unknown as PolymarketMetadataService
    );

    const openList = await positionsService.findAll();
    assertEquals(openList.length, 1);
    assertEquals(openList[0]?.id, "pos_legacy_null");
    assertEquals(openList[0]?.isDryRun !== false, true);

    // Un appel avec isDryRunOverride=false ne doit PAS fermer une position isDryRun: null
    const wrongModeResult = await positionsService.closePosition(
        cidLegacy,
        {
            positionId: "pos_legacy_null",
            closeReason: "RESOLVED_WIN",
            settledPayoutUsdc: 10,
        },
        false
    );
    assertEquals(wrongModeResult, null);

    // Un appel avec isDryRunOverride=true utilise { $ne: false } et clôture bien la position legacy
    const closedLegacy = await positionsService.closePosition(
        cidLegacy,
        {
            positionId: "pos_legacy_null",
            closeReason: "RESOLVED_WIN",
            settledPayoutUsdc: 10,
        },
        true
    );
    assertEquals(closedLegacy?.status, "CLOSED");
    assertEquals(closedLegacy?.isDryRun !== false, true);
    assertEquals(capturedFilters[1]?.isDryRun, { $ne: false });
});

Deno.test("maxResolutionDays - validation Zod et persistance Config + Targets ($set / $unset)", async () => {
    // 1. Schémas étendus Zod
    assertEquals(
        ExtendedUpdateRiskConfigInputSchema.safeParse({ maxResolutionDays: 14 }).success,
        true
    );
    assertEquals(
        ExtendedUpdateRiskConfigInputSchema.safeParse({ maxResolutionDays: 0 }).success,
        true
    );
    assertEquals(
        ExtendedUpdateRiskConfigInputSchema.safeParse({ maxResolutionDays: -1 }).success,
        false
    );
    assertEquals(
        ExtendedUpdateRiskConfigInputSchema.safeParse({ maxResolutionDays: 1.5 }).success,
        false
    );
    assertEquals(
        ExtendedUpdateRiskConfigInputSchema.safeParse({ maxResolutionDays: 3651 }).success,
        false
    );

    assertEquals(
        ExtendedAddTargetInputSchema.safeParse({
            address: "0x018d6c652ca2f1d428a1186faafcf03b537eac8a",
            alias: "GetsOnBase",
            maxResolutionDays: 5,
        }).success,
        true
    );
    assertEquals(
        ExtendedUpdateTargetInputSchema.safeParse({ maxResolutionDays: null }).success,
        true
    );
    assertEquals(
        ExtendedUpdateTargetInputSchema.safeParse({ maxResolutionDays: 4000 }).success,
        false
    );

    // 2. Persistance BotConfigService.updateConfig -> maxResolutionDays
    const configDoc: Record<string, unknown> = {
        key: "singleton",
        dryRun: true,
        maxResolutionDays: 0,
    };
    const gatewayStub = {
        onBotPresenceChange: () => {},
        onBotDryRunChange: () => {},
        isBotConnected: () => false,
        getBotVersion: () => null,
        setBotVersion: () => {},
        getBotDryRun: () => true,
        setBotDryRun: () => {},
        getConfiguredDryRun: () => true,
        setConfiguredDryRun: () => {},
        broadcast: () => {},
        sendToDashboards: () => {},
    };
    const mockConfigModel = {
        findOne: () => ({
            lean: () => ({ exec: () => Promise.resolve(configDoc) }),
        }),
        findOneAndUpdate: (_filter: unknown, update: { $set?: Record<string, unknown> }) => {
            if (update.$set) Object.assign(configDoc, update.$set);
            return { lean: () => ({ exec: () => Promise.resolve(configDoc) }) };
        },
        updateOne: (_filter: unknown, update: { $set?: Record<string, unknown> }) => {
            if (update.$set) Object.assign(configDoc, update.$set);
            return { exec: () => Promise.resolve({ modifiedCount: 1 }) };
        },
    };
    const configService = new BotConfigService(
        mockConfigModel as unknown as Model<ConfigDocument>,
        gatewayStub as unknown as EventsGateway,
        { broadcastMetrics: () => Promise.resolve({}) } as unknown as MetricsService
    );
    const updatedCfg = (await configService.updateConfig({
        maxResolutionDays: 14,
    } as never)) as unknown as { maxResolutionDays?: number };
    assertEquals(updatedCfg.maxResolutionDays, 14);
    assertEquals(configDoc.maxResolutionDays, 14);

    // 3. Persistance TargetsService.update ($set puis $unset via null)
    const targetDoc: Record<string, unknown> = {
        _id: "target-h1",
        address: "0x018d6c652ca2f1d428a1186faafcf03b537eac8a",
        alias: "GetsOnBase",
        enabled: true,
        weightMultiplier: 1,
        stats: {
            totalCopiedTrades: 0,
            totalCopiedVolumeUsdc: 0,
            realizedPnlUsdc: 0,
            winRatePercent: 0,
        },
        createdAt: new Date(),
        updatedAt: new Date(),
    };
    const capturedUpdateOps: Array<Record<string, unknown>> = [];
    const mockTargetModel = {
        findById: () => ({ lean: () => ({ exec: () => Promise.resolve(targetDoc) }) }),
        findOne: () => ({ lean: () => ({ exec: () => Promise.resolve(null) }) }),
        findByIdAndUpdate: (_id: string, updateOp: Record<string, unknown>) => {
            capturedUpdateOps.push(updateOp);
            const $set = updateOp.$set as Record<string, unknown> | undefined;
            const $unset = updateOp.$unset as Record<string, unknown> | undefined;
            if ($set) Object.assign(targetDoc, $set);
            if ($unset) {
                for (const k of Object.keys($unset)) delete targetDoc[k];
            }
            return { lean: () => ({ exec: () => Promise.resolve(targetDoc) }) };
        },
    };
    const mockPositionModel = {
        aggregate: () => Promise.resolve([]),
    };
    const targetsService = new TargetsService(
        mockTargetModel as unknown as Model<TargetDocument>,
        mockPositionModel as unknown as Model<PositionDocument>,
        gatewayStub as unknown as EventsGateway
    );

    const tWithHorizon = (await targetsService.update("target-h1", {
        maxResolutionDays: 5,
    } as never)) as unknown as { maxResolutionDays?: number };
    assertEquals(tWithHorizon.maxResolutionDays, 5);
    assertEquals((capturedUpdateOps[0]?.$set as Record<string, unknown>)?.maxResolutionDays, 5);

    const tCleared = (await targetsService.update("target-h1", {
        maxResolutionDays: null,
    } as never)) as unknown as { maxResolutionDays?: number };
    assertEquals(tCleared.maxResolutionDays, undefined);
    assertEquals((capturedUpdateOps[1]?.$unset as Record<string, unknown>)?.maxResolutionDays, "");
});
