/**
 * Script idempotent de nettoyage, réalignement et ajustement des paramètres MongoDB (semi-prod / local).
 *
 * Usage :
 *   deno run -A services/api/src/scripts/tune-semiprod.ts                  # Mode --dry-run (lecture seule)
 *   deno run -A services/api/src/scripts/tune-semiprod.ts --apply          # Applique les modifications
 *   deno run -A services/api/src/scripts/tune-semiprod.ts --local --apply  # Réécrit @mongodb: -> @127.0.0.1:
 *
 * Options :
 *   --apply            Applique les modifications en base (défaut : dry-run)
 *   --local            Remplace l'hôte Docker `mongodb` par `127.0.0.1` dans MONGODB_URI
 *   --mongo-uri <uri>  Surcharge explicitement MONGODB_URI
 *   --for-live         Active aussi maxOpenPositions=20 (recommandé sur base neuve / go-live,
 *                      évite le blocage si >20 positions Balthazar ouvertes existent déjà)
 *   --add-tokor        Ajoute ou met à jour `Tokor` en simulationMode=true avec garde-fous
 *   --add-wales        Ajoute ou met à jour les 3 cibles retenues de Wales.md
 *                      (`Tokor`, `hqb.prediction`, `russell110320`) en simulationMode=true
 *   --add-fast-whales  Ajoute ou met à jour les 5 baleines rapides Tier-1
 *                      (`GetsOnBase`, `Po1yamory`, `flimsydragon5514`, `MuselBets`, `ITSWAR`) en simulationMode=true
 *   --skip-spam-purge  Ne purge pas les rejets spam de la collection `trades`
 *   --purge-all-spam   Purge tous les rejets spam sans conserver les dernières 24h
 */

import mongoose from "mongoose";

export interface TuneSemiprodOptions {
    readonly apply: boolean;
    readonly local: boolean;
    readonly forLive: boolean;
    readonly addTokor: boolean;
    readonly addWales: boolean;
    readonly addFastWhales: boolean;
    readonly skipSpamPurge: boolean;
    readonly purgeAllSpam: boolean;
    readonly mongoUri?: string;
}

export interface TargetUpdatePlan {
    readonly address: string;
    readonly alias: string;
    readonly actionLabel: string;
    readonly update: Record<string, unknown>;
}

export interface NewTargetSeedSpec {
    readonly address: string;
    readonly rules: {
        readonly alias: string;
        readonly enabled: boolean;
        readonly simulationMode: boolean;
        readonly weightMultiplier: number;
        readonly minPrice: number;
        readonly maxPrice: number;
        readonly maxUsdcPerTrade: number;
        readonly maxExposureUsdc: number;
        readonly buyCooldownSeconds: number;
        readonly minWhaleTradeUsdc: number;
        readonly maxResolutionDays?: number;
    };
    readonly rationale: string;
}

const SPAM_REJECTION_REGEX =
    /^(SOLDE_INSUFFISANT|COOLDOWN_ANTI_RAFALE|TAILLE_SOUS_MINIMUM|EXPOSITION_MAX_BALEINE_ATTEINTE|EXPOSITION_MAX_MARCHE_ATTEINTE)/;

export const TOKOR_ADDRESS = "0xa19cbababc312f9df185e49d7004c249ed1ade6b";
export const HQB_PREDICTION_ADDRESS = "0x76eca4109d0dfe8649d5e3861dfccac67ae7d630";
export const RUSSELL_ADDRESS = "0x118689b24aead1d6e9507b8068d056b2ec4f051b";

export const GETS_ON_BASE_ADDRESS = "0x018d6c652ca2f1d428a1186faafcf03b537eac8a";
export const PO1YAMORY_ADDRESS = "0x56280cd4cf8f902b3971338ddb04038e9dbfabbc";
export const FLIMSYDRAGON_ADDRESS = "0x48713ebe39923939aeb7de85b225092808b1950b";
export const MUSELBETS_ADDRESS = "0xa774b089d6100391f91c5b57a5b25c5e012ea0ff";
export const ITSWAR_ADDRESS = "0x44d96b8f1d8a5ed20f902b9f1f01efeeb0341bc7";

