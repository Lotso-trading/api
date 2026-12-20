import type {
    PerformanceDashboardQueryParsed,
    PerformanceDashboardResponse,
    PerformanceHighlightMarker,
    PerformanceSeriesPoint,
    PerformanceWindow,
    RejectionCategory,
    RejectionCategoryStatsSummary,
    RejectionImpactSummaryData,
    WhaleComparisonRow,
} from "@lotso-trading/shared";
import type { PerformancePoint, TimelineTargetDoc } from "./performance-history.util.ts";

const PERIOD_DURATIONS_MS: Record<Exclude<PerformanceWindow, "ALL">, number> = {
    "1H": 60 * 60 * 1000,
    "24H": 24 * 60 * 60 * 1000,
    "3J": 3 * 24 * 60 * 60 * 1000,
    "1M": 30 * 24 * 60 * 60 * 1000,
};

const ALL_CATEGORIES: readonly RejectionCategory[] = [
    "CAPITAL_BALANCE",
    "SLIPPAGE",
    "RISK_LIMITS",
    "COOLDOWN_PRICE",
    "OTHER",
];

const CATEGORY_LABELS: Record<RejectionCategory, { label: string; shortLabel: string }> = {
    CAPITAL_BALANCE: { label: "Solde / Capital", shortLabel: "Capital" },
    SLIPPAGE: { label: "Slippage / Carnet", shortLabel: "Slippage" },
    RISK_LIMITS: { label: "Risque / Exposition", shortLabel: "Risque" },
    COOLDOWN_PRICE: { label: "Cooldown / Cotes / Pause", shortLabel: "Cooldown / Cotes" },
    OTHER: { label: "Autres motifs", shortLabel: "Autre" },
};

function round2(value: number): number {
    return Math.round(value * 100) / 100;
}

function calcRoiPercent(pnl: number, invested: number): number {
    if (invested <= 0.01) return 0;
    return round2((pnl / invested) * 100);
}

export function parseRejectionCategoriesFilter(raw?: string): Set<RejectionCategory> {
    if (!raw || raw.trim() === "") {
        return new Set(ALL_CATEGORIES);
    }
    const valid = new Set<RejectionCategory>();
    for (const part of raw.split(",")) {
        const norm = part.trim().toUpperCase() as RejectionCategory;
        if (ALL_CATEGORIES.includes(norm)) {
            valid.add(norm);
        }
    }
    return valid;
}

function buildPointKey(pt: PerformancePoint, idx: number): string {
    if (pt.detectedTradeId) return `wt_${pt.detectedTradeId}_${pt.eventKind ?? idx}`;
    if (pt.tradeId) return `tr_${pt.tradeId}_${pt.eventKind ?? idx}`;
    return `pt_${pt.timestamp}_${pt.eventKind ?? "ev"}_${idx}`;
}

/**
 * Réduit une série temporelle en <= maxPoints via seaux chronologiques Min-Max-Last
 * afin de préserver les pics et creux sans transférer ni rendre des dizaines de milliers de points.
 */
export function downsampleSeriesPoints(
    points: readonly PerformanceSeriesPoint[],
    maxPoints: number
): PerformanceSeriesPoint[] {
    if (points.length <= maxPoints || maxPoints < 4) {
        return [...points];
    }

    const first = points[0];
    const last = points[points.length - 1];
    if (!first || !last) return [];

    const innerCount = points.length - 2;
    const budgetInner = Math.max(3, maxPoints - 2);
    const bucketCount = Math.max(1, Math.floor(budgetInner / 3));
    const bucketSize = innerCount / bucketCount;

    const sampled: PerformanceSeriesPoint[] = [first];

    for (let b = 0; b < bucketCount; b++) {
        const startIdx = 1 + Math.floor(b * bucketSize);
        const endIdx = Math.min(points.length - 2, Math.floor((b + 1) * bucketSize));
        if (startIdx > endIdx) continue;

        let minIdx = startIdx;
        let maxIdx = startIdx;
        let minVal = Number.POSITIVE_INFINITY;
        let maxVal = Number.NEGATIVE_INFINITY;

        for (let idx = startIdx; idx <= endIdx; idx++) {
            const pt = points[idx];
            if (!pt) continue;
            // Combine botPnl et counterfactualPnl pour capter autant les variations réelles que simulées
            const metric = pt.botPnlUsdc + pt.counterfactualPnlUsdc + pt.whalePnlUsdc * 0.01;
            if (metric < minVal) {
                minVal = metric;
                minIdx = idx;
            }
            if (metric > maxVal) {
                maxVal = metric;
                maxIdx = idx;
            }
        }

        const pickedIndices = Array.from(new Set([minIdx, maxIdx, endIdx])).sort(
            (a, bIdx) => a - bIdx
        );
        for (const picked of pickedIndices) {
            const pt = points[picked];
            if (pt) sampled.push(pt);
        }
    }

    sampled.push(last);
    return sampled;
}

