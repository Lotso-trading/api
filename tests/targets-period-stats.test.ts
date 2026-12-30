import "reflect-metadata";
import { assertEquals, assertThrows } from "jsr:@std/assert";
import { METHOD_METADATA, PATH_METADATA } from "@nestjs/common/constants";
import type { Model } from "mongoose";
import {
    formatDateAsPeriodKey,
    formatPeriodBucket,
    isValidPeriodKeyForGranularity,
    resolveSafeTimeZone,
} from "../src/common/utils/period-bucket.util.ts";
import {
    buildTargetPeriodStatsRows,
    TargetsPeriodStatsQuerySchema,
} from "../src/common/utils/targets-period-stats.util.ts";
import type { PositionDocument } from "../src/database/schemas/position.schema.ts";
import type { TargetDocument } from "../src/database/schemas/target.schema.ts";
import type { TradeDocument } from "../src/database/schemas/trade.schema.ts";
import type { BotConfigService } from "../src/modules/config/config.service.ts";
import { DashboardWsService } from "../src/modules/gateway/dashboard-ws.service.ts";
import { EventsGateway } from "../src/modules/gateway/events.gateway.ts";
import type { MetricsService } from "../src/modules/metrics/metrics.service.ts";
import type { PositionsService } from "../src/modules/positions/positions.service.ts";
import type { SystemService } from "../src/modules/system/system.service.ts";
import { TargetsController } from "../src/modules/targets/targets.controller.ts";
import { TargetsService } from "../src/modules/targets/targets.service.ts";
import type { TradesService } from "../src/modules/trades/trades.service.ts";

Deno.test("period-bucket.util - gère fuseaux horaires et frontières de semaines ISO", () => {
    assertEquals(resolveSafeTimeZone("Invalid/Zone"), "UTC");
    assertEquals(resolveSafeTimeZone("Europe/Paris"), "Europe/Paris");

    // 2026-12-27T23:30:00Z est le 28 déc. à Paris (UTC+1) -> bascule de jour ET de semaine ISO (W52 -> W53)
    const lateUtc = new Date("2026-12-27T23:30:00Z");
    assertEquals(formatDateAsPeriodKey(lateUtc, "day", "UTC"), "2026-12-27");
    assertEquals(formatDateAsPeriodKey(lateUtc, "day", "Europe/Paris"), "2026-12-28");
    assertEquals(formatDateAsPeriodKey(lateUtc, "week", "UTC"), "2026-W52");
    assertEquals(formatDateAsPeriodKey(lateUtc, "week", "Europe/Paris"), "2026-W53");

    // Frontière d'année ISO : 2027-01-01 appartient encore à 2026-W53
    const jan1_2027 = new Date("2027-01-01T12:00:00Z");
    assertEquals(formatDateAsPeriodKey(jan1_2027, "week", "UTC"), "2026-W53");
    assertEquals(formatDateAsPeriodKey(jan1_2027, "month", "UTC"), "2027-01");
    assertEquals(formatDateAsPeriodKey(jan1_2027, "year", "UTC"), "2027");

    // 2027-01-04 démarre 2027-W01
    assertEquals(
        formatDateAsPeriodKey(new Date("2027-01-04T00:00:00Z"), "week", "UTC"),
        "2027-W01"
    );

    // 2025-12-29 appartient déjà à 2026-W01
    assertEquals(
        formatDateAsPeriodKey(new Date("2025-12-29T12:00:00Z"), "week", "UTC"),
        "2026-W01"
    );

    // Validation des formats
    assertEquals(isValidPeriodKeyForGranularity("2026-12-27", "day"), true);
    assertEquals(isValidPeriodKeyForGranularity("2026-12-27", "week"), false);
    assertEquals(isValidPeriodKeyForGranularity("2026-W53", "week"), true);
    assertEquals(isValidPeriodKeyForGranularity("2026-W54", "week"), false);
    assertEquals(isValidPeriodKeyForGranularity("2026-W00", "week"), false);
    assertEquals(isValidPeriodKeyForGranularity("2026-12", "month"), true);
    assertEquals(isValidPeriodKeyForGranularity("2026-13", "month"), false);
    assertEquals(isValidPeriodKeyForGranularity("2026", "year"), true);

    assertEquals(formatPeriodBucket("2026", "year").periodLabel, "2026");
});

