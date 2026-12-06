/**
 * Script idempotent de remédiation de la base MongoDB semi-prod (Option A).
 *
 * Usage :
 *   deno run -A services/api/src/scripts/remediate-semiprod.ts            # Mode --dry-run (par défaut)
 *   deno run -A services/api/src/scripts/remediate-semiprod.ts --apply    # Applique les modifications
 *
 * Variables d'environnement :
 *   MONGODB_URI : URI MongoDB cible (obligatoire, sans mot de passe par défaut)
 */

import mongoose from "mongoose";

const PARLAY_CONDITION_REGEX = /^0x03[a-fA-F0-9]{30,36}0{24,}$/i;
const CORRUPTED_END_DATE = "2027-01-01T04:59:00Z";
const CORRUPTED_EVENT_SLUG = "xi-jinping-out-before-2027";
const SPAM_REJECTION_REGEX = /^(SOLDE_INSUFFISANT|COOLDOWN_ANTI_RAFALE)/;

const REMEDIATION_CLOSED_WIN_EXPR = {
    $and: [
        { $ne: ["$closeReason", "RESOLVED_CANCELLED"] },
        { $or: [{ $eq: ["$closeReason", "RESOLVED_WIN"] }, { $gt: ["$realizedPnlUsdc", 0] }] },
    ],
} as const;

const REMEDIATION_CLOSED_LOSS_EXPR = {
    $and: [
        { $ne: ["$closeReason", "RESOLVED_CANCELLED"] },
        { $not: [REMEDIATION_CLOSED_WIN_EXPR] },
    ],
} as const;

interface ClobToken {
    outcome?: string;
    winner?: boolean;
    price?: number | string;
}

interface ClobMarketResponse {
    closed?: boolean;
    accepting_orders?: boolean;
    end_date_iso?: string;
    tokens?: ClobToken[];
}

interface GammaMarketResponse {
    conditionId?: string;
    closed?: boolean;
    umaResolutionStatus?: string;
    closedTime?: string;
    endDate?: string;
    endDateIso?: string;
    outcomes?: string[] | string;
    outcomePrices?: string[] | string;
    events?: Array<{ slug?: string }>;
}

interface RawPositionDoc {
    _id: mongoose.Types.ObjectId;
    positionId: string;
    conditionId: string;
    assetAddress: string;
    marketSlug: string;
    eventSlug?: string;
    marketQuestion: string;
    outcomeLabel: string;
    endDate?: string;
    status: "OPEN" | "CLOSED";
    closeReason?: string;
    settledPayoutUsdc?: number;
    realizedPnlUsdc?: number;
    settleTxHash?: string;
    totalShares: number;
    avgEntryPrice: number;
    totalInvestedUsdc: number;
    targetAddress: string;
}

interface IndexInfo {
    name?: string;
    key?: Record<string, number>;
    unique?: boolean;
    partialFilterExpression?: Record<string, unknown>;
}

function getEnv(key: string, defaultValue = ""): string {
    const fromEnv = Deno.env.get(key);
    if (fromEnv) return fromEnv;
    try {
        const content = Deno.readTextFileSync(".env");
        for (const line of content.split("\n")) {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith("#")) continue;
            const eqIdx = trimmed.indexOf("=");
            if (eqIdx > 0 && trimmed.slice(0, eqIdx).trim() === key) {
                return trimmed.slice(eqIdx + 1).trim();
            }
        }
    } catch {
        // .env absent
    }
    return defaultValue;
}

function parseJsonArray(val: string[] | string | undefined): unknown[] {
    if (Array.isArray(val)) return val;
    if (typeof val === "string") {
        try {
            const parsed = JSON.parse(val);
            return Array.isArray(parsed) ? parsed : [];
        } catch {
            return [];
        }
    }
    return [];
}

function parseClosedTimeMs(closedTime?: string): number {
    if (!closedTime) return Date.now();
    const normalized = closedTime.includes("T") ? closedTime : closedTime.replace(" ", "T");
    const parsed = new Date(normalized).getTime();
    return Number.isNaN(parsed) ? Date.now() : parsed;
}

