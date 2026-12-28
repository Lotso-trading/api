import "reflect-metadata";
import { assertEquals, assertNotEquals } from "jsr:@std/assert";
import type { Model } from "mongoose";
import type { ConfigDocument } from "../src/database/schemas/config.schema.ts";
import type { PositionDocument } from "../src/database/schemas/position.schema.ts";
import type { TargetDocument } from "../src/database/schemas/target.schema.ts";
import type { TradeDocument } from "../src/database/schemas/trade.schema.ts";
import { CacheModule } from "../src/modules/cache/cache.module.ts";
import {
    REDIS_CACHE_OPTIONS,
    RedisCacheService,
    type RedisLikeClient,
} from "../src/modules/cache/redis-cache.service.ts";
import type { BotConfigService } from "../src/modules/config/config.service.ts";
import { DashboardWsService } from "../src/modules/gateway/dashboard-ws.service.ts";
import { EventsGateway } from "../src/modules/gateway/events.gateway.ts";
import {
    buildGlobalMetricsCacheKey,
    buildPerformanceDashboardCacheKey,
    buildPerformanceMetaCacheKey,
    MetricsService,
    normalizeDashboardCategoriesKey,
} from "../src/modules/metrics/metrics.service.ts";
import type { PositionsService } from "../src/modules/positions/positions.service.ts";
import type { SystemService } from "../src/modules/system/system.service.ts";
import type { TargetsService } from "../src/modules/targets/targets.service.ts";
import type { TradesService } from "../src/modules/trades/trades.service.ts";

async function withEnvOverrides(
    overrides: Record<string, string | undefined>,
    fn: () => Promise<void> | void
): Promise<void> {
    const previous = new Map<string, string | undefined>();
    for (const [key, value] of Object.entries(overrides)) {
        previous.set(key, Deno.env.get(key));
        if (value === undefined) Deno.env.delete(key);
        else Deno.env.set(key, value);
    }
    try {
        await fn();
    } finally {
        for (const [key, value] of previous.entries()) {
            if (value === undefined) Deno.env.delete(key);
            else Deno.env.set(key, value);
        }
    }
}

class FakeRedisClient implements RedisLikeClient {
    status = "wait";
    readonly store = new Map<string, { value: string; ttl: number }>();
    readonly listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    readonly scanCalls: Array<{ cursor: string; pattern: string; count: number }> = [];
    quitCalled = false;
    disconnectCalled = false;
    shouldFailGet = false;
    shouldFailSet = false;
    shouldFailConnect = false;

    on(event: string, listener: (...args: unknown[]) => void): unknown {
        const list = this.listeners.get(event) ?? [];
        list.push(listener);
        this.listeners.set(event, list);
        return this;
    }

    emit(event: string, ...args: unknown[]): void {
        for (const listener of this.listeners.get(event) ?? []) {
            listener(...args);
        }
    }

    connect(): Promise<unknown> {
        if (this.shouldFailConnect) {
            this.status = "end";
            this.emit("error", new Error("ECONNREFUSED"));
            return Promise.reject(new Error("ECONNREFUSED"));
        }
        this.status = "ready";
        this.emit("ready");
        return Promise.resolve();
    }

    get(key: string): Promise<string | null> {
        if (this.shouldFailGet) {
            return Promise.reject(new Error("Redis GET failed"));
        }
        return Promise.resolve(this.store.get(key)?.value ?? null);
    }

    set(key: string, value: string, _expiryMode: "EX", ttlSeconds: number): Promise<unknown> {
        if (this.shouldFailSet) {
            return Promise.reject(new Error("Redis SET failed"));
        }
        this.store.set(key, { value, ttl: ttlSeconds });
        return Promise.resolve("OK");
    }

    del(...keys: string[]): Promise<number> {
        let deleted = 0;
        for (const key of keys) {
            if (this.store.delete(key)) deleted++;
        }
        return Promise.resolve(deleted);
    }

    private scanSnapshot: string[] = [];