export function downsamplePerformancePoints(
    rawPoints: readonly PerformancePoint[],
    maxPoints = 300
): PerformancePoint[] {
    if (rawPoints.length <= maxPoints || maxPoints < 4) {
        return [...rawPoints];
    }

    const first = rawPoints[0];
    const last = rawPoints[rawPoints.length - 1];
    if (!first || !last) return [];

    const innerCount = rawPoints.length - 2;
    const bucketCount = Math.max(1, Math.floor((maxPoints - 2) / 3));
    const bucketSize = innerCount / bucketCount;
    const sampled: PerformancePoint[] = [first];

    for (let b = 0; b < bucketCount; b++) {
        const startIdx = 1 + Math.floor(b * bucketSize);
        const endIdx = Math.min(rawPoints.length - 2, Math.floor((b + 1) * bucketSize));
        if (startIdx > endIdx) continue;

        let minIdx = startIdx;
        let maxIdx = startIdx;
        let minVal = Number.POSITIVE_INFINITY;
        let maxVal = Number.NEGATIVE_INFINITY;

        for (let idx = startIdx; idx <= endIdx; idx++) {
            const pt = rawPoints[idx];
            if (!pt) continue;
            const val = pt.myCumulativePnlUsdc;
            if (val < minVal) {
                minVal = val;
                minIdx = idx;
            }
            if (val > maxVal) {
                maxVal = val;
                maxIdx = idx;
            }
        }

        for (const picked of Array.from(new Set([minIdx, maxIdx, endIdx])).sort((a, z) => a - z)) {
            const pt = rawPoints[picked];
            if (pt) sampled.push(pt);
        }
    }

    sampled.push(last);
    return sampled;
}

function selectHighlightMarkers(
    candidates: readonly PerformanceHighlightMarker[],
    activeCategorySet: Set<RejectionCategory>,
    maxMarkers: number
): PerformanceHighlightMarker[] {
    if (candidates.length === 0 || maxMarkers <= 0) return [];

    const visibleRej = candidates.filter(
        (m) => m.kind === "REJECTED" && activeCategorySet.has(m.rejectionCategory ?? "OTHER")
    );
    const replicated = candidates.filter((m) => m.kind === "REPLICATED");
    const whaleOnly = candidates.filter((m) => m.kind === "WHALE_ONLY");

    const quota = Math.max(3, Math.floor(maxMarkers / 4));
    const picked = new Map<string, PerformanceHighlightMarker>();
    const add = (list: readonly PerformanceHighlightMarker[], limit: number) => {
        let added = 0;
        for (const item of list) {
            if (picked.size >= maxMarkers || added >= limit) break;
            if (!picked.has(item.key)) {
                picked.set(item.key, item);
                added++;
            }
        }
    };

    // 1. Top gains manqués (rejets gagnants)
    const missedGains = visibleRej
        .filter((m) => (m.potentialPnlUsdc ?? 0) > 0 && !m.isUnrealizedPotential)
        .sort((a, b) => (b.potentialPnlUsdc ?? 0) - (a.potentialPnlUsdc ?? 0));
    add(missedGains, quota);

    // 2. Top pertes évitées (rejets perdants)
    const avoidedLosses = visibleRej
        .filter((m) => (m.potentialPnlUsdc ?? 0) < 0 && !m.isUnrealizedPotential)
        .sort((a, b) => (a.potentialPnlUsdc ?? 0) - (b.potentialPnlUsdc ?? 0));
    add(avoidedLosses, quota);

    // 3. Ordres répliqués les plus significatifs & les plus récents
    const topReplicated = [...replicated].sort((a, b) => (b.costUsdc ?? 0) - (a.costUsdc ?? 0));
    add(topReplicated, Math.ceil(quota / 2));
    add([...replicated].reverse(), quota);

    // 4. Signaux baleines seules et événements les plus récents
    add([...whaleOnly].reverse(), Math.ceil(quota / 2));
    add(
        [...candidates]
            .filter(
                (m) =>
                    m.kind !== "REJECTED" || activeCategorySet.has(m.rejectionCategory ?? "OTHER")
            )
            .reverse(),
        maxMarkers
    );

    return Array.from(picked.values()).sort((a, b) => a.timestamp - b.timestamp);
}

