import "reflect-metadata";
import { assertEquals } from "jsr:@std/assert";
import { DEFAULT_RISK_CONFIG, DEFAULT_WHALE_SCORING_CONFIG } from "@lotso-trading/shared";
import type { Model } from "mongoose";
import type { ConfigDocument } from "../src/database/schemas/config.schema.ts";
import type { PositionDocument } from "../src/database/schemas/position.schema.ts";
import type { TargetDocument } from "../src/database/schemas/target.schema.ts";
import type { TradeDocument } from "../src/database/schemas/trade.schema.ts";
import { BotConfigService } from "../src/modules/config/config.service.ts";
import { EventsGateway } from "../src/modules/gateway/events.gateway.ts";
import { MetricsService } from "../src/modules/metrics/metrics.service.ts";
import type { DiscordNotifierService } from "../src/modules/notifications/discord-notifier.service.ts";
import { PositionsService } from "../src/modules/positions/positions.service.ts";
import { TargetsService } from "../src/modules/targets/targets.service.ts";

const WHALE_ADDR = "0x4bfb41d5b3570defd03c39a9a4d8de6bd8b8982e";
const ASSET_ID = "86238856930269158297633894715344370305155758731248529282208377802102469059377";

Deno.test("BotConfigService - persiste et mappe tous les champs Top 8 et fusionne partiellement whaleScoringConfig", async () => {
    const storedDoc: Record<string, unknown> = {
        key: "singleton",
        ...DEFAULT_RISK_CONFIG,
    };

    class MockConfigModel {
        constructor(data: Record<string, unknown>) {
            Object.assign(storedDoc, data);
        }
        save() {
            return Promise.resolve({ toObject: () => ({ ...storedDoc }) });
        }
        static findOne() {
            return { lean: () => ({ exec: () => Promise.resolve({ ...storedDoc }) }) };
        }
        static findOneAndUpdate(_q: unknown, update: { $set?: Record<string, unknown> }) {
            Object.assign(storedDoc, update.$set ?? {});
            return { lean: () => ({ exec: () => Promise.resolve({ ...storedDoc }) }) };
        }
    }

    const gateway = new EventsGateway();
    const service = new BotConfigService(
        MockConfigModel as unknown as Model<ConfigDocument>,
        gateway,
        {} as unknown as MetricsService
    );

    const updated = await service.updateConfig({
        allowExitsWhilePaused: false,
        maxSignalAgeSeconds: 25,
        maxSpreadPoints: 4,
        minOrderbookLiquidityPercent: 60,
        orderExecutionType: "GTC",
        makerPostOnly: true,
        makerPriceOffsetTicks: 1,
        makerRestTimeoutSeconds: 40,
        takeProfitPercent: 50,
        stopLossPercent: 25,
        trailingStopPercent: 15,
        maxHoldHours: 72,
        whaleScoringConfig: { autoDisableUnderperforming: true },
        sizeTiers: [{ minUsdc: 0, maxUsdc: 100, multiplier: 1.25 }],
        dynamicSizingEnabled: true,
    });

    assertEquals(updated.allowExitsWhilePaused, false);
    assertEquals(updated.maxSignalAgeSeconds, 25);
    assertEquals(updated.maxSpreadPoints, 4);
    assertEquals(updated.minOrderbookLiquidityPercent, 60);
    assertEquals(updated.orderExecutionType, "GTC");
    assertEquals(updated.makerPriceOffsetTicks, 1);
    assertEquals(updated.takeProfitPercent, 50);
    assertEquals(updated.stopLossPercent, 25);
    assertEquals(updated.trailingStopPercent, 15);
    assertEquals(updated.maxHoldHours, 72);
    assertEquals(updated.whaleScoringConfig.autoDisableUnderperforming, true);
    assertEquals(
        updated.whaleScoringConfig.minWinRatePercent,
        DEFAULT_WHALE_SCORING_CONFIG.minWinRatePercent
    );
    assertEquals(updated.sizeTiers, [{ minUsdc: 0, maxUsdc: 100, multiplier: 1.25 }]);
    assertEquals(updated.dynamicSizingEnabled, true);
});

