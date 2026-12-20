import { assertEquals } from "jsr:@std/assert";
import {
    buildGlobalTargetNormalizationPatch,
    buildRecommendedConfigPatch,
    FAST_WHALES_TARGETS,
    NEW_WALES_TARGETS,
    parseTuneArgs,
    planOrphanPositionFixes,
    selectWalesTargetsToUpsert,
    TARGET_TUNING_PLANS,
    TOKOR_ADDRESS,
} from "../src/scripts/tune-semiprod.ts";

Deno.test("tune-semiprod - parseTuneArgs gère les options CLI attendues", () => {
    const defaults = parseTuneArgs([]);
    assertEquals(defaults.apply, false);
    assertEquals(defaults.local, false);
    assertEquals(defaults.forLive, false);
    assertEquals(defaults.addTokor, false);
    assertEquals(defaults.addWales, false);
    assertEquals(defaults.addFastWhales, false);
    assertEquals(defaults.skipSpamPurge, false);
    assertEquals(defaults.purgeAllSpam, false);

    const parsed = parseTuneArgs([
        "--",
        "--apply",
        "--local",
        "--for-live",
        "--add-tokor",
        "--add-wales",
        "--add-fast-whales",
        "--purge-all-spam",
        "--mongo-uri",
        "mongodb://localhost:27017/polymarket_copy",
    ]);
    assertEquals(parsed.apply, true);
    assertEquals(parsed.local, true);
    assertEquals(parsed.forLive, true);
    assertEquals(parsed.addTokor, true);
    assertEquals(parsed.addWales, true);
    assertEquals(parsed.addFastWhales, true);
    assertEquals(parsed.purgeAllSpam, true);
    assertEquals(parsed.mongoUri, "mongodb://localhost:27017/polymarket_copy");
});

Deno.test("tune-semiprod - buildRecommendedConfigPatch finalise les réglages sans étouffer le volume", () => {
    const semiProdPatch = buildRecommendedConfigPatch({
        forLive: false,
        openDryRunPositionsCount: 126,
    });
    assertEquals(semiProdPatch.maxOpenPositions, 0);
    assertEquals(semiProdPatch.balancePercentPerTrade, 0.03);
    assertEquals(semiProdPatch.maxCapPerTradeUsdc, 10);
    assertEquals(semiProdPatch.maxExposurePerMarketUsdc, 10);
    assertEquals(semiProdPatch.allowMarketAccumulation, false);
    assertEquals(semiProdPatch.minPrice, 0.15);
    assertEquals(semiProdPatch.maxPrice, 0.85);
    assertEquals(semiProdPatch.minTradeSizeUsdc, 2);
    assertEquals(semiProdPatch.minWhaleTradeUsdc, 0);
    assertEquals(semiProdPatch.maxSlippagePercent, 3);
    assertEquals(semiProdPatch.maxNegativeSlippagePercent, 5);
    assertEquals(semiProdPatch.maxResolutionDays, 14);
    assertEquals(semiProdPatch.maxDailyLossUsdc, 120);
    assertEquals(semiProdPatch.maxAllocatedCapitalUsdc, 0);
    assertEquals(semiProdPatch.profitReinvestmentPercent, 75);
    assertEquals(semiProdPatch.minTradeBehavior, "CLAMP_TO_MIN");
    assertEquals(semiProdPatch.rejectWhenOrderbookUnavailable, true);

    const livePatch = buildRecommendedConfigPatch({
        forLive: true,
        openDryRunPositionsCount: 126,
    });
    assertEquals(livePatch.maxOpenPositions, 20);
});

Deno.test("tune-semiprod - buildRecommendedConfigPatch applique les défauts cohérents Top 8 (Spec §5.3)", () => {
    const patch = buildRecommendedConfigPatch({
        forLive: false,
        openDryRunPositionsCount: 10,
    });

    assertEquals(patch.allowExitsWhilePaused, true);
    assertEquals(patch.maxSignalAgeSeconds, 30);
    assertEquals(patch.maxSpreadPoints, 5);
    assertEquals(patch.minOrderbookLiquidityPercent, 50);
    assertEquals(patch.maxConsecutiveTargetFailures, 3);
    assertEquals(patch.targetFailureCooldownMinutes, 30);
    assertEquals(patch.whaleScoringConfig, {
        enabled: true,
        evaluationIntervalMinutes: 60,
        lookbackDays: 30,
        minTrades: 15,
        minWinRatePercent: 52,
        minProfitFactor: 1.2,
        maxDrawdownPercent: 35,
        minConsistencyPercent: 50,
        consistencyWindowTrades: 10,
        maxSingleTradeSharePercent: 50,
        autoDisableUnderperforming: false,
    });
    assertEquals(patch.adaptiveMinPercent, 1);
    assertEquals(patch.adaptiveMaxPercent, 5);
    assertEquals(patch.adaptiveThresholdUsdc, 250);
    assertEquals(patch.dynamicSizingEnabled, false);
    assertEquals(patch.sizeTiers, []);
    assertEquals(patch.hybridClobSellEnabled, true);
    assertEquals(patch.hybridClobSellMinPrice, 0.99);
    assertEquals(patch.expiredPositionReleaseMinutes, 60);
    assertEquals(patch.orderExecutionType, "FAK");
    assertEquals(patch.makerPostOnly, true);
    assertEquals(patch.makerPriceOffsetTicks, 0);
    assertEquals(patch.makerRestTimeoutSeconds, 30);
    assertEquals(patch.takeProfitPercent, 0);
    assertEquals(patch.stopLossPercent, 0);
    assertEquals(patch.trailingStopPercent, 0);
    assertEquals(patch.maxHoldHours, 0);
});