export const FAST_WHALES_TARGETS: readonly NewTargetSeedSpec[] = [
    {
        address: GETS_ON_BASE_ADDRESS,
        rules: {
            alias: "GetsOnBase",
            enabled: true,
            simulationMode: true,
            weightMultiplier: 1,
            minPrice: 0.25,
            maxPrice: 0.85,
            maxUsdcPerTrade: 10,
            maxExposureUsdc: 60,
            buyCooldownSeconds: 300,
            minWhaleTradeUsdc: 25,
            maxResolutionDays: 7,
        },
        rationale: "Tier-1 rapide (Football, +31.29% all-time, 61.8% WR, médiane 4.3h, 0% 2027)",
    },
    {
        address: PO1YAMORY_ADDRESS,
        rules: {
            alias: "Po1yamory",
            enabled: true,
            simulationMode: true,
            weightMultiplier: 1,
            minPrice: 0.25,
            maxPrice: 0.85,
            maxUsdcPerTrade: 10,
            maxExposureUsdc: 60,
            buyCooldownSeconds: 300,
            minWhaleTradeUsdc: 25,
            maxResolutionDays: 5,
        },
        rationale:
            "Tier-1 rapide (NBA O/U & spreads, +29.61%/7j +17.7%/30j, médiane 1.6h, 0% dual)",
    },
    {
        address: FLIMSYDRAGON_ADDRESS,
        rules: {
            alias: "flimsydragon5514",
            enabled: true,
            simulationMode: true,
            weightMultiplier: 1,
            minPrice: 0.25,
            maxPrice: 0.85,
            maxUsdcPerTrade: 10,
            maxExposureUsdc: 60,
            buyCooldownSeconds: 300,
            minWhaleTradeUsdc: 25,
            maxResolutionDays: 5,
        },
        rationale: "Tier-1 rapide (NBA spreads/O-U, +15.91% all-time, 62.5% WR, médiane 3.7h)",
    },
    {
        address: MUSELBETS_ADDRESS,
        rules: {
            alias: "MuselBets",
            enabled: true,
            simulationMode: true,
            weightMultiplier: 1,
            minPrice: 0.25,
            maxPrice: 0.85,
            maxUsdcPerTrade: 8,
            maxExposureUsdc: 50,
            buyCooldownSeconds: 300,
            minWhaleTradeUsdc: 20,
            maxResolutionDays: 5,
        },
        rationale: "Tier-1 rapide (Dota2/CS2/Tennis, +15.09% all-time, 57.9% WR, médiane 2.8h)",
    },
    {
        address: ITSWAR_ADDRESS,
        rules: {
            alias: "ITSWAR",
            enabled: true,
            simulationMode: true,
            weightMultiplier: 1,
            minPrice: 0.25,
            maxPrice: 0.85,
            maxUsdcPerTrade: 8,
            maxExposureUsdc: 45,
            buyCooldownSeconds: 300,
            minWhaleTradeUsdc: 20,
            maxResolutionDays: 7,
        },
        rationale: "Tier-1 rapide (UFC/NHL, +17.97% all-time, 61.9% WR, médiane 5.3h)",
    },
];

