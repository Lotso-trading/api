import "reflect-metadata";
import { assertEquals, assertMatch } from "jsr:@std/assert";
import type { Model } from "mongoose";
import { buildPerformanceDashboard } from "../src/common/utils/performance-downsampler.util.ts";
import { buildPerformanceTimeline } from "../src/common/utils/performance-history.util.ts";
import {
    CLOSED_CANCELLED_EXPR,
    CLOSED_CANCELLED_MATCH,
    CLOSED_LOSS_EXPR,
    CLOSED_LOSS_MATCH,
    CLOSED_POSITION_STATS_ACCUMULATORS,
    CLOSED_WIN_EXPR,
    CLOSED_WIN_MATCH,
} from "../src/common/utils/position-stats.util.ts";
import type { ConfigDocument } from "../src/database/schemas/config.schema.ts";
import type { PositionDocument } from "../src/database/schemas/position.schema.ts";
import type { TargetDocument } from "../src/database/schemas/target.schema.ts";
import type { TradeDocument } from "../src/database/schemas/trade.schema.ts";
import type { WhaleTradeDocument } from "../src/database/schemas/whale-trade.schema.ts";
import { BotConfigService } from "../src/modules/config/config.service.ts";
import { EventsGateway } from "../src/modules/gateway/events.gateway.ts";
import { MetricsService } from "../src/modules/metrics/metrics.service.ts";
import type { DiscordNotifierService } from "../src/modules/notifications/discord-notifier.service.ts";
import { PositionsService } from "../src/modules/positions/positions.service.ts";
import { SystemService } from "../src/modules/system/system.service.ts";
import { TargetsService } from "../src/modules/targets/targets.service.ts";
import { TradesController } from "../src/modules/trades/trades.controller.ts";
import { TradesService } from "../src/modules/trades/trades.service.ts";
import { WhaleTradesService } from "../src/modules/whale-trades/whale-trades.service.ts";

Deno.test("TargetsService - update gère maxUsdcPerTrade=null via $unset et préserve les stats", async () => {
    let capturedUpdate: Record<string, unknown> = {};
    const mockTargetModel = {
        findByIdAndUpdate: (_id: string, update: Record<string, unknown>) => {
            capturedUpdate = update;
            return {
                lean: () => ({
                    exec: () =>
                        Promise.resolve({
                            _id: "target_1",
                            address: "0x2005d16a84ceefa912d4e380cd32e7ff827875ea",
                            alias: "RN1 Updated",
                            enabled: true,
                            weightMultiplier: 1.5,
                            stats: {
                                totalCopiedTrades: 12,
                                totalCopiedVolumeUsdc: 350,
                                realizedPnlUsdc: 0,
                                winRatePercent: 0,
                            },
                        }),
                }),
            };
        },
    };

    const mockPositionModel = {
        aggregate: () =>
            Promise.resolve([
                {
                    _id: "0x2005d16a84ceefa912d4e380cd32e7ff827875ea",
                    realizedPnlUsdc: 145.5,
                    wonTrades: 9,
                    lostTrades: 3,
                },
            ]),
    };

    const service = new TargetsService(
        mockTargetModel as unknown as Model<TargetDocument>,
        mockPositionModel as unknown as Model<PositionDocument>,
        { broadcast: () => {} } as unknown as EventsGateway
    );

    const updated = await service.update("target_1", {
        alias: "RN1 Updated",
        weightMultiplier: 1.5,
        maxUsdcPerTrade: null,
    });

    assertEquals(capturedUpdate.$unset, { maxUsdcPerTrade: "" });
    assertEquals(updated.maxUsdcPerTrade, undefined);
    assertEquals(updated.alias, "RN1 Updated");
    assertEquals(updated.stats.wonTrades, 9);
    assertEquals(updated.stats.lostTrades, 3);
    assertEquals(updated.stats.winRatePercent, 75);
    assertEquals(updated.stats.realizedPnlUsdc, 145.5);
});

Deno.test("TradesService - findAll applique filtres avancés, recherche, tri et pagination 20/page", async () => {
    let capturedFilter: Record<string, unknown> = {};
    let capturedSort: Record<string, number> = {};
    let capturedSkip = -1;
    let capturedLimit = -1;

    const mockTradeModel = {
        find: (filter: Record<string, unknown>) => {
            capturedFilter = filter;
            return {
                sort: (sort: Record<string, number>) => {
                    capturedSort = sort;
                    return {
                        skip: (skip: number) => {
                            capturedSkip = skip;
                            return {
                                limit: (limit: number) => {
                                    capturedLimit = limit;
                                    return {
                                        lean: () => ({
                                            exec: () => Promise.resolve([]),
                                        }),
                                    };
                                },
                            };
                        },
                    };
                },
            };
        },
        countDocuments: () => ({ exec: () => Promise.resolve(45) }),
    };

    const service = new TradesService(
        mockTradeModel as unknown as Model<TradeDocument>,
        {} as unknown as Model<TargetDocument>,
        {} as unknown as PositionsService,
        { broadcast: () => {} } as unknown as EventsGateway
    );

    const res = await service.findAll({
        page: 2,
        limit: 20,
        status: "FILLED",
        side: "BUY",
        isDryRun: "DRY_RUN",
        search: "Bitcoin",
        sortBy: "costUsdc",
        sortOrder: "asc",
    });

    assertEquals(capturedFilter.status, "FILLED");
    assertEquals(capturedFilter.side, "BUY");
    assertEquals(capturedFilter.isDryRun, true);
    assertEquals(Array.isArray(capturedFilter.$or), true);
    assertEquals(capturedSort.costUsdc, 1);
    assertEquals(capturedSkip, 20);
    assertEquals(capturedLimit, 20);
    assertEquals(res.total, 45);
    assertEquals(res.totalPages, 3);
});