    scan(
        cursor: string,
        _matchToken: "MATCH",
        pattern: string,
        _countToken: "COUNT",
        count: number
    ): Promise<[string, string[]]> {
        this.scanCalls.push({ cursor, pattern, count });
        const offset = Number(cursor) || 0;
        if (offset === 0) {
            let regexSource = "^";
            for (let i = 0; i < pattern.length; i++) {
                const ch = pattern[i] ?? "";
                if (ch === "\\" && i + 1 < pattern.length) {
                    const next = pattern[i + 1] ?? "";
                    regexSource += next.replace(/[.+^${}()|[\]\\]/g, "\\$&");
                    i++;
                } else if (ch === "*") {
                    regexSource += ".*";
                } else if (ch === "?") {
                    regexSource += ".";
                } else {
                    regexSource += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
                }
            }
            regexSource += "$";
            const regex = new RegExp(regexSource);
            this.scanSnapshot = Array.from(this.store.keys()).filter((k) => regex.test(k));
        }
        const page = this.scanSnapshot.slice(offset, offset + 2);
        const nextCursor = offset + 2 < this.scanSnapshot.length ? String(offset + 2) : "0";
        return Promise.resolve([nextCursor, page]);
    }

    quit(): Promise<unknown> {
        this.quitCalled = true;
        this.status = "end";
        return Promise.resolve("OK");
    }

    disconnect(): void {
        this.disconnectCalled = true;
        this.status = "end";
    }
}

function createMockMetricsDeps(options?: {
    tradeDelayMs?: number;
    simulatedBalance?: number;
    onTradeFind?: (count: number) => void;
    onConfigFind?: (count: number) => void;
}) {
    let tradeFindCalls = 0;
    let positionFindCalls = 0;
    let configFindCalls = 0;
    let simulatedBalance = options?.simulatedBalance ?? 1000;
    let tradeAggCalls = 0;

    const tradeModel = {
        find: () => {
            tradeFindCalls++;
            options?.onTradeFind?.(tradeFindCalls);
            return {
                sort: () => ({
                    lean: () => ({
                        exec: async () => {
                            if (options?.tradeDelayMs) {
                                await new Promise((r) => setTimeout(r, options.tradeDelayMs));
                            }
                            return [];
                        },
                    }),
                }),
            };
        },
        aggregate: () => {
            tradeAggCalls++;
            return Promise.resolve([{ totalVolume: 120, totalTrades: 3 }]);
        },
        countDocuments: () => ({ exec: () => Promise.resolve(1) }),
    } as unknown as Model<TradeDocument>;

    const positionModel = {
        find: () => {
            positionFindCalls++;
            return { lean: () => ({ exec: () => Promise.resolve([]) }) };
        },
        aggregate: (pipeline: Array<{ $match?: { status?: string } }>) => {
            if (pipeline[0]?.$match?.status === "CLOSED") {
                return Promise.resolve([
                    {
                        totalRealizedPnl: 25,
                        dailyRealizedPnl: 10,
                        totalSettledPayout: 125,
                        count: 2,
                    },
                ]);
            }
            return Promise.resolve([
                { totalInvested: 50, totalCurrentValue: 55, totalUnrealizedPnl: 5, count: 1 },
            ]);
        },
    } as unknown as Model<PositionDocument>;

    const targetModel = {
        find: () => ({ lean: () => ({ exec: () => Promise.resolve([]) }) }),
        countDocuments: () => ({ exec: () => Promise.resolve(1) }),
    } as unknown as Model<TargetDocument>;

    const configModel = {
        findOne: () => {
            configFindCalls++;
            options?.onConfigFind?.(configFindCalls);
            return {
                lean: () => ({
                    exec: () =>
                        Promise.resolve({
                            key: "singleton",
                            simulatedBalanceUsdc: simulatedBalance,
                            liveBalanceUsdc: 250,
                            liveInitialCapitalUsdc: 250,
                            peakRealizedPnlUsdc: 25,
                            livePeakRealizedPnlUsdc: 0,
                        }),
                }),
            };
        },
        updateOne: () => ({ exec: () => Promise.resolve({ modifiedCount: 1 }) }),
    } as unknown as Model<ConfigDocument>;

    return {
        tradeModel,
        positionModel,
        targetModel,
        configModel,
        getCounts: () => ({
            tradeFindCalls,
            positionFindCalls,
            configFindCalls,
            tradeAggCalls,
        }),
        setSimulatedBalance: (val: number) => {
            simulatedBalance = val;
        },
    };
}