/**
 * Agrège l'historique complet en payload léger pour le Cockpit multi-graphiques.
 */
export function buildPerformanceDashboard(params: {
    rawPoints: readonly PerformancePoint[];
    targets: readonly TimelineTargetDoc[];
    query: PerformanceDashboardQueryParsed;
    initialCapital: number;
    nowMs?: number;
}): PerformanceDashboardResponse {
    const nowMs = params.nowMs ?? Date.now();
    const period = params.query.period;
    const normTarget = params.query.targetAddress.trim().toLowerCase();
    const isAllTargets = params.query.targetAddress === "ALL";
    const activeCategorySet = parseRejectionCategoriesFilter(params.query.categories);

    let isSorted = true;
    for (let i = 1; i < params.rawPoints.length; i++) {
        const prev = params.rawPoints[i - 1];
        const curr = params.rawPoints[i];
        if (prev && curr && curr.timestamp < prev.timestamp) {
            isSorted = false;
            break;
        }
    }
    const sortedAll = isSorted
        ? params.rawPoints
        : [...params.rawPoints].sort((a, b) => a.timestamp - b.timestamp);
    const hasDeltaTracking = sortedAll.some(
        (p) =>
            p.botPnlDeltaUsdc !== undefined ||
            p.whalePnlDeltaUsdc !== undefined ||
            p.potentialPnlDeltaUsdc !== undefined
    );

    const cutoffMs =
        period === "ALL"
            ? (sortedAll[0]?.timestamp ?? nowMs - 3_600_000)
            : nowMs - PERIOD_DURATIONS_MS[period];

    const categoryBuckets = new Map<
        RejectionCategory,
        {
            count: number;
            resolvedCount: number;
            pendingCount: number;
            intendedStakeUsdc: number;
            missedGainsUsdc: number;
            avoidedLossesUsdc: number;
            latentPnlUsdc: number;
        }
    >();
    for (const cat of ALL_CATEGORIES) {
        categoryBuckets.set(cat, {
            count: 0,
            resolvedCount: 0,
            pendingCount: 0,
            intendedStakeUsdc: 0,
            missedGainsUsdc: 0,
            avoidedLossesUsdc: 0,
            latentPnlUsdc: 0,
        });
    }

    const whaleBuckets = new Map<
        string,
        {
            targetAddress: string;
            targetAlias: string;
            replicatedCount: number;
            botInvestedUsdc: number;
            botPnlUsdc: number;
            whaleTradesCount: number;
            whaleInvestedUsdc: number;
            whalePnlUsdc: number;
            rejectedCount: number;
            missedGainsUsdc: number;
            avoidedLossesUsdc: number;
        }
    >();

    for (const t of params.targets) {
        const addr = t.address.toLowerCase();
        whaleBuckets.set(addr, {
            targetAddress: t.address,
            targetAlias: t.alias,
            replicatedCount: 0,
            botInvestedUsdc: 0,
            botPnlUsdc: 0,
            whaleTradesCount: 0,
            whaleInvestedUsdc: 0,
            whalePnlUsdc: 0,
            rejectedCount: 0,
            missedGainsUsdc: 0,
            avoidedLossesUsdc: 0,
        });
    }

    const ensureWhaleRow = (addr: string, alias?: string) => {
        const key = addr.toLowerCase();
        let row = whaleBuckets.get(key);
        if (!row) {
            row = {
                targetAddress: addr,
                targetAlias: alias || addr.slice(0, 8),
                replicatedCount: 0,
                botInvestedUsdc: 0,
                botPnlUsdc: 0,
                whaleTradesCount: 0,
                whaleInvestedUsdc: 0,
                whalePnlUsdc: 0,
                rejectedCount: 0,
                missedGainsUsdc: 0,
                avoidedLossesUsdc: 0,
            };
            whaleBuckets.set(key, row);
        }
        return row;
    };

    const seriesInWindow: PerformanceSeriesPoint[] = [];
    const markerCandidates: PerformanceHighlightMarker[] = [];
    let lastBeforeWindow: PerformanceSeriesPoint | null = null;
    let totalRawPointsInScope = 0;

    let runningBotPnlFiltered = 0;
    let runningBotInvestedFiltered = 0;
    let runningWhalePnlFiltered = 0;
    let runningWhaleInvestedFiltered = 0;
    let runningRejPnlDelta = 0;
    let runningRejStaked = 0;

    for (let i = 0; i < sortedAll.length; i++) {
        const pt = sortedAll[i];
        if (!pt) continue;

        const inTimeWindow = pt.timestamp >= cutoffMs && pt.timestamp <= nowMs;

        // 1. Alimente le comparatif par baleine sur la fenêtre temporelle sélectionnée (toutes baleines)
        if (inTimeWindow && pt.targetAddress) {
            const wRow = ensureWhaleRow(pt.targetAddress, pt.targetAlias);
            if (pt.eventKind === "REPLICATED") {
                wRow.replicatedCount += 1;
                wRow.botInvestedUsdc += Number(pt.botInvestedDeltaUsdc ?? pt.costUsdc ?? 0);
                wRow.whaleTradesCount += 1;
                wRow.whaleInvestedUsdc += Number(
                    pt.whaleInvestedDeltaUsdc ?? pt.whaleSizeUsdc ?? 0
                );
            } else if (pt.eventKind === "WHALE_ONLY") {
                if (pt.side !== undefined) wRow.whaleTradesCount += 1;
                wRow.whaleInvestedUsdc += Number(pt.whaleInvestedDeltaUsdc ?? 0);
                wRow.whalePnlUsdc += Number(pt.whalePnlDeltaUsdc ?? 0);
            } else if (pt.eventKind === "BOT_CLOSE") {
                wRow.botPnlUsdc += Number(pt.botPnlDeltaUsdc ?? 0);
            } else if (pt.eventKind === "REJECTED" || pt.tradeStatus === "REJECTED") {
                wRow.rejectedCount += 1;
                wRow.whaleTradesCount += 1;
                wRow.whaleInvestedUsdc += Number(pt.whaleInvestedDeltaUsdc ?? 0);
                const cat = pt.rejectionCategory ?? "OTHER";
                if (
                    activeCategorySet.has(cat) &&
                    !pt.isUnrealizedPotential &&
                    pt.potentialPnlUsdc !== undefined
                ) {
                    if (pt.potentialPnlUsdc > 0) {
                        wRow.missedGainsUsdc += pt.potentialPnlUsdc;
                    } else if (pt.potentialPnlUsdc < 0) {
                        wRow.avoidedLossesUsdc += Math.abs(pt.potentialPnlUsdc);
                    }
                }
            }
        }

        // 2. Filtrage cible pour les courbes, le bilan rejets et les marqueurs
        const matchesSelectedTarget =
            isAllTargets || !pt.targetAddress || pt.targetAddress.toLowerCase() === normTarget;
        if (!matchesSelectedTarget) continue;

        if (inTimeWindow) {
            totalRawPointsInScope++;
        }

        const isRejMarker = pt.eventKind === "REJECTED" || pt.tradeStatus === "REJECTED";
        const isRejOutcome = pt.eventKind === "REJECTION_OUTCOME";

        if (isRejMarker) {
            const cat = pt.rejectionCategory ?? "OTHER";
            if (activeCategorySet.has(cat)) {
                runningRejStaked += Number(pt.intendedOrderUsdc || 0);
            }
            if (inTimeWindow) {
                const bucket = categoryBuckets.get(cat);
                if (bucket) {
                    bucket.count += 1;
                    bucket.intendedStakeUsdc += Number(pt.intendedOrderUsdc || 0);
                    const isResolved =
                        pt.resolutionStatus !== undefined &&
                        pt.resolutionStatus !== "OPEN" &&
                        !pt.isUnrealizedPotential &&
                        pt.potentialPnlUsdc !== undefined;
                    if (isResolved && pt.potentialPnlUsdc !== undefined) {
                        bucket.resolvedCount += 1;
                        if (pt.potentialPnlUsdc > 0) {
                            bucket.missedGainsUsdc += pt.potentialPnlUsdc;
                        } else if (pt.potentialPnlUsdc < 0) {
                            bucket.avoidedLossesUsdc += Math.abs(pt.potentialPnlUsdc);
                        }
                    } else {
                        bucket.pendingCount += 1;
                        if (pt.potentialPnlUsdc !== undefined) {
                            bucket.latentPnlUsdc += pt.potentialPnlUsdc;
                        }
                    }
                }
            }
        }

        if (isRejOutcome) {
            const cat = pt.rejectionCategory ?? "OTHER";
            if (activeCategorySet.has(cat)) {
                runningRejPnlDelta += Number(pt.potentialPnlDeltaUsdc || 0);
            }
        }

        let botPnl: number;
        let botInvested: number;
        let whalePnl: number;
        let whaleInvested: number;

        if (!isAllTargets && hasDeltaTracking) {
            if (pt.targetAddress?.toLowerCase() === normTarget) {
                runningBotPnlFiltered += Number(pt.botPnlDeltaUsdc || 0);
                runningBotInvestedFiltered += Number(pt.botInvestedDeltaUsdc || 0);
                runningWhalePnlFiltered += Number(pt.whalePnlDeltaUsdc || 0);
                runningWhaleInvestedFiltered += Number(pt.whaleInvestedDeltaUsdc || 0);
            }
            botPnl = round2(runningBotPnlFiltered);
            botInvested = round2(runningBotInvestedFiltered);
            whalePnl = round2(runningWhalePnlFiltered);
            whaleInvested = round2(runningWhaleInvestedFiltered);
        } else {
            botPnl = round2(pt.myCumulativePnlUsdc);
            botInvested = round2(pt.botCumulativeInvestedUsdc ?? 0);
            whalePnl = round2(pt.whaleCumulativePnlUsdc ?? 0);
            whaleInvested = round2(pt.whaleCumulativeInvestedUsdc ?? 0);
        }

        const counterfactualPnl = round2(botPnl + runningRejPnlDelta);
        const botRoi = calcRoiPercent(botPnl, botInvested);
        const counterfactualRoi = calcRoiPercent(counterfactualPnl, botInvested + runningRejStaked);
        const whaleRoi = calcRoiPercent(whalePnl, whaleInvested);

        const seriesPt: PerformanceSeriesPoint = {
            timestamp: pt.timestamp,
            botPnlUsdc: botPnl,
            counterfactualPnlUsdc: counterfactualPnl,
            whalePnlUsdc: whalePnl,
            portfolioValueUsdc:
                isAllTargets || !hasDeltaTracking
                    ? pt.portfolioValueUsdc
                    : Math.max(0, round2(params.initialCapital + botPnl)),
            botRoiPercent: botRoi,
            counterfactualRoiPercent: counterfactualRoi,
            whaleRoiPercent: whaleRoi,
            whaleCumulativeInvestedUsdc: whaleInvested,
            botCumulativeInvestedUsdc: botInvested,
        };

        if (pt.timestamp < cutoffMs) {
            lastBeforeWindow = seriesPt;
        } else if (pt.timestamp <= nowMs) {
            seriesInWindow.push(seriesPt);

            if (isRejMarker || pt.eventKind === "WHALE_ONLY" || pt.eventKind === "REPLICATED") {
                if (isRejMarker || pt.side !== undefined) {
                    markerCandidates.push({
                        key: buildPointKey(pt, i),
                        timestamp: pt.timestamp,
                        kind: isRejMarker
                            ? "REJECTED"
                            : pt.eventKind === "WHALE_ONLY"
                              ? "WHALE_ONLY"
                              : "REPLICATED",
                        side: pt.side,
                        price: pt.price,
                        costUsdc: pt.costUsdc,
                        shares: pt.shares,
                        targetAddress: pt.targetAddress,
                        targetAlias: pt.targetAlias,
                        marketQuestion: pt.marketQuestion,
                        outcomeLabel: pt.outcomeLabel,
                        ...(pt.groupItemTitle ? { groupItemTitle: pt.groupItemTitle } : {}),
                        ...(pt.eventTitle ? { eventTitle: pt.eventTitle } : {}),
                        botAction: pt.botAction,
                        rejectionReason: pt.rejectionReason,
                        rejectionCategory: pt.rejectionCategory,
                        whaleShares: pt.whaleShares,
                        whaleSizeUsdc: pt.whaleSizeUsdc,
                        intendedOrderUsdc: pt.intendedOrderUsdc,
                        intendedShares: pt.intendedShares,
                        resolutionStatus: pt.resolutionStatus,
                        potentialPnlUsdc: pt.potentialPnlUsdc,
                        isUnrealizedPotential: pt.isUnrealizedPotential,
                        whaleTradePnlUsdc: pt.whaleTradePnlUsdc,
                        botPnlUsdc: botPnl,
                        counterfactualPnlUsdc: counterfactualPnl,
                        whalePnlUsdc: whalePnl,
                        botRoiPercent: botRoi,
                        counterfactualRoiPercent: counterfactualRoi,
                        whaleRoiPercent: whaleRoi,
                    });
                }
            }
        }
    }

    const zeroSeriesPt: PerformanceSeriesPoint = {
        timestamp: cutoffMs,
        botPnlUsdc: 0,
        counterfactualPnlUsdc: 0,
        whalePnlUsdc: 0,
        portfolioValueUsdc: round2(params.initialCapital),
        botRoiPercent: 0,
        counterfactualRoiPercent: 0,
        whaleRoiPercent: 0,
        whaleCumulativeInvestedUsdc: 0,
        botCumulativeInvestedUsdc: 0,
    };

    const boundaryStart: PerformanceSeriesPoint = lastBeforeWindow
        ? { ...lastBeforeWindow, timestamp: cutoffMs }
        : (seriesInWindow[0] ?? zeroSeriesPt);

    const combinedSeries: PerformanceSeriesPoint[] =
        seriesInWindow.length === 0
            ? [boundaryStart, { ...boundaryStart, timestamp: nowMs }]
            : seriesInWindow[0]?.timestamp === cutoffMs
              ? [...seriesInWindow]
              : [boundaryStart, ...seriesInWindow];

    const tail = combinedSeries[combinedSeries.length - 1];
    if (tail && tail.timestamp < nowMs) {
        combinedSeries.push({ ...tail, timestamp: nowMs });
    }

    const downsampledSeries = downsampleSeriesPoints(combinedSeries, params.query.maxPoints);
    const highlightMarkers = selectHighlightMarkers(
        markerCandidates,
        activeCategorySet,
        params.query.maxMarkers
    );

    let totalCount = 0;
    let resolvedCount = 0;
    let pendingCount = 0;
    let intendedStakeUsdc = 0;
    let missedGainsUsdc = 0;
    let avoidedLossesUsdc = 0;
    let latentPnlUsdc = 0;

    const categories: RejectionCategoryStatsSummary[] = ALL_CATEGORIES.map((cat) => {
        const b = categoryBuckets.get(cat) ?? {
            count: 0,
            resolvedCount: 0,
            pendingCount: 0,
            intendedStakeUsdc: 0,
            missedGainsUsdc: 0,
            avoidedLossesUsdc: 0,
            latentPnlUsdc: 0,
        };
        totalCount += b.count;
        resolvedCount += b.resolvedCount;
        pendingCount += b.pendingCount;
        intendedStakeUsdc += b.intendedStakeUsdc;
        missedGainsUsdc += b.missedGainsUsdc;
        avoidedLossesUsdc += b.avoidedLossesUsdc;
        latentPnlUsdc += b.latentPnlUsdc;

        return {
            category: cat,
            label: CATEGORY_LABELS[cat].label,
            shortLabel: CATEGORY_LABELS[cat].shortLabel,
            count: b.count,
            resolvedCount: b.resolvedCount,
            pendingCount: b.pendingCount,
            intendedStakeUsdc: round2(b.intendedStakeUsdc),
            missedGainsUsdc: round2(b.missedGainsUsdc),
            avoidedLossesUsdc: round2(b.avoidedLossesUsdc),
            netImpactUsdc: round2(b.missedGainsUsdc - b.avoidedLossesUsdc),
            latentPnlUsdc: round2(b.latentPnlUsdc),
        };
    });

    const rejectionSummary: RejectionImpactSummaryData = {
        categories,
        totalCount,
        resolvedCount,
        pendingCount,
        intendedStakeUsdc: round2(intendedStakeUsdc),
        missedGainsUsdc: round2(missedGainsUsdc),
        avoidedLossesUsdc: round2(avoidedLossesUsdc),
        netImpactUsdc: round2(missedGainsUsdc - avoidedLossesUsdc),
        latentPnlUsdc: round2(latentPnlUsdc),
    };

    const whaleBreakdown: WhaleComparisonRow[] = Array.from(whaleBuckets.values())
        .filter(
            (w) =>
                w.replicatedCount > 0 ||
                w.whaleTradesCount > 0 ||
                w.rejectedCount > 0 ||
                w.botPnlUsdc !== 0
        )
        .map((w) => ({
            targetAddress: w.targetAddress,
            targetAlias: w.targetAlias,
            replicatedCount: w.replicatedCount,
            botInvestedUsdc: round2(w.botInvestedUsdc),
            botPnlUsdc: round2(w.botPnlUsdc),
            botRoiPercent: calcRoiPercent(w.botPnlUsdc, w.botInvestedUsdc),
            whaleTradesCount: w.whaleTradesCount,
            whaleInvestedUsdc: round2(w.whaleInvestedUsdc),
            whalePnlUsdc: round2(w.whalePnlUsdc),
            whaleRoiPercent: calcRoiPercent(w.whalePnlUsdc, w.whaleInvestedUsdc),
            rejectedCount: w.rejectedCount,
            missedGainsUsdc: round2(w.missedGainsUsdc),
            avoidedLossesUsdc: round2(w.avoidedLossesUsdc),
            netRejectionImpactUsdc: round2(w.missedGainsUsdc - w.avoidedLossesUsdc),
        }))
        .sort(
            (a, b) =>
                Math.abs(b.botPnlUsdc) +
                b.replicatedCount * 0.1 -
                (Math.abs(a.botPnlUsdc) + a.replicatedCount * 0.1)
        );

    const minRange = downsampledSeries[0]?.timestamp ?? cutoffMs;
    const maxRange = downsampledSeries[downsampledSeries.length - 1]?.timestamp ?? nowMs;

    return {
        period,
        targetAddress: params.query.targetAddress,
        timeRange: {
            min: minRange,
            max: maxRange === minRange ? minRange + 1 : maxRange,
        },
        totalRawPoints: totalRawPointsInScope,
        series: downsampledSeries,
        markers: highlightMarkers,
        rejectionSummary,
        whaleBreakdown,
    };
}
