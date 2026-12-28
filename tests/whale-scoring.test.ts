import "reflect-metadata";
import { assertEquals } from "jsr:@std/assert";
import { DEFAULT_RISK_CONFIG, DEFAULT_WHALE_SCORING_CONFIG } from "@lotso-trading/shared";
import type { Model } from "mongoose";
import type { ConfigDocument } from "../src/database/schemas/config.schema.ts";
import type { PositionDocument } from "../src/database/schemas/position.schema.ts";
import type { TargetDocument } from "../src/database/schemas/target.schema.ts";
import type { WhaleTradeDocument } from "../src/database/schemas/whale-trade.schema.ts";
import { EventsGateway } from "../src/modules/gateway/events.gateway.ts";
import { TargetsService } from "../src/modules/targets/targets.service.ts";
import {
    computeWhaleScoringMetrics,
    WhaleScoringService,
} from "../src/modules/targets/whale-scoring.service.ts";

const WHALE_ADDR = "0x4bfb41d5b3570defd03c39a9a4d8de6bd8b8982e";
const PROXY_ADDR = "0x1111111111111111111111111111111111111111";

Deno.test("computeWhaleScoringMetrics - calcule 6 critères et distingue ELIGIBLE / WATCH / UNDERPERFORMING / INSUFFICIENT_DATA", () => {
    const now = Date.UTC(2026, 11, 20, 12, 0, 0);

    // 1. INSUFFICIENT_DATA (< minTrades)
    const few = computeWhaleScoringMetrics(
        Array.from({ length: 5 }, (_, i) => ({
            realizedPnlUsdc: 10,
            costUsdc: 20,
            closedAt: now - i * 3600_000,
        })),
        DEFAULT_WHALE_SCORING_CONFIG,
        now
    );
    assertEquals(few.verdict, "INSUFFICIENT_DATA");
    assertEquals(few.evaluatedTrades, 5);

    // 2. ELIGIBLE : 20 trades solides (75% win rate, profit factor élevé, faible MDD, cohérent)
    const strongTrades = Array.from({ length: 20 }, (_, i) => ({
        realizedPnlUsdc: i % 4 === 0 ? -15 : 25,
        costUsdc: 50,
        closedAt: now - (20 - i) * 86_400_000,
    }));
    const eligible = computeWhaleScoringMetrics(strongTrades, DEFAULT_WHALE_SCORING_CONFIG, now);
    assertEquals(eligible.verdict, "ELIGIBLE");
    assertEquals(eligible.winRatePercent, 75);
    assertEquals(eligible.score >= 70, true);
    assertEquals(eligible.failureReasons.length, 0);

    // 3. UNDERPERFORMING : mauvais win rate (< 52%) et profit factor < 1.2
    const weakTrades = Array.from({ length: 20 }, (_, i) => ({
        realizedPnlUsdc: i % 5 === 0 ? 15 : -20,
        costUsdc: 50,
        closedAt: now - (20 - i) * 86_400_000,
    }));
    const underperforming = computeWhaleScoringMetrics(
        weakTrades,
        DEFAULT_WHALE_SCORING_CONFIG,
        now
    );
    assertEquals(underperforming.verdict, "UNDERPERFORMING");
    assertEquals(underperforming.failureReasons.length >= 2, true);

    // 4. WATCH : seuils critiques globaux OK (16 wins anciens + 4 pertes récentes), consistance récente < 50%
    const tailDropTrades = [
        ...Array.from({ length: 16 }, (_, i) => ({
            realizedPnlUsdc: 20,
            costUsdc: 40,
            closedAt: now - (22 - i) * 86_400_000,
        })),
        ...Array.from({ length: 4 }, (_, i) => ({
            realizedPnlUsdc: -5,
            costUsdc: 40,
            closedAt: now - (5 - i) * 3600_000,
        })),
    ];
    const watch = computeWhaleScoringMetrics(
        tailDropTrades,
        { ...DEFAULT_WHALE_SCORING_CONFIG, consistencyWindowTrades: 6, minConsistencyPercent: 50 },
        now
    );
    assertEquals(watch.verdict, "WATCH");
});