Deno.test("RedisCacheService - repli mémoire borné avec TTL sans REDIS_URL", async () => {
    const cache = new RedisCacheService({ redisUrl: "", maxMemoryEntries: 16 });
    try {
        assertEquals(cache.isRedisConnected(), false);
        assertEquals(cache.getBackendMode(), "memory");

        await cache.setJson("lotso:test:a", { ok: true, count: 1 }, 60);
        assertEquals(await cache.getJson<{ ok: boolean; count: number }>("lotso:test:a"), {
            ok: true,
            count: 1,
        });

        // TTL expiry
        await cache.setJson("lotso:test:short", { temp: 1 }, 1);
        await new Promise((r) => setTimeout(r, 1050));
        assertEquals(await cache.getJson("lotso:test:short"), null);

        // delByPrefix
        await cache.setJson("lotso:perf:v1:dry:1", { n: 1 }, 60);
        await cache.setJson("lotso:perf:v1:dry:2", { n: 2 }, 60);
        await cache.setJson("lotso:other:1", { n: 3 }, 60);
        const deleted = await cache.delByPrefix("lotso:perf:v1:");
        assertEquals(deleted, 2);
        assertEquals(await cache.getJson("lotso:perf:v1:dry:1"), null);
        assertEquals(await cache.getJson<{ n: number }>("lotso:other:1"), { n: 3 });

        // Bounded eviction (maxMemoryEntries = 16)
        for (let i = 0; i < 25; i++) {
            await cache.setJson(`lotso:cap:${i}`, { i }, 60);
        }
        assertEquals(await cache.getJson("lotso:cap:0"), null);
        assertEquals(await cache.getJson<{ i: number }>("lotso:cap:24"), { i: 24 });
    } finally {
        await cache.onModuleDestroy();
    }
});

Deno.test("RedisCacheService - client Redis, SCAN paginé sans KEYS, fallback sur erreur et fermeture propre", async () => {
    const fakeClient = new FakeRedisClient();
    const cache = new RedisCacheService({
        redisUrl: "redis://:secret@127.0.0.1:6379/0",
        clientFactory: () => fakeClient,
        errorLogIntervalMs: 60_000,
    });

    try {
        cache.onModuleInit();
        await Promise.resolve();

        assertEquals(cache.isRedisConnected(), true);
        assertEquals(cache.getBackendMode(), "redis");

        await cache.setJson("lotso:perf:v1:dry:dash:1H:ALL:ALL:200:60", { v: 1 }, 300);
        await cache.setJson("lotso:perf:v1:dry:dash:24H:ALL:ALL:200:60", { v: 2 }, 300);
        await cache.setJson("lotso:perf:v1:live:dash:ALL:ALL:ALL:200:60", { v: 3 }, 300);
        await cache.setJson("lotso:keep:1", { keep: true }, 300);

        const storedEntry = fakeClient.store.get("lotso:perf:v1:dry:dash:1H:ALL:ALL:200:60");
        assertEquals(storedEntry?.ttl, 300);
        assertEquals(
            await cache.getJson<{ v: number }>("lotso:perf:v1:dry:dash:1H:ALL:ALL:200:60"),
            { v: 1 }
        );

        // SCAN multi-pages
        const deletedCount = await cache.delByPrefix("lotso:perf:v1:");
        assertEquals(deletedCount, 3);
        assertEquals(fakeClient.scanCalls.length >= 2, true);
        assertEquals(fakeClient.scanCalls[0]?.pattern, "lotso:perf:v1:*");
        assertEquals(await cache.getJson<{ keep: boolean }>("lotso:keep:1"), { keep: true });

        // Fallback gracieux si Redis échoue
        fakeClient.shouldFailSet = true;
        fakeClient.shouldFailGet = true;
        await cache.setJson("lotso:fallback:1", { mem: true }, 60);
        assertEquals(await cache.getJson<{ mem: boolean }>("lotso:fallback:1"), { mem: true });
    } finally {
        await cache.onModuleDestroy();
    }

    assertEquals(fakeClient.quitCalled, true);
    assertEquals(fakeClient.disconnectCalled, true);
});

