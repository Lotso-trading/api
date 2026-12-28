import {
    classifyRejectionCategory,
    estimateIntendedOrderUsdc,
    type PerformanceDashboardQueryParsed,
    type PerformanceDashboardResponse,
    type PerformanceHighlightMarker,
    type PerformanceSeriesPoint,
    type PerformanceWindow,
    type RejectionCategory,
    type RejectionCategoryStatsSummary,
    type RejectionImpactSummaryData,
    type RiskConfig,
    type WhaleComparisonRow,
    type WhaleTradeResolutionStatus,
} from "@lotso-trading/shared";
import {
    downsampleSeriesPoints,
    parseRejectionCategoriesFilter,
} from "./performance-downsampler.util.ts";
import type {
    TimelinePositionDoc,
    TimelineTargetDoc,
    TimelineTradeDoc,
    TimelineWhaleTradeDoc,
} from "./performance-history.util.ts";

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

function toMs(raw: unknown): number {
    if (typeof raw === "number" && Number.isFinite(raw)) {
        if (raw <= 0) return 0;
        return raw < 100_000_000_000 ? raw * 1000 : raw;
    }
    if (raw instanceof Date) return raw.getTime();
    if (typeof raw === "string") {
        const parsed = Date.parse(raw);
        return Number.isFinite(parsed) ? parsed : 0;
    }
    return 0;
}

function resolveRejectionCategoryWithExtensions(reason?: string): RejectionCategory {
    if (reason?.startsWith("HORIZON_TROP_LOINTAIN")) {
        return "RISK_LIMITS";
    }
    if (
        reason?.startsWith("SLIPPAGE_EXCESSIF_NEGATIF") ||
        reason?.startsWith("SPREAD_EXCESSIF") ||
        reason?.startsWith("LIQUIDITE_INSUFFISANTE_SOUS_SLIPPAGE")
    ) {
        return "SLIPPAGE";
    }
    return classifyRejectionCategory(reason);
}

function makeMarketOutcomeKey(conditionId: string, outcomeLabel?: string): string {
    return `${conditionId.trim().toLowerCase()}::${(outcomeLabel || "Yes").trim().toLowerCase()}`;
}

function makeWhaleBucketKey(
    targetAddress: string,
    conditionId: string,
    outcomeLabel?: string
): string {
    return `${targetAddress.trim().toLowerCase()}::${makeMarketOutcomeKey(conditionId, outcomeLabel)}`;
}

export interface MarketResolutionSnapshot {
    status: WhaleTradeResolutionStatus;
    payoutPricePerShare: number;
    resolvedAt?: number;
}

export interface PrecomputedPass1Summary {
    earliestEventTs: number;
    replicatedDetectedIds: Set<string>;
    resolutionByMarket: Map<string, MarketResolutionSnapshot>;
    currentPriceByMarket: Map<string, number>;
    lastBuyTsByWhaleBucket: Map<string, number>;
}

interface NumericWhaleBucket {
    targetAddress: string;
    targetAlias: string;
    conditionId: string;
    outcomeLabel: string;
    shares: number;
    costUsdc: number;
}

export interface StreamPass1WhaleTradeDoc {
    detectedTradeId?: string;
    botAction?: string;
    targetAddress: string;
    conditionId: string;
    outcomeLabel?: string;
    side: "BUY" | "SELL";
    price?: number;
    detectedAt: number;
    resolutionStatus?: WhaleTradeResolutionStatus;
    payoutPricePerShare?: number;
    currentMarketPrice?: number;
    resolvedAt?: number;
}

interface MinHeapItem {
    timestamp: number;
}

class MinHeap<T extends MinHeapItem> {
    private readonly items: T[] = [];

    get size(): number {
        return this.items.length;
    }

    peek(): T | undefined {
        return this.items[0];
    }

    push(item: T): void {
        const items = this.items;
        items.push(item);
        let idx = items.length - 1;
        while (idx > 0) {
            const parent = (idx - 1) >> 1;
            const pItem = items[parent];
            const cItem = items[idx];
            if (!pItem || !cItem || pItem.timestamp <= cItem.timestamp) break;
            items[parent] = cItem;
            items[idx] = pItem;
            idx = parent;
        }
    }

    pop(): T | undefined {
        const items = this.items;
        if (items.length === 0) return undefined;
        const top = items[0];
        const last = items.pop();
        if (items.length > 0 && last !== undefined) {
            items[0] = last;
            let idx = 0;
            const len = items.length;
            while (true) {
                const left = (idx << 1) + 1;
                const right = left + 1;
                let smallest = idx;
                const leftItem = items[left];
                const rightItem = items[right];
                const smallestItem = items[smallest];
                if (
                    left < len &&
                    leftItem &&
                    smallestItem &&
                    leftItem.timestamp < smallestItem.timestamp
                ) {
                    smallest = left;
                }
                const currSmallest = items[smallest];
                if (
                    right < len &&
                    rightItem &&
                    currSmallest &&
                    rightItem.timestamp < currSmallest.timestamp
                ) {
                    smallest = right;
                }
                if (smallest === idx) break;
                const a = items[idx];
                const b = items[smallest];
                if (a && b) {
                    items[idx] = b;
                    items[smallest] = a;
                }
                idx = smallest;
            }
        }
        return top;
    }
}

class RingBuffer<T> {
    private readonly buf: Array<T | undefined>;
    private head = 0;
    private count = 0;

    constructor(private readonly capacity: number) {
        this.buf = new Array(Math.max(0, capacity));
    }

    push(item: T): void {
        if (this.capacity <= 0) return;
        this.buf[this.head] = item;
        this.head = (this.head + 1) % this.capacity;
        if (this.count < this.capacity) {
            this.count++;
        }
    }

    toReversedArray(): T[] {
        const out: T[] = [];
        for (let i = 0; i < this.count; i++) {
            const idx = (this.head - 1 - i + this.capacity) % this.capacity;
            const item = this.buf[idx];
            if (item !== undefined) {
                out.push(item);
            }
        }
        return out;
    }
}

class BoundedTopList<T> {
    private readonly items: T[] = [];

    constructor(
        private readonly capacity: number,
        private readonly score: (item: T) => number
    ) {}

    canAccept(value: number): boolean {
        if (this.capacity <= 0) return false;
        if (this.items.length < this.capacity) return true;
        const worst = this.items[this.items.length - 1];
        return worst !== undefined && value > this.score(worst);
    }

    insert(item: T): void {
        if (this.capacity <= 0) return;
        const val = this.score(item);
        if (!this.canAccept(val)) return;

        let pos = this.items.length;
        for (let i = 0; i < this.items.length; i++) {
            const curr = this.items[i];
            if (curr && val > this.score(curr)) {
                pos = i;
                break;
            }
        }
        this.items.splice(pos, 0, item);
        if (this.items.length > this.capacity) {
            this.items.pop();
        }
    }

    getItems(): readonly T[] {
        return this.items;
    }
}

interface SeriesBucketSlot {
    minMetric: number;
    maxMetric: number;
    minPt: PerformanceSeriesPoint;
    maxPt: PerformanceSeriesPoint;
    lastPt: PerformanceSeriesPoint;
}

class OnlineSeriesCompressor {
    private readonly bucketCount: number;
    private readonly spanMs: number;
    private readonly buckets: Array<SeriesBucketSlot | undefined>;
    private firstPt: PerformanceSeriesPoint | null = null;
    private lastPt: PerformanceSeriesPoint | null = null;
    private count = 0;

    constructor(
        private readonly cutoffMs: number,
        private readonly nowMs: number,
        private readonly maxPoints: number
    ) {
        // Keep ~maxPoints buckets (<= 3x maxPoints raw slots) then finalize via downsampleSeriesPoints
        this.bucketCount = Math.max(4, maxPoints);
        this.spanMs = Math.max(1, nowMs - cutoffMs);
        this.buckets = new Array(this.bucketCount);
    }

    push(pt: PerformanceSeriesPoint): void {
        this.count++;
        if (this.firstPt === null) {
            this.firstPt = pt;
        }
        this.lastPt = pt;

        const rawIdx = Math.floor(
            ((pt.timestamp - this.cutoffMs) / this.spanMs) * this.bucketCount
        );
        const idx = Math.max(0, Math.min(this.bucketCount - 1, rawIdx));
        const metric = pt.botPnlUsdc + pt.counterfactualPnlUsdc + pt.whalePnlUsdc * 0.01;
        const slot = this.buckets[idx];
        if (!slot) {
            this.buckets[idx] = {
                minMetric: metric,
                maxMetric: metric,
                minPt: pt,
                maxPt: pt,
                lastPt: pt,
            };
            return;
        }
        if (metric < slot.minMetric) {
            slot.minMetric = metric;
            slot.minPt = pt;
        }
        if (metric > slot.maxMetric) {
            slot.maxMetric = metric;
            slot.maxPt = pt;
        }
        slot.lastPt = pt;
    }