Deno.test("TargetsService - gère surcharges Top 8 nullables et circuitBreaker isolé LIVE vs DRY_RUN", async () => {
    const targetDoc: Record<string, unknown> = {
        _id: "507f1f77bcf86cd799439011",
        address: WHALE_ADDR,
        alias: "Top8Whale",
        enabled: true,
        weightMultiplier: 1,
        orderExecutionType: "GTC",
        takeProfitPercent: 30,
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

    const applyUpdate = (update: {
        $set?: Record<string, unknown>;
        $unset?: Record<string, unknown>;
    }) => {
        for (const [path, val] of Object.entries(update.$set ?? {})) {
            const parts = path.split(".");
            let cursor: Record<string, unknown> = targetDoc;
            for (let i = 0; i < parts.length - 1; i++) {
                const key = parts[i] ?? "";
                if (!cursor[key] || typeof cursor[key] !== "object") {
                    cursor[key] = {};
                }
                cursor = cursor[key] as Record<string, unknown>;
            }
            const last = parts.at(-1);
            if (last) cursor[last] = val;
        }
        for (const path of Object.keys(update.$unset ?? {})) {
            const parts = path.split(".");
            let cursor: Record<string, unknown> = targetDoc;
            for (let i = 0; i < parts.length - 1; i++) {
                const key = parts[i] ?? "";
                if (!cursor[key] || typeof cursor[key] !== "object") {
                    cursor = {};
                    break;
                }
                cursor = cursor[key] as Record<string, unknown>;
            }
            const last = parts.at(-1);
            if (last) delete cursor[last];
        }
        return { ...targetDoc };
    };

    const mockTargetModel = {
        findById: () => ({ lean: () => ({ exec: () => Promise.resolve({ ...targetDoc }) }) }),
        findOne: () => ({ lean: () => ({ exec: () => Promise.resolve({ ...targetDoc }) }) }),
        findByIdAndUpdate: (
            _id: string,
            update: { $set?: Record<string, unknown>; $unset?: Record<string, unknown> }
        ) => ({
            lean: () => ({ exec: () => Promise.resolve(applyUpdate(update)) }),
        }),
        findOneAndUpdate: (
            _q: unknown,
            update: { $set?: Record<string, unknown>; $unset?: Record<string, unknown> }
        ) => ({
            lean: () => ({ exec: () => Promise.resolve(applyUpdate(update)) }),
        }),
    };
    const mockPositionModel = {
        aggregate: () => Promise.resolve([]),
    };

    const gateway = new EventsGateway();
    const service = new TargetsService(
        mockTargetModel as unknown as Model<TargetDocument>,
        mockPositionModel as unknown as Model<PositionDocument>,
        gateway
    );

    // 1. Remise à null des surcharges Top 8
    const resetOverride = await service.update("507f1f77bcf86cd799439011", {
        orderExecutionType: null,
        takeProfitPercent: null,
        autoScoringExcluded: true,
    });
    assertEquals(resetOverride.orderExecutionType, undefined);
    assertEquals(resetOverride.takeProfitPercent, undefined);
    assertEquals(resetOverride.autoScoringExcluded, true);

    // 2. Circuit breaker isolé par mode : 2 échecs en DRY_RUN déclenchent dryRun uniquement
    await service.recordCircuitBreakerFailure(WHALE_ADDR, {
        isDryRun: true,
        reason: "HTTP_503",
        maxConsecutiveFailures: 2,
        cooldownMinutes: 15,
    });
    const trippedDry = await service.recordCircuitBreakerFailure(WHALE_ADDR, {
        isDryRun: true,
        reason: "TIMEOUT",
        maxConsecutiveFailures: 2,
        cooldownMinutes: 15,
    });
    assertEquals(trippedDry.circuitBreaker?.dryRun.consecutiveFailures, 2);
    assertEquals(trippedDry.circuitBreaker?.dryRun.autoPaused, true);
    assertEquals(trippedDry.circuitBreaker?.live.consecutiveFailures, 0);
    assertEquals(trippedDry.circuitBreaker?.live.autoPaused, false);

    // 3. Succès en LIVE ne touche pas dryRun ; succès en DRY_RUN réinitialise dryRun
    await service.recordCircuitBreakerSuccess(WHALE_ADDR, { isDryRun: false });
    const afterDrySuccess = await service.recordCircuitBreakerSuccess(WHALE_ADDR, {
        isDryRun: true,
    });
    assertEquals(afterDrySuccess?.circuitBreaker?.dryRun.consecutiveFailures, 0);
    assertEquals(afterDrySuccess?.circuitBreaker?.dryRun.autoPaused, false);

    // 4. Réarmement manuel réinitialise les 2 modes
    await service.recordCircuitBreakerFailure(WHALE_ADDR, {
        isDryRun: false,
        reason: "NET_ERR",
        maxConsecutiveFailures: 1,
        cooldownMinutes: 10,
    });
    const manualReset = await service.resetCircuitBreaker("507f1f77bcf86cd799439011");
    assertEquals(manualReset.circuitBreaker?.live.consecutiveFailures, 0);
    assertEquals(manualReset.circuitBreaker?.live.autoPaused, false);
});

Deno.test("PositionsService & MetricsService - peakMarketPrice, exitReason, clob_exit anti double-redeem et séries", async () => {
    const positions: Array<Record<string, unknown>> = [];
    const now = Date.now();

    class MockPositionModel {
        private readonly doc: Record<string, unknown>;
        constructor(data: Record<string, unknown>) {
            this.doc = { ...data, _id: `mongo_${positions.length + 1}` };
        }
        save() {
            const idx = positions.findIndex((p) => p._id === this.doc._id);
            if (idx >= 0) positions[idx] = this.doc;
            else positions.push(this.doc);
            return Promise.resolve({ toObject: () => ({ ...this.doc }) });
        }
        static findOne(filter: Record<string, unknown>) {
            const match =
                positions.find((p) => {
                    if (filter.conditionId && p.conditionId !== filter.conditionId) return false;
                    if (filter.assetAddress && p.assetAddress !== filter.assetAddress) return false;
                    if (filter.targetAddress && p.targetAddress !== filter.targetAddress) {
                        return false;
                    }
                    if (
                        filter.status &&
                        typeof filter.status === "object" &&
                        "$ne" in filter.status
                    ) {
                        if (p.status === filter.status.$ne) return false;
                    }
                    if (filter.isDryRun === false && p.isDryRun === true) return false;
                    return true;
                }) ?? null;
            return Promise.resolve(match);
        }
        static findOneAndUpdate(
            filter: Record<string, unknown>,
            update: { $set?: Record<string, unknown> }
        ) {
            const match = positions.find((p) => p._id === filter._id && p.status !== "CLOSED");
            if (!match) return Promise.resolve(null);
            Object.assign(match, update.$set ?? {});
            return Promise.resolve({
                ...match,
                toObject: () => ({ ...match }),
            });
        }
        static find(filter: Record<string, unknown>) {
            const list = positions.filter((p) => {
                if (filter.status && p.status !== filter.status) return false;
                if (filter.isDryRun === false && p.isDryRun === true) return false;
                if (filter.$or && Array.isArray(filter.$or)) {
                    const hasNoTx = !p.settleTxHash;
                    if (!hasNoTx) return false;
                }
                return true;
            });
            const chain = {
                sort: () => chain,
                select: () => chain,
                limit: () => chain,
                lean: () => ({ exec: () => Promise.resolve(list.map((d) => ({ ...d }))) }),
            };
            return chain;
        }
        static aggregate(pipeline: Array<Record<string, unknown>>) {
            const matchStage = pipeline[0]?.$match as Record<string, unknown> | undefined;
            if (matchStage?.status === "CLOSED") {
                return Promise.resolve([
                    {
                        totalRealizedPnl: 20,
                        dailyRealizedPnl: 20,
                        totalSettledPayout: 40,
                        count: 2,
                    },
                ]);
            }
            return Promise.resolve([
                { totalInvested: 0, totalCurrentValue: 0, totalUnrealizedPnl: 0, count: 0 },
            ]);
        }
    }

    const gateway = new EventsGateway();
    gateway.setBotDryRun(true);
    const posService = new PositionsService(
        MockPositionModel as unknown as Model<PositionDocument>,
        {
            findOne: () => Promise.resolve(null),
            findOneAndUpdate: () => Promise.resolve(null),
            updateOne: () => Promise.resolve({ modifiedCount: 1 }),
        } as unknown as Model<TargetDocument>,
        gateway,
        {} as unknown as DiscordNotifierService
    );

    // 1. recordBuy initialise peakMarketPrice
    const bought = await posService.recordBuy({
        id: "buy-1",
        detectedTradeId: "det-1",
        targetAddress: WHALE_ADDR,
        conditionId: "0xcond_hybrid",
        assetAddress: ASSET_ID,
        side: "BUY",
        targetPrice: 0.5,
        executedPrice: 0.5,
        slippagePercent: 0,
        shares: 20,
        costUsdc: 10,
        status: "FILLED",
        isDryRun: true,
        executedAt: now - 10_000,
    });
    assertEquals(bought.peakMarketPrice, 0.5);

    // 2. updateMarkPrices monte peakMarketPrice puis conserve le pic même si le prix baisse
    await posService.updateMarkPrices([
        {
            conditionId: "0xcond_hybrid",
            assetAddress: ASSET_ID,
            isDryRun: true,
            currentMarketPrice: 0.8,
            peakMarketPrice: 0.8,
            peakMarketPriceAt: now - 5_000,
        },
    ]);
    await posService.updateMarkPrices([
        {
            conditionId: "0xcond_hybrid",
            assetAddress: ASSET_ID,
            isDryRun: true,
            currentMarketPrice: 0.6,
            peakMarketPrice: 0.6,
            peakMarketPriceAt: now - 4_000,
        },
    ]);
    assertEquals(positions[0]?.peakMarketPrice, 0.8);
    assertEquals(positions[0]?.currentMarketPrice, 0.6);

    // 3. recordSell avec exitReason="RESOLVED_WIN" définit settleTxHash ("clob_exit") => exclu de findUnredeemedWinningPositions
    await posService.recordSell({
        id: "sell-hybrid",
        detectedTradeId: "exit-hybrid",
        targetAddress: WHALE_ADDR,
        conditionId: "0xcond_hybrid",
        assetAddress: ASSET_ID,
        side: "SELL",
        targetPrice: 0.99,
        executedPrice: 0.99,
        slippagePercent: 0,
        shares: 20,
        costUsdc: 19.8,
        status: "FILLED",
        exitReason: "RESOLVED_WIN",
        orderExecutionType: "FAK",
        isDryRun: true,
        executedAt: now - 3_000,
    });
    assertEquals(positions[0]?.closeReason, "RESOLVED_WIN");
    assertEquals(positions[0]?.settleTxHash, "clob_exit");

    const unredeemed = await posService.findUnredeemedWinningPositions(true);
    assertEquals(unredeemed.length, 0);

    // 4. MetricsService compte consecutiveWins/Losses en ignorant RESOLVED_CANCELLED
    positions.push(
        {
            _id: "c1",
            status: "CLOSED",
            closeReason: "RESOLVED_CANCELLED",
            realizedPnlUsdc: 0,
            isDryRun: true,
            closedAt: now - 500,
        },
        {
            _id: "c2",
            status: "CLOSED",
            closeReason: "STOP_LOSS",
            realizedPnlUsdc: -5,
            isDryRun: true,
            closedAt: now - 1_000,
        },
        {
            _id: "c3",
            status: "CLOSED",
            closeReason: "WHALE_SELL",
            realizedPnlUsdc: -4,
            isDryRun: true,
            closedAt: now - 2_000,
        }
    );

    const metricsService = new MetricsService(
        {
            aggregate: () => Promise.resolve([{ totalVolume: 10, totalTrades: 1 }]),
            countDocuments: () => ({ exec: () => Promise.resolve(0) }),
        } as unknown as Model<TradeDocument>,
        MockPositionModel as unknown as Model<PositionDocument>,
        {
            countDocuments: () => ({ exec: () => Promise.resolve(1) }),
        } as unknown as Model<TargetDocument>,
        {
            findOne: () => ({ lean: () => ({ exec: () => Promise.resolve(DEFAULT_RISK_CONFIG) }) }),
            updateOne: () => ({ exec: () => Promise.resolve({ modifiedCount: 1 }) }),
        } as unknown as Model<ConfigDocument>,
        gateway
    );

    // Trier manuellement MockPositionModel.find selon closedAt desc pour tester l'ordre exact :
    // c1 (RESOLVED_CANCELLED ignoré), c2 (-5 LOSS), c3 (-4 LOSS), pos[0] (+9.8 WIN) -> consecutiveLosses = 2
    positions.sort((a, b) => Number(b.closedAt ?? 0) - Number(a.closedAt ?? 0));
    const metrics = await metricsService.getMetrics(true);
    assertEquals(metrics.consecutiveLosses, 2);
    assertEquals(metrics.consecutiveWins, 0);
});