export const NEW_WALES_TARGETS: readonly NewTargetSeedSpec[] = [
    {
        address: TOKOR_ADDRESS,
        rules: {
            alias: "Tokor",
            enabled: true,
            simulationMode: true,
            weightMultiplier: 1,
            minPrice: 0.15,
            maxPrice: 0.85,
            maxUsdcPerTrade: 10,
            maxExposureUsdc: 35,
            buyCooldownSeconds: 300,
            minWhaleTradeUsdc: 10,
        },
        rationale: "Candidat #1 Wales.md (ROI/Vol 10.64%, +$336k/7j, 126 trades/j)",
    },
    {
        address: HQB_PREDICTION_ADDRESS,
        rules: {
            alias: "hqb.prediction",
            enabled: true,
            simulationMode: true,
            weightMultiplier: 1,
            minPrice: 0.15,
            maxPrice: 0.85,
            maxUsdcPerTrade: 5,
            maxExposureUsdc: 25,
            buyCooldownSeconds: 300,
            minWhaleTradeUsdc: 10,
        },
        rationale: "Secondaire Wales.md (ROI/Vol 8.41%, filtré >$10 anti-spam BTC)",
    },
    {
        address: RUSSELL_ADDRESS,
        rules: {
            alias: "russell110320",
            enabled: true,
            simulationMode: true,
            weightMultiplier: 1,
            minPrice: 0.15,
            maxPrice: 0.85,
            maxUsdcPerTrade: 5,
            maxExposureUsdc: 35,
            buyCooldownSeconds: 300,
            minWhaleTradeUsdc: 10,
        },
        rationale: "Secondaire Wales.md (Weather/Macro long terme, +$5.3k/30j)",
    },
];

export function selectWalesTargetsToUpsert(
    options: Pick<TuneSemiprodOptions, "addTokor" | "addWales"> & {
        readonly addFastWhales?: boolean;
    }
): readonly NewTargetSeedSpec[] {
    const selected: NewTargetSeedSpec[] = [];
    if (options.addWales) {
        selected.push(...NEW_WALES_TARGETS);
    } else if (options.addTokor) {
        selected.push(...NEW_WALES_TARGETS.filter((t) => t.address === TOKOR_ADDRESS));
    }
    if (options.addFastWhales) {
        for (const fw of FAST_WHALES_TARGETS) {
            if (!selected.some((s) => s.address === fw.address)) {
                selected.push(fw);
            }
        }
    }
    return selected;
}

export function parseTuneArgs(args: readonly string[]): TuneSemiprodOptions {
    let apply = false;
    let local = false;
    let forLive = false;
    let addTokor = false;
    let addWales = false;
    let addFastWhales = false;
    let skipSpamPurge = false;
    let purgeAllSpam = false;
    let mongoUri: string | undefined;

    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        switch (arg) {
            case "--":
                break;
            case "--apply":
                apply = true;
                break;
            case "--local":
                local = true;
                break;
            case "--for-live":
                forLive = true;
                break;
            case "--add-tokor":
                addTokor = true;
                break;
            case "--add-wales":
                addWales = true;
                break;
            case "--add-fast-whales":
                addFastWhales = true;
                break;
            case "--skip-spam-purge":
                skipSpamPurge = true;
                break;
            case "--purge-all-spam":
                purgeAllSpam = true;
                break;
            case "--mongo-uri": {
                const next = args[i + 1];
                if (!next || next.startsWith("-")) {
                    throw new Error("L'option --mongo-uri requiert une URI MongoDB.");
                }
                mongoUri = next;
                i++;
                break;
            }
            default:
                throw new Error(`Option inconnue : ${arg}`);
        }
    }

    return {
        apply,
        local,
        forLive,
        addTokor,
        addWales,
        addFastWhales,
        skipSpamPurge,
        purgeAllSpam,
        mongoUri,
    };
}

export function resolveMongoUri(options: Pick<TuneSemiprodOptions, "mongoUri" | "local">): string {
    let uri = options.mongoUri?.trim() || Deno.env.get("MONGODB_URI")?.trim() || "";
    if (!uri) {
        try {
            const content = Deno.readTextFileSync(".env");
            for (const line of content.split("\n")) {
                const trimmed = line.trim();
                if (!trimmed || trimmed.startsWith("#")) continue;
                const eqIdx = trimmed.indexOf("=");
                if (eqIdx > 0 && trimmed.slice(0, eqIdx).trim() === "MONGODB_URI") {
                    uri = trimmed.slice(eqIdx + 1).trim();
                    break;
                }
            }
        } catch {
            // .env absent
        }
    }

    if (!uri) {
        throw new Error(
            "MONGODB_URI manquant (définissez MONGODB_URI, .env ou passez --mongo-uri <uri>)."
        );
    }

    if (options.local) {
        uri = uri.replace("@mongodb:", "@127.0.0.1:");
    }
    return uri;
}