    finalize(
        lastBeforeWindow: PerformanceSeriesPoint | null,
        initialCapital: number
    ): PerformanceSeriesPoint[] {
        const compressed: PerformanceSeriesPoint[] = [];
        for (let i = 0; i < this.buckets.length; i++) {
            const slot = this.buckets[i];
            if (!slot) continue;
            const picked = [slot.minPt, slot.maxPt, slot.lastPt];
            picked.sort((a, b) => a.timestamp - b.timestamp);
            for (const p of picked) {
                const prev = compressed[compressed.length - 1];
                if (
                    prev &&
                    prev.timestamp === p.timestamp &&
                    prev.botPnlUsdc === p.botPnlUsdc &&
                    prev.counterfactualPnlUsdc === p.counterfactualPnlUsdc &&
                    prev.whalePnlUsdc === p.whalePnlUsdc
                ) {
                    continue;
                }
                compressed.push(p);
            }
        }

        const zeroSeriesPt: PerformanceSeriesPoint = {
            timestamp: this.cutoffMs,
            botPnlUsdc: 0,
            counterfactualPnlUsdc: 0,
            whalePnlUsdc: 0,
            portfolioValueUsdc: round2(initialCapital),
            botRoiPercent: 0,
            counterfactualRoiPercent: 0,
            whaleRoiPercent: 0,
            whaleCumulativeInvestedUsdc: 0,
            botCumulativeInvestedUsdc: 0,
        };

        const boundaryStart: PerformanceSeriesPoint = lastBeforeWindow
            ? { ...lastBeforeWindow, timestamp: this.cutoffMs }
            : (this.firstPt ?? zeroSeriesPt);

        let combinedSeries: PerformanceSeriesPoint[];
        if (this.count === 0) {
            combinedSeries = [boundaryStart, { ...boundaryStart, timestamp: this.nowMs }];
        } else {
            combinedSeries =
                compressed[0]?.timestamp === this.cutoffMs
                    ? compressed
                    : [boundaryStart, ...compressed];
            if (this.lastPt) {
                const prevTail = combinedSeries[combinedSeries.length - 1];
                if (!prevTail || prevTail.timestamp < this.lastPt.timestamp) {
                    combinedSeries.push(this.lastPt);
                }
            }
        }

        const tail = combinedSeries[combinedSeries.length - 1];
        if (tail && tail.timestamp < this.nowMs) {
            combinedSeries.push({ ...tail, timestamp: this.nowMs });
        }

        return downsampleSeriesPoints(combinedSeries, this.maxPoints);
    }
}

interface StreamMarkerCandidateInput {
    key: string;
    timestamp: number;
    kind: "REPLICATED" | "REJECTED" | "WHALE_ONLY";
    side?: "BUY" | "SELL";
    price?: number;
    costUsdc?: number;
    shares?: number;
    targetAddress?: string;
    targetAddressLower?: string;
    targetAlias?: string;
    marketQuestion?: string;
    outcomeLabel?: string;
    groupItemTitle?: string;
    eventTitle?: string;
    botAction?: PerformanceHighlightMarker["botAction"];
    rejectionReason?: string;
    rejectionCategory?: RejectionCategory;
    whaleShares?: number;
    whaleSizeUsdc?: number;
    intendedOrderUsdc?: number;
    intendedShares?: number;
    resolutionStatus?: WhaleTradeResolutionStatus;
    potentialPnlUsdc?: number;
    isUnrealizedPotential?: boolean;
    whaleTradePnlUsdc?: number;
}

interface StreamEventPayload {
    timestamp: number;
    eventKind:
        | "BASELINE"
        | "REPLICATED"
        | "BOT_CLOSE"
        | "REJECTED"
        | "WHALE_ONLY"
        | "REJECTION_OUTCOME"
        | "LIVE_VALUATION";
    targetAddress?: string;
    targetAddressLower?: string;
    targetAlias?: string;
    side?: "BUY" | "SELL";
    botPnlDeltaUsdc?: number;
    botInvestedDeltaUsdc?: number;
    costUsdc?: number;
    whalePnlDeltaUsdc?: number;
    whaleInvestedDeltaUsdc?: number;
    whaleSizeUsdc?: number;
    rejectionCategory?: RejectionCategory;
    intendedOrderUsdc?: number;
    resolutionStatus?: WhaleTradeResolutionStatus;
    potentialPnlUsdc?: number;
    potentialPnlDeltaUsdc?: number;
    isUnrealizedPotential?: boolean;
    myCumulativePnlUsdc: number;
    botCumulativeInvestedUsdc: number;
    whaleCumulativePnlUsdc: number;
    whaleCumulativeInvestedUsdc: number;
    portfolioValueUsdc: number;
    buildMarker?: (series: PerformanceSeriesPoint) => PerformanceHighlightMarker;
    markerMeta?: Omit<StreamMarkerCandidateInput, "timestamp">;
}

interface CategoryStatsMutable {
    count: number;
    resolvedCount: number;
    pendingCount: number;
    intendedStakeUsdc: number;
    missedGainsUsdc: number;
    avoidedLossesUsdc: number;
    latentPnlUsdc: number;
}

interface WhaleRowMutable {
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

class StreamingDashboardAccumulator {
    readonly period: PerformanceWindow;
    readonly targetAddress: string;
    private readonly normTarget: string;
    private readonly isAllTargets: boolean;
    private readonly activeCategorySet: Set<RejectionCategory>;
    private readonly cutoffMs: number;
    private readonly nowMs: number;
    private readonly maxMarkers: number;
    private readonly quota: number;
    private readonly topRepCap: number;
    private readonly whaleOnlyCap: number;
    private readonly initialCapital: number;

    private readonly seriesCompressor: OnlineSeriesCompressor;
    private hasLastBeforeWindow = false;
    private lastBeforeBotPnl = 0;
    private lastBeforeBotInvested = 0;
    private lastBeforeWhalePnl = 0;
    private lastBeforeWhaleInvested = 0;
    private lastBeforeCounterfactualPnl = 0;
    private lastBeforeRejStaked = 0;
    private lastBeforePortfolioValue = 0;
    private totalRawPointsInScope = 0;

    private runningBotPnlFiltered = 0;
    private runningBotInvestedFiltered = 0;
    private runningWhalePnlFiltered = 0;
    private runningWhaleInvestedFiltered = 0;
    private runningRejPnlDelta = 0;
    private runningRejStaked = 0;

    private readonly categoryBuckets = new Map<RejectionCategory, CategoryStatsMutable>();
    private readonly whaleBuckets = new Map<string, WhaleRowMutable>();

    private readonly missedGainsTop: BoundedTopList<PerformanceHighlightMarker>;
    private readonly avoidedLossesTop: BoundedTopList<PerformanceHighlightMarker>;
    private readonly replicatedTop: BoundedTopList<PerformanceHighlightMarker>;
    private readonly replicatedRecent: RingBuffer<{
        build: (series: PerformanceSeriesPoint) => PerformanceHighlightMarker;
        series: PerformanceSeriesPoint;
    }>;
    private readonly whaleOnlyRecent: RingBuffer<{
        build: (series: PerformanceSeriesPoint) => PerformanceHighlightMarker;
        series: PerformanceSeriesPoint;
    }>;
    private readonly visibleRecent: RingBuffer<{
        build: (series: PerformanceSeriesPoint) => PerformanceHighlightMarker;
        series: PerformanceSeriesPoint;
    }>;