async function fetchClobMarket(
    conditionId: string
): Promise<{ status: number; data: ClobMarketResponse | null }> {
    try {
        const res = await fetch(`https://clob.polymarket.com/markets/${conditionId}`, {
            signal: AbortSignal.timeout(8000),
        });
        if (!res.ok) return { status: res.status, data: null };
        const json = (await res.json()) as {
            data?: ClobMarketResponse | ClobMarketResponse[];
        } & ClobMarketResponse;
        const data = Array.isArray(json.data) ? (json.data[0] ?? null) : (json.data ?? json);
        return { status: res.status, data };
    } catch {
        return { status: 0, data: null };
    }
}

async function fetchGammaMarket(conditionId: string): Promise<{
    reachable: boolean;
    market: GammaMarketResponse | null;
}> {
    let reachable = false;
    for (const suffix of ["", "&closed=true"]) {
        try {
            const res = await fetch(
                `https://gamma-api.polymarket.com/markets?condition_ids=${conditionId}${suffix}`,
                { signal: AbortSignal.timeout(8000) }
            );
            if (!res.ok) continue;
            reachable = true;
            const list = (await res.json()) as GammaMarketResponse[];
            if (Array.isArray(list)) {
                const matched = list.find(
                    (m) => m?.conditionId?.toLowerCase() === conditionId.toLowerCase()
                );
                if (matched) {
                    return { reachable: true, market: matched };
                }
            }
        } catch {
            // Erreur réseau transitoire
        }
    }
    return { reachable, market: null };
}