Deno.test("RedisCacheService - gère un échec de connexion Redis initial sans bloquer ni lever", async () => {
    const fakeClient = new FakeRedisClient();
    fakeClient.shouldFailConnect = true;
    const cache = new RedisCacheService({
        redisUrl: "redis://127.0.0.1:6399/0",
        clientFactory: () => fakeClient,
        errorLogIntervalMs: 60_000,
    });
    try {
        cache.onModuleInit();
        await new Promise((r) => setTimeout(r, 15));
        assertEquals(cache.isRedisConnected(), false);
        assertEquals(cache.getBackendMode(), "memory");

        await cache.setJson("lotso:degraded:1", { ok: true }, 60);
        assertEquals(await cache.getJson<{ ok: boolean }>("lotso:degraded:1"), { ok: true });
    } finally {
        await cache.onModuleDestroy();
    }
});

Deno.test("MetricsService - format des clés, précalcul périodique sans rawPoints, cache-only et notification refresh", async () => {
    await withEnvOverrides(
        {
            REDIS_URL: "redis://127.0.0.1:6379/0",
            METRICS_REFRESH_INTERVAL_MS: "60000",
            METRICS_CACHE_TTL_SECONDS: "300",
            METRICS_REFRESH_ENABLED: "true",
        },
        async () => {
            const fakeClient = new FakeRedisClient();
            const cache = new RedisCacheService({
                redisUrl: "redis://127.0.0.1:6379/0",
                clientFactory: () => fakeClient,
            });
            cache.onModuleInit();
            await Promise.resolve();

            const deps = createMockMetricsDeps();
            const gateway = new EventsGateway();
            gateway.setConfiguredDryRun(true);

            const service = new MetricsService(
                deps.tradeModel,
                deps.positionModel,
                deps.targetModel,
                deps.configModel,
                gateway,
                undefined,
                undefined,
                cache
            );

            const refreshedEvents: Array<{ totalRawPoints: number; isDryRun: boolean }> = [];
            const unsub = service.onDashboardCacheRefreshed((meta) => {
                refreshedEvents.push({
                    totalRawPoints: meta.totalRawPoints,
                    isDryRun: meta.isDryRun,
                });
            });

            try {
                // Key normalization checks
                assertEquals(normalizeDashboardCategoriesKey(undefined), "ALL");
                assertEquals(
                    normalizeDashboardCategoriesKey("SLIPPAGE,CAPITAL_BALANCE"),
                    "CAPITAL_BALANCE,SLIPPAGE"
                );
                assertEquals(
                    buildPerformanceDashboardCacheKey(true, {
                        period: "24H",
                        targetAddress: "0xAbC123",
                        categories: "SLIPPAGE,CAPITAL_BALANCE",
                        maxPoints: 180,
                        maxMarkers: 45,
                    }),
                    "lotso:perf:v1:dry:dash:24H:0xabc123:CAPITAL_BALANCE,SLIPPAGE:180:45"
                );
                assertEquals(buildGlobalMetricsCacheKey(false), "lotso:metrics:v1:live:global");
                assertEquals(buildPerformanceMetaCacheKey(true), "lotso:perf:v1:dry:meta");

                // Enregistre une requête custom active avant refresh
                const customQuery = {
                    period: "24H" as const,
                    targetAddress: "0xDeAdBeEf",
                    categories: "SLIPPAGE,CAPITAL_BALANCE",
                    maxPoints: 150,
                    maxMarkers: 30,
                };
                service.registerActiveDashboardQuery(customQuery);

                // Refresh manuel -> charge MongoDB 1 seule fois et précalcule les 5 périodes + custom + global metrics
                await service.triggerBackgroundRefresh("unit-test");
                assertEquals(deps.getCounts().tradeFindCalls, 1);
                assertEquals(refreshedEvents.length, 1);
                assertEquals(refreshedEvents[0]?.isDryRun, true);

                for (const period of ["1H", "24H", "3J", "1M", "ALL"] as const) {
                    const key = buildPerformanceDashboardCacheKey(true, {
                        period,
                        targetAddress: "ALL",
                        maxPoints: 200,
                        maxMarkers: 60,
                    });
                    const rawJson = fakeClient.store.get(key)?.value;
                    assertNotEquals(rawJson, undefined, `Missing precomputed key ${key}`);
                    assertEquals(
                        rawJson?.includes("rawPoints"),
                        false,
                        "rawPoints must not be stored in Redis"
                    );
                }

                const customKey = buildPerformanceDashboardCacheKey(true, customQuery);
                assertNotEquals(fakeClient.store.get(customKey), undefined);
                assertNotEquals(fakeClient.store.get(buildGlobalMetricsCacheKey(true)), undefined);
                assertNotEquals(
                    fakeClient.store.get(buildPerformanceMetaCacheKey(true)),
                    undefined
                );

                // Cache-only serving : aucune nouvelle requête MongoDB
                const dashRes = await service.getPerformanceDashboardWithMeta({
                    period: "ALL",
                    targetAddress: "ALL",
                    maxPoints: 200,
                    maxMarkers: 60,
                });
                assertEquals(dashRes.cacheStatus, "HIT");
                assertEquals(typeof dashRes.updatedAt, "string");

                const metricsRes = await service.getMetricsWithMeta();
                assertEquals(metricsRes.cacheStatus, "HIT");
                assertEquals(deps.getCounts().tradeFindCalls, 1);
                assertEquals(deps.getCounts().tradeAggCalls, 1);

                // High-frequency events ne vident PAS le cache Redis immédiatement
                gateway.broadcast("whale-trade:created", { detectedTradeId: "wt_1" });
                gateway.broadcast("trade:created", { id: "tr_1" });
                gateway.broadcast("position:closed", { conditionId: "0x1" });
                const stillHit = await service.getPerformanceDashboardWithMeta({
                    period: "ALL",
                    targetAddress: "ALL",
                    maxPoints: 200,
                    maxMarkers: 60,
                });
                assertEquals(stillHit.cacheStatus, "HIT");
                assertEquals(deps.getCounts().tradeFindCalls, 1);

                // Mode isolation : live n'est pas servi par le cache dry
                gateway.setConfiguredDryRun(false);
                const liveRes = await service.getPerformanceDashboardWithMeta({
                    period: "ALL",
                    targetAddress: "ALL",
                    maxPoints: 200,
                    maxMarkers: 60,
                });
                assertEquals(liveRes.cacheStatus, "MISS");
                assertEquals(deps.getCounts().tradeFindCalls, 2);
                assertNotEquals(
                    fakeClient.store.get(
                        buildPerformanceDashboardCacheKey(false, {
                            period: "ALL",
                            targetAddress: "ALL",
                            maxPoints: 200,
                            maxMarkers: 60,
                        })
                    ),
                    undefined
                );
            } finally {
                unsub();
                service.onModuleDestroy();
                await cache.onModuleDestroy();
            }
        }
    );
});