export function buildRecommendedConfigPatch(options: {
    readonly forLive: boolean;
    readonly openDryRunPositionsCount: number;
}): Record<string, unknown> {
    const patch: Record<string, unknown> = {
        sizingMode: "PERCENT_BALANCE",
        balancePercentPerTrade: 0.05,
        maxCapPerTradeUsdc: 20,
        maxExposurePerMarketUsdc: 25,
        maxExposurePerTargetUsdc: 100,
        minCashReserveUsdc: 2,
        minTradeSizeUsdc: 2,
        minTradeBehavior: "CLAMP_TO_MIN",
        minWhaleTradeUsdc: 10,
        buyCooldownSeconds: 300,
        allowMarketAccumulation: true,
        maxSlippagePercent: 3,
        rejectWhenOrderbookUnavailable: true,
        minPrice: 0.05,
        maxPrice: 0.85,
        maxResolutionDays: 14,
        maxDailyLossUsdc: 30,
        maxAllocatedCapitalUsdc: 0,
        profitReinvestmentPercent: 75,
        copySellOrders: true,
        sellExitStrategy: "FULL_EXIT",
        sellExitPercent: 100,
        autoRedeemEnabled: true,
    };

    if (options.forLive) {
        patch.maxOpenPositions = 20;
    } else if (options.openDryRunPositionsCount < 20) {
        patch.maxOpenPositions = 20;
    } else {
        // Conserve 0 sur la semi-prod actuelle (126 positions ouvertes dont 95 Balthazar)
        // afin d'éviter un blocage immédiat MAX_POSITIONS_OUVERTES_ATTEINT.
        patch.maxOpenPositions = 0;
    }

    return patch;
}