    constructor(
        query: PerformanceDashboardQueryParsed,
        targets: readonly TimelineTargetDoc[],
        allCutoffMs: number,
        nowMs: number,
        initialCapital: number
    ) {
        this.period = query.period;
        this.targetAddress = query.targetAddress;
        this.normTarget = query.targetAddress.trim().toLowerCase();
        this.isAllTargets = query.targetAddress === "ALL";
        this.activeCategorySet = parseRejectionCategoriesFilter(query.categories);
        this.nowMs = nowMs;
        this.cutoffMs =
            query.period === "ALL" ? allCutoffMs : nowMs - PERIOD_DURATIONS_MS[query.period];
        this.maxMarkers = query.maxMarkers;
        this.quota = Math.max(3, Math.floor(query.maxMarkers / 4));
        this.topRepCap = Math.ceil(this.quota / 2);
        this.whaleOnlyCap = Math.ceil(this.quota / 2);
        this.initialCapital = initialCapital;

        this.seriesCompressor = new OnlineSeriesCompressor(this.cutoffMs, nowMs, query.maxPoints);

        this.missedGainsTop = new BoundedTopList(this.quota, (m) => m.potentialPnlUsdc ?? 0);
        this.avoidedLossesTop = new BoundedTopList(this.quota, (m) => -(m.potentialPnlUsdc ?? 0));
        this.replicatedTop = new BoundedTopList(this.topRepCap, (m) => m.costUsdc ?? 0);
        this.replicatedRecent = new RingBuffer(this.quota);
        this.whaleOnlyRecent = new RingBuffer(this.whaleOnlyCap);
        this.visibleRecent = new RingBuffer(query.maxMarkers);

        for (const cat of ALL_CATEGORIES) {
            this.categoryBuckets.set(cat, {
                count: 0,
                resolvedCount: 0,
                pendingCount: 0,
                intendedStakeUsdc: 0,
                missedGainsUsdc: 0,
                avoidedLossesUsdc: 0,
                latentPnlUsdc: 0,
            });
        }

        for (const t of targets) {
            this.whaleBuckets.set(t.address.toLowerCase(), {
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
    }

    private ensureWhaleRow(addr: string, alias?: string): WhaleRowMutable {
        const key = addr.toLowerCase();
        let row = this.whaleBuckets.get(key);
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
            this.whaleBuckets.set(key, row);
        }
        return row;
    }

    push(ev: StreamEventPayload): void {
        const inTimeWindow = ev.timestamp >= this.cutoffMs && ev.timestamp <= this.nowMs;

        // 1. Comparatif par baleine sur la fenêtre temporelle (toutes baleines)
        if (inTimeWindow && ev.targetAddress) {
            const wRow = this.ensureWhaleRow(ev.targetAddress, ev.targetAlias);
            if (ev.eventKind === "REPLICATED") {
                wRow.replicatedCount += 1;
                wRow.botInvestedUsdc += Number(ev.botInvestedDeltaUsdc ?? ev.costUsdc ?? 0);
                wRow.whaleTradesCount += 1;
                wRow.whaleInvestedUsdc += Number(
                    ev.whaleInvestedDeltaUsdc ?? ev.whaleSizeUsdc ?? 0
                );
            } else if (ev.eventKind === "WHALE_ONLY") {
                if (ev.side !== undefined) wRow.whaleTradesCount += 1;
                wRow.whaleInvestedUsdc += Number(ev.whaleInvestedDeltaUsdc ?? 0);
                wRow.whalePnlUsdc += Number(ev.whalePnlDeltaUsdc ?? 0);
            } else if (ev.eventKind === "BOT_CLOSE") {
                wRow.botPnlUsdc += Number(ev.botPnlDeltaUsdc ?? 0);
            } else if (ev.eventKind === "REJECTED") {
                wRow.rejectedCount += 1;
                wRow.whaleTradesCount += 1;
                wRow.whaleInvestedUsdc += Number(ev.whaleInvestedDeltaUsdc ?? 0);
                const cat = ev.rejectionCategory ?? "OTHER";
                if (
                    this.activeCategorySet.has(cat) &&
                    !ev.isUnrealizedPotential &&
                    ev.potentialPnlUsdc !== undefined
                ) {
                    if (ev.potentialPnlUsdc > 0) {
                        wRow.missedGainsUsdc += ev.potentialPnlUsdc;
                    } else if (ev.potentialPnlUsdc < 0) {
                        wRow.avoidedLossesUsdc += Math.abs(ev.potentialPnlUsdc);
                    }
                }
            }
        }

        // 2. Filtrage cible
        const evTargetLower = ev.targetAddressLower ?? ev.targetAddress?.toLowerCase();
        const matchesSelectedTarget =
            this.isAllTargets || !evTargetLower || evTargetLower === this.normTarget;
        if (!matchesSelectedTarget) return;

        if (inTimeWindow) {
            this.totalRawPointsInScope++;
        }

        const isRejMarker = ev.eventKind === "REJECTED";
        const isRejOutcome = ev.eventKind === "REJECTION_OUTCOME";

        if (isRejMarker) {
            const cat = ev.rejectionCategory ?? "OTHER";
            if (this.activeCategorySet.has(cat)) {
                this.runningRejStaked += Number(ev.intendedOrderUsdc || 0);
            }
            if (inTimeWindow) {
                const bucket = this.categoryBuckets.get(cat);
                if (bucket) {
                    bucket.count += 1;
                    bucket.intendedStakeUsdc += Number(ev.intendedOrderUsdc || 0);
                    const isResolved =
                        ev.resolutionStatus !== undefined &&
                        ev.resolutionStatus !== "OPEN" &&
                        !ev.isUnrealizedPotential &&
                        ev.potentialPnlUsdc !== undefined;
                    if (isResolved && ev.potentialPnlUsdc !== undefined) {
                        bucket.resolvedCount += 1;
                        if (ev.potentialPnlUsdc > 0) {
                            bucket.missedGainsUsdc += ev.potentialPnlUsdc;
                        } else if (ev.potentialPnlUsdc < 0) {
                            bucket.avoidedLossesUsdc += Math.abs(ev.potentialPnlUsdc);
                        }
                    } else {
                        bucket.pendingCount += 1;
                        if (ev.potentialPnlUsdc !== undefined) {
                            bucket.latentPnlUsdc += ev.potentialPnlUsdc;
                        }
                    }
                }
            }
        }

        if (isRejOutcome) {
            const cat = ev.rejectionCategory ?? "OTHER";
            if (this.activeCategorySet.has(cat)) {
                this.runningRejPnlDelta += Number(ev.potentialPnlDeltaUsdc || 0);
            }
        }

        if (ev.timestamp > this.nowMs) {
            return;
        }

        let botPnlRaw: number;
        let botInvestedRaw: number;
        let whalePnlRaw: number;
        let whaleInvestedRaw: number;

        if (!this.isAllTargets) {
            if (evTargetLower === this.normTarget) {
                this.runningBotPnlFiltered += Number(ev.botPnlDeltaUsdc || 0);
                this.runningBotInvestedFiltered += Number(ev.botInvestedDeltaUsdc || 0);
                this.runningWhalePnlFiltered += Number(ev.whalePnlDeltaUsdc || 0);
                this.runningWhaleInvestedFiltered += Number(ev.whaleInvestedDeltaUsdc || 0);
            }
            botPnlRaw = this.runningBotPnlFiltered;
            botInvestedRaw = this.runningBotInvestedFiltered;
            whalePnlRaw = this.runningWhalePnlFiltered;
            whaleInvestedRaw = this.runningWhaleInvestedFiltered;
        } else {
            botPnlRaw = ev.myCumulativePnlUsdc;
            botInvestedRaw = ev.botCumulativeInvestedUsdc;
            whalePnlRaw = ev.whaleCumulativePnlUsdc;
            whaleInvestedRaw = ev.whaleCumulativeInvestedUsdc;
        }

        // Chemin rapide zéro-allocation pour les points antérieurs à la fenêtre
        if (ev.timestamp < this.cutoffMs) {
            this.hasLastBeforeWindow = true;
            this.lastBeforeBotPnl = botPnlRaw;
            this.lastBeforeBotInvested = botInvestedRaw;
            this.lastBeforeWhalePnl = whalePnlRaw;
            this.lastBeforeWhaleInvested = whaleInvestedRaw;
            this.lastBeforeCounterfactualPnl = botPnlRaw + this.runningRejPnlDelta;
            this.lastBeforeRejStaked = this.runningRejStaked;
            this.lastBeforePortfolioValue = this.isAllTargets
                ? ev.portfolioValueUsdc
                : Math.max(0, this.initialCapital + botPnlRaw);
            return;
        }

        const botPnl = this.isAllTargets ? botPnlRaw : round2(botPnlRaw);
        const botInvested = this.isAllTargets ? botInvestedRaw : round2(botInvestedRaw);
        const whalePnl = this.isAllTargets ? whalePnlRaw : round2(whalePnlRaw);
        const whaleInvested = this.isAllTargets ? whaleInvestedRaw : round2(whaleInvestedRaw);
        const counterfactualPnl = round2(botPnl + this.runningRejPnlDelta);
        const botRoi = calcRoiPercent(botPnl, botInvested);
        const counterfactualRoi = calcRoiPercent(
            counterfactualPnl,
            botInvested + this.runningRejStaked
        );
        const whaleRoi = calcRoiPercent(whalePnl, whaleInvested);

        const seriesPt: PerformanceSeriesPoint = {
            timestamp: ev.timestamp,
            botPnlUsdc: botPnl,
            counterfactualPnlUsdc: counterfactualPnl,
            whalePnlUsdc: whalePnl,
            portfolioValueUsdc: this.isAllTargets
                ? ev.portfolioValueUsdc
                : Math.max(0, round2(this.initialCapital + botPnl)),
            botRoiPercent: botRoi,
            counterfactualRoiPercent: counterfactualRoi,
            whaleRoiPercent: whaleRoi,
            whaleCumulativeInvestedUsdc: whaleInvested,
            botCumulativeInvestedUsdc: botInvested,
        };

        this.seriesCompressor.push(seriesPt);

        // 3. Sélection paresseuse O(maxMarkers) des marqueurs clés (buildMarker appelé
        // seulement pour les gagnants Top-K ou dans finalize() pour les RingBuffers)
        if (
            this.maxMarkers > 0 &&
            ev.buildMarker &&
            (isRejMarker ||
                ((ev.eventKind === "WHALE_ONLY" || ev.eventKind === "REPLICATED") &&
                    ev.side !== undefined))
        ) {
            const cat = ev.rejectionCategory ?? "OTHER";
            const isVisible = !isRejMarker || this.activeCategorySet.has(cat);
            if (!isVisible) return;

            const wantsMissed =
                isRejMarker &&
                !ev.isUnrealizedPotential &&
                (ev.potentialPnlUsdc ?? 0) > 0 &&
                this.missedGainsTop.canAccept(ev.potentialPnlUsdc ?? 0);
            const wantsAvoided =
                isRejMarker &&
                !ev.isUnrealizedPotential &&
                (ev.potentialPnlUsdc ?? 0) < 0 &&
                this.avoidedLossesTop.canAccept(-(ev.potentialPnlUsdc ?? 0));
            const wantsRepTop =
                ev.eventKind === "REPLICATED" && this.replicatedTop.canAccept(ev.costUsdc ?? 0);

            if (wantsMissed || wantsAvoided || wantsRepTop) {
                const marker = ev.buildMarker(seriesPt);
                if (wantsMissed) this.missedGainsTop.insert(marker);
                if (wantsAvoided) this.avoidedLossesTop.insert(marker);
                if (wantsRepTop) this.replicatedTop.insert(marker);
            }

            const lazyEntry = { build: ev.buildMarker, series: seriesPt };
            if (ev.eventKind === "REPLICATED") this.replicatedRecent.push(lazyEntry);
            if (ev.eventKind === "WHALE_ONLY") this.whaleOnlyRecent.push(lazyEntry);
            this.visibleRecent.push(lazyEntry);
        }
    }

    finalize(): PerformanceDashboardResponse {
        let lastBeforeWindow: PerformanceSeriesPoint | null = null;
        if (this.hasLastBeforeWindow) {
            const botPnl = round2(this.lastBeforeBotPnl);
            const botInvested = round2(this.lastBeforeBotInvested);
            const whalePnl = round2(this.lastBeforeWhalePnl);
            const whaleInvested = round2(this.lastBeforeWhaleInvested);
            const counterfactualPnl = round2(this.lastBeforeCounterfactualPnl);
            lastBeforeWindow = {
                timestamp: this.cutoffMs,
                botPnlUsdc: botPnl,
                counterfactualPnlUsdc: counterfactualPnl,
                whalePnlUsdc: whalePnl,
                portfolioValueUsdc: round2(this.lastBeforePortfolioValue),
                botRoiPercent: calcRoiPercent(botPnl, botInvested),
                counterfactualRoiPercent: calcRoiPercent(
                    counterfactualPnl,
                    botInvested + this.lastBeforeRejStaked
                ),
                whaleRoiPercent: calcRoiPercent(whalePnl, whaleInvested),
                whaleCumulativeInvestedUsdc: whaleInvested,
                botCumulativeInvestedUsdc: botInvested,
            };
        }

        const downsampledSeries = this.seriesCompressor.finalize(
            lastBeforeWindow,
            this.initialCapital
        );

        const picked = new Map<string, PerformanceHighlightMarker>();
        const add = (list: readonly PerformanceHighlightMarker[], limit: number) => {
            let added = 0;
            for (const item of list) {
                if (picked.size >= this.maxMarkers || added >= limit) break;
                if (!picked.has(item.key)) {
                    picked.set(item.key, item);
                    added++;
                }
            }
        };
        const addLazy = (
            list: readonly {
                build: (series: PerformanceSeriesPoint) => PerformanceHighlightMarker;
                series: PerformanceSeriesPoint;
            }[],
            limit: number
        ) => {
            let added = 0;
            for (const entry of list) {
                if (picked.size >= this.maxMarkers || added >= limit) break;
                const item = entry.build(entry.series);
                if (!picked.has(item.key)) {
                    picked.set(item.key, item);
                    added++;
                }
            }
        };

        if (this.maxMarkers > 0) {
            add(this.missedGainsTop.getItems(), this.quota);
            add(this.avoidedLossesTop.getItems(), this.quota);
            add(this.replicatedTop.getItems(), this.topRepCap);
            addLazy(this.replicatedRecent.toReversedArray(), this.quota);
            addLazy(this.whaleOnlyRecent.toReversedArray(), this.whaleOnlyCap);
            addLazy(this.visibleRecent.toReversedArray(), this.maxMarkers);
        }

        const highlightMarkers = Array.from(picked.values()).sort(
            (a, b) => a.timestamp - b.timestamp
        );

        let totalCount = 0;
        let resolvedCount = 0;
        let pendingCount = 0;
        let intendedStakeUsdc = 0;
        let missedGainsUsdc = 0;
        let avoidedLossesUsdc = 0;
        let latentPnlUsdc = 0;

        const categories: RejectionCategoryStatsSummary[] = ALL_CATEGORIES.map((cat) => {
            const b = this.categoryBuckets.get(cat) ?? {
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

        const whaleBreakdown: WhaleComparisonRow[] = Array.from(this.whaleBuckets.values())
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

        const minRange = downsampledSeries[0]?.timestamp ?? this.cutoffMs;
        const maxRange = downsampledSeries[downsampledSeries.length - 1]?.timestamp ?? this.nowMs;

        return {
            period: this.period,
            targetAddress: this.targetAddress,
            timeRange: {
                min: minRange,
                max: maxRange === minRange ? minRange + 1 : maxRange,
            },
            totalRawPoints: this.totalRawPointsInScope,
            series: downsampledSeries,
            markers: highlightMarkers,
            rejectionSummary,
            whaleBreakdown,
        };
    }
}

function resolvePayoutFromPosition(pos: TimelinePositionDoc): MarketResolutionSnapshot | null {
    if (!pos.conditionId) return null;
    if (pos.closeReason === "RESOLVED_WIN") {
        return {
            status: "RESOLVED_WIN",
            payoutPricePerShare: 1,
            resolvedAt: toMs(pos.closedAt ?? pos.updatedAt),
        };
    }
    if (pos.closeReason === "RESOLVED_LOSS") {
        return {
            status: "RESOLVED_LOSS",
            payoutPricePerShare: 0,
            resolvedAt: toMs(pos.closedAt ?? pos.updatedAt),
        };
    }
    if (pos.closeReason === "RESOLVED_CANCELLED") {
        const shares = Number(pos.totalShares || 0);
        const payout = Number(pos.settledPayoutUsdc || 0);
        const pricePerShare = shares > 0 && payout >= 0 ? payout / shares : 0.5;
        return {
            status: "RESOLVED_CANCELLED",
            payoutPricePerShare: pricePerShare,
            resolvedAt: toMs(pos.closedAt ?? pos.updatedAt),
        };
    }
    return null;
}

interface PendingRejectionOutcome extends MinHeapItem {
    targetAddress: string;
    rejectionCategory: RejectionCategory;
    potentialPnlDeltaUsdc: number;
}

interface PendingMatchedBotTrade extends MinHeapItem {
    trade: TimelineTradeDoc;
    whaleTrade: TimelineWhaleTradeDoc;
}

interface WhaleResolveEvent extends MinHeapItem {
    bucketKey: string;
    payoutPricePerShare: number;
    resolutionStatus: WhaleTradeResolutionStatus;
}

interface BotCloseEvent extends MinHeapItem {
    position: TimelinePositionDoc;
}

export interface StreamingDashboardQueryItem {
    readonly key: string;
    readonly query: PerformanceDashboardQueryParsed;
}

export interface BuildPerformanceDashboardsStreamingResult {
    readonly snapshots: Map<string, PerformanceDashboardResponse>;
    readonly totalRawPoints: number;
}

/**
 * Construit un ou plusieurs snapshots Cockpit en streaming (2 passes cursor)
 * sans jamais matérialiser les centaines de milliers de whale_trades ni rawPoints en mémoire.
 */
export async function buildPerformanceDashboardsStreaming(params: {
    targets: readonly TimelineTargetDoc[];
    filledTrades: readonly TimelineTradeDoc[];
    legacyRejectedTrades: readonly TimelineTradeDoc[];
    closedPositions: readonly TimelinePositionDoc[];
    openPositions: readonly TimelinePositionDoc[];
    openPass1WhaleCursor: () => AsyncIterable<StreamPass1WhaleTradeDoc>;
    openPass2WhaleCursor: () => AsyncIterable<TimelineWhaleTradeDoc>;
    precomputedPass1?: PrecomputedPass1Summary;
    enrichMarkerMetadata?: (item: {
        conditionId?: string;
        marketQuestion?: string;
        eventTitle?: string;
        groupItemTitle?: string;
        outcomeLabel?: string;
    }) => void;
    queries: readonly StreamingDashboardQueryItem[];
    initialCapital: number;
    riskConfig?: RiskConfig;
    nowMs?: number;
}): Promise<BuildPerformanceDashboardsStreamingResult> {
    const nowMs = params.nowMs ?? Date.now();
    const targetMap = new Map<string, TimelineTargetDoc>();
    for (const t of params.targets) {
        targetMap.set(t.address.toLowerCase(), t);
    }

    const resolveAlias = (addr?: string): string | undefined => {
        if (!addr) return undefined;
        const t = targetMap.get(addr.toLowerCase());
        return t?.alias || addr.slice(0, 8);
    };

    const resolutionByMarket = new Map<string, MarketResolutionSnapshot>();
    const currentPriceByMarket = new Map<string, number>();

    const botCloseEvents: BotCloseEvent[] = [];
    let earliestEventTs = Number.POSITIVE_INFINITY;

    for (const pos of params.closedPositions) {
        if (pos.conditionId) {
            const key = makeMarketOutcomeKey(pos.conditionId, pos.outcomeLabel);
            const snap = resolvePayoutFromPosition(pos);
            if (snap && !resolutionByMarket.has(key)) {
                resolutionByMarket.set(key, snap);
            }
        }
        const ts = toMs(pos.closedAt ?? pos.updatedAt);
        if (ts > 0) {
            botCloseEvents.push({ timestamp: ts, position: pos });
            if (ts < earliestEventTs) earliestEventTs = ts;
        }
    }
    botCloseEvents.sort((a, b) => a.timestamp - b.timestamp);

    for (const pos of params.openPositions) {
        if (!pos.conditionId) continue;
        const key = makeMarketOutcomeKey(pos.conditionId, pos.outcomeLabel);
        const price = Number(pos.currentMarketPrice || 0);
        if (price > 0 && price < 1) {
            currentPriceByMarket.set(key, price);
        }
    }

    const filledTradesByDetectedId = new Map<string, TimelineTradeDoc>();
    const sortedFilledTrades: Array<{ timestamp: number; trade: TimelineTradeDoc }> = [];
    for (const tr of params.filledTrades) {
        const ts = toMs(tr.executedAt);
        if (ts <= 0) continue;
        if (ts < earliestEventTs) earliestEventTs = ts;
        if (tr.detectedTradeId) {
            filledTradesByDetectedId.set(tr.detectedTradeId, tr);
        }
        sortedFilledTrades.push({ timestamp: ts, trade: tr });
    }
    sortedFilledTrades.sort((a, b) => a.timestamp - b.timestamp);

    const sortedLegacyRejected: Array<{ timestamp: number; trade: TimelineTradeDoc }> = [];
    for (const tr of params.legacyRejectedTrades) {
        const ts = toMs(tr.executedAt);
        if (ts <= 0) continue;
        if (ts < earliestEventTs) earliestEventTs = ts;
        sortedLegacyRejected.push({ timestamp: ts, trade: tr });
    }
    sortedLegacyRejected.sort((a, b) => a.timestamp - b.timestamp);

    // Passe 1 streaming (projection minimale) OU résumé pré-calculé par MongoDB aggregate
    let lastBuyTsByWhaleBucket: Map<string, number>;
    let replicatedDetectedIds: Set<string>;

    if (params.precomputedPass1) {
        const p1 = params.precomputedPass1;
        if (p1.earliestEventTs > 0 && p1.earliestEventTs < earliestEventTs) {
            earliestEventTs = p1.earliestEventTs;
        }
        replicatedDetectedIds = p1.replicatedDetectedIds;
        lastBuyTsByWhaleBucket = p1.lastBuyTsByWhaleBucket;
        for (const [mKey, snap] of p1.resolutionByMarket.entries()) {
            if (!resolutionByMarket.has(mKey)) {
                resolutionByMarket.set(mKey, snap);
            }
        }
        for (const [mKey, price] of p1.currentPriceByMarket.entries()) {
            if (price > 0 && price < 1) {
                currentPriceByMarket.set(mKey, price);
            }
        }
    } else {
        lastBuyTsByWhaleBucket = new Map<string, number>();
        replicatedDetectedIds = new Set<string>();
        for await (const wt of params.openPass1WhaleCursor()) {
            const ts = toMs(wt.detectedAt);
            if (ts > 0 && ts < earliestEventTs) earliestEventTs = ts;
            if (wt.botAction === "REPLICATED" && wt.detectedTradeId) {
                replicatedDetectedIds.add(wt.detectedTradeId);
            }
            if (wt.conditionId) {
                const mKey = makeMarketOutcomeKey(wt.conditionId, wt.outcomeLabel);
                if (wt.resolutionStatus && wt.resolutionStatus !== "OPEN") {
                    if (!resolutionByMarket.has(mKey)) {
                        const payout =
                            wt.payoutPricePerShare !== undefined
                                ? Number(wt.payoutPricePerShare)
                                : wt.resolutionStatus === "RESOLVED_WIN"
                                  ? 1
                                  : wt.resolutionStatus === "RESOLVED_LOSS"
                                    ? 0
                                    : 0.5;
                        resolutionByMarket.set(mKey, {
                            status: wt.resolutionStatus,
                            payoutPricePerShare: payout,
                            resolvedAt: toMs(wt.resolvedAt),
                        });
                    }
                }
                const curPrice = Number(wt.currentMarketPrice ?? wt.price ?? 0);
                if (curPrice > 0 && curPrice < 1) {
                    currentPriceByMarket.set(mKey, curPrice);
                }
                if (wt.side === "BUY" && ts > 0) {
                    const bKey = makeWhaleBucketKey(
                        wt.targetAddress,
                        wt.conditionId,
                        wt.outcomeLabel
                    );
                    const prev = lastBuyTsByWhaleBucket.get(bKey) ?? 0;
                    if (ts > prev) lastBuyTsByWhaleBucket.set(bKey, ts);
                }
            }
        }
    }

    const whaleResolutionEvents: WhaleResolveEvent[] = [];
    for (const [bKey, lastBuyTs] of lastBuyTsByWhaleBucket.entries()) {
        const parts = bKey.split("::");
        const condId = parts[1] || "";
        const outcome = parts[2] || "yes";
        const snap = resolutionByMarket.get(`${condId}::${outcome}`);
        if (snap) {
            const ts = Math.max(
                lastBuyTs + 1,
                snap.resolvedAt && snap.resolvedAt > 0 ? snap.resolvedAt : lastBuyTs + 1
            );
            whaleResolutionEvents.push({
                timestamp: ts,
                bucketKey: bKey,
                payoutPricePerShare: snap.payoutPricePerShare,
                resolutionStatus: snap.status,
            });
            if (ts < earliestEventTs) earliestEventTs = ts;
        }
    }
    lastBuyTsByWhaleBucket.clear();
    whaleResolutionEvents.sort((a, b) => a.timestamp - b.timestamp);

    const startTimestamp = Number.isFinite(earliestEventTs)
        ? earliestEventTs - 60_000
        : nowMs - 3_600_000;

    const accumulators = params.queries.map((item) => ({
        key: item.key,
        acc: new StreamingDashboardAccumulator(
            item.query,
            params.targets,
            startTimestamp,
            nowMs,
            params.initialCapital
        ),
    }));

    let runningBotPnl = 0;
    let runningBotInvested = 0;
    let runningWhalePnl = 0;
    let runningWhaleInvested = 0;
    let totalRawPoints = 0;
    let pointSeq = 0;

    const whaleBuckets = new Map<string, NumericWhaleBucket>();
    const emittedTradeIds = new Set<string>();
    const rejectionOutcomeHeap = new MinHeap<PendingRejectionOutcome>();
    const matchedBotTradeHeap = new MinHeap<PendingMatchedBotTrade>();

    const emitToAll = (ev: StreamEventPayload) => {
        totalRawPoints++;
        if (ev.targetAddress && ev.targetAddressLower === undefined) {
            ev.targetAddressLower = ev.targetAddress.toLowerCase();
        }
        for (let i = 0; i < accumulators.length; i++) {
            accumulators[i]?.acc.push(ev);
        }
    };

    const applyWhaleTradeToLedger = (
        wt: TimelineWhaleTradeDoc
    ): { pnlDelta: number; investedDelta: number } => {
        const bKey = makeWhaleBucketKey(wt.targetAddress, wt.conditionId, wt.outcomeLabel);
        let bucket = whaleBuckets.get(bKey);
        if (!bucket) {
            bucket = {
                targetAddress: wt.targetAddress,
                targetAlias: resolveAlias(wt.targetAddress) || wt.targetAddress.slice(0, 8),
                conditionId: wt.conditionId,
                outcomeLabel: wt.outcomeLabel || "Yes",
                shares: 0,
                costUsdc: 0,
            };
            whaleBuckets.set(bKey, bucket);
        }

        if (wt.side === "BUY") {
            bucket.shares += wt.sizeShares;
            bucket.costUsdc += wt.sizeUsdc;
            runningWhaleInvested += wt.sizeUsdc;
            return { pnlDelta: 0, investedDelta: round2(wt.sizeUsdc) };
        }

        if (bucket.shares > 0 && wt.sizeShares > 0) {
            const soldShares = Math.min(bucket.shares, wt.sizeShares);
            const avgEntry = bucket.costUsdc / bucket.shares;
            const costRemoved = soldShares * avgEntry;
            const proceedsRatio = wt.sizeShares > 0 ? soldShares / wt.sizeShares : 1;
            const proceeds = wt.sizeUsdc * proceedsRatio;
            const pnl = proceeds - costRemoved;
            bucket.shares = Math.max(0, bucket.shares - soldShares);
            bucket.costUsdc = Math.max(0, bucket.costUsdc - costRemoved);
            runningWhalePnl += pnl;
            return { pnlDelta: round2(pnl), investedDelta: 0 };
        }

        return { pnlDelta: 0, investedDelta: 0 };
    };

    const resolveRejectionCounterfactual = (item: {
        targetAddress: string;
        conditionId?: string;
        outcomeLabel?: string;
        side: "BUY" | "SELL";
        price: number;
        whaleSizeUsdc: number;
        rejectionReason?: string;
        rejectionCategory?: RejectionCategory;
        intendedOrderUsdc?: number;
        intendedShares?: number;
        timestamp: number;
    }): {
        rejectionCategory: RejectionCategory;
        intendedOrderUsdc: number;
        intendedShares: number;
        resolutionStatus: WhaleTradeResolutionStatus;
        potentialPnlUsdc?: number;
        isUnrealizedPotential: boolean;
    } => {
        const category =
            item.rejectionCategory ?? resolveRejectionCategoryWithExtensions(item.rejectionReason);

        let intendedOrderUsdc = Number(item.intendedOrderUsdc || 0);
        let intendedShares = Number(item.intendedShares || 0);

        if (intendedOrderUsdc <= 0 && item.side === "BUY" && params.riskConfig) {
            const target = targetMap.get(item.targetAddress.toLowerCase());
            const est = estimateIntendedOrderUsdc({
                config: params.riskConfig,
                target,
                effectiveBalanceUsdc: params.initialCapital,
                referenceCapitalUsdc: params.initialCapital,
                whaleTradeUsdc: item.whaleSizeUsdc,
                intendedPrice: item.price,
            });
            intendedOrderUsdc = est.intendedOrderUsdc;
            intendedShares = est.intendedShares;
        } else if (intendedOrderUsdc > 0 && intendedShares <= 0 && item.price > 0) {
            intendedShares = Math.floor((intendedOrderUsdc / item.price) * 100) / 100;
        }

        if (item.side !== "BUY" || intendedOrderUsdc <= 0 || !item.conditionId) {
            return {
                rejectionCategory: category,
                intendedOrderUsdc: round2(intendedOrderUsdc),
                intendedShares: round2(intendedShares),
                resolutionStatus: "OPEN",
                isUnrealizedPotential: false,
            };
        }

        const mKey = makeMarketOutcomeKey(item.conditionId, item.outcomeLabel);
        const closedSnap = resolutionByMarket.get(mKey);
        if (closedSnap) {
            const potentialPnlUsdc = round2(
                intendedShares * closedSnap.payoutPricePerShare - intendedOrderUsdc
            );
            const outcomeTs = Math.max(
                item.timestamp + 1,
                closedSnap.resolvedAt && closedSnap.resolvedAt > 0
                    ? closedSnap.resolvedAt
                    : item.timestamp + 1
            );
            rejectionOutcomeHeap.push({
                timestamp: outcomeTs,
                targetAddress: item.targetAddress,
                rejectionCategory: category,
                potentialPnlDeltaUsdc: potentialPnlUsdc,
            });
            return {
                rejectionCategory: category,
                intendedOrderUsdc: round2(intendedOrderUsdc),
                intendedShares: round2(intendedShares),
                resolutionStatus: closedSnap.status,
                potentialPnlUsdc,
                isUnrealizedPotential: false,
            };
        }

        const livePrice = currentPriceByMarket.get(mKey);
        if (livePrice && livePrice > 0 && livePrice < 1) {
            const latentPnl = round2(intendedShares * livePrice - intendedOrderUsdc);
            return {
                rejectionCategory: category,
                intendedOrderUsdc: round2(intendedOrderUsdc),
                intendedShares: round2(intendedShares),
                resolutionStatus: "OPEN",
                potentialPnlUsdc: latentPnl,
                isUnrealizedPotential: true,
            };
        }

        return {
            rejectionCategory: category,
            intendedOrderUsdc: round2(intendedOrderUsdc),
            intendedShares: round2(intendedShares),
            resolutionStatus: "OPEN",
            isUnrealizedPotential: false,
        };
    };

    const emitBotClose = (evt: BotCloseEvent, skipEmit: boolean) => {
        const pnlDelta = Number(evt.position.realizedPnlUsdc || 0);
        runningBotPnl += pnlDelta;
        if (skipEmit) return;
        const targetAddr = evt.position.targetAddress;
        emitToAll({
            timestamp: evt.timestamp,
            eventKind: "BOT_CLOSE",
            targetAddress: targetAddr,
            targetAlias: resolveAlias(targetAddr),
            botPnlDeltaUsdc: round2(pnlDelta),
            myCumulativePnlUsdc: round2(runningBotPnl),
            botCumulativeInvestedUsdc: round2(runningBotInvested),
            portfolioValueUsdc: Math.max(0, round2(params.initialCapital + runningBotPnl)),
            whaleCumulativePnlUsdc: round2(runningWhalePnl),
            whaleCumulativeInvestedUsdc: round2(runningWhaleInvested),
        });
    };

    const emitWhaleResolve = (evt: WhaleResolveEvent) => {
        const bucket = whaleBuckets.get(evt.bucketKey);
        if (!bucket || bucket.shares <= 0) return;
        const settledPayout = bucket.shares * evt.payoutPricePerShare;
        const pnl = settledPayout - bucket.costUsdc;
        bucket.shares = 0;
        bucket.costUsdc = 0;
        runningWhalePnl += pnl;
        emitToAll({
            timestamp: evt.timestamp,
            eventKind: "WHALE_ONLY",
            targetAddress: bucket.targetAddress,
            targetAlias: bucket.targetAlias,
            whalePnlDeltaUsdc: round2(pnl),
            myCumulativePnlUsdc: round2(runningBotPnl),
            botCumulativeInvestedUsdc: round2(runningBotInvested),
            portfolioValueUsdc: Math.max(0, round2(params.initialCapital + runningBotPnl)),
            whaleCumulativePnlUsdc: round2(runningWhalePnl),
            whaleCumulativeInvestedUsdc: round2(runningWhaleInvested),
        });
    };

    const emitRejectionOutcome = (evt: PendingRejectionOutcome) => {
        emitToAll({
            timestamp: evt.timestamp,
            eventKind: "REJECTION_OUTCOME",
            targetAddress: evt.targetAddress,
            targetAlias: resolveAlias(evt.targetAddress),
            rejectionCategory: evt.rejectionCategory,
            potentialPnlDeltaUsdc: evt.potentialPnlDeltaUsdc,
            myCumulativePnlUsdc: round2(runningBotPnl),
            botCumulativeInvestedUsdc: round2(runningBotInvested),
            portfolioValueUsdc: Math.max(0, round2(params.initialCapital + runningBotPnl)),
            whaleCumulativePnlUsdc: round2(runningWhalePnl),
            whaleCumulativeInvestedUsdc: round2(runningWhaleInvested),
        });
    };

    const emitBotTrade = (ts: number, tr: TimelineTradeDoc, wt?: TimelineWhaleTradeDoc) => {
        const whaleShares = wt?.sizeShares ?? tr.whaleShares;

        let whaleDelta = { pnlDelta: 0, investedDelta: 0 };
        if (wt) {
            whaleDelta = applyWhaleTradeToLedger(wt);
        }

        const botInvestedDelta = tr.side === "BUY" ? Number(tr.costUsdc || 0) : 0;
        runningBotInvested += botInvestedDelta;
        const seq = pointSeq++;
        const key =
            (tr.detectedTradeId ?? wt?.detectedTradeId)
                ? `wt_${tr.detectedTradeId ?? wt?.detectedTradeId}_REPLICATED`
                : `tr_${tr.tradeId}_REPLICATED`;
        const alias = resolveAlias(tr.targetAddress);
        const roundedBotPnl = round2(runningBotPnl);
        const roundedBotInvested = round2(runningBotInvested);
        const roundedWhalePnl = round2(runningWhalePnl);
        const roundedWhaleInvested = round2(runningWhaleInvested);
        const condId = tr.conditionId ?? wt?.conditionId;
        const marketQuestion = tr.marketQuestion ?? wt?.marketQuestion;
        const outcomeLabel = tr.outcomeLabel ?? wt?.outcomeLabel;
        const groupItemTitle = tr.groupItemTitle ?? wt?.groupItemTitle;
        const eventTitle = tr.eventTitle ?? wt?.eventTitle;

        emitToAll({
            timestamp: ts,
            eventKind: "REPLICATED",
            targetAddress: tr.targetAddress,
            targetAlias: alias,
            side: tr.side,
            costUsdc: tr.costUsdc,
            botInvestedDeltaUsdc: round2(botInvestedDelta),
            whaleSizeUsdc: wt?.sizeUsdc ?? tr.whaleSizeUsdc,
            whalePnlDeltaUsdc: whaleDelta.pnlDelta,
            whaleInvestedDeltaUsdc: whaleDelta.investedDelta,
            myCumulativePnlUsdc: roundedBotPnl,
            botCumulativeInvestedUsdc: roundedBotInvested,
            portfolioValueUsdc: Math.max(0, round2(params.initialCapital + runningBotPnl)),
            whaleCumulativePnlUsdc: roundedWhalePnl,
            whaleCumulativeInvestedUsdc: roundedWhaleInvested,
            buildMarker: (series) => {
                const metaHolder = {
                    conditionId: condId,
                    marketQuestion,
                    eventTitle,
                    groupItemTitle,
                    outcomeLabel,
                };
                params.enrichMarkerMetadata?.(metaHolder);
                return {
                    key: key || `pt_${ts}_ev_${seq}`,
                    timestamp: ts,
                    kind: "REPLICATED",
                    side: tr.side,
                    price: tr.executedPrice,
                    costUsdc: tr.costUsdc,
                    shares: tr.shares,
                    targetAddress: tr.targetAddress,
                    targetAlias: alias,
                    marketQuestion: metaHolder.marketQuestion,
                    outcomeLabel: metaHolder.outcomeLabel,
                    ...(metaHolder.groupItemTitle
                        ? { groupItemTitle: metaHolder.groupItemTitle }
                        : {}),
                    ...(metaHolder.eventTitle ? { eventTitle: metaHolder.eventTitle } : {}),
                    botAction: "REPLICATED",
                    whaleShares,
                    whaleSizeUsdc: wt?.sizeUsdc ?? tr.whaleSizeUsdc,
                    whaleTradePnlUsdc: whaleDelta.pnlDelta !== 0 ? whaleDelta.pnlDelta : undefined,
                    botPnlUsdc: series.botPnlUsdc,
                    counterfactualPnlUsdc: series.counterfactualPnlUsdc,
                    whalePnlUsdc: series.whalePnlUsdc,
                    botRoiPercent: series.botRoiPercent,
                    counterfactualRoiPercent: series.counterfactualRoiPercent,
                    whaleRoiPercent: series.whaleRoiPercent,
                };
            },
        });
    };

    const emitWhaleSignal = (ts: number, wt: TimelineWhaleTradeDoc) => {
        const whaleDelta = applyWhaleTradeToLedger(wt);
        const isRejected = wt.botAction === "REJECTED" || wt.botAction === "PAUSED";
        const meta = isRejected
            ? resolveRejectionCounterfactual({
                  targetAddress: wt.targetAddress,
                  conditionId: wt.conditionId,
                  outcomeLabel: wt.outcomeLabel,
                  side: wt.side,
                  price: wt.intendedPrice ?? wt.price,
                  whaleSizeUsdc: wt.sizeUsdc,
                  rejectionReason: wt.rejectionReason,
                  rejectionCategory: wt.rejectionCategory,
                  intendedOrderUsdc: wt.intendedOrderUsdc,
                  intendedShares: wt.intendedShares,
                  timestamp: ts,
              })
            : undefined;

        const kind = isRejected ? "REJECTED" : "WHALE_ONLY";
        const key = `wt_${wt.detectedTradeId}_${kind}`;
        const alias = resolveAlias(wt.targetAddress);
        const roundedBotPnl = round2(runningBotPnl);
        const roundedBotInvested = round2(runningBotInvested);
        const roundedWhalePnl = round2(runningWhalePnl);
        const roundedWhaleInvested = round2(runningWhaleInvested);
        const rejCategory = meta?.rejectionCategory ?? wt.rejectionCategory;
        const intendedOrderUsdc = meta?.intendedOrderUsdc ?? wt.intendedOrderUsdc;
        const intendedShares = meta?.intendedShares ?? wt.intendedShares;
        const resolutionStatus = meta?.resolutionStatus ?? wt.resolutionStatus ?? "OPEN";
        const potentialPnlUsdc = meta?.potentialPnlUsdc;
        const isUnrealizedPotential = meta?.isUnrealizedPotential ?? false;

        // Capture minimal scalar/string snapshot ONLY when buildMarker is actually invoked
        const condId = wt.conditionId;
        const rawMarketQuestion = wt.marketQuestion;
        const rawOutcomeLabel = wt.outcomeLabel;
        const rawGroupItemTitle = wt.groupItemTitle;
        const rawEventTitle = wt.eventTitle;
        const rawSide = wt.side;
        const rawPrice = wt.intendedPrice ?? wt.price;
        const rawShares = wt.sizeShares;
        const rawSizeUsdc = wt.sizeUsdc;
        const rawTargetAddress = wt.targetAddress;
        const rawBotAction = wt.botAction;
        const rawRejectionReason = wt.rejectionReason;

        emitToAll({
            timestamp: ts,
            eventKind: kind,
            targetAddress: rawTargetAddress,
            targetAlias: alias,
            side: rawSide,
            costUsdc: 0,
            whaleSizeUsdc: rawSizeUsdc,
            whalePnlDeltaUsdc: whaleDelta.pnlDelta,
            whaleInvestedDeltaUsdc: whaleDelta.investedDelta,
            rejectionCategory: rejCategory,
            intendedOrderUsdc,
            resolutionStatus,
            potentialPnlUsdc,
            isUnrealizedPotential,
            myCumulativePnlUsdc: roundedBotPnl,
            botCumulativeInvestedUsdc: roundedBotInvested,
            portfolioValueUsdc: Math.max(0, round2(params.initialCapital + runningBotPnl)),
            whaleCumulativePnlUsdc: roundedWhalePnl,
            whaleCumulativeInvestedUsdc: roundedWhaleInvested,
            buildMarker: (series) => {
                const metaHolder = {
                    conditionId: condId,
                    marketQuestion: rawMarketQuestion,
                    eventTitle: rawEventTitle,
                    groupItemTitle: rawGroupItemTitle,
                    outcomeLabel: rawOutcomeLabel,
                };
                params.enrichMarkerMetadata?.(metaHolder);
                return {
                    key,
                    timestamp: ts,
                    kind,
                    side: rawSide,
                    price: rawPrice,
                    costUsdc: 0,
                    shares: rawShares,
                    targetAddress: rawTargetAddress,
                    targetAlias: alias,
                    marketQuestion: metaHolder.marketQuestion,
                    outcomeLabel: metaHolder.outcomeLabel,
                    ...(metaHolder.groupItemTitle
                        ? { groupItemTitle: metaHolder.groupItemTitle }
                        : {}),
                    ...(metaHolder.eventTitle ? { eventTitle: metaHolder.eventTitle } : {}),
                    botAction: rawBotAction,
                    rejectionReason: rawRejectionReason,
                    rejectionCategory: rejCategory,
                    whaleShares: rawShares,
                    whaleSizeUsdc: rawSizeUsdc,
                    intendedOrderUsdc,
                    intendedShares,
                    resolutionStatus,
                    potentialPnlUsdc,
                    isUnrealizedPotential,
                    whaleTradePnlUsdc: whaleDelta.pnlDelta !== 0 ? whaleDelta.pnlDelta : undefined,
                    botPnlUsdc: series.botPnlUsdc,
                    counterfactualPnlUsdc: series.counterfactualPnlUsdc,
                    whalePnlUsdc: series.whalePnlUsdc,
                    botRoiPercent: series.botRoiPercent,
                    counterfactualRoiPercent: series.counterfactualRoiPercent,
                    whaleRoiPercent: series.whaleRoiPercent,
                };
            },
        });
    };

    const emitLegacyRejected = (ts: number, tr: TimelineTradeDoc) => {
        const meta = resolveRejectionCounterfactual({
            targetAddress: tr.targetAddress,
            conditionId: tr.conditionId,
            outcomeLabel: tr.outcomeLabel,
            side: tr.side,
            price: tr.executedPrice || tr.targetPrice || 0.5,
            whaleSizeUsdc: Number(tr.whaleSizeUsdc || 0),
            rejectionReason: tr.rejectionReason,
            rejectionCategory: tr.rejectionCategory,
            intendedOrderUsdc: tr.intendedOrderUsdc,
            intendedShares: tr.intendedShares,
            timestamp: ts,
        });
        const alias = resolveAlias(tr.targetAddress);
        const key = tr.detectedTradeId
            ? `wt_${tr.detectedTradeId}_REJECTED`
            : `tr_${tr.tradeId}_REJECTED`;
        const roundedBotPnl = round2(runningBotPnl);
        const roundedBotInvested = round2(runningBotInvested);
        const roundedWhalePnl = round2(runningWhalePnl);
        const roundedWhaleInvested = round2(runningWhaleInvested);

        emitToAll({
            timestamp: ts,
            eventKind: "REJECTED",
            targetAddress: tr.targetAddress,
            targetAlias: alias,
            side: tr.side,
            costUsdc: 0,
            whaleSizeUsdc: tr.whaleSizeUsdc,
            rejectionCategory: meta.rejectionCategory,
            intendedOrderUsdc: meta.intendedOrderUsdc,
            resolutionStatus: meta.resolutionStatus,
            potentialPnlUsdc: meta.potentialPnlUsdc,
            isUnrealizedPotential: meta.isUnrealizedPotential,
            myCumulativePnlUsdc: roundedBotPnl,
            botCumulativeInvestedUsdc: roundedBotInvested,
            portfolioValueUsdc: Math.max(0, round2(params.initialCapital + runningBotPnl)),
            whaleCumulativePnlUsdc: roundedWhalePnl,
            whaleCumulativeInvestedUsdc: roundedWhaleInvested,
            buildMarker: (series) => {
                const metaHolder = {
                    conditionId: tr.conditionId,
                    marketQuestion: tr.marketQuestion,
                    eventTitle: tr.eventTitle,
                    groupItemTitle: tr.groupItemTitle,
                    outcomeLabel: tr.outcomeLabel,
                };
                params.enrichMarkerMetadata?.(metaHolder);
                return {
                    key,
                    timestamp: ts,
                    kind: "REJECTED",
                    side: tr.side,
                    price: tr.executedPrice || tr.targetPrice,
                    costUsdc: 0,
                    shares: tr.shares,
                    targetAddress: tr.targetAddress,
                    targetAlias: alias,
                    marketQuestion: metaHolder.marketQuestion,
                    outcomeLabel: metaHolder.outcomeLabel,
                    ...(metaHolder.groupItemTitle
                        ? { groupItemTitle: metaHolder.groupItemTitle }
                        : {}),
                    ...(metaHolder.eventTitle ? { eventTitle: metaHolder.eventTitle } : {}),
                    botAction: "REJECTED",
                    rejectionReason: tr.rejectionReason,
                    rejectionCategory: meta.rejectionCategory,
                    whaleShares: tr.whaleShares,
                    whaleSizeUsdc: tr.whaleSizeUsdc,
                    intendedOrderUsdc: meta.intendedOrderUsdc,
                    intendedShares: meta.intendedShares,
                    resolutionStatus: meta.resolutionStatus,
                    potentialPnlUsdc: meta.potentialPnlUsdc,
                    isUnrealizedPotential: meta.isUnrealizedPotential,
                    botPnlUsdc: series.botPnlUsdc,
                    counterfactualPnlUsdc: series.counterfactualPnlUsdc,
                    whalePnlUsdc: series.whalePnlUsdc,
                    botRoiPercent: series.botRoiPercent,
                    counterfactualRoiPercent: series.counterfactualRoiPercent,
                    whaleRoiPercent: series.whaleRoiPercent,
                };
            },
        });
    };

    // Baseline point
    emitToAll({
        timestamp: startTimestamp,
        eventKind: "BASELINE",
        myCumulativePnlUsdc: 0,
        botCumulativeInvestedUsdc: 0,
        portfolioValueUsdc: round2(params.initialCapital),
        whaleCumulativePnlUsdc: 0,
        whaleCumulativeInvestedUsdc: 0,
    });

    // Advance indices for k-way merge
    let closeIdx = 0;
    let resolveIdx = 0;
    let filledIdx = 0;
    let legacyIdx = 0;
    let lastEmittedTs = startTimestamp;

    const advanceUnmatchedFilled = (drainAll: boolean) => {
        while (filledIdx < sortedFilledTrades.length) {
            const candidate = sortedFilledTrades[filledIdx];
            if (!candidate) break;
            if (emittedTradeIds.has(candidate.trade.tradeId)) {
                filledIdx++;
                continue;
            }
            if (
                !drainAll &&
                candidate.trade.detectedTradeId &&
                replicatedDetectedIds.has(candidate.trade.detectedTradeId)
            ) {
                // Will be emitted chronologically when its REPLICATED whale_trade arrives in Pass 2
                break;
            }
            break;
        }
    };

    // Passe 2 streaming : fusion chronologique avec un seul whale_trade en mémoire à la fois
    const flushBefore = (cutoffTs: number, cutoffRank: number) => {
        const drainAll = cutoffTs === Number.POSITIVE_INFINITY;
        while (true) {
            let bestKind = -1;
            let bestTs = cutoffTs;
            let bestRank = cutoffRank;

            const closeEvt = botCloseEvents[closeIdx];
            if (
                closeEvt &&
                (closeEvt.timestamp < bestTs || (closeEvt.timestamp === bestTs && 0 < bestRank))
            ) {
                bestKind = 0;
                bestTs = closeEvt.timestamp;
                bestRank = 0;
            }

            const resEvt = whaleResolutionEvents[resolveIdx];
            if (
                resEvt &&
                (resEvt.timestamp < bestTs || (resEvt.timestamp === bestTs && 0 < bestRank))
            ) {
                bestKind = 1;
                bestTs = resEvt.timestamp;
                bestRank = 0;
            }

            const outEvt = rejectionOutcomeHeap.peek();
            if (
                outEvt &&
                (outEvt.timestamp < bestTs || (outEvt.timestamp === bestTs && 1 < bestRank))
            ) {
                bestKind = 2;
                bestTs = outEvt.timestamp;
                bestRank = 1;
            }

            const matchedEvt = matchedBotTradeHeap.peek();
            if (
                matchedEvt &&
                (matchedEvt.timestamp < bestTs || (matchedEvt.timestamp === bestTs && 2 < bestRank))
            ) {
                bestKind = 3;
                bestTs = matchedEvt.timestamp;
                bestRank = 2;
            }

            advanceUnmatchedFilled(drainAll);
            const filledEvt = sortedFilledTrades[filledIdx];
            const filledLinkedToPass2 = Boolean(
                filledEvt?.trade.detectedTradeId &&
                    replicatedDetectedIds.has(filledEvt.trade.detectedTradeId)
            );
            if (
                filledEvt &&
                !emittedTradeIds.has(filledEvt.trade.tradeId) &&
                (!filledLinkedToPass2 || drainAll) &&
                (filledEvt.timestamp < bestTs || (filledEvt.timestamp === bestTs && 2 < bestRank))
            ) {
                bestKind = 4;
                bestTs = filledEvt.timestamp;
                bestRank = 2;
            }

            const legEvt = sortedLegacyRejected[legacyIdx];
            if (
                legEvt &&
                (legEvt.timestamp < bestTs || (legEvt.timestamp === bestTs && 4 < bestRank))
            ) {
                bestKind = 5;
                bestTs = legEvt.timestamp;
                bestRank = 4;
            }

            if (bestKind === -1) break;

            if (bestKind === 0 && closeEvt) {
                closeIdx++;
                const nextMatched = matchedBotTradeHeap.peek();
                const nextCloseTradesSameTs =
                    nextMatched !== undefined && nextMatched.timestamp === closeEvt.timestamp;
                emitBotClose(closeEvt, nextCloseTradesSameTs);
                if (closeEvt.timestamp > lastEmittedTs) lastEmittedTs = closeEvt.timestamp;
            } else if (bestKind === 1 && resEvt) {
                resolveIdx++;
                emitWhaleResolve(resEvt);
                if (resEvt.timestamp > lastEmittedTs) lastEmittedTs = resEvt.timestamp;
            } else if (bestKind === 2) {
                const popped = rejectionOutcomeHeap.pop();
                if (popped) {
                    emitRejectionOutcome(popped);
                    if (popped.timestamp > lastEmittedTs) lastEmittedTs = popped.timestamp;
                }
            } else if (bestKind === 3) {
                const popped = matchedBotTradeHeap.pop();
                if (popped && !emittedTradeIds.has(popped.trade.tradeId)) {
                    emittedTradeIds.add(popped.trade.tradeId);
                    emitBotTrade(popped.timestamp, popped.trade, popped.whaleTrade);
                    if (popped.timestamp > lastEmittedTs) lastEmittedTs = popped.timestamp;
                }
            } else if (bestKind === 4 && filledEvt) {
                filledIdx++;
                if (!emittedTradeIds.has(filledEvt.trade.tradeId)) {
                    emittedTradeIds.add(filledEvt.trade.tradeId);
                    emitBotTrade(filledEvt.timestamp, filledEvt.trade);
                    if (filledEvt.timestamp > lastEmittedTs) lastEmittedTs = filledEvt.timestamp;
                }
            } else if (bestKind === 5 && legEvt) {
                legacyIdx++;
                emitLegacyRejected(legEvt.timestamp, legEvt.trade);
                if (legEvt.timestamp > lastEmittedTs) lastEmittedTs = legEvt.timestamp;
            }
        }
    };

    for await (const wt of params.openPass2WhaleCursor()) {
        const wtTs = toMs(wt.detectedAt);
        if (wtTs <= 0) continue;

        if (wt.botAction === "REPLICATED" && wt.detectedTradeId) {
            const linkedFilled = filledTradesByDetectedId.get(wt.detectedTradeId);
            if (linkedFilled) {
                const tradeTs = toMs(linkedFilled.executedAt);
                if (tradeTs > wtTs) {
                    flushBefore(wtTs, 3);
                    matchedBotTradeHeap.push({
                        timestamp: tradeTs,
                        trade: linkedFilled,
                        whaleTrade: wt,
                    });
                } else {
                    flushBefore(tradeTs, 2);
                    if (!emittedTradeIds.has(linkedFilled.tradeId)) {
                        emittedTradeIds.add(linkedFilled.tradeId);
                        emitBotTrade(tradeTs, linkedFilled, wt);
                        if (tradeTs > lastEmittedTs) lastEmittedTs = tradeTs;
                    }
                }
                continue;
            }
        }

        flushBefore(wtTs, 3);
        emitWhaleSignal(wtTs, wt);
        if (wtTs > lastEmittedTs) lastEmittedTs = wtTs;
    }

    // Drain all remaining queued events
    flushBefore(Number.POSITIVE_INFINITY, 99);

    // Valorisation live (positions ouvertes bot + baleines)
    const openInvested = params.openPositions.reduce(
        (acc, p) => acc + Number(p.totalInvestedUsdc || 0),
        0
    );
    const openCurrentValue = params.openPositions.reduce(
        (acc, p) => acc + Number(p.currentMarketValueUsdc || 0),
        0
    );
    const availableCash = Math.max(0, params.initialCapital - openInvested + runningBotPnl);
    const livePortfolioValue = round2(availableCash + openCurrentValue);

    let whaleUnrealizedPnl = 0;
    for (const bucket of whaleBuckets.values()) {
        if (bucket.shares <= 0) continue;
        const mKey = makeMarketOutcomeKey(bucket.conditionId, bucket.outcomeLabel);
        const livePrice = currentPriceByMarket.get(mKey);
        if (livePrice && livePrice > 0 && livePrice < 1) {
            whaleUnrealizedPnl += bucket.shares * livePrice - bucket.costUsdc;
        }
    }

    const totalWhalePnlWithOpen = round2(runningWhalePnl + whaleUnrealizedPnl);
    const finalBotPortfolio = Math.max(0, round2(params.initialCapital + runningBotPnl));
    const portfolioChanged = Math.abs(livePortfolioValue - finalBotPortfolio) > 0.005;
    const whalePnlChanged = Math.abs(totalWhalePnlWithOpen - round2(runningWhalePnl)) > 0.005;

    if (
        (totalRawPoints > 1 || params.openPositions.length > 0) &&
        (portfolioChanged || whalePnlChanged)
    ) {
        emitToAll({
            timestamp: Math.max(nowMs, lastEmittedTs + 1),
            eventKind: "LIVE_VALUATION",
            whalePnlDeltaUsdc: round2(whaleUnrealizedPnl),
            myCumulativePnlUsdc: round2(runningBotPnl),
            botCumulativeInvestedUsdc: round2(runningBotInvested),
            portfolioValueUsdc: livePortfolioValue,
            whaleCumulativePnlUsdc: totalWhalePnlWithOpen,
            whaleCumulativeInvestedUsdc: round2(runningWhaleInvested),
        });
    }

    const snapshots = new Map<string, PerformanceDashboardResponse>();
    for (const { key, acc } of accumulators) {
        snapshots.set(key, acc.finalize());
    }

    return { snapshots, totalRawPoints };
}