Deno.test("MetricsService - single-flight sur miss concurrent, generation guard sur invalidation et plafond 10 requêtes custom", async () => {
    await withEnvOverrides(
        {
            METRICS_REFRESH_INTERVAL_MS: "60000",
            METRICS_CACHE_TTL_SECONDS: "300",
            METRICS_REFRESH_ENABLED: "false",
        },
        async () => {
            const cache = new RedisCacheService({ redisUrl: "" });
            const deps = createMockMetricsDeps({ tradeDelayMs: 40, simulatedBalance: 1000 });
            const gateway = new EventsGateway();
            gateway.setConfiguredDryRun(true);

            const service = new MetricsService(
                deps.tradeModel,
                deps.positionModel,
                deps.targetModel,
                deps.configModel,
                gateway,
                undefined,
                undefined,
                cache
            );

            try {
                const q = {
                    period: "ALL" as const,
                    targetAddress: "ALL",
                    maxPoints: 200,
                    maxMarkers: 60,
                };

                // 10 appels concurrents sur cache froid -> 1 seul scan DB
                const results = await Promise.all(
                    Array.from({ length: 10 }, () => service.getPerformanceDashboard(q))
                );
                assertEquals(results.length, 10);
                assertEquals(deps.getCounts().tradeFindCalls, 1);

                // Generation guard : une invalidation en cours de vol empêche l'ancien scan d'écraser le cache
                service.invalidatePerformanceCache();
                deps.setSimulatedBalance(1000);
                const stalePromise = service.getPerformanceDashboard(q);
                await new Promise((r) => setTimeout(r, 10));

                deps.setSimulatedBalance(2500);
                gateway.broadcast("simulation:reset", {});
                const freshRes = await service.getPerformanceDashboard(q);
                await stalePromise;

                assertEquals(freshRes.series[0]?.portfolioValueUsdc, 2500);
                const cachedAfter = await service.getPerformanceDashboardWithMeta(q);
                assertEquals(cachedAfter.cacheStatus, "HIT");
                assertEquals(cachedAfter.data.series[0]?.portfolioValueUsdc, 2500);

                // Plafond max 10 requêtes custom actives (les plus anciennes sont évincées)
                service.invalidatePerformanceCache();
                for (let i = 0; i < 12; i++) {
                    service.registerActiveDashboardQuery({
                        period: "24H",
                        targetAddress: `0x00000000000000000000000000000000000000${String(i).padStart(2, "0")}`,
                        maxPoints: 180,
                        maxMarkers: 40,
                    });
                }
                await service.triggerBackgroundRefresh("cap-check");
                const oldestKey = buildPerformanceDashboardCacheKey(true, {
                    period: "24H",
                    targetAddress: "0x0000000000000000000000000000000000000000",
                    maxPoints: 180,
                    maxMarkers: 40,
                });
                const newestKey = buildPerformanceDashboardCacheKey(true, {
                    period: "24H",
                    targetAddress: "0x0000000000000000000000000000000000000011",
                    maxPoints: 180,
                    maxMarkers: 40,
                });
                assertEquals(await cache.getJson(oldestKey), null);
                assertNotEquals(await cache.getJson(newestKey), null);
            } finally {
                service.onModuleDestroy();
                await cache.onModuleDestroy();
            }
        }
    );
});