Deno.test("WhaleScoringService - interroge Polymarket /v2/positions?status=CLOSED (curseur, proxyAddress), fallback BDD, auto-disable & protection autoScoringExcluded", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const targetsDb: Array<Record<string, unknown>> = [
        {
            _id: "507f1f77bcf86cd799439021",
            address: WHALE_ADDR,
            proxyAddress: PROXY_ADDR,
            alias: "WeakWhale",
            enabled: true,
            weightMultiplier: 1,
            autoScoringExcluded: false,
            stats: {
                totalCopiedTrades: 0,
                totalCopiedVolumeUsdc: 0,
                realizedPnlUsdc: 0,
                winRatePercent: 0,
            },
            createdAt: new Date(),
            updatedAt: new Date(),
        },
        {
            _id: "507f1f77bcf86cd799439022",
            address: "0x2222222222222222222222222222222222222222",
            alias: "ProtectedWhale",
            enabled: true,
            weightMultiplier: 1,
            autoScoringExcluded: true,
            stats: {
                totalCopiedTrades: 0,
                totalCopiedVolumeUsdc: 0,
                realizedPnlUsdc: 0,
                winRatePercent: 0,
            },
            createdAt: new Date(),
            updatedAt: new Date(),
        },
    ];

    const recordedLogs: Array<Record<string, unknown>> = [];
    const recordedNotifs: Array<Record<string, unknown>> = [];
    const broadcasts: Array<{ evt: string; payload: unknown }> = [];
    const requestedUrls: string[] = [];

    const mockTargetModel = {
        find: () => ({
            lean: () => ({ exec: () => Promise.resolve(targetsDb.map((d) => ({ ...d }))) }),
        }),
        findById: (id: string) => ({
            lean: () => ({
                exec: () => Promise.resolve(targetsDb.find((d) => d._id === id) ?? null),
            }),
        }),
        findByIdAndUpdate: (id: string, update: { $set?: Record<string, unknown> }) => {
            const doc = targetsDb.find((d) => d._id === id);
            if (doc && update.$set) Object.assign(doc, update.$set);
            return { lean: () => ({ exec: () => Promise.resolve(doc ? { ...doc } : null) }) };
        },
    };
    const mockPositionModel = { aggregate: () => Promise.resolve([]) };
    const mockConfigModel = {
        findOne: () => ({
            lean: () => ({
                exec: () =>
                    Promise.resolve({
                        ...DEFAULT_RISK_CONFIG,
                        whaleScoringConfig: {
                            ...DEFAULT_WHALE_SCORING_CONFIG,
                            enabled: true,
                            autoDisableUnderperforming: true,
                            minTrades: 15,
                        },
                    }),
            }),
        }),
    };
    const mockWhaleTradeModel = {
        find: () => ({
            sort: () => ({
                limit: () => ({
                    lean: () => ({
                        exec: () =>
                            Promise.resolve(
                                Array.from({ length: 16 }, (_, i) => ({
                                    resolutionStatus: "RESOLVED_LOSS",
                                    price: 0.5,
                                    sizeShares: 20,
                                    sizeUsdc: 10,
                                    detectedAt: (nowSec - (i + 1) * 3600) * 1000,
                                }))
                            ),
                    }),
                }),
            }),
        }),
    };

    const gateway = {
        broadcast: (evt: string, payload: unknown) => broadcasts.push({ evt, payload }),
    } as unknown as EventsGateway;
    const targetsService = new TargetsService(
        mockTargetModel as unknown as Model<TargetDocument>,
        mockPositionModel as unknown as Model<PositionDocument>,
        gateway
    );

    const mockFetch = ((input: string | URL | Request) => {
        const url = String(input);
        requestedUrls.push(url);
        if (url.includes(PROXY_ADDR)) {
            const parsed = new URL(url);
            const status = parsed.searchParams.get("status");
            if (status === "REDEEMABLE") {
                return Promise.resolve(
                    new Response(
                        JSON.stringify({
                            data: [],
                            pagination: {
                                limit: 100,
                                offset: 0,
                                has_more: false,
                                next_cursor: null,
                            },
                        }),
                        { status: 200, headers: { "content-type": "application/json" } }
                    )
                );
            }
            const isSecondPage = parsed.searchParams.get("cursor") === "cursor-page-2";
            // WeakWhale : 18 pertes sur Polymarket réparties sur 2 pages (curseur v2) + 1 entrée null ignorée
            const rows = isSecondPage
                ? [
                      ...Array.from({ length: 8 }, (_, i) => ({
                          realized_pnl: -15,
                          total_size: 60,
                          avg_price: 0.5,
                          total_cost_usdc: 0.12, // reliquat trompeur ignoré au profit de total_size * avg_price
                          last_event_at: nowSec - (i + 11) * 7200,
                      })),
                      {
                          realized_pnl: null,
                          total_size: 100,
                          avg_price: 0.5,
                          last_event_at: nowSec - 99 * 7200,
                      },
                  ]
                : Array.from({ length: 10 }, (_, i) => ({
                      realized_pnl: -15,
                      total_size: 60,
                      avg_price: 0.5,
                      total_cost_usdc: 0,
                      last_event_at: nowSec - (i + 1) * 7200,
                  }));
            return Promise.resolve(
                new Response(
                    JSON.stringify({
                        data: rows,
                        pagination: {
                            limit: 50,
                            offset: 0,
                            has_more: !isSecondPage,
                            next_cursor: isSecondPage ? null : "cursor-page-2",
                        },
                    }),
                    {
                        status: 200,
                        headers: { "content-type": "application/json" },
                    }
                )
            );
        }
        // Simule erreur réseau pour ProtectedWhale -> fallback BDD whale_trades
        return Promise.reject(new Error("Network timeout"));
    }) as typeof fetch;

    const service = new WhaleScoringService(
        mockTargetModel as unknown as Model<TargetDocument>,
        targetsService,
        gateway,
        undefined,
        {
            configModel: mockConfigModel as unknown as Model<ConfigDocument>,
            whaleTradeModel: mockWhaleTradeModel as unknown as Model<WhaleTradeDocument>,
            logsService: {
                record: (entry: Record<string, unknown>) => {
                    recordedLogs.push(entry);
                    return Promise.resolve(entry);
                },
            } as never,
            webNotificationsService: {
                createAndBroadcast: (n: Record<string, unknown>) => {
                    recordedNotifs.push(n);
                    return Promise.resolve(n);
                },
            } as never,
            fetchFn: mockFetch,
        }
    );

    const evaluated = await service.evaluateAllTargets();
    assertEquals(evaluated.length, 2);
    // Vérifie que PROXY_ADDR a bien été utilisé sur /v2/positions (CLOSED paginé par curseur + REDEEMABLE)
    const proxyClosedUrls = requestedUrls.filter(
        (u) => u.includes(`user=${PROXY_ADDR}`) && u.includes("status=CLOSED")
    );
    const proxyRedeemableUrls = requestedUrls.filter(
        (u) => u.includes(`user=${PROXY_ADDR}`) && u.includes("status=REDEEMABLE")
    );
    const [firstUrlRaw, secondUrlRaw] = proxyClosedUrls;
    assertEquals(proxyClosedUrls.length, 2);
    assertEquals(proxyRedeemableUrls.length, 1);
    assertEquals(typeof firstUrlRaw, "string");
    assertEquals(typeof secondUrlRaw, "string");
    const firstProxyUrl = new URL(firstUrlRaw ?? "");
    assertEquals(firstProxyUrl.pathname, "/v2/positions");
    assertEquals(firstProxyUrl.searchParams.get("status"), "CLOSED");
    assertEquals(firstProxyUrl.searchParams.get("sort_by"), "TIMESTAMP");
    assertEquals(firstProxyUrl.searchParams.get("sort_direction"), "DESC");
    assertEquals(firstProxyUrl.searchParams.has("offset"), false);
    assertEquals(new URL(secondUrlRaw ?? "").searchParams.get("cursor"), "cursor-page-2");

    // WeakWhale doit être UNDERPERFORMING (18 trades évalués, entrée realized_pnl: null ignorée) et désactivée
    const weak = evaluated.find((t) => t.id === "507f1f77bcf86cd799439021");
    assertEquals(weak?.scoring?.evaluatedTrades, 18);
    assertEquals(weak?.scoring?.verdict, "UNDERPERFORMING");
    assertEquals(weak?.enabled, false);
    assertEquals(weak?.scoring?.maxDrawdownPercent, 100);
    assertEquals(
        recordedLogs.some((l) => l.category === "WHALE_AUTO_DISABLED"),
        true
    );
    assertEquals(recordedNotifs.length, 1);

    // ProtectedWhale (fallback BDD) est UNDERPERFORMING MAIS protégée par autoScoringExcluded=true
    const protectedWhale = evaluated.find((t) => t.id === "507f1f77bcf86cd799439022");
    assertEquals(protectedWhale?.scoring?.verdict, "UNDERPERFORMING");
    assertEquals(protectedWhale?.enabled, true);
    assertEquals(
        broadcasts.some((b) => b.evt === "target:updated"),
        true
    );
});