Deno.test("MetricsService - getPeriodSummary agrège par période, trie et calcule best/worst/moyenne", async () => {
    const mockPositionModel = {
        aggregate: () =>
            Promise.resolve([
                {
                    _id: "2026-11-18",
                    count: 4,
                    totalInvested: 100,
                    totalPayout: 140,
                    netPnl: 40,
                    totalShares: 140,
                    winCount: 3,
                    lossCount: 1,
                    totalGains: 60,
                    totalLosses: 20,
                },
                {
                    _id: "2026-11-19",
                    count: 2,
                    totalInvested: 50,
                    totalPayout: 20,
                    netPnl: -30,
                    totalShares: 20,
                    winCount: 1,
                    lossCount: 1,
                    totalGains: 10,
                    totalLosses: 40,
                },
            ]),
    };

    const mockTradeModel = {
        aggregate: () =>
            Promise.resolve([
                { _id: "2026-11-18", tradesCount: 8 },
                { _id: "2026-11-19", tradesCount: 3 },
            ]),
    };

    const service = new MetricsService(
        mockTradeModel as unknown as Model<TradeDocument>,
        mockPositionModel as unknown as Model<PositionDocument>,
        {} as unknown as Model<TargetDocument>,
        {} as unknown as Model<ConfigDocument>,
        { broadcast: () => {} } as unknown as EventsGateway
    );

    const summary = await service.getPeriodSummary({
        granularity: "day",
        page: 1,
        limit: 20,
        sortBy: "netPnl",
        sortOrder: "desc",
        tz: "Europe/Paris",
    });

    assertEquals(summary.total, 2);
    assertEquals(summary.items[0]?.periodKey, "2026-11-18");
    assertEquals(summary.items[0]?.tradesCount, 8);
    assertEquals(summary.items[1]?.periodKey, "2026-11-19");
    assertEquals(summary.bestPeriod?.periodKey, "2026-11-18");
    assertEquals(summary.worstPeriod?.periodKey, "2026-11-19");
    assertEquals(summary.totals.netPnl, 10);
    assertEquals(summary.avgNetPnlPerPeriod, 5);
});