Deno.test("MetricsService - onModuleInit démarre le warm-up non-bloquant et onModuleDestroy nettoie proprement", async () => {
    await withEnvOverrides(
        {
            METRICS_REFRESH_INTERVAL_MS: "60000",
            METRICS_CACHE_TTL_SECONDS: "300",
            METRICS_REFRESH_ENABLED: "true",
        },
        async () => {
            const cache = new RedisCacheService({ redisUrl: "" });
            const deps = createMockMetricsDeps({ tradeDelayMs: 60 });
            const gateway = new EventsGateway();
            gateway.setConfiguredDryRun(true);

            const service = new MetricsService(
                deps.tradeModel,
                deps.positionModel,
                deps.targetModel,
                deps.configModel,
                gateway,
                undefined,
                undefined,
                cache
            );

            try {
                const start = Date.now();
                service.onModuleInit();
                const elapsed = Date.now() - start;
                // Doit retourner immédiatement sans attendre les 60ms du warm-up
                assertEquals(elapsed < 40, true);

                await new Promise((r) => setTimeout(r, 120));
                assertEquals(deps.getCounts().tradeFindCalls, 1);
                const cached = await service.getPerformanceDashboardWithMeta({
                    period: "1H",
                    targetAddress: "ALL",
                    maxPoints: 200,
                    maxMarkers: 60,
                });
                assertEquals(cached.cacheStatus, "HIT");
            } finally {
                service.onModuleDestroy();
                await cache.onModuleDestroy();
            }
        }
    );
});