export const TARGET_TUNING_PLANS: readonly TargetUpdatePlan[] = [
    // Désactivation de la baleine déficitaire encore active (-189.85 USDC, ROI -27.3%)
    {
        address: "0xf0318c32136c2db7fec88b84869aee6a1106c80c",
        alias: "BreakTheBank",
        actionLabel: "Désactiver (déficitaire -189.85 USDC)",
        update: { enabled: false },
    },
    // Désactivation des 6 cibles mortes (0 trade en semi-prod, inactives sur Polymarket)
    {
        address: "0x863134d00841b2e200492805a01e1e2f5defaa53",
        alias: "RepTrump",
        actionLabel: "Désactiver (inactive depuis oct. 2024)",
        update: { enabled: false },
    },
    {
        address: "0x78b9ac44a6d7d7a076c14e0ad518b301b63c6b76",
        alias: "Len9311238",
        actionLabel: "Désactiver (inactive depuis nov. 2024)",
        update: { enabled: false },
    },
    {
        address: "0x56687bf447db6ffa42ffe2204a05edaa20f55839",
        alias: "Theo4",
        actionLabel: "Désactiver (inactive depuis nov. 2024)",
        update: { enabled: false },
    },
    {
        address: "0x885783760858e1bd5dd09a3c3f916cfa251ac270",
        alias: "BetTom42",
        actionLabel: "Désactiver (inactive depuis nov. 2024)",
        update: { enabled: false },
    },
    {
        address: "0x17db3fcd93ba12d38382a0cade24b200185c5f6d",
        alias: "fengdubiying",
        actionLabel: "Désactiver (inactive depuis juil. 2026)",
        update: { enabled: false },
    },
    {
        address: "0x94f199fb7789f1aef7fff6b758d6b375100f4c7a",
        alias: "KeyTransporter",
        actionLabel: "Désactiver (inactive depuis fév. 2026)",
        update: { enabled: false },
    },
    // Rotation : désactivation des perdantes/long-terme et recentrage sur HomeRunHazard
    {
        address: "0x5a218c7ad04135830a45c41aaed7294df7809318",
        alias: "Balthazar",
        actionLabel: "Désactiver (immobilisation long-terme 2027+)",
        update: { enabled: false },
    },
    {
        address: "0x2005d16a84ceefa912d4e380cd32e7ff827875ea",
        alias: "RN1",
        actionLabel: "Désactiver (hémorragie semi-prod -$187, dual-side/ROI -0.35% 30j)",
        update: { enabled: false },
    },
    {
        address: TOKOR_ADDRESS,
        alias: "Tokor",
        actionLabel: "Désactiver (déficitaire en semi-prod)",
        update: { enabled: false },
    },
    {
        address: HQB_PREDICTION_ADDRESS,
        alias: "hqb.prediction",
        actionLabel: "Désactiver (rotation vers baleines rapides Tier-1)",
        update: { enabled: false },
    },
    {
        address: RUSSELL_ADDRESS,
        alias: "russell110320",
        actionLabel: "Désactiver (thèse long terme)",
        update: { enabled: false },
    },
    {
        address: "0x5268527977f700f9bf9b6d5cd843859e4e70135d",
        alias: "HomeRunHazard",
        actionLabel: "Resserrer minPrice=0.25, maxPrice=0.80, maxCap=5$, maxExp=35$, maxHorizon=7j",
        update: {
            enabled: true,
            minPrice: 0.25,
            maxPrice: 0.8,
            maxUsdcPerTrade: 5,
            maxExposureUsdc: 35,
            buyCooldownSeconds: 300,
            minWhaleTradeUsdc: 10,
            maxResolutionDays: 7,
        },
    },
];

export interface OrphanPositionDoc {
    readonly _id: mongoose.Types.ObjectId | string;
    readonly positionId: string;
    readonly conditionId: string;
    readonly assetAddress: string;
    readonly marketQuestion?: string;
    readonly totalShares: number;
    readonly totalInvestedUsdc: number;
}

export interface OrphanPositionAction {
    readonly type: "FLIP_TO_DRY_RUN" | "MERGE_INTO_DRY_RUN" | "SKIP_HAS_LIVE_TRADE";
    readonly orphan: OrphanPositionDoc;
    readonly targetDryPosId?: mongoose.Types.ObjectId | string;
}

export function planOrphanPositionFixes(params: {
    readonly orphans: readonly OrphanPositionDoc[];
    readonly liveFilledKeys: ReadonlySet<string>;
    readonly dryOpenByKey: ReadonlyMap<
        string,
        { _id: mongoose.Types.ObjectId | string; totalShares: number; totalInvestedUsdc: number }
    >;
}): OrphanPositionAction[] {
    const effectiveDryByKey = new Map(params.dryOpenByKey);
    const actions: OrphanPositionAction[] = [];
    for (const orphan of params.orphans) {
        const key = `${orphan.conditionId}:${orphan.assetAddress.toLowerCase()}`;
        if (params.liveFilledKeys.has(key)) {
            actions.push({ type: "SKIP_HAS_LIVE_TRADE", orphan });
            continue;
        }
        const existingDry = effectiveDryByKey.get(key);
        if (existingDry) {
            actions.push({
                type: "MERGE_INTO_DRY_RUN",
                orphan,
                targetDryPosId: existingDry._id,
            });
            continue;
        }
        actions.push({ type: "FLIP_TO_DRY_RUN", orphan });
        effectiveDryByKey.set(key, {
            _id: orphan._id,
            totalShares: orphan.totalShares,
            totalInvestedUsdc: orphan.totalInvestedUsdc,
        });
    }
    return actions;
}