Deno.test("TargetsPeriodStatsQuerySchema - valide granularité, periodKey et fuseau horaire", () => {
    const parsedDefault = TargetsPeriodStatsQuerySchema.parse({});
    assertEquals(parsedDefault.granularity, "day");
    assertEquals(parsedDefault.tz, "UTC");
    assertEquals(parsedDefault.periodKey, undefined);

    const parsedWeek = TargetsPeriodStatsQuerySchema.parse({
        granularity: "week",
        periodKey: "2026-W52",
        tz: "Europe/Paris",
    });
    assertEquals(parsedWeek.granularity, "week");
    assertEquals(parsedWeek.periodKey, "2026-W52");

    assertThrows(() => TargetsPeriodStatsQuerySchema.parse({ granularity: "quarter" }));
    assertThrows(() =>
        TargetsPeriodStatsQuerySchema.parse({ granularity: "day", periodKey: "bad" })
    );
    assertThrows(() =>
        TargetsPeriodStatsQuerySchema.parse({ granularity: "week", periodKey: "2026-W54" })
    );
});

Deno.test("buildTargetPeriodStatsRows - fusionne positions/trades, exclut annulés du WR et trie par PnL", () => {
    const { items, totals } = buildTargetPeriodStatsRows(
        [
            {
                _id: "0xAAA",
                count: 4,
                totalInvested: 100,
                totalPayout: 145,
                netPnl: 45,
                totalShares: 200,
                winCount: 2,
                lossCount: 1,
                cancelledCount: 1,
                totalGains: 60,
                totalLosses: 15,
            },
            {
                _id: "0xbbb",
                count: 1,
                totalInvested: 50,
                totalPayout: 30,
                netPnl: -20,
                totalShares: 100,
                winCount: 0,
                lossCount: 1,
                cancelledCount: 0,
                totalGains: 0,
                totalLosses: 20,
            },
        ],
        [
            { _id: "0xaaa", tradesCount: 3, volumeUsdc: 80.555 },
            { _id: "0xccc", tradesCount: 2, volumeUsdc: 40 },
        ]
    );

    assertEquals(
        items.map((i) => i.targetAddress),
        ["0xaaa", "0xccc", "0xbbb"]
    );

    const aaa = items[0];
    assertEquals(aaa?.trades, 3);
    assertEquals(aaa?.volumeUsdc, 80.56);
    assertEquals(aaa?.wins, 2);
    assertEquals(aaa?.losses, 1);
    assertEquals(aaa?.cancelled, 1);
    assertEquals(aaa?.totalClosed, 4);
    assertEquals(aaa?.winRatePercent, 66.67); // 2 / (2 + 1) hors annulé

    const ccc = items[1];
    assertEquals(ccc?.trades, 2);
    assertEquals(ccc?.volumeUsdc, 40);
    assertEquals(ccc?.realizedPnlUsdc, 0);
    assertEquals(ccc?.totalClosed, 0);

    assertEquals(totals.netPnlUsdc, 25);
    assertEquals(totals.volumeUsdc, 120.56);
    assertEquals(totals.trades, 5);
    assertEquals(totals.wins, 2);
    assertEquals(totals.losses, 2);
    assertEquals(totals.cancelled, 1);
    assertEquals(totals.totalClosed, 5);
    assertEquals(totals.winRatePercent, 50);
});

Deno.test("TargetsService.getPeriodStats - applique le mode actif, gère les periodKey invalides et trie availablePeriods", async () => {
    const gateway = new EventsGateway();
    gateway.setBotDryRun(false);

    const capturedPosPipelines: unknown[][] = [];
    const capturedTradePipelines: unknown[][] = [];

    const mockTargetModel = {} as Model<TargetDocument>;
    const mockPosModel = {
        aggregate: (pipeline: unknown[]) => {
            capturedPosPipelines.push(pipeline);
            return Promise.resolve([
                {
                    byTarget: [
                        {
                            _id: "0x1111111111111111111111111111111111111111",
                            count: 2,
                            totalInvested: 40,
                            totalPayout: 75,
                            netPnl: 35,
                            totalShares: 75,
                            winCount: 2,
                            lossCount: 0,
                            cancelledCount: 0,
                            totalGains: 35,
                            totalLosses: 0,
                        },
                    ],
                    periods: [
                        { _id: "2026-12-25", netPnl: -10, count: 1 },
                        { _id: "2026-12-26", netPnl: 35, count: 2 },
                    ],
                },
            ]);
        },
    } as unknown as Model<PositionDocument>;

    const mockTradeModel = {
        aggregate: (pipeline: unknown[]) => {
            capturedTradePipelines.push(pipeline);
            return Promise.resolve([
                {
                    byTarget: [
                        {
                            _id: "0x1111111111111111111111111111111111111111",
                            tradesCount: 4,
                            volumeUsdc: 60,
                        },
                    ],
                    periods: [
                        { _id: "2026-12-26", tradesCount: 4 },
                        { _id: "2026-12-24", tradesCount: 1 },
                    ],
                },
            ]);
        },
    } as unknown as Model<TradeDocument>;

    const service = new TargetsService(
        mockTargetModel,
        mockPosModel,
        gateway,
        undefined,
        undefined,
        mockTradeModel
    );

    const refDate = new Date("2026-12-27T12:00:00Z");
    const res = await service.getPeriodStats(
        { granularity: "day", periodKey: "2026-12-26", tz: "UTC" },
        refDate
    );

    assertEquals(res.granularity, "day");
    assertEquals(res.periodKey, "2026-12-26");
    assertEquals(res.currentPeriodKey, "2026-12-27");
    assertEquals(res.totals.netPnlUsdc, 35);
    assertEquals(res.totals.trades, 4);
    assertEquals(res.totals.volumeUsdc, 60);
    assertEquals(res.items.length, 1);
    assertEquals(
        res.availablePeriods.map((p) => p.periodKey),
        ["2026-12-27", "2026-12-26", "2026-12-25", "2026-12-24"]
    );
    assertEquals(res.availablePeriods[0]?.netPnlUsdc, 0);
    assertEquals(res.availablePeriods[1]?.tradesCount, 4);

    // Vérifie le filtre LIVE (isDryRun: false) dans le $match initial
    const firstPosStage = capturedPosPipelines[0]?.[0] as
        | { $match: Record<string, unknown> }
        | undefined;
    const firstTradeStage = capturedTradePipelines[0]?.[0] as
        | { $match: Record<string, unknown> }
        | undefined;
    assertEquals(firstPosStage?.$match.status, "CLOSED");
    assertEquals(firstPosStage?.$match.isDryRun, false);
    assertEquals(firstTradeStage?.$match.status, "FILLED");
    assertEquals(firstTradeStage?.$match.isDryRun, false);

    // Un periodKey d'une autre granularité retombe proprement sur currentPeriodKey
    const fallbackRes = await service.getPeriodStats(
        { granularity: "month", periodKey: "2026-12-26", tz: "UTC" },
        refDate
    );
    assertEquals(fallbackRes.periodKey, "2026-12");
    assertEquals(fallbackRes.currentPeriodKey, "2026-12");
});