Deno.test("tune-semiprod - planOrphanPositionFixes gère flip, collision et exclusion si trade LIVE réel", () => {
    const actions = planOrphanPositionFixes({
        orphans: [
            {
                _id: "o1",
                positionId: "p1",
                conditionId: "c1",
                assetAddress: "0xAAA",
                totalShares: 10,
                totalInvestedUsdc: 5,
            },
            {
                _id: "o2",
                positionId: "p2",
                conditionId: "c2",
                assetAddress: "0xBBB",
                totalShares: 8,
                totalInvestedUsdc: 4,
            },
            {
                _id: "o3",
                positionId: "p3",
                conditionId: "c3",
                assetAddress: "0xCCC",
                totalShares: 12,
                totalInvestedUsdc: 6,
            },
        ],
        liveFilledKeys: new Set(["c3:0xccc"]),
        dryOpenByKey: new Map([
            ["c2:0xbbb", { _id: "dry_2", totalShares: 20, totalInvestedUsdc: 10 }],
        ]),
    });

    assertEquals(actions[0]?.type, "FLIP_TO_DRY_RUN");
    assertEquals(actions[1]?.type, "MERGE_INTO_DRY_RUN");
    assertEquals(actions[1]?.targetDryPosId, "dry_2");
    assertEquals(actions[2]?.type, "SKIP_HAS_LIVE_TRADE");
});

Deno.test("tune-semiprod - buildGlobalTargetNormalizationPatch réactive, coupe simu et autorise petits trades", () => {
    const normalized = buildGlobalTargetNormalizationPatch({
        alias: "LegacyWhale",
        enabled: false,
        simulationMode: true,
        minWhaleTradeUsdc: 25,
        minPrice: 0.4,
        maxUsdcPerTrade: 50,
        maxExposureUsdc: 200,
        minTradeBehavior: "SKIP",
        minTradeSizeUsdc: 5,
        maxNegativeSlippagePercent: 12,
    });

    assertEquals(normalized.setFields.enabled, true);
    assertEquals(normalized.setFields.simulationMode, false);
    assertEquals(normalized.setFields.minWhaleTradeUsdc, 0);
    assertEquals(normalized.setFields.allowMarketAccumulation, false);
    assertEquals(normalized.setFields.minPrice, 0.15);
    assertEquals(normalized.setFields.maxUsdcPerTrade, 10);
    assertEquals(normalized.setFields.maxExposureUsdc, 100);
    assertEquals(normalized.setFields.buyCooldownSeconds, 300);
    assertEquals(normalized.setFields.maxResolutionDays, 14);
    assertEquals(normalized.unsetFields, {
        minTradeBehavior: "",
        minTradeSizeUsdc: "",
        maxNegativeSlippagePercent: "",
    });
});

Deno.test("tune-semiprod - TARGET_TUNING_PLANS réactive toutes les baleines sans simu et avec garde-fous", () => {
    const aliases = new Set(TARGET_TUNING_PLANS.map((p) => p.alias));
    for (const alias of [
        "BreakTheBank",
        "RepTrump",
        "Theo4",
        "Balthazar",
        "RN1",
        "Tokor",
        "HomeRunHazard",
        "flimsydragon5514",
        "MuselBets",
        "yummyosprey8472",
        "CatBowl",
    ]) {
        assertEquals(aliases.has(alias), true);
    }

    for (const plan of TARGET_TUNING_PLANS) {
        assertEquals(plan.update.enabled, true);
        assertEquals(plan.update.simulationMode, false);
        assertEquals(plan.update.minWhaleTradeUsdc, 0);
        assertEquals(plan.update.allowMarketAccumulation, false);
    }
});

Deno.test("tune-semiprod - selectWalesTargetsToUpsert configure toutes les cibles sans simu et petits trades autorisés", () => {
    assertEquals(selectWalesTargetsToUpsert({ addTokor: false, addWales: false }), []);

    const tokorOnly = selectWalesTargetsToUpsert({ addTokor: true, addWales: false });
    assertEquals(tokorOnly.length, 1);
    assertEquals(tokorOnly[0]?.address, TOKOR_ADDRESS);
    assertEquals(tokorOnly[0]?.rules.simulationMode, false);
    assertEquals(tokorOnly[0]?.rules.enabled, true);
    assertEquals(tokorOnly[0]?.rules.minWhaleTradeUsdc, 0);

    const allWales = selectWalesTargetsToUpsert({ addTokor: false, addWales: true });
    assertEquals(allWales.length, NEW_WALES_TARGETS.length);
    assertEquals(
        allWales.map((w) => w.rules.alias),
        ["Tokor", "hqb.prediction", "russell110320"]
    );
    for (const w of allWales) {
        assertEquals(w.rules.enabled, true);
        assertEquals(w.rules.simulationMode, false);
        assertEquals(w.rules.minWhaleTradeUsdc, 0);
        assertEquals(w.rules.allowMarketAccumulation, false);
    }

    const fastWhales = selectWalesTargetsToUpsert({
        addTokor: false,
        addWales: false,
        addFastWhales: true,
    });
    assertEquals(fastWhales.length, FAST_WHALES_TARGETS.length);
    assertEquals(fastWhales.length, 15);
    for (const w of fastWhales) {
        assertEquals(w.rules.enabled, true);
        assertEquals(w.rules.simulationMode, false);
        assertEquals(w.rules.minWhaleTradeUsdc, 0);
        assertEquals(w.rules.allowMarketAccumulation, false);
        assertEquals(w.rules.minPrice, 0.15);
        assertEquals(w.rules.maxUsdcPerTrade <= 10, true);
        assertEquals((w.rules.maxResolutionDays ?? 99) <= 7, true);
    }
});