export async function runTuneSemiprod(rawArgs: readonly string[] = Deno.args): Promise<void> {
    const options = parseTuneArgs(rawArgs);
    const mongoUri = resolveMongoUri(options);

    console.log("=================================================================");
    console.log(
        `🛠️  Tuning & Nettoyage Semi-Prod — Mode : ${options.apply ? "APPLY (ÉCRITURE)" : "DRY-RUN (LECTURE SEULE)"}`
    );
    console.log("=================================================================");

    await mongoose.connect(mongoUri);
    const db = mongoose.connection.db;
    if (!db) {
        throw new Error("Connexion MongoDB invalide (db indéfini)");
    }

    const configsCol = db.collection("configs");
    const targetsCol = db.collection("targets");
    const positionsCol = db.collection("positions");
    const tradesCol = db.collection("trades");

    const configDoc = (await configsCol.findOne({ key: "singleton" })) as Record<
        string,
        unknown
    > | null;
    if (!configDoc) {
        throw new Error("Document configs { key: 'singleton' } introuvable.");
    }

    const isDryRunMode = configDoc.dryRun !== false;
    const openDryRunPositionsCount = await positionsCol.countDocuments({
        status: { $ne: "CLOSED" },
        totalShares: { $gt: 0 },
        isDryRun: { $ne: false },
    });

    // -------------------------------------------------------------------------
    // 1. Mise à jour des paramètres globaux (`configs`)
    // -------------------------------------------------------------------------
    console.log("\n[1/4] Ajustement de la configuration globale (`configs`)...");
    const configPatch = buildRecommendedConfigPatch({
        forLive: options.forLive,
        openDryRunPositionsCount,
    });

    for (const [field, nextVal] of Object.entries(configPatch)) {
        const curVal = configDoc[field];
        const changed = curVal !== nextVal;
        console.log(
            `  • ${field.padEnd(32)}: ${JSON.stringify(curVal)} -> ${JSON.stringify(nextVal)}${changed ? " (MODIF)" : " (inchangé)"}`
        );
    }

    if (options.forLive && openDryRunPositionsCount >= 20) {
        console.log(
            `  ⚠️  ATTENTION: ${openDryRunPositionsCount} positions ouvertes existantes >= maxOpenPositions=20 (normal si vous réinitialisez avant Live).`
        );
    }

    if (options.apply) {
        await configsCol.updateOne(
            { key: "singleton" },
            { $set: { ...configPatch, updatedAt: new Date() } }
        );
        console.log("  ✅ Configuration globale mise à jour.");
    }

    // -------------------------------------------------------------------------
    // 2. Nettoyage & paramétrage individuel des baleines (`targets`)
    // -------------------------------------------------------------------------
    console.log("\n[2/4] Mise à jour des cibles (`targets`)...");
    let targetsModified = 0;
    for (const plan of TARGET_TUNING_PLANS) {
        const existing = await targetsCol.findOne({ address: plan.address.toLowerCase() });
        if (!existing) {
            console.log(`  • ${plan.alias}: absente en base, ignorée.`);
            continue;
        }
        targetsModified++;
        console.log(`  • ${plan.alias.padEnd(18)} -> ${plan.actionLabel}`);
        if (options.apply) {
            await targetsCol.updateOne(
                { _id: existing._id },
                { $set: { ...plan.update, updatedAt: new Date() } }
            );
        }
    }

    const walesToUpsert = selectWalesTargetsToUpsert(options);
    for (const spec of walesToUpsert) {
        const now = new Date();
        const addressLower = spec.address.toLowerCase();
        const existing = await targetsCol.findOne({ address: addressLower });
        if (existing) {
            targetsModified++;
            console.log(
                `  • ${spec.rules.alias.padEnd(18)} -> Mise à jour en simulationMode=true (${spec.rationale})`
            );
            if (options.apply) {
                await targetsCol.updateOne(
                    { _id: existing._id },
                    { $set: { ...spec.rules, updatedAt: now } }
                );
            }
        } else {
            targetsModified++;
            console.log(
                `  • ${spec.rules.alias.padEnd(18)} -> Ajout en simulationMode=true (${spec.rationale})`
            );
            if (options.apply) {
                await targetsCol.insertOne({
                    address: addressLower,
                    ...spec.rules,
                    notifications: {
                        webEnabled: true,
                        discordEnabled: true,
                        notifyOnBuy: true,
                        notifyOnSell: true,
                        notifyOnReject: false,
                        notifyOnClose: true,
                    },
                    stats: {
                        totalCopiedTrades: 0,
                        totalCopiedVolumeUsdc: 0,
                        realizedPnlUsdc: 0,
                        winRatePercent: 0,
                        wonTrades: 0,
                        lostTrades: 0,
                    },
                    createdAt: now,
                    updatedAt: now,
                });
            }
        }
    }

    // -------------------------------------------------------------------------
    // 3. Réalignement des positions orphelines (`isDryRun !== true`, incl. null/absent) en Dry-Run
    // -------------------------------------------------------------------------
    console.log("\n[3/4] Audit des positions OPEN orphelines (isDryRun !== true)...");
    let orphanFlipped = 0;
    let orphanMerged = 0;
    let orphanSkipped = 0;

    if (!isDryRunMode) {
        console.log("  ℹ️  configs.dryRun=false (mode LIVE actif), étape ignorée par sécurité.");
    } else {
        const orphans = (await positionsCol
            .find({ status: { $ne: "CLOSED" }, isDryRun: { $ne: true } })
            .toArray()) as unknown as OrphanPositionDoc[];

        const liveFilledTrades = await tradesCol
            .find({ status: "FILLED", isDryRun: false })
            .project({ conditionId: 1, assetAddress: 1 })
            .toArray();
        const liveFilledKeys = new Set(
            liveFilledTrades.map(
                (t) =>
                    `${String(t.conditionId)}:${String(t.assetAddress || t.conditionId).toLowerCase()}`
            )
        );

        const dryOpenDocs = await positionsCol
            .find({ status: { $ne: "CLOSED" }, isDryRun: true })
            .project({
                _id: 1,
                conditionId: 1,
                assetAddress: 1,
                totalShares: 1,
                totalInvestedUsdc: 1,
            })
            .toArray();
        const dryOpenByKey = new Map<
            string,
            {
                _id: mongoose.Types.ObjectId | string;
                totalShares: number;
                totalInvestedUsdc: number;
            }
        >();
        for (const doc of dryOpenDocs) {
            dryOpenByKey.set(
                `${String(doc.conditionId)}:${String(doc.assetAddress).toLowerCase()}`,
                {
                    _id: doc._id as mongoose.Types.ObjectId | string,
                    totalShares: Number(doc.totalShares || 0),
                    totalInvestedUsdc: Number(doc.totalInvestedUsdc || 0),
                }
            );
        }

        const orphanActions = planOrphanPositionFixes({ orphans, liveFilledKeys, dryOpenByKey });
        const now = new Date();

        for (const act of orphanActions) {
            if (act.type === "SKIP_HAS_LIVE_TRADE") {
                orphanSkipped++;
                console.log(
                    `  • SKIP (trade LIVE réel associé): ${act.orphan.positionId} (${act.orphan.marketQuestion?.slice(0, 40) ?? ""})`
                );
                continue;
            }
            if (act.type === "FLIP_TO_DRY_RUN") {
                orphanFlipped++;
                console.log(
                    `  • FLIP -> isDryRun=true : ${act.orphan.positionId} ($${act.orphan.totalInvestedUsdc.toFixed(2)}) ${act.orphan.marketQuestion?.slice(0, 45) ?? ""}`
                );
                const flipKey = `${act.orphan.conditionId}:${act.orphan.assetAddress.toLowerCase()}`;
                dryOpenByKey.set(flipKey, {
                    _id: act.orphan._id,
                    totalShares: act.orphan.totalShares,
                    totalInvestedUsdc: act.orphan.totalInvestedUsdc,
                });
                if (options.apply) {
                    await positionsCol.updateOne(
                        { _id: act.orphan._id as mongoose.Types.ObjectId },
                        { $set: { isDryRun: true, updatedAt: now } }
                    );
                }
            } else {
                orphanMerged++;
                console.log(
                    `  • MERGE collision -> position Dry-Run existante : ${act.orphan.positionId} ($${act.orphan.totalInvestedUsdc.toFixed(2)})`
                );
                const targetKey = `${act.orphan.conditionId}:${act.orphan.assetAddress.toLowerCase()}`;
                const targetDry = dryOpenByKey.get(targetKey);
                if (targetDry) {
                    const newShares = targetDry.totalShares + act.orphan.totalShares;
                    const newInvested = targetDry.totalInvestedUsdc + act.orphan.totalInvestedUsdc;
                    const newAvg = newShares > 0 ? newInvested / newShares : 0;
                    targetDry.totalShares = newShares;
                    targetDry.totalInvestedUsdc = newInvested;
                    if (options.apply && act.targetDryPosId) {
                        await positionsCol.updateOne(
                            { _id: act.targetDryPosId as mongoose.Types.ObjectId },
                            {
                                $set: {
                                    totalShares: newShares,
                                    totalInvestedUsdc: newInvested,
                                    avgEntryPrice: newAvg,
                                    updatedAt: now,
                                },
                            }
                        );
                        await positionsCol.deleteOne({
                            _id: act.orphan._id as mongoose.Types.ObjectId,
                        });
                    }
                }
            }
        }
        console.log(
            `  → Orphelines: ${orphanFlipped} à basculer, ${orphanMerged} à fusionner, ${orphanSkipped} ignorées.`
        );
    }

    // -------------------------------------------------------------------------
    // 4. Purge des trades REJECTED de spam (conserve tous les FILLED & whale_trades)
    // -------------------------------------------------------------------------
    console.log("\n[4/4] Purge des trades REJECTED de spam...");
    let spamCount = 0;
    if (options.skipSpamPurge) {
        console.log("  ℹ️  --skip-spam-purge actif : étape ignorée.");
    } else {
        const spamFilter: Record<string, unknown> = {
            status: "REJECTED",
            rejectionReason: { $regex: SPAM_REJECTION_REGEX },
        };
        if (!options.purgeAllSpam) {
            spamFilter.executedAt = { $lt: Date.now() - 24 * 60 * 60 * 1000 };
        }
        spamCount = await tradesCol.countDocuments(spamFilter);
        console.log(
            `  → ${spamCount} document(s) REJECTED spam détecté(s) (${options.purgeAllSpam ? "tout historique" : "> 24h"}).`
        );
        if (options.apply && spamCount > 0) {
            const delRes = await tradesCol.deleteMany(spamFilter);
            console.log(`  ✅ ${delRes.deletedCount} trade(s) REJECTED purgés.`);
        }
    }

    console.log("\n=================================================================");
    console.log(`✅ SYNTHÈSE (${options.apply ? "APPLIQUÉ" : "DRY-RUN"})`);
    console.log(`  • Cibles ciblées              : ${targetsModified}`);
    console.log(`  • Positions isDryRun corrigées: ${orphanFlipped + orphanMerged}`);
    console.log(`  • Trades spam REJECTED        : ${spamCount}`);
    console.log("=================================================================");

    await mongoose.disconnect();
}

if (import.meta.main) {
    runTuneSemiprod().catch((err: unknown) => {
        console.error("❌ Erreur fatale lors du tuning semi-prod:", err);
        Deno.exit(1);
    });
}
