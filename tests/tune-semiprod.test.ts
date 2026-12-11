import { assertEquals } from "jsr:@std/assert";
import {
    buildRecommendedConfigPatch,
    parseTuneArgs,
    planOrphanPositionFixes,
    TARGET_TUNING_PLANS,
} from "../src/scripts/tune-semiprod.ts";

Deno.test("tune-semiprod - parseTuneArgs gère les options CLI attendues", () => {
    const defaults = parseTuneArgs([]);
    assertEquals(defaults.apply, false);
    assertEquals(defaults.local, false);
    assertEquals(defaults.forLive, false);
    assertEquals(defaults.addTokor, false);
    assertEquals(defaults.skipSpamPurge, false);
    assertEquals(defaults.purgeAllSpam, false);

    const parsed = parseTuneArgs([
        "--",
        "--apply",
        "--local",
        "--for-live",
        "--add-tokor",
        "--purge-all-spam",
        "--mongo-uri",
        "mongodb://localhost:27017/polymarket_copy",
    ]);
    assertEquals(parsed.apply, true);
    assertEquals(parsed.local, true);
    assertEquals(parsed.forLive, true);
    assertEquals(parsed.addTokor, true);
    assertEquals(parsed.purgeAllSpam, true);
    assertEquals(parsed.mongoUri, "mongodb://localhost:27017/polymarket_copy");
});

Deno.test("tune-semiprod - buildRecommendedConfigPatch évite le blocage maxOpenPositions sur semi-prod existante", () => {
    const semiProdPatch = buildRecommendedConfigPatch({
        forLive: false,
        openDryRunPositionsCount: 126,
    });
    assertEquals(semiProdPatch.maxOpenPositions, 0);
    assertEquals(semiProdPatch.balancePercentPerTrade, 0.05);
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

Deno.test("tune-semiprod - TARGET_TUNING_PLANS couvre BreakTheBank, les 6 cibles mortes et Balthazar/RN1/HRH", () => {
    const aliases = new Set(TARGET_TUNING_PLANS.map((p) => p.alias));
    assertEquals(aliases.has("BreakTheBank"), true);
    assertEquals(aliases.has("RepTrump"), true);
    assertEquals(aliases.has("Theo4"), true);
    assertEquals(aliases.has("Balthazar"), true);
    assertEquals(aliases.has("RN1"), true);
    assertEquals(aliases.has("HomeRunHazard"), true);

    const balthazar = TARGET_TUNING_PLANS.find((p) => p.alias === "Balthazar");
    assertEquals(balthazar?.update.minPrice, 0.15);
    assertEquals(balthazar?.update.maxExposureUsdc, 75);
});