Deno.test("WhaleScoringService - calcule costUsdc depuis total_size * avg_price sur /v2/positions?status=CLOSED (ignore total_cost_usdc résiduel)", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const targetDoc: Record<string, unknown> = {
        _id: "507f1f77bcf86cd799439023",
        address: WHALE_ADDR,
        proxyAddress: PROXY_ADDR,
        alias: "CostBasisWhale",
        enabled: true,
        weightMultiplier: 1,
        autoScoringExcluded: false,
        stats: {
            totalCopiedTrades: 0,
            totalCopiedVolumeUsdc: 0,
            realizedPnlUsdc: 0,
            winRatePercent: 0,
        },
        createdAt: new Date(),
        updatedAt: new Date(),
    };
    const mockTargetModel = {
        findById: () => ({ lean: () => ({ exec: () => Promise.resolve({ ...targetDoc }) }) }),
        findByIdAndUpdate: (_id: string, update: { $set?: Record<string, unknown> }) => {
            if (update.$set) Object.assign(targetDoc, update.$set);
            return { lean: () => ({ exec: () => Promise.resolve({ ...targetDoc }) }) };
        },
    };
    const mockPositionModel = { aggregate: () => Promise.resolve([]) };
    const gateway = { broadcast: () => {} } as unknown as EventsGateway;
    const targetsService = new TargetsService(
        mockTargetModel as unknown as Model<TargetDocument>,
        mockPositionModel as unknown as Model<PositionDocument>,
        gateway
    );

    const mockFetch = ((input: string | URL | Request) => {
        const status = new URL(String(input)).searchParams.get("status");
        const data =
            status === "REDEEMABLE"
                ? []
                : [
                      // Plus récent d'abord (tri DESC) : perte -10 après un gain +10
                      {
                          realized_pnl: -10,
                          total_size: 200,
                          avg_price: 0.5,
                          total_cost_usdc: 0.12, // reliquat résiduel sur une perte v2
                          last_event_at: nowSec - 3600,
                      },
                      {
                          realized_pnl: 10,
                          total_size: 200,
                          avg_price: 0.5,
                          total_cost_usdc: 0, // 0 sur une position fermée gagnante v2
                          last_event_at: nowSec - 7200,
                      },
                  ];
        return Promise.resolve(
            new Response(
                JSON.stringify({
                    data,
                    pagination: { limit: 50, offset: 0, has_more: false, next_cursor: null },
                }),
                { status: 200, headers: { "content-type": "application/json" } }
            )
        );
    }) as typeof fetch;

    const service = new WhaleScoringService(
        mockTargetModel as unknown as Model<TargetDocument>,
        targetsService,
        gateway,
        undefined,
        { fetchFn: mockFetch }
    );

    const evaluated = await service.evaluateTarget("507f1f77bcf86cd799439023");
    // avgCost = 100 (200 * 0.5), peakPnl = 10, drawdown = 10 -> 10 / (100 + 10) = 9.1%
    // (si total_cost_usdc avait été utilisé -> ~98.8% ; si undefined -> 100%)
    assertEquals(evaluated.scoring?.evaluatedTrades, 2);
    assertEquals(evaluated.scoring?.maxDrawdownPercent, 9.1);
});