Deno.test("DashboardWsService - whale-trade:created et metrics:updated ne déclenchent plus getPerformanceDashboard, refresh cache pousse", async () => {
    const gateway = new EventsGateway();
    let dashCalls = 0;
    let metricsCalls = 0;
    const refreshHolder: { cb: (() => void) | null } = { cb: null };
    const sentToDashboards: Array<{ event: string }> = [];
    const sentToSockets: Array<{ event: string }> = [];

    // Simule un client dashboard abonné sans ouvrir de socket réel
    const mockSocket = { readyState: 1 } as never;
    gateway.hasConnectedDashboards = () => true;
    gateway.getDashboardClients = () => [
        {
            socket: mockSocket,
            subscription: {
                overviewActive: true,
                performanceDashboard: {
                    period: "ALL",
                    targetAddress: "ALL",
                    maxPoints: 200,
                    maxMarkers: 60,
                },
            },
        },
    ];
    gateway.sendToDashboards = (event: string) => {
        sentToDashboards.push({ event });
    };
    gateway.sendToSocket = (_socket, event: string) => {
        sentToSockets.push({ event });
        return true;
    };

    const wsBridge = new DashboardWsService(
        gateway,
        {
            getVersions: () => ({ api: "1", bot: "1", shared: "1", botOnline: true, updatedAt: 1 }),
        } as unknown as SystemService,
        {
            getMetrics: () => {
                metricsCalls++;
                return Promise.resolve({ totalPortfolioValueUsdc: 1000 });
            },
            getPerformanceHistory: () => Promise.resolve([]),
            getPerformanceHistoryDownsampled: () => Promise.resolve([]),
            getPerformanceDashboard: () => {
                dashCalls++;
                return Promise.resolve({
                    period: "ALL",
                    targetAddress: "ALL",
                    timeRange: { min: 1, max: 2 },
                    totalRawPoints: 0,
                    series: [],
                    markers: [],
                    rejectionSummary: {},
                    whaleBreakdown: [],
                });
            },
            getPeriodSummary: () => Promise.resolve({}),
            onDashboardCacheRefreshed: (cb: () => void) => {
                refreshHolder.cb = cb;
                return () => {
                    refreshHolder.cb = null;
                };
            },
        } as unknown as MetricsService,
        {
            findAll: () => Promise.resolve([]),
            create: () => Promise.resolve({}),
            update: () => Promise.resolve({}),
            delete: () => Promise.resolve(true),
        } as unknown as TargetsService,
        {
            findAll: () => Promise.resolve([]),
            findClosed: () => Promise.resolve([]),
            getClosedSummary: () => Promise.resolve({}),
            findClosedPaginated: () => Promise.resolve({}),
            requestPositionSync: () => ({}),
        } as unknown as PositionsService,
        {
            findAll: () => Promise.resolve({}),
            resetSimulation: () => Promise.resolve({}),
        } as unknown as TradesService,
        {
            getConfig: () => Promise.resolve({}),
            updateConfig: () => Promise.resolve({}),
            adjustVirtualWallet: () => Promise.resolve({}),
        } as unknown as BotConfigService
    );

    wsBridge.onModuleInit();
    try {
        gateway.broadcast("whale-trade:created", { detectedTradeId: "wt_1" });
        gateway.broadcast("metrics:updated", { totalPortfolioValueUsdc: 1000 });
        await new Promise((r) => setTimeout(r, 150));

        assertEquals(dashCalls, 0);
        assertEquals(metricsCalls, 0);

        // Notification de cache rafraîchi -> pousse metrics:updated et performance-dashboard:updated
        assertNotEquals(refreshHolder.cb, null);
        refreshHolder.cb?.();
        await new Promise((r) => setTimeout(r, 150));

        assertEquals(dashCalls, 1);
        assertEquals(metricsCalls, 1);
        assertEquals(
            sentToDashboards.some((m) => m.event === "metrics:updated"),
            true
        );
        assertEquals(
            sentToSockets.some((m) => m.event === "performance-dashboard:updated"),
            true
        );
    } finally {
        wsBridge.onModuleDestroy();
    }
    assertEquals(refreshHolder.cb, null);
});

Deno.test("CacheModule - métadonnées @Global et constructeur 5-args legacy de MetricsService", async () => {
    const isGlobal = Reflect.getMetadata("__module:global__", CacheModule);
    assertEquals(isGlobal, true);
    const exportsMeta = Reflect.getMetadata("exports", CacheModule) as unknown[];
    assertEquals(exportsMeta?.includes(RedisCacheService), true);
    assertEquals(typeof REDIS_CACHE_OPTIONS, "symbol");

    const deps = createMockMetricsDeps();
    const gateway = new EventsGateway();
    const legacyService = new MetricsService(
        deps.tradeModel,
        deps.positionModel,
        deps.targetModel,
        deps.configModel,
        gateway
    );

    const q = { period: "ALL" as const, targetAddress: "ALL", maxPoints: 120, maxMarkers: 40 };
    const first = await legacyService.getPerformanceDashboardWithMeta(q);
    assertEquals(first.cacheStatus, "BYPASS");
    await legacyService.getPerformanceDashboard({ ...q, period: "24H" });
    assertEquals(deps.getCounts().tradeFindCalls, 1);

    gateway.broadcast("trade:created", { id: "tr_legacy" });
    await legacyService.getPerformanceDashboard(q);
    assertEquals(deps.getCounts().tradeFindCalls, 2);
});