export async function runRemediation(): Promise<void> {
    const applyMode = Deno.args.includes("--apply");
    const skipSpamPurge = Deno.args.includes("--skip-spam-purge");
    const mongoUri = getEnv("MONGODB_URI");
    if (!mongoUri) {
        throw new Error(
            "Variable d'environnement MONGODB_URI manquante (définissez-la dans l'environnement ou .env)."
        );
    }

    console.log("=================================================================");
    console.log(
        `🔧 Remédiation Semi-Prod (Option A) — Mode : ${applyMode ? "APPLY (ÉCRITURE)" : "DRY-RUN (LECTURE SEULE)"}`
    );
    console.log("=================================================================");

    await mongoose.connect(mongoUri);
    const db = mongoose.connection.db;
    if (!db) {
        throw new Error("Connexion MongoDB invalide (db indéfini)");
    }

    const positionsCol = db.collection("positions");
    const tradesCol = db.collection("trades");
    const targetsCol = db.collection("targets");
    const configsCol = db.collection("configs");

    const configDoc = (await configsCol.findOne({ key: "singleton" })) as {
        dryRun?: boolean;
    } | null;
    const isDryRun = configDoc?.dryRun ?? true;

    // -------------------------------------------------------------------------
    // 1. Migration de l'index unique vers un index unique partiel (status: OPEN)
    // -------------------------------------------------------------------------
    console.log("\n[1/6] Vérification de l'index unique partiel sur positions...");
    const indexes = (await positionsCol.listIndexes().toArray()) as IndexInfo[];
    const legacyUniqueIdx = indexes.find(
        (idx) =>
            idx.key?.conditionId === 1 &&
            idx.key?.assetAddress === 1 &&
            idx.unique === true &&
            idx.partialFilterExpression?.status !== "OPEN"
    );

    if (legacyUniqueIdx?.name) {
        console.log(
            `  → Index unique global détecté (${legacyUniqueIdx.name}) : conversion en index unique partiel { status: "OPEN" }`
        );
        if (applyMode) {
            await positionsCol.dropIndex(legacyUniqueIdx.name);
            await positionsCol.createIndex(
                { conditionId: 1, assetAddress: 1 },
                { unique: true, partialFilterExpression: { status: "OPEN" } }
            );
            console.log("  ✅ Index unique partiel recréé.");
        }
    } else {
        console.log("  ✅ Index unique partiel déjà en place.");
    }

    // -------------------------------------------------------------------------
    // 2. Audit live & classification des positions OPEN
    // -------------------------------------------------------------------------
    console.log("\n[2/6] Audit live CLOB/Gamma des positions OPEN...");
    const openPositions = (await positionsCol
        .find({ status: { $ne: "CLOSED" } })
        .toArray()) as unknown as RawPositionDoc[];
    console.log(`  → ${openPositions.length} position(s) OPEN trouvée(s).`);

    let cancelledSettledCount = 0;
    let cancelledFreedCapital = 0;
    let parlayDeletedCount = 0;
    let parlayFreedCapital = 0;
    let negRiskDeletedCount = 0;
    let negRiskFreedCapital = 0;
    let deletedPhantomTradesCount = 0;
    let metadataRepairedCount = 0;

    for (const pos of openPositions) {
        const cid = pos.conditionId;

        // 2a. Parlay / Combo multi-legs 0x03...0000
        if (PARLAY_CONDITION_REGEX.test(cid)) {
            parlayDeletedCount++;
            parlayFreedCapital += pos.totalInvestedUsdc;
            console.log(
                `  [PARLAY 0x03] Suppression : ${pos.marketQuestion.slice(0, 65)} ($${pos.totalInvestedUsdc.toFixed(2)})`
            );
            if (applyMode) {
                await positionsCol.deleteOne({ _id: pos._id });
                const delTrades = await tradesCol.deleteMany({ conditionId: cid });
                deletedPhantomTradesCount += delTrades.deletedCount ?? 0;
            }
            continue;
        }

        const [clobRes, gammaRes] = await Promise.all([
            fetchClobMarket(cid),
            fetchGammaMarket(cid),
        ]);

        // 2b. Événement NegRisk CONVERSION (non tradable, CLOB 404 + Gamma vide + faux achat @ 0.501 Yes)
        if (
            clobRes.status === 404 &&
            gammaRes.reachable &&
            gammaRes.market === null &&
            pos.outcomeLabel === "Yes" &&
            pos.avgEntryPrice >= 0.499 &&
            pos.avgEntryPrice <= 0.503
        ) {
            negRiskDeletedCount++;
            negRiskFreedCapital += pos.totalInvestedUsdc;
            console.log(
                `  [NEGRISK EVENT] Suppression : ${pos.marketQuestion.slice(0, 65)} ($${pos.totalInvestedUsdc.toFixed(2)})`
            );
            if (applyMode) {
                await positionsCol.deleteOne({ _id: pos._id });
                const delTrades = await tradesCol.deleteMany({ conditionId: cid });
                deletedPhantomTradesCount += delTrades.deletedCount ?? 0;
            }
            continue;
        }

        // 2c. Marché annulé / résolu 50-50
        const clobTokens = clobRes.data?.tokens ?? [];
        const clobNoWinnerMid =
            clobRes.data?.closed === true &&
            clobRes.data?.accepting_orders === false &&
            clobTokens.length > 0 &&
            clobTokens.every((t) => t.winner !== true) &&
            clobTokens.every((t) => {
                const p = Number(t.price);
                return Number.isFinite(p) && p >= 0.48 && p <= 0.52;
            });

        const gammaPrices = parseJsonArray(gammaRes.market?.outcomePrices).map((p) => Number(p));
        const gammaOutcomes = parseJsonArray(gammaRes.market?.outcomes).map((o) => String(o));
        const gammaCancelled =
            gammaRes.market?.closed === true &&
            gammaRes.market?.umaResolutionStatus === "resolved" &&
            gammaPrices.length > 0 &&
            gammaPrices.every((p) => Number.isFinite(p) && p >= 0 && p < 0.99);

        if (gammaCancelled || clobNoWinnerMid) {
            const outcomeIdx = gammaOutcomes.findIndex(
                (o) => o.trim().toLowerCase() === pos.outcomeLabel.trim().toLowerCase()
            );
            const clobMatch = clobTokens.find(
                (t) => t.outcome?.trim().toLowerCase() === pos.outcomeLabel.trim().toLowerCase()
            );
            const payoutPricePerShare =
                outcomeIdx >= 0 && Number.isFinite(gammaPrices[outcomeIdx])
                    ? Number(gammaPrices[outcomeIdx])
                    : clobMatch && Number.isFinite(Number(clobMatch.price))
                      ? Number(clobMatch.price)
                      : 0.5;
            const settledPayoutUsdc = Number((pos.totalShares * payoutPricePerShare).toFixed(2));
            const realizedPnlUsdc = Number((settledPayoutUsdc - pos.totalInvestedUsdc).toFixed(2));
            const closedAt = parseClosedTimeMs(gammaRes.market?.closedTime);

            cancelledSettledCount++;
            cancelledFreedCapital += pos.totalInvestedUsdc;
            console.log(
                `  [CANCELLED 50/50] Clôture : ${pos.marketQuestion.slice(0, 55)} | inv=$${pos.totalInvestedUsdc.toFixed(2)} -> payout=$${settledPayoutUsdc.toFixed(2)} (PnL=${realizedPnlUsdc >= 0 ? "+" : ""}${realizedPnlUsdc.toFixed(2)})`
            );

            if (applyMode) {
                const setPayload: Record<string, unknown> = {
                    status: "CLOSED",
                    closeReason: "RESOLVED_CANCELLED",
                    settledPayoutUsdc,
                    realizedPnlUsdc,
                    currentMarketPrice: payoutPricePerShare,
                    currentMarketValueUsdc: settledPayoutUsdc,
                    unrealizedPnlUsdc: 0,
                    unrealizedPnlPercent: 0,
                    closedAt,
                    updatedAt: Date.now(),
                    ...(gammaRes.market?.endDate ? { endDate: gammaRes.market.endDate } : {}),
                    ...(isDryRun && settledPayoutUsdc > 0
                        ? { settleTxHash: `sim_tx_redeem_${Date.now()}_${cid.slice(0, 10)}` }
                        : {}),
                };
                await positionsCol.updateOne({ _id: pos._id }, { $set: setPayload });
            }
            continue;
        }

        // 2d. Réparation des métadonnées (endDate tronquée/prolongée/corrompue & eventSlug)
        const gammaEndDate = gammaRes.market?.endDate || gammaRes.market?.endDateIso;
        const gammaEventSlug = gammaRes.market?.events?.[0]?.slug;
        const updateMeta: Record<string, string> = {};

        const isCorruptedEnd =
            pos.endDate === CORRUPTED_END_DATE && pos.marketSlug !== CORRUPTED_EVENT_SLUG;
        if (gammaEndDate && (gammaEndDate !== pos.endDate || isCorruptedEnd)) {
            updateMeta.endDate = gammaEndDate;
        }
        if (
            gammaEventSlug &&
            (!pos.eventSlug ||
                (pos.eventSlug === CORRUPTED_EVENT_SLUG && pos.marketSlug !== CORRUPTED_EVENT_SLUG))
        ) {
            updateMeta.eventSlug = gammaEventSlug;
        }

        if (Object.keys(updateMeta).length > 0) {
            metadataRepairedCount++;
            if (applyMode) {
                await positionsCol.updateOne({ _id: pos._id }, { $set: updateMeta });
            }
        }
    }

    // -------------------------------------------------------------------------
    // 3. Purge des trades REJECTED de spam (SOLDE_INSUFFISANT / COOLDOWN > 24h)
    // -------------------------------------------------------------------------
    console.log("\n[3/6] Analyse des trades REJECTED de spam (> 24h)...");
    const cutoff24hMs = Date.now() - 24 * 60 * 60 * 1000;
    const spamFilter = {
        status: "REJECTED",
        rejectionReason: { $regex: SPAM_REJECTION_REGEX },
        executedAt: { $lt: cutoff24hMs },
    };
    const spamCount = await tradesCol.countDocuments(spamFilter);
    console.log(`  → ${spamCount} trade(s) REJECTED de spam antérieurs à 24h détecté(s).`);
    if (applyMode && !skipSpamPurge && spamCount > 0) {
        const res = await tradesCol.deleteMany(spamFilter);
        console.log(`  ✅ ${res.deletedCount} trade(s) REJECTED purgés.`);
    }

    // -------------------------------------------------------------------------
    // 3b. Réparation des doublons conditionId clôturés (payouts intervertis & settleTxHash bloqués)
    // -------------------------------------------------------------------------
    console.log(
        "\n[4/6] Audit des doublons conditionId clôturés (payouts intervertis & unredeemed bloqués)..."
    );
    const duplicateClosedGroups = (await positionsCol
        .aggregate([
            {
                $match: {
                    status: "CLOSED",
                    closeReason: { $in: ["RESOLVED_WIN", "RESOLVED_LOSS"] },
                },
            },
            {
                $group: {
                    _id: "$conditionId",
                    count: { $sum: 1 },
                    docs: { $push: "$$ROOT" },
                },
            },
            { $match: { count: { $gt: 1 } } },
        ])
        .toArray()) as Array<{ _id: string; count: number; docs: RawPositionDoc[] }>;

    let swappedClosedRepairedCount = 0;
    for (const group of duplicateClosedGroups) {
        const hasPayoutMismatch = group.docs.some((doc) => {
            if (doc.closeReason !== "RESOLVED_WIN") return false;
            const nominalPayout = Number(doc.totalShares.toFixed(2));
            return Math.abs((doc.settledPayoutUsdc ?? 0) - nominalPayout) > 0.05;
        });
        if (!hasPayoutMismatch) continue;

        const [clobRes, gammaRes] = await Promise.all([
            fetchClobMarket(group._id),
            fetchGammaMarket(group._id),
        ]);

        let winningOutcome: string | null =
            clobRes.data?.tokens?.find((t) => t.winner === true)?.outcome ?? null;

        if (!winningOutcome && gammaRes.market) {
            const prices = parseJsonArray(gammaRes.market.outcomePrices).map((p) => Number(p));
            const outcomes = parseJsonArray(gammaRes.market.outcomes).map((o) => String(o));
            const winIdx = prices.findIndex((p) => Number.isFinite(p) && p >= 0.99);
            if (winIdx >= 0 && outcomes[winIdx]) {
                winningOutcome = outcomes[winIdx];
            }
        }

        if (!winningOutcome) {
            console.warn(
                `  ⚠️ Impossible de confirmer l'issue gagnante pour doublon ${group._id.slice(0, 16)}..., ignoré.`
            );
            continue;
        }

        const existingTxHash = group.docs.find((d) => Boolean(d.settleTxHash))?.settleTxHash;

        for (const doc of group.docs) {
            const isWin =
                doc.outcomeLabel.trim().toLowerCase() === winningOutcome.trim().toLowerCase();
            const expectedReason = isWin ? "RESOLVED_WIN" : "RESOLVED_LOSS";
            const expectedPayout = isWin ? Number(doc.totalShares.toFixed(2)) : 0;
            const expectedPnl = Number((expectedPayout - doc.totalInvestedUsdc).toFixed(2));
            const expectedPrice = isWin ? 1.0 : 0.0;

            const needsFix =
                doc.closeReason !== expectedReason ||
                Math.abs((doc.settledPayoutUsdc ?? 0) - expectedPayout) > 0.01 ||
                Math.abs((doc.realizedPnlUsdc ?? 0) - expectedPnl) > 0.01 ||
                (!isWin && Boolean(doc.settleTxHash));

            if (!needsFix) continue;

            swappedClosedRepairedCount++;
            console.log(
                `  [SWAPPED] ${doc.positionId} (${doc.outcomeLabel}) : ${doc.closeReason} pay=$${(doc.settledPayoutUsdc ?? 0).toFixed(2)} -> ${expectedReason} pay=$${expectedPayout.toFixed(2)} (PnL=${expectedPnl >= 0 ? "+" : ""}${expectedPnl.toFixed(2)})`
            );

            if (applyMode) {
                const setOp: Record<string, unknown> = {
                    closeReason: expectedReason,
                    settledPayoutUsdc: expectedPayout,
                    realizedPnlUsdc: expectedPnl,
                    currentMarketPrice: expectedPrice,
                    currentMarketValueUsdc: expectedPayout,
                    updatedAt: Date.now(),
                };
                if (isWin && !doc.settleTxHash && (existingTxHash || isDryRun)) {
                    setOp.settleTxHash =
                        existingTxHash ??
                        `sim_tx_redeem_remediated_${Date.now()}_${group._id.slice(0, 10)}`;
                }
                const updateOp: Record<string, unknown> = { $set: setOp };
                if (!isWin && doc.settleTxHash) {
                    updateOp.$unset = { settleTxHash: "" };
                }
                await positionsCol.updateOne({ _id: doc._id }, updateOp);
            }
        }
    }

    const stuckUnredeemedDocs = (await positionsCol
        .find({
            status: "CLOSED",
            closeReason: { $in: ["RESOLVED_WIN", "RESOLVED_CANCELLED"] },
            settledPayoutUsdc: { $gt: 0 },
            $or: [
                { settleTxHash: { $exists: false } },
                { settleTxHash: "" },
                { settleTxHash: null },
            ],
        })
        .toArray()) as unknown as RawPositionDoc[];

    let stuckUnredeemedRepairedCount = 0;
    for (const doc of stuckUnredeemedDocs) {
        const redeemedSibling = (await positionsCol.findOne({
            conditionId: doc.conditionId,
            status: "CLOSED",
            settleTxHash: { $exists: true, $nin: ["", null] },
        })) as unknown as RawPositionDoc | null;

        const txToApply =
            redeemedSibling?.settleTxHash ??
            (isDryRun
                ? `sim_tx_redeem_remediated_${Date.now()}_${doc.conditionId.slice(0, 10)}`
                : undefined);

        if (!txToApply) continue;

        stuckUnredeemedRepairedCount++;
        console.log(
            `  [UNREDEEMED] ${doc.positionId} (${doc.conditionId.slice(0, 14)}...) -> settleTxHash=${txToApply}`
        );
        if (applyMode) {
            await positionsCol.updateOne(
                { _id: doc._id },
                { $set: { settleTxHash: txToApply, updatedAt: Date.now() } }
            );
        }
    }

    // -------------------------------------------------------------------------
    // 4. Resynchronisation de targets.stats
    // -------------------------------------------------------------------------
    console.log("\n[5/6] Resynchronisation de targets.stats depuis positions & trades...");
    const [posAgg, tradeAgg, allTargets] = await Promise.all([
        positionsCol
            .aggregate([
                { $match: { status: "CLOSED" } },
                {
                    $group: {
                        _id: { $toLower: "$targetAddress" },
                        realizedPnlUsdc: { $sum: { $ifNull: ["$realizedPnlUsdc", 0] } },
                        wonTrades: { $sum: { $cond: [REMEDIATION_CLOSED_WIN_EXPR, 1, 0] } },
                        lostTrades: { $sum: { $cond: [REMEDIATION_CLOSED_LOSS_EXPR, 1, 0] } },
                    },
                },
            ])
            .toArray(),
        tradesCol
            .aggregate([
                { $match: { status: "FILLED" } },
                {
                    $group: {
                        _id: { $toLower: "$targetAddress" },
                        totalCopiedTrades: { $sum: 1 },
                        totalCopiedVolumeUsdc: { $sum: { $ifNull: ["$costUsdc", 0] } },
                    },
                },
            ])
            .toArray(),
        targetsCol.find({}).toArray(),
    ]);

    const posStatsMap = new Map<
        string,
        { realizedPnlUsdc: number; wonTrades: number; lostTrades: number }
    >();
    for (const row of posAgg) {
        if (!row._id) continue;
        posStatsMap.set(String(row._id), {
            realizedPnlUsdc: Math.round(Number(row.realizedPnlUsdc || 0) * 100) / 100,
            wonTrades: Number(row.wonTrades || 0),
            lostTrades: Number(row.lostTrades || 0),
        });
    }

    const tradeStatsMap = new Map<
        string,
        { totalCopiedTrades: number; totalCopiedVolumeUsdc: number }
    >();
    for (const row of tradeAgg) {
        if (!row._id) continue;
        tradeStatsMap.set(String(row._id), {
            totalCopiedTrades: Number(row.totalCopiedTrades || 0),
            totalCopiedVolumeUsdc: Math.round(Number(row.totalCopiedVolumeUsdc || 0) * 100) / 100,
        });
    }

    let targetsUpdatedCount = 0;
    for (const tgt of allTargets) {
        const addr = String(tgt.address || "").toLowerCase();
        const ps = posStatsMap.get(addr) ?? { realizedPnlUsdc: 0, wonTrades: 0, lostTrades: 0 };
        const ts = tradeStatsMap.get(addr) ?? { totalCopiedTrades: 0, totalCopiedVolumeUsdc: 0 };
        const decided = ps.wonTrades + ps.lostTrades;
        const winRatePercent = decided > 0 ? Math.round((ps.wonTrades / decided) * 1000) / 10 : 0;

        targetsUpdatedCount++;
        if (applyMode) {
            await targetsCol.updateOne(
                { _id: tgt._id },
                {
                    $set: {
                        "stats.totalCopiedTrades": ts.totalCopiedTrades,
                        "stats.totalCopiedVolumeUsdc": ts.totalCopiedVolumeUsdc,
                        "stats.realizedPnlUsdc": ps.realizedPnlUsdc,
                        "stats.wonTrades": ps.wonTrades,
                        "stats.lostTrades": ps.lostTrades,
                        "stats.winRatePercent": winRatePercent,
                    },
                }
            );
        }
    }
    console.log(`  → ${targetsUpdatedCount} cible(s) analysée(s) / resynchronisée(s).`);

    // -------------------------------------------------------------------------
    // 5. Synthèse finale
    // -------------------------------------------------------------------------
    const totalFreed = cancelledFreedCapital + parlayFreedCapital + negRiskFreedCapital;
    console.log("\n=================================================================");
    console.log(`📊 SYNTHÈSE (${applyMode ? "APPLIQUÉ" : "DRY-RUN"})`);
    console.log("=================================================================");
    console.log(
        `  • Marchés annulés 50/50 clôturés (RESOLVED_CANCELLED) : ${cancelledSettledCount} ($${cancelledFreedCapital.toFixed(2)} engagés)`
    );
    console.log(
        `  • Parlays 0x03...0000 supprimés                       : ${parlayDeletedCount} ($${parlayFreedCapital.toFixed(2)} libérés)`
    );
    console.log(
        `  • Événements NegRisk CONVERSION supprimés             : ${negRiskDeletedCount} ($${negRiskFreedCapital.toFixed(2)} libérés)`
    );
    console.log(
        `  • Capital bloqué total libéré                         : $${totalFreed.toFixed(2)}`
    );
    console.log(
        `  • Trades fantômes supprimés                           : ${deletedPhantomTradesCount}`
    );
    console.log(
        `  • Positions OPEN avec endDate/eventSlug réparés       : ${metadataRepairedCount}`
    );
    console.log(
        `  • Positions doublons clôturées interverties réparées  : ${swappedClosedRepairedCount}`
    );
    console.log(
        `  • Positions unredeemed bloquées rattrapées            : ${stuckUnredeemedRepairedCount}`
    );
    console.log(`  • Trades REJECTED spam (>24h) éligibles / purgés      : ${spamCount}`);
    console.log(`  • Targets stats resynchronisées                       : ${targetsUpdatedCount}`);
    console.log("=================================================================");

    await mongoose.disconnect();
}

if (import.meta.main) {
    runRemediation().catch((err: unknown) => {
        console.error("❌ Erreur fatale lors de la remédiation:", err);
        Deno.exit(1);
    });
}