Deno.test("WhaleScoringService - intègre les pertes OPEN résolues (REDEEMABLE, current_price === 0), ignore current_price > 0 anciens et déduplique par token_id", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const targetDoc: Record<string, unknown> = {
        _id: "507f1f77bcf86cd799439024",
        address: WHALE_ADDR,
        proxyAddress: PROXY_ADDR,
        alias: "UnredeemedLossWhale",
        enabled: true,
        weightMultiplier: 1,
        autoScoringExcluded: false,
        stats: {
            totalCopiedTrades: 0,
            totalCopiedVolumeUsdc: 0,
            realizedPnlUsdc: 0,
            winRatePercent: 0,
        },
        createdAt: new Date(),
        updatedAt: new Date(),
    };
    const mockTargetModel = {
        findById: () => ({ lean: () => ({ exec: () => Promise.resolve({ ...targetDoc }) }) }),
        findByIdAndUpdate: (_id: string, update: { $set?: Record<string, unknown> }) => {
            if (update.$set) Object.assign(targetDoc, update.$set);
            return { lean: () => ({ exec: () => Promise.resolve({ ...targetDoc }) }) };
        },
    };
    const mockPositionModel = { aggregate: () => Promise.resolve([]) };
    const gateway = { broadcast: () => {} } as unknown as EventsGateway;
    const targetsService = new TargetsService(
        mockTargetModel as unknown as Model<TargetDocument>,
        mockPositionModel as unknown as Model<PositionDocument>,
        gateway
    );

    const mockFetch = ((input: string | URL | Request) => {
        const parsed = new URL(String(input));
        const status = parsed.searchParams.get("status");
        const cursor = parsed.searchParams.get("cursor");

        if (status === "CLOSED") {
            return Promise.resolve(
                new Response(
                    JSON.stringify({
                        data: [
                            {
                                token_id: "tok-win-1",
                                realized_pnl: 20,
                                total_size: 100,
                                avg_price: 0.5,
                                total_cost_usdc: 0,
                                last_event_at: nowSec - 3600,
                            },
                            {
                                token_id: "tok-shared",
                                realized_pnl: 5,
                                total_size: 20,
                                avg_price: 0.5,
                                total_cost_usdc: 0,
                                last_event_at: nowSec - 7200,
                            },
                        ],
                        pagination: { limit: 50, offset: 0, has_more: false, next_cursor: null },
                    }),
                    { status: 200, headers: { "content-type": "application/json" } }
                )
            );
        }

        // Page 1 REDEEMABLE : un ancien gain poussière (current_price=1) qui NE DOIT PAS couper la pagination,
        // et un marché annulé (current_price=0.5) ignoré.
        if (cursor !== "redeem-page-2") {
            return Promise.resolve(
                new Response(
                    JSON.stringify({
                        data: [
                            {
                                token_id: "tok-dust-win",
                                redeemable: true,
                                current_price: 1.0,
                                total_pnl: 0.12,
                                last_event_at: nowSec - 365 * 86_400,
                            },
                            {
                                token_id: "tok-void",
                                redeemable: true,
                                current_price: 0.5,
                                total_pnl: -1.5,
                                last_event_at: nowSec - 365 * 86_400,
                            },
                        ],
                        pagination: {
                            limit: 100,
                            offset: 0,
                            has_more: true,
                            next_cursor: "redeem-page-2",
                        },
                    }),
                    { status: 200, headers: { "content-type": "application/json" } }
                )
            );
        }

        // Page 2 REDEEMABLE : 2 vraies pertes (1 via total_pnl, 1 via realized+unrealized),
        // 1 doublon de CLOSED (ignoré), 1 entrée current_price: null (ignorée), 1 perte non-redeemable (ignorée),
        // 1 perte hors fenêtre (stop).
        return Promise.resolve(
            new Response(
                JSON.stringify({
                    data: [
                        {
                            token_id: "tok-loss-1",
                            redeemable: true,
                            current_price: 0.0,
                            total_cost_usdc: 35.46,
                            realized_pnl: -0.83,
                            unrealized_pnl: -34.63,
                            total_pnl: -35.46,
                            last_event_at: nowSec - 1800,
                        },
                        {
                            token_id: "tok-loss-2",
                            redeemable: true,
                            current_price: 0.0,
                            total_cost_usdc: 10,
                            realized_pnl: -0.5,
                            unrealized_pnl: -9.5,
                            total_pnl: null,
                            last_event_at: nowSec - 5400,
                        },
                        {
                            token_id: "tok-shared",
                            redeemable: true,
                            current_price: 0.0,
                            total_cost_usdc: 10,
                            total_pnl: -10,
                            last_event_at: nowSec - 6000,
                        },
                        {
                            token_id: "tok-null-price",
                            redeemable: true,
                            current_price: null,
                            total_pnl: -10,
                            last_event_at: nowSec - 6500,
                        },
                        {
                            token_id: "tok-not-redeemable",
                            redeemable: false,
                            current_price: 0.0,
                            total_pnl: -10,
                            last_event_at: nowSec - 7000,
                        },
                        {
                            token_id: "tok-old-loss",
                            redeemable: true,
                            current_price: 0.0,
                            total_pnl: -50,
                            last_event_at: nowSec - 365 * 86_400,
                        },
                    ],
                    pagination: {
                        limit: 100,
                        offset: 0,
                        has_more: true,
                        next_cursor: "redeem-page-3",
                    },
                }),
                { status: 200, headers: { "content-type": "application/json" } }
            )
        );
    }) as typeof fetch;

    const service = new WhaleScoringService(
        mockTargetModel as unknown as Model<TargetDocument>,
        targetsService,
        gateway,
        undefined,
        { fetchFn: mockFetch }
    );

    const evaluated = await service.evaluateTarget("507f1f77bcf86cd799439024");
    // 2 gains CLOSED (20 + 5 = 25) + 2 pertes REDEEMABLE (-35.46 - 10 = -45.46) = 4 trades, -20.46 USDC, 50% win rate
    assertEquals(evaluated.scoring?.evaluatedTrades, 4);
    assertEquals(evaluated.scoring?.winRatePercent, 50);
    assertEquals(evaluated.scoring?.realizedPnlUsdc, -20.46);
    assertEquals(evaluated.scoring?.profitFactor, 0.55);
});