Deno.test("SystemService - expose les versions de api, bot et shared avec leur build", () => {
    const mockGateway = {
        onBotPresenceChange: () => {},
        onBotVersionChange: () => {},
        getBotVersion: () => "1.2.3 (build #4)",
        isBotConnected: () => true,
        broadcast: () => {},
    } as unknown as EventsGateway;

    const systemService = new SystemService(mockGateway);
    const versions = systemService.getVersions();

    assertEquals(typeof versions.api, "string");
    assertMatch(versions.api, /^\d+\.\d+\.\d+(?: \(build #[1-9]\d*\))?$/);
    assertEquals(versions.bot, "1.2.3 (build #4)");
    assertEquals(typeof versions.shared, "string");
    assertMatch(versions.shared, /^\d+\.\d+\.\d+(?: \(build #[1-9]\d*\))?$/);
    assertEquals(versions.botOnline, true);
});

Deno.test("MetricsService - getPerformanceHistory réconcilie PnL réalisé + valeur live du portefeuille", async () => {
    const mockTargetModel = {
        find: () => ({
            lean: () => ({
                exec: () =>
                    Promise.resolve([
                        { address: "0x1111111111111111111111111111111111111111", alias: "Theo4" },
                    ]),
            }),
        }),
    };

    const mockTradeModel = {
        find: () => ({
            sort: () => ({
                lean: () => ({
                    exec: () =>
                        Promise.resolve([
                            {
                                tradeId: "tr-1",
                                targetAddress: "0x1111111111111111111111111111111111111111",
                                side: "BUY",
                                shares: 200,
                                executedPrice: 0.5,
                                costUsdc: 100,
                                executedAt: 1700000100000,
                            },
                            {
                                tradeId: "tr-2",
                                targetAddress: "0x1111111111111111111111111111111111111111",
                                side: "BUY",
                                shares: 100,
                                executedPrice: 0.6,
                                costUsdc: 60,
                                executedAt: 1700000300000,
                            },
                        ]),
                }),
            }),
        }),
    };

    const mockPositionModel = {
        find: (filter: Record<string, unknown>) => ({
            lean: () => ({
                exec: () => {
                    if (filter.status === "CLOSED") {
                        return Promise.resolve([
                            {
                                targetAddress: "0x1111111111111111111111111111111111111111",
                                realizedPnlUsdc: 100,
                                closedAt: 1700000200000,
                            },
                        ]);
                    }
                    // Open position with +15$ unrealized PnL (60 invested -> 75 current value)
                    return Promise.resolve([
                        {
                            totalInvestedUsdc: 60,
                            currentMarketValueUsdc: 75,
                            unrealizedPnlUsdc: 15,
                        },
                    ]);
                },
            }),
        }),
    };

    const mockConfigModel = {
        findOne: () => ({
            lean: () => ({
                exec: () => Promise.resolve({ simulatedBalanceUsdc: 2500 }),
            }),
        }),
    };

    const service = new MetricsService(
        mockTradeModel as unknown as Model<TradeDocument>,
        mockPositionModel as unknown as Model<PositionDocument>,
        mockTargetModel as unknown as Model<TargetDocument>,
        mockConfigModel as unknown as Model<ConfigDocument>,
        { broadcast: () => {} } as unknown as EventsGateway
    );

    const history = await service.getPerformanceHistory();
    const first = history[0];
    const last = history[history.length - 1];

    // Départ à 2500$, +100$ réalisés + 15$ latents = 2615$ en fin de courbe
    assertEquals(first?.portfolioValueUsdc, 2500);
    assertEquals(first?.myCumulativePnlUsdc, 0);
    assertEquals(last?.myCumulativePnlUsdc, 100);
    assertEquals(last?.portfolioValueUsdc, 2615);
    assertEquals(last?.whaleCumulativeUsdc, 160);
});

Deno.test("position-stats.util - harmonise les règles W/L/CANCELLED pour RESOLVED_WIN, RESOLVED_CANCELLED, WHALE_SELL et MANUAL", () => {
    assertEquals(CLOSED_POSITION_STATS_ACCUMULATORS.winCount.$sum.$cond[0], CLOSED_WIN_EXPR);
    assertEquals(CLOSED_POSITION_STATS_ACCUMULATORS.lossCount.$sum.$cond[0], CLOSED_LOSS_EXPR);
    assertEquals(
        CLOSED_POSITION_STATS_ACCUMULATORS.cancelledCount.$sum.$cond[0],
        CLOSED_CANCELLED_EXPR
    );
    assertEquals(Array.isArray(CLOSED_WIN_MATCH.$or), true);
    assertEquals(CLOSED_LOSS_MATCH.closeReason, { $nin: ["RESOLVED_WIN", "RESOLVED_CANCELLED"] });
    assertEquals(CLOSED_CANCELLED_MATCH.closeReason, "RESOLVED_CANCELLED");
});

Deno.test("MetricsService - getMetrics garantit l'invariance du CASH sur RESOLVED_LOSS et maintient peakRealizedPnlUsdc", async () => {
    let openInvested = 100.0;
    let closedRealizedPnl = 200.0;
    let storedPeak: number | undefined;
    let persistedPeakUpdates = 0;

    const mockTradeModel = {
        aggregate: () => Promise.resolve([{ totalVolume: 500, totalTrades: 10 }]),
        countDocuments: () => ({ exec: () => Promise.resolve(0) }),
    };

    const mockPositionModel = {
        aggregate: (pipeline: Array<{ $match?: { status?: unknown } }>) => {
            const matchStatus = pipeline[0]?.$match?.status;
            if (matchStatus === "CLOSED") {
                return Promise.resolve([
                    {
                        totalRealizedPnl: closedRealizedPnl,
                        totalSettledPayout: 400,
                        count: 8,
                    },
                ]);
            }
            return Promise.resolve([
                {
                    totalInvested: openInvested,
                    totalCurrentValue: openInvested,
                    totalUnrealizedPnl: 0,
                    count: 2,
                },
            ]);
        },
    };

    const mockTargetModel = {
        countDocuments: () => ({ exec: () => Promise.resolve(2) }),
    };

    const mockConfigModel = {
        findOne: () => ({
            lean: () => ({
                exec: () =>
                    Promise.resolve({
                        simulatedBalanceUsdc: 150.0,
                        ...(storedPeak !== undefined ? { peakRealizedPnlUsdc: storedPeak } : {}),
                    }),
            }),
        }),
        updateOne: (_filter: unknown, update: { $max?: { peakRealizedPnlUsdc?: number } }) => {
            persistedPeakUpdates++;
            if (typeof update.$max?.peakRealizedPnlUsdc === "number") {
                storedPeak = Math.max(storedPeak ?? 0, update.$max.peakRealizedPnlUsdc);
            }
            return { exec: () => Promise.resolve({ modifiedCount: 1 }) };
        },
    };

    const service = new MetricsService(
        mockTradeModel as unknown as Model<TradeDocument>,
        mockPositionModel as unknown as Model<PositionDocument>,
        mockTargetModel as unknown as Model<TargetDocument>,
        mockConfigModel as unknown as Model<ConfigDocument>,
        { broadcast: () => {} } as unknown as EventsGateway
    );

    // 1. Initialisation paresseuse Option A : peakRealizedPnlUsdc s'aligne sur 200$
    const beforeLoss = await service.getMetrics();
    assertEquals(beforeLoss.availableCashUsdc, 250.0); // 150 - 100 + 200
    assertEquals(beforeLoss.peakRealizedPnlUsdc, 200.0);
    assertEquals(storedPeak, 200.0);
    assertEquals(persistedPeakUpdates, 1);

    // 2. Clôture d'une position de 25$ en RESOLVED_LOSS (payout=0, PnL=-25) :
    // openInvested : 100 -> 75 ; realizedPnl : 200 -> 175
    openInvested = 75.0;
    closedRealizedPnl = 175.0;
    const afterLoss = await service.getMetrics();
    // CASH strictement invariant (250$), peakRealizedPnlUsdc reste verrouillé à 200$ !
    assertEquals(afterLoss.availableCashUsdc, 250.0);
    assertEquals(afterLoss.peakRealizedPnlUsdc, 200.0);
    assertEquals(persistedPeakUpdates, 1);

    // 3. Nouveau pic de gains (+240$) : peakRealizedPnlUsdc monte à 240$
    closedRealizedPnl = 240.0;
    const afterNewHigh = await service.getMetrics();
    assertEquals(afterNewHigh.peakRealizedPnlUsdc, 240.0);
    assertEquals(storedPeak, 240.0);
    assertEquals(persistedPeakUpdates, 2);
});

Deno.test("TargetsService - update gère les nouvelles surcharges nullables via $set et $unset", async () => {
    let capturedUpdate: Record<string, unknown> = {};
    const mockTargetModel = {
        findByIdAndUpdate: (_id: string, update: Record<string, unknown>) => {
            capturedUpdate = update;
            return {
                lean: () => ({
                    exec: () =>
                        Promise.resolve({
                            _id: "target_2",
                            address: "0x2005d16a84ceefa912d4e380cd32e7ff827875ea",
                            alias: "Whale Custom",
                            enabled: true,
                            weightMultiplier: 1.0,
                            sizingModeOverride: "FIXED_USDC",
                            fixedAmountUsdc: 25,
                            copySellOrders: false,
                            stats: {
                                totalCopiedTrades: 0,
                                totalCopiedVolumeUsdc: 0,
                                realizedPnlUsdc: 0,
                                winRatePercent: 0,
                            },
                        }),
                }),
            };
        },
    };
    const mockPositionModel = { aggregate: () => Promise.resolve([]) };
    const service = new TargetsService(
        mockTargetModel as unknown as Model<TargetDocument>,
        mockPositionModel as unknown as Model<PositionDocument>,
        { broadcast: () => {} } as unknown as EventsGateway
    );

    const updated = await service.update("target_2", {
        sizingModeOverride: "FIXED_USDC",
        fixedAmountUsdc: 25,
        copySellOrders: false,
        maxExposureUsdc: null,
        minWhaleTradeUsdc: null,
    });

    assertEquals(
        (capturedUpdate.$set as Record<string, unknown>)?.sizingModeOverride,
        "FIXED_USDC"
    );
    assertEquals((capturedUpdate.$set as Record<string, unknown>)?.copySellOrders, false);
    assertEquals(capturedUpdate.$unset, { maxExposureUsdc: "", minWhaleTradeUsdc: "" });
    assertEquals(updated.sizingModeOverride, "FIXED_USDC");
    assertEquals(updated.fixedAmountUsdc, 25);
    assertEquals(updated.copySellOrders, false);
});

Deno.test("BotConfigService - pilote dryRun 100% depuis la BDD, synchronise EventsGateway et persiste les paramètres", async () => {
    let capturedSet: Record<string, unknown> = {};
    const storedDoc: Record<string, unknown> = {
        key: "singleton",
        dryRun: true,
        sizingMode: "PERCENT_BALANCE",
        balancePercentPerTrade: 0.03,
        maxCapPerTradeUsdc: 50,
        minPrice: 0.05,
        maxPrice: 0.9,
        copySellOrders: true,
    };

    const mockConfigModel = {
        findOne: () => ({
            lean: () => ({ exec: () => Promise.resolve(storedDoc) }),
        }),
        findOneAndUpdate: (_q: unknown, op: { $set?: Record<string, unknown> }) => {
            capturedSet = op.$set ?? {};
            Object.assign(storedDoc, capturedSet);
            return {
                lean: () => ({ exec: () => Promise.resolve(storedDoc) }),
            };
        },
    };

    let runtimeDryRun: boolean | null = false;
    let configuredDryRun: boolean | null = null;
    let metricsBroadcasts = 0;
    const mockGateway = {
        onBotPresenceChange: () => {},
        onBotDryRunChange: () => {},
        isBotConnected: () => true,
        getBotDryRun: () => runtimeDryRun,
        setBotDryRun: (v: boolean | null) => {
            runtimeDryRun = v;
        },
        getConfiguredDryRun: () => configuredDryRun,
        setConfiguredDryRun: (v: boolean | null) => {
            configuredDryRun = v;
        },
        setBotVersion: () => {},
        broadcast: () => {},
    } as unknown as EventsGateway;

    const service = new BotConfigService(
        mockConfigModel as unknown as Model<ConfigDocument>,
        mockGateway,
        {
            broadcastMetrics: () => {
                metricsBroadcasts++;
                return Promise.resolve({ availableCashUsdc: 1000 });
            },
        } as unknown as MetricsService
    );

    await service.onModuleInit();
    assertEquals(configuredDryRun, true);
    assertEquals(service.getEffectiveDryRun(), true);

    const updated = await service.updateConfig({
        dryRun: false,
        sizingMode: "FIXED_USDC",
        fixedTradeAmountUsdc: 20,
        buyCooldownSeconds: 15,
        minTradeBehavior: "SKIP",
    });

    assertEquals(capturedSet.dryRun, false);
    assertEquals(configuredDryRun, false);
    assertEquals(updated.dryRun, false);
    assertEquals(metricsBroadcasts, 1);
    assertEquals(updated.sizingMode, "FIXED_USDC");
    assertEquals(updated.fixedTradeAmountUsdc, 20);
    assertEquals(updated.buyCooldownSeconds, 15);
    assertEquals(updated.minTradeBehavior, "SKIP");
});

Deno.test("WhaleTradesService - déduplique les marchés ouverts et résout WIN/LOSS selon l'issue", async () => {
    const updates: Array<{ filter: Record<string, unknown>; update: Record<string, unknown> }> = [];
    const broadcasted: Array<{ evt: string; payload: unknown }> = [];

    const mockWhaleModel = {
        find: (filter: Record<string, unknown>) => {
            if (filter.conditionId) {
                return {
                    lean: () => ({
                        exec: () =>
                            Promise.resolve([
                                { _id: "w1", outcomeLabel: "Yes", conditionId: "cond_abc" },
                                { _id: "w2", outcomeLabel: "No", conditionId: "cond_abc" },
                            ]),
                    }),
                };
            }
            return {
                sort: () => ({
                    limit: () => ({
                        lean: () => ({
                            exec: () =>
                                Promise.resolve([
                                    {
                                        conditionId: "cond_abc",
                                        outcomeLabel: "Yes",
                                        marketSlug: "m1",
                                    },
                                    {
                                        conditionId: "cond_abc",
                                        outcomeLabel: "Yes",
                                        marketSlug: "m1",
                                    },
                                    {
                                        conditionId:
                                            "0x03111111111111111111111111111100000000000000000000000000",
                                        outcomeLabel: "Yes",
                                    },
                                    {
                                        conditionId: "cond_abc",
                                        outcomeLabel: "No",
                                        marketSlug: "m1",
                                    },
                                ]),
                        }),
                    }),
                }),
            };
        },
        updateOne: (filter: Record<string, unknown>, update: Record<string, unknown>) => {
            updates.push({ filter, update });
            return Promise.resolve({ modifiedCount: 1 });
        },
    };

    const service = new WhaleTradesService(
        mockWhaleModel as unknown as Model<WhaleTradeDocument>,
        {
            broadcast: (evt: string, payload: unknown) => broadcasted.push({ evt, payload }),
        } as unknown as EventsGateway
    );

    const unresolved = await service.findUnresolvedMarkets(10);
    assertEquals(unresolved.length, 2);
    assertEquals(unresolved[0]?.outcomeLabel, "Yes");
    assertEquals(unresolved[1]?.outcomeLabel, "No");

    const syncRes = await service.syncResolutions({
        items: [
            {
                conditionId: "cond_abc",
                isClosed: true,
                resolutionType: "WIN_LOSS",
                winningOutcome: "Yes",
                resolvedAt: 1700001000000,
            },
        ],
    });
    assertEquals(syncRes.updatedCount, 2);
    assertEquals(
        (updates[0]?.update.$set as Record<string, unknown>)?.resolutionStatus,
        "RESOLVED_WIN"
    );
    assertEquals(
        (updates[1]?.update.$set as Record<string, unknown>)?.resolutionStatus,
        "RESOLVED_LOSS"
    );
    assertEquals(broadcasted[0]?.evt, "metrics:updated");
});

Deno.test("buildPerformanceTimeline - suit trades baleines, rejets résolus (gains manqués / pertes évitées) et PnL baleines", () => {
    const t0 = 1700000000000;
    const points = buildPerformanceTimeline({
        targets: [{ address: "0x1111111111111111111111111111111111111111", alias: "Whale1" }],
        initialCapital: 1000,
        nowMs: t0 + 500_000,
        openPositions: [],
        trades: [
            {
                tradeId: "bot_1",
                detectedTradeId: "det_1",
                targetAddress: "0x1111111111111111111111111111111111111111",
                conditionId: "c1",
                outcomeLabel: "Yes",
                side: "BUY",
                executedPrice: 0.5,
                shares: 20,
                costUsdc: 10,
                status: "FILLED",
                whaleShares: 2000,
                whaleSizeUsdc: 1000,
                executedAt: t0 + 10_000,
            },
        ],
        closedPositions: [
            {
                conditionId: "c1",
                outcomeLabel: "Yes",
                targetAddress: "0x1111111111111111111111111111111111111111",
                status: "CLOSED",
                closeReason: "RESOLVED_WIN",
                totalShares: 20,
                totalInvestedUsdc: 10,
                settledPayoutUsdc: 20,
                realizedPnlUsdc: 10,
                closedAt: t0 + 100_000,
            },
        ],
        whaleTrades: [
            // 1) Répliqué sur c1 -> baleine gagne +1000$ (2000 parts @ 0.50 -> 2000$), bot gagne +10$
            {
                detectedTradeId: "det_1",
                targetAddress: "0x1111111111111111111111111111111111111111",
                conditionId: "c1",
                outcomeLabel: "Yes",
                side: "BUY",
                price: 0.5,
                sizeShares: 2000,
                sizeUsdc: 1000,
                detectedAt: t0 + 10_000,
                botAction: "REPLICATED",
                botTradeId: "bot_1",
                botCostUsdc: 10,
                botShares: 20,
                resolutionStatus: "RESOLVED_WIN",
                payoutPricePerShare: 1,
                resolvedAt: t0 + 100_000,
            },
            // 2) Rejeté SOLDE_INSUFFISANT sur c2 qui GAGNE -> gain manqué +20$ (mise prévue 20$ @ 0.50 -> 40 parts)
            {
                detectedTradeId: "det_2",
                targetAddress: "0x1111111111111111111111111111111111111111",
                conditionId: "c2",
                outcomeLabel: "Yes",
                side: "BUY",
                price: 0.5,
                sizeShares: 1000,
                sizeUsdc: 500,
                detectedAt: t0 + 120_000,
                botAction: "REJECTED",
                rejectionReason: "SOLDE_INSUFFISANT",
                rejectionCategory: "CAPITAL_BALANCE",
                intendedOrderUsdc: 20,
                intendedShares: 40,
                resolutionStatus: "RESOLVED_WIN",
                payoutPricePerShare: 1,
                resolvedAt: t0 + 200_000,
            },
            // 3) Rejeté SLIPPAGE_EXCESSIF sur c3 qui PERD -> perte évitée -15$ (baleine vend à perte partiellement avant)
            {
                detectedTradeId: "det_3",
                targetAddress: "0x1111111111111111111111111111111111111111",
                conditionId: "c3",
                outcomeLabel: "No",
                side: "BUY",
                price: 0.6,
                sizeShares: 500,
                sizeUsdc: 300,
                detectedAt: t0 + 220_000,
                botAction: "REJECTED",
                rejectionReason: "SLIPPAGE_EXCESSIF",
                rejectionCategory: "SLIPPAGE",
                intendedOrderUsdc: 15,
                intendedShares: 25,
                resolutionStatus: "RESOLVED_LOSS",
                payoutPricePerShare: 0,
                resolvedAt: t0 + 300_000,
            },
        ],
    });

    const replicated = points.find(
        (p) => p.detectedTradeId === "det_1" && p.eventKind === "REPLICATED"
    );
    assertEquals(replicated?.whaleSizeUsdc, 1000);
    assertEquals(replicated?.botCumulativeInvestedUsdc, 10);

    const rejGain = points.find((p) => p.detectedTradeId === "det_2" && p.eventKind === "REJECTED");
    assertEquals(rejGain?.potentialPnlUsdc, 20);
    assertEquals(rejGain?.rejectionCategory, "CAPITAL_BALANCE");

    const rejLoss = points.find((p) => p.detectedTradeId === "det_3" && p.eventKind === "REJECTED");
    assertEquals(rejLoss?.potentialPnlUsdc, -15);
    assertEquals(rejLoss?.rejectionCategory, "SLIPPAGE");

    const last = points[points.length - 1];
    // Baleine : +1000 (c1) +500 (c2) -300 (c3) = +1200$ sur 1800$ misés
    assertEquals(last?.whaleCumulativePnlUsdc, 1200);
    assertEquals(last?.whaleCumulativeInvestedUsdc, 1800);
    assertEquals(last?.myCumulativePnlUsdc, 10);
});

Deno.test("buildPerformanceDashboard - échantillonne 3000+ points en <= 120 points tout en gardant 100% des totaux", () => {
    const baseTs = 1700000000000;
    const targets = [
        { address: "0x1111111111111111111111111111111111111111", alias: "Alpha" },
        { address: "0x2222222222222222222222222222222222222222", alias: "Beta" },
    ];
    const rawPoints: Array<{
        timestamp: number;
        eventKind: "REJECTED" | "REPLICATED" | "BOT_CLOSE" | "REJECTION_OUTCOME";
        detectedTradeId?: string;
        tradeId?: string;
        side?: "BUY" | "SELL";
        costUsdc?: number;
        targetAddress: string;
        targetAlias: string;
        rejectionCategory?: "CAPITAL_BALANCE" | "SLIPPAGE";
        intendedOrderUsdc?: number;
        resolutionStatus?: "RESOLVED_WIN" | "RESOLVED_LOSS";
        potentialPnlUsdc?: number;
        potentialPnlDeltaUsdc?: number;
        botPnlDeltaUsdc?: number;
        botInvestedDeltaUsdc?: number;
        whaleInvestedDeltaUsdc?: number;
        whaleSizeUsdc?: number;
        myCumulativePnlUsdc: number;
        botCumulativeInvestedUsdc: number;
        portfolioValueUsdc: number;
        whaleCumulativeUsdc: number;
        whaleCumulativePnlUsdc: number;
        whaleCumulativeInvestedUsdc: number;
    }> = [];

    // 3000 rejets sur Alpha + 10 ordres répliqués sur Beta
    for (let i = 0; i < 3000; i++) {
        rawPoints.push({
            timestamp: baseTs + i * 1000,
            eventKind: "REJECTED",
            detectedTradeId: `r_${i}`,
            side: "BUY",
            targetAddress: "0x1111111111111111111111111111111111111111",
            targetAlias: "Alpha",
            rejectionCategory: i % 2 === 0 ? "CAPITAL_BALANCE" : "SLIPPAGE",
            intendedOrderUsdc: 10,
            resolutionStatus: i < 100 ? "RESOLVED_WIN" : "RESOLVED_LOSS",
            potentialPnlUsdc: i < 100 ? 10 : -10,
            whaleSizeUsdc: 100,
            whaleInvestedDeltaUsdc: 100,
            myCumulativePnlUsdc: 0,
            botCumulativeInvestedUsdc: 0,
            portfolioValueUsdc: 1000,
            whaleCumulativeUsdc: (i + 1) * 100,
            whaleCumulativePnlUsdc: 0,
            whaleCumulativeInvestedUsdc: (i + 1) * 100,
        });
    }

    for (let j = 0; j < 10; j++) {
        rawPoints.push({
            timestamp: baseTs + 4_000_000 + j * 1000,
            eventKind: "REPLICATED",
            tradeId: `b_${j}`,
            side: "BUY",
            costUsdc: 20,
            targetAddress: "0x2222222222222222222222222222222222222222",
            targetAlias: "Beta",
            botInvestedDeltaUsdc: 20,
            whaleInvestedDeltaUsdc: 200,
            whaleSizeUsdc: 200,
            myCumulativePnlUsdc: 50,
            botCumulativeInvestedUsdc: (j + 1) * 20,
            portfolioValueUsdc: 1050,
            whaleCumulativeUsdc: 300_000 + (j + 1) * 200,
            whaleCumulativePnlUsdc: 0,
            whaleCumulativeInvestedUsdc: 300_000 + (j + 1) * 200,
        });
    }

    const res = buildPerformanceDashboard({
        rawPoints,
        targets,
        initialCapital: 1000,
        nowMs: baseTs + 5_000_000,
        query: {
            period: "ALL",
            targetAddress: "ALL",
            maxPoints: 120,
            maxMarkers: 40,
        },
    });

    assertEquals(res.totalRawPoints, 3010);
    assertEquals(res.series.length <= 120, true);
    assertEquals(res.markers.length <= 40, true);
    assertEquals(res.rejectionSummary.totalCount, 3000);
    assertEquals(res.rejectionSummary.missedGainsUsdc, 1000); // 100 * +10
    assertEquals(res.rejectionSummary.avoidedLossesUsdc, 29000); // 2900 * 10
    assertEquals(res.whaleBreakdown.length, 2);
});

Deno.test("MetricsService - cache getPerformanceDashboard et invalide sur broadcast WebSocket", async () => {
    let tradeFindCalls = 0;
    const mockTargetModel = {
        find: () => ({ lean: () => ({ exec: () => Promise.resolve([]) }) }),
    };
    const mockTradeModel = {
        find: () => {
            tradeFindCalls++;
            return { sort: () => ({ lean: () => ({ exec: () => Promise.resolve([]) }) }) };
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

    const q = { period: "ALL" as const, targetAddress: "ALL", maxPoints: 120, maxMarkers: 40 };
    await service.getPerformanceDashboard(q);
    await service.getPerformanceDashboard({ ...q, period: "24H" });
    assertEquals(tradeFindCalls, 1);

    // L'événement trade:created invalide le cache
    gateway.broadcast("trade:created", { id: "tr_1" });
    await service.getPerformanceDashboard(q);
    assertEquals(tradeFindCalls, 2);
});

Deno.test("Mode Live vs Dry-Run - BotConfigService & MetricsService isolent liveBalanceUsdc (150 USDC) et données Live", async () => {
    const configState: Record<string, unknown> = {
        key: "singleton",
        simulatedBalanceUsdc: 1000,
        peakRealizedPnlUsdc: 420,
        isBotRunning: true,
    };

    const capturedMatches: Record<string, unknown>[] = [];
    const mockTradeModel = {
        aggregate: (pipeline: Array<{ $match: Record<string, unknown> }>) => {
            capturedMatches.push(pipeline[0]?.$match ?? {});
            return Promise.resolve([{ totalVolume: 25, totalTrades: 2 }]);
        },
        countDocuments: (filter: Record<string, unknown>) => {
            capturedMatches.push(filter);
            return { exec: () => Promise.resolve(0) };
        },
    };
    const mockPositionModel = {
        aggregate: (pipeline: Array<{ $match: Record<string, unknown> }>) => {
            const match = pipeline[0]?.$match ?? {};
            capturedMatches.push(match);
            if (match.status === "CLOSED") {
                return Promise.resolve([
                    {
                        totalRealizedPnl: 12.5,
                        dailyRealizedPnl: 12.5,
                        totalSettledPayout: 32.5,
                        count: 1,
                    },
                ]);
            }
            return Promise.resolve([
                { totalInvested: 20, totalCurrentValue: 22, totalUnrealizedPnl: 2, count: 1 },
            ]);
        },
    };
    const mockTargetModel = {
        countDocuments: () => ({ exec: () => Promise.resolve(1) }),
    };
    const mockConfigModel = {
        findOne: () => ({
            lean: () => ({ exec: () => Promise.resolve({ ...configState }) }),
        }),
        updateOne: (
            _q: unknown,
            update: { $set?: Record<string, unknown>; $max?: Record<string, unknown> }
        ) => {
            if (update.$set) Object.assign(configState, update.$set);
            if (update.$max) {
                for (const [k, v] of Object.entries(update.$max)) {
                    const prev = Number(configState[k] ?? 0);
                    const nextVal = Number(v);
                    if (nextVal > prev) configState[k] = nextVal;
                }
            }
            return { exec: () => Promise.resolve({ modifiedCount: 1 }) };
        },
    };

    const gateway = new EventsGateway();
    const metricsService = new MetricsService(
        mockTradeModel as unknown as Model<TradeDocument>,
        mockPositionModel as unknown as Model<PositionDocument>,
        mockTargetModel as unknown as Model<TargetDocument>,
        mockConfigModel as unknown as Model<ConfigDocument>,
        gateway
    );
    const configService = new BotConfigService(
        mockConfigModel as unknown as Model<ConfigDocument>,
        gateway,
        metricsService
    );

    // Heartbeat Live avec 150 USDC en Cash
    await configService.recordHeartbeat("1.0.0 (build #7)", false, 150.0);
    assertEquals(configState.liveBalanceUsdc, 150);
    assertEquals(configState.liveInitialCapitalUsdc, 150);

    // Dépôt suivant (solde passe à 130 après achat) : liveInitialCapitalUsdc reste 150
    await configService.recordHeartbeat("1.0.0 (build #7)", false, 130.0);
    assertEquals(configState.liveBalanceUsdc, 130);
    assertEquals(configState.liveInitialCapitalUsdc, 150);

    const liveMetrics = await metricsService.getMetrics();
    assertEquals(liveMetrics.availableCashUsdc, 130);
    assertEquals(liveMetrics.initialCapitalUsdc, 150);
    assertEquals(liveMetrics.peakRealizedPnlUsdc, 12.5);
    assertEquals(configState.peakRealizedPnlUsdc, 420); // Semi-prod / Dry-Run intact !
    assertEquals(
        capturedMatches.some((m) => m.isDryRun === false),
        true
    );
});

Deno.test("TradesService - hasExecutedTrade vérifie l'idempotence Live et resetSimulation préserve les données isDryRun=false", async () => {
    const deletedTradeFilters: Record<string, unknown>[] = [];
    const deletedPosFilters: Record<string, unknown>[] = [];
    let countFilterCaptured: Record<string, unknown> = {};

    const mockPositionModel = {
        deleteMany: (filter: Record<string, unknown>) => {
            deletedPosFilters.push(filter);
            return Promise.resolve({ deletedCount: 3 });
        },
    };
    const mockTargetModel = {
        updateMany: () => ({ exec: () => Promise.resolve({ modifiedCount: 0 }) }),
    };
    const mockTradeModel = {
        countDocuments: (filter: Record<string, unknown>) => {
            countFilterCaptured = filter;
            return { exec: () => Promise.resolve(1) };
        },
        deleteMany: (filter: Record<string, unknown>) => {
            deletedTradeFilters.push(filter);
            return { exec: () => Promise.resolve({ deletedCount: 5 }) };
        },
    };
    const gateway = new EventsGateway();
    const positionsService = new PositionsService(
        mockPositionModel as unknown as Model<PositionDocument>,
        mockTargetModel as unknown as Model<TargetDocument>,
        gateway,
        {} as unknown as DiscordNotifierService
    );
    const tradesService = new TradesService(
        mockTradeModel as unknown as Model<TradeDocument>,
        mockTargetModel as unknown as Model<TargetDocument>,
        positionsService,
        gateway
    );

    const dup = await tradesService.hasExecutedTrade("det_1", "0xhash_1", false);
    assertEquals(dup.exists, true);
    assertEquals(countFilterCaptured.isDryRun, false);

    await tradesService.resetSimulation();
    assertEquals(deletedTradeFilters[0], { isDryRun: { $ne: false } });
    assertEquals(deletedPosFilters[0], { isDryRun: { $ne: false } });
});

function matchesMongoFilter(
    doc: Record<string, unknown>,
    filter: Record<string, unknown>
): boolean {
    for (const [key, expected] of Object.entries(filter)) {
        if (key === "$or" && Array.isArray(expected)) {
            if (
                !expected.some((clause) =>
                    matchesMongoFilter(doc, clause as Record<string, unknown>)
                )
            ) {
                return false;
            }
            continue;
        }
        if (expected && typeof expected === "object" && !Array.isArray(expected)) {
            const ops = expected as Record<string, unknown>;
            if ("$in" in ops && Array.isArray(ops.$in)) {
                if (!ops.$in.includes(doc[key])) return false;
                continue;
            }
            if ("$ne" in ops) {
                if (doc[key] === ops.$ne) return false;
                continue;
            }
        }
        if (doc[key] !== expected) {
            return false;
        }
    }
    return true;
}

Deno.test("WhaleTradesService, TradesService & TradesController - isole la déduplication multi-baleines sur un même transactionHash", async () => {
    const savedWhaleDocs: Array<Record<string, unknown>> = [];
    const savedTradeDocs: Array<Record<string, unknown>> = [];

    class MockWhaleTradeModel {
        private readonly doc: Record<string, unknown>;
        constructor(data: Record<string, unknown>) {
            this.doc = {
                ...data,
                targetAddress: String(data.targetAddress).toLowerCase(),
                ...(data.assetAddress
                    ? { assetAddress: String(data.assetAddress).toLowerCase() }
                    : {}),
                _id: `wt_${savedWhaleDocs.length + 1}`,
            };
        }
        save() {
            savedWhaleDocs.push(this.doc);
            return Promise.resolve({ toObject: () => this.doc });
        }
        static findOne(filter: Record<string, unknown>) {
            const match = savedWhaleDocs.find((d) => matchesMongoFilter(d, filter)) ?? null;
            return {
                lean: () => ({
                    exec: () => Promise.resolve(match),
                }),
            };
        }
    }

    class MockTradeModel {
        private readonly doc: Record<string, unknown>;
        constructor(data: Record<string, unknown>) {
            this.doc = {
                ...data,
                targetAddress: String(data.targetAddress).toLowerCase(),
                ...(data.assetAddress
                    ? { assetAddress: String(data.assetAddress).toLowerCase() }
                    : {}),
                _id: `tr_${savedTradeDocs.length + 1}`,
            };
        }
        save() {
            savedTradeDocs.push(this.doc);
            return Promise.resolve({ toObject: () => this.doc });
        }
        static findOne(filter: Record<string, unknown>) {
            const match = savedTradeDocs.find((d) => matchesMongoFilter(d, filter)) ?? null;
            return {
                lean: () => ({
                    exec: () => Promise.resolve(match),
                }),
            };
        }
        static countDocuments(filter: Record<string, unknown>) {
            const count = savedTradeDocs.filter((d) => matchesMongoFilter(d, filter)).length;
            return {
                exec: () => Promise.resolve(count),
            };
        }
    }

    const mockTargetModel = {
        findOneAndUpdate: () => Promise.resolve(null),
    };
    const mockPositionsService = {
        recordBuy: () => Promise.resolve(null),
        recordSell: () => Promise.resolve(null),
    } as unknown as PositionsService;

    const gateway = new EventsGateway();
    gateway.setBotDryRun(false);
    const whaleService = new WhaleTradesService(
        MockWhaleTradeModel as unknown as Model<WhaleTradeDocument>,
        gateway
    );
    const tradesService = new TradesService(
        MockTradeModel as unknown as Model<TradeDocument>,
        mockTargetModel as unknown as Model<TargetDocument>,
        mockPositionsService,
        gateway
    );
    const tradesController = new TradesController(tradesService);

    const rn1Addr = "0x2005d16a84ceefa912d4e380cd32e7ff827875ea";
    const f0Addr = "0xf0e9c339e5006231de664d025eee0ec172221a15";
    const sharedTx = "0xddd70a6e8dae9eb9da08cb16629a058757443853449862ae20deede0ca1ca563";
    const cid = "0x56c5f19d62034ac066611d5df04632540c8039a09954ab6568f99a034544dd0c";
    const assetPelicans =
        "51991181857353131000631792346759342527329856357684984826435122787033046396571";
    const assetKnicks =
        "42112985145754355448518103762459185770000254829836557067660456370819126968315";

    await whaleService.recordWhaleTrade({
        detectedTradeId: `det_${sharedTx}_${rn1Addr}`,
        targetAddress: rn1Addr,
        conditionId: cid,
        assetAddress: assetPelicans,
        outcomeLabel: "Pelicans",
        side: "BUY",
        price: 0.44,
        sizeShares: 245,
        sizeUsdc: 107.8,
        transactionHash: sharedTx,
        detectedAt: 1797475815000,
        source: "POLYMARKET_API",
        isDryRun: false,
        botAction: "REPLICATED",
        botCostUsdc: 10,
        botShares: 22.72,
        intendedOrderUsdc: 10,
        intendedShares: 22.72,
        resolutionStatus: "OPEN",
    });

    await whaleService.recordWhaleTrade({
        detectedTradeId: `det_${sharedTx}_${f0Addr}`,
        targetAddress: f0Addr,
        conditionId: cid,
        assetAddress: assetKnicks,
        outcomeLabel: "Knicks",
        side: "BUY",
        price: 0.56,
        sizeShares: 16531.64,
        sizeUsdc: 9461.39,
        transactionHash: sharedTx,
        detectedAt: 1797475815000,
        source: "POLYMARKET_API",
        isDryRun: false,
        botAction: "REPLICATED",
        botCostUsdc: 8,
        botShares: 14.28,
        intendedOrderUsdc: 8,
        intendedShares: 14.28,
        resolutionStatus: "OPEN",
    });

    assertEquals(
        savedWhaleDocs.length,
        2,
        "Les deux baleines sur un même txHash doivent être enregistrées"
    );

    // Même baleine, même fill rejoué sous un autre detectedTradeId (ex: RPC vs API) -> dédupliqué
    await whaleService.recordWhaleTrade({
        detectedTradeId: `det_rpc_${sharedTx}_${f0Addr}`,
        targetAddress: f0Addr,
        conditionId: cid,
        assetAddress: assetKnicks,
        outcomeLabel: "Knicks",
        side: "BUY",
        price: 0.56,
        sizeShares: 16531.64,
        sizeUsdc: 9461.39,
        transactionHash: sharedTx,
        detectedAt: 1797475815000,
        source: "POLYGON_RPC",
        isDryRun: false,
        botAction: "REPLICATED",
        botCostUsdc: 8,
        botShares: 14.28,
        intendedOrderUsdc: 8,
        intendedShares: 14.28,
        resolutionStatus: "OPEN",
    });
    assertEquals(savedWhaleDocs.length, 2);

    // TradesService: enregistrer RN1 puis vérifier que hasExecutedTrade n'ignore PAS 0xF0e9c3
    await tradesService.recordTrade({
        id: "live_buy_rn1",
        detectedTradeId: `det_${sharedTx}_${rn1Addr}`,
        targetAddress: rn1Addr,
        conditionId: cid,
        assetAddress: assetPelicans,
        outcomeLabel: "Pelicans",
        side: "BUY",
        targetPrice: 0.44,
        executedPrice: 0.44,
        slippagePercent: 0,
        shares: 22.72,
        costUsdc: 10,
        transactionHash: sharedTx,
        status: "FILLED",
        isDryRun: false,
        executedAt: 1797475816000,
    });

    const f0ExistsBefore = await tradesController.hasExecutedTrade({
        detectedTradeId: `det_${sharedTx}_${f0Addr}`,
        transactionHash: sharedTx,
        targetAddress: f0Addr,
        assetAddress: assetKnicks,
        isDryRun: "false",
    });
    assertEquals(f0ExistsBefore.exists, false);

    const rn1Exists = await tradesController.hasExecutedTrade({
        detectedTradeId: `det_${sharedTx}_${rn1Addr}`,
        transactionHash: sharedTx,
        targetAddress: rn1Addr,
        assetAddress: assetPelicans,
        isDryRun: "false",
    });
    assertEquals(rn1Exists.exists, true);

    await tradesService.recordTrade({
        id: "live_buy_f0",
        detectedTradeId: `det_${sharedTx}_${f0Addr}`,
        targetAddress: f0Addr,
        conditionId: cid,
        assetAddress: assetKnicks,
        outcomeLabel: "Knicks",
        side: "BUY",
        targetPrice: 0.56,
        executedPrice: 0.56,
        slippagePercent: 0,
        shares: 14.28,
        costUsdc: 8,
        transactionHash: sharedTx,
        status: "FILLED",
        isDryRun: false,
        executedAt: 1797475817000,
    });
    assertEquals(
        savedTradeDocs.length,
        2,
        "Les deux trades exécutés sur le même txHash doivent être persistés"
    );
});
