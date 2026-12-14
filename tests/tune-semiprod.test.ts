import { assertEquals } from "jsr:@std/assert";
import {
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

Deno.test("tune-semiprod - buildRecommendedConfigPatch évite le blocage maxOpenPositions sur semi-prod existante", () => {
    const semiProdPatch = buildRecommendedConfigPatch({
        forLive: false,
        openDryRunPositionsCount: 126,
    });
    assertEquals(semiProdPatch.maxOpenPositions, 0);
    assertEquals(semiProdPatch.balancePercentPerTrade, 0.05);
    assertEquals(semiProdPatch.minTradeSizeUsdc, 2);
    assertEquals(semiProdPatch.maxResolutionDays, 14);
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

Deno.test("tune-semiprod - TARGET_TUNING_PLANS désactive les perdantes et resserre HomeRunHazard", () => {
    const aliases = new Set(TARGET_TUNING_PLANS.map((p) => p.alias));
    assertEquals(aliases.has("BreakTheBank"), true);
    assertEquals(aliases.has("RepTrump"), true);
    assertEquals(aliases.has("Theo4"), true);
    assertEquals(aliases.has("Balthazar"), true);
    assertEquals(aliases.has("RN1"), true);
    assertEquals(aliases.has("Tokor"), true);
    assertEquals(aliases.has("HomeRunHazard"), true);

    const balthazar = TARGET_TUNING_PLANS.find((p) => p.alias === "Balthazar");
    assertEquals(balthazar?.update.enabled, false);

    const rn1 = TARGET_TUNING_PLANS.find((p) => p.alias === "RN1");
    assertEquals(rn1?.update.enabled, false);

    const tokor = TARGET_TUNING_PLANS.find((p) => p.alias === "Tokor");
    assertEquals(tokor?.update.enabled, false);

    const hrh = TARGET_TUNING_PLANS.find((p) => p.alias === "HomeRunHazard");
    assertEquals(hrh?.update.enabled, true);
    assertEquals(hrh?.update.maxUsdcPerTrade, 5);
    assertEquals(hrh?.update.maxExposureUsdc, 35);
    assertEquals(hrh?.update.maxResolutionDays, 7);
});

Deno.test("tune-semiprod - selectWalesTargetsToUpsert sélectionne Tokor, Wales.md ou les 5 baleines rapides Tier-1", () => {
    assertEquals(selectWalesTargetsToUpsert({ addTokor: false, addWales: false }), []);

    const tokorOnly = selectWalesTargetsToUpsert({ addTokor: true, addWales: false });
    assertEquals(tokorOnly.length, 1);
    assertEquals(tokorOnly[0]?.address, TOKOR_ADDRESS);
    assertEquals(tokorOnly[0]?.rules.simulationMode, true);

    const allWales = selectWalesTargetsToUpsert({ addTokor: false, addWales: true });
    assertEquals(allWales.length, NEW_WALES_TARGETS.length);
    assertEquals(
        allWales.map((w) => w.rules.alias),
        ["Tokor", "hqb.prediction", "russell110320"]
    );

    const fastWhales = selectWalesTargetsToUpsert({
        addTokor: false,
        addWales: false,
        addFastWhales: true,
    });
    assertEquals(fastWhales.length, FAST_WHALES_TARGETS.length);
    assertEquals(
        fastWhales.map((w) => w.rules.alias),
        ["GetsOnBase", "Po1yamory", "flimsydragon5514", "MuselBets", "ITSWAR"]
    );
    for (const w of fastWhales) {
        assertEquals(w.rules.enabled, true);
        assertEquals(w.rules.simulationMode, true);
        assertEquals((w.rules.maxResolutionDays ?? 99) <= 7, true);
    }
});