Deno.test("TargetsController & DashboardWsService - route period-stats avant :id et handler RPC targets:period-stats", async () => {
    const methodNames = Object.getOwnPropertyNames(TargetsController.prototype);
    const periodIdx = methodNames.indexOf("getPeriodStats");
    const byIdIdx = methodNames.indexOf("findById");
    assertEquals(periodIdx !== -1 && byIdIdx !== -1 && periodIdx < byIdIdx, true);

    const periodStatsFn = TargetsController.prototype.getPeriodStats;
    assertEquals(Reflect.getMetadata(PATH_METADATA, periodStatsFn), "period-stats");
    assertEquals(Reflect.getMetadata(METHOD_METADATA, periodStatsFn), 0); // RequestMethod.GET

    const registeredHandlers = new Map<
        string,
        (raw: unknown, socket: unknown, principal: unknown) => Promise<unknown>
    >();
    const gateway = {
        onBroadcast: () => {},
        hasConnectedDashboards: () => false,
        registerRpcHandler: (
            action: string,
            handler: (raw: unknown, socket: unknown, principal: unknown) => Promise<unknown>
        ) => {
            registeredHandlers.set(action, handler);
        },
    } as unknown as EventsGateway;
    let capturedQuery: unknown = null;
    const fakeTargetsService = {
        findAll: () => Promise.resolve([]),
        getPeriodStats: (q: unknown) => {
            capturedQuery = q;
            return Promise.resolve({
                granularity: "week",
                periodKey: "2026-W52",
                periodLabel: "S52 2026",
                currentPeriodKey: "2026-W52",
                startTimestamp: 0,
                endTimestamp: 1,
                totals: {
                    netPnlUsdc: 0,
                    volumeUsdc: 0,
                    trades: 0,
                    wins: 0,
                    losses: 0,
                    cancelled: 0,
                    totalClosed: 0,
                    winRatePercent: 0,
                    totalInvestedUsdc: 0,
                    totalPayoutUsdc: 0,
                    roiPercent: 0,
                },
                items: [],
                availablePeriods: [],
            });
        },
    } as unknown as TargetsService;

    const wsService = new DashboardWsService(
        gateway,
        {} as SystemService,
        {} as MetricsService,
        fakeTargetsService,
        {} as PositionsService,
        {} as TradesService,
        {} as BotConfigService
    );
    wsService.onModuleInit();
    try {
        const handler = registeredHandlers.get("targets:period-stats");
        assertEquals(typeof handler, "function");
        const result = await handler?.(
            {
                granularity: "week",
                periodKey: "2026-W52",
                tz: "Europe/Paris",
            },
            {},
            { role: "guest" }
        );
        assertEquals(capturedQuery, {
            granularity: "week",
            periodKey: "2026-W52",
            tz: "Europe/Paris",
        });
        assertEquals((result as { granularity: string }).granularity, "week");
    } finally {
        wsService.onModuleDestroy();
    }
});