Deno.test("MetricsService - ignore dirty-throttle sans dashboard connecté ni accès récent", async () => {
    await withEnvOverrides(
        {
            METRICS_REFRESH_INTERVAL_MS: "5000",
            METRICS_CACHE_TTL_SECONDS: "300",
            METRICS_REFRESH_ENABLED: "true",
        },
        async () => {
            const cache = new RedisCacheService({ redisUrl: "" });
            const deps = createMockMetricsDeps();
            const gateway = new EventsGateway();
            gateway.setConfiguredDryRun(true);
            gateway.hasConnectedDashboards = () => false;

            const service = new MetricsService(
                deps.tradeModel,
                deps.positionModel,
                deps.targetModel,
                deps.configModel,
                gateway,
                undefined,
                undefined,
                cache
            );

            try {
                await service.triggerBackgroundRefresh("startup");
                assertEquals(deps.getCounts().tradeFindCalls, 1);

                // Simule une rafale d'événements sans viewer actif
                gateway.broadcast("whale-trade:created", { id: "wt_1" });
                gateway.broadcast("trade:created", { id: "tr_1" });
                await new Promise((r) => setTimeout(r, 400));

                assertEquals(deps.getCounts().tradeFindCalls, 1);
            } finally {
                service.onModuleDestroy();
                await cache.onModuleDestroy();
            }
        }
    );
});

Deno.test("MetricsService - throttle dirty respecte METRICS_REFRESH_INTERVAL_MS (>=60s) et non plus 15s", async () => {
    await withEnvOverrides(
        {
            METRICS_REFRESH_INTERVAL_MS: "60000",
            METRICS_CACHE_TTL_SECONDS: "300",
            METRICS_REFRESH_ENABLED: "true",
        },
        async () => {
            const cache = new RedisCacheService({ redisUrl: "" });
            const deps = createMockMetricsDeps();
            const gateway = new EventsGateway();
            gateway.setConfiguredDryRun(true);
            gateway.hasConnectedDashboards = () => true;

            const service = new MetricsService(
                deps.tradeModel,
                deps.positionModel,
                deps.targetModel,
                deps.configModel,
                gateway,
                undefined,
                undefined,
                cache
            );

            try {
                await service.triggerBackgroundRefresh("startup");
                assertEquals(deps.getCounts().tradeFindCalls, 1);

                // Simule un dernier refresh vieux de 20s (> ancien plafond 15s, < 60s configuré)
                (service as unknown as { lastRefreshCompletedAt: number }).lastRefreshCompletedAt =
                    Date.now() - 20_000;
                gateway.broadcast("whale-trade:created", { id: "wt_2" });
                await new Promise((r) => setTimeout(r, 400));
                assertEquals(deps.getCounts().tradeFindCalls, 1);

                // Avec un dernier refresh vieux de 61s, le throttle autorise le rafraîchissement
                const internal = service as unknown as {
                    dirtyRefreshTimer: ReturnType<typeof setTimeout> | null;
                    lastRefreshCompletedAt: number;
                };
                if (internal.dirtyRefreshTimer !== null) {
                    clearTimeout(internal.dirtyRefreshTimer);
                    internal.dirtyRefreshTimer = null;
                }
                internal.lastRefreshCompletedAt = Date.now() - 61_000;
                gateway.broadcast("whale-trade:created", { id: "wt_3" });
                await new Promise((r) => setTimeout(r, 400));
                assertEquals(deps.getCounts().tradeFindCalls, 2);
            } finally {
                service.onModuleDestroy();
                await cache.onModuleDestroy();
            }
        }
    );
});
