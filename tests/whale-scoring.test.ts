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

Deno.test("WhaleScoringService - interroge Polymarket /closed-positions (proxyAddress), fallback BDD, auto-disable & protection autoScoringExcluded", async () => {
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
            // WeakWhale : 18 pertes sur Polymarket
            const rows = Array.from({ length: 18 }, (_, i) => ({
                realizedPnl: -15,
                totalBought: 30,
                timestamp: nowSec - (i + 1) * 7200,
            }));
            return Promise.resolve(
                new Response(JSON.stringify(rows), {
                    status: 200,
                    headers: { "content-type": "application/json" },
                })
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
    // Vérifie que PROXY_ADDR a bien été utilisé sur Polymarket Data API
    assertEquals(
        requestedUrls.some((u) => u.includes(`user=${PROXY_ADDR}`)),
        true
    );

    // WeakWhale doit être UNDERPERFORMING et désactivée automatiquement
    const weak = evaluated.find((t) => t.id === "507f1f77bcf86cd799439021");
    assertEquals(weak?.scoring?.verdict, "UNDERPERFORMING");
    assertEquals(weak?.enabled, false);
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
