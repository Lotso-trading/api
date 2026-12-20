import {
    classifyRejectionCategory,
    estimateIntendedOrderUsdc,
    type RejectionCategory,
    type RiskConfig,
    type TargetTrader,
    type WhaleTradeBotAction,
    type WhaleTradeResolutionStatus,
} from "@lotso-trading/shared";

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

export type PerformanceEventKind =
    | "BASELINE"
    | "REPLICATED"
    | "BOT_CLOSE"
    | "REJECTED"
    | "WHALE_ONLY"
    | "REJECTION_OUTCOME"
    | "LIVE_VALUATION";

export interface PerformancePoint {
    timestamp: number;
    eventKind?: PerformanceEventKind;
    tradeId?: string;
    detectedTradeId?: string;
    side?: "BUY" | "SELL";
    shares?: number;
    price?: number;
    costUsdc?: number;
    targetAddress?: string;
    targetAlias?: string;
    marketQuestion?: string;
    outcomeLabel?: string;
    groupItemTitle?: string;
    eventTitle?: string;
    tradeStatus?: string;
    botAction?: WhaleTradeBotAction;
    rejectionReason?: string;
    rejectionCategory?: RejectionCategory;
    whaleShares?: number;
    whaleSizeUsdc?: number;
    intendedOrderUsdc?: number;
    intendedShares?: number;
    resolutionStatus?: WhaleTradeResolutionStatus;
    potentialPnlUsdc?: number;
    potentialPnlDeltaUsdc?: number;
    isUnrealizedPotential?: boolean;
    whaleTradePnlUsdc?: number;
    whalePnlDeltaUsdc?: number;
    whaleInvestedDeltaUsdc?: number;
    botPnlDeltaUsdc?: number;
    botInvestedDeltaUsdc?: number;
    whaleCumulativePnlUsdc: number;
    whaleCumulativeInvestedUsdc: number;
    myCumulativePnlUsdc: number;
    botCumulativeInvestedUsdc: number;
    portfolioValueUsdc: number;
    whaleCumulativeUsdc: number;
}

export interface TimelineTargetDoc {
    address: string;
    alias: string;
    weightMultiplier?: number;
    maxUsdcPerTrade?: number;
    sizingModeOverride?: TargetTrader["sizingModeOverride"];
    fixedAmountUsdc?: number;
    maxExposureUsdc?: number;
    minWhaleTradeUsdc?: number;
    copySellOrders?: boolean;
    minPrice?: number;
    maxPrice?: number;
}

export interface TimelineTradeDoc {
    tradeId: string;
    detectedTradeId?: string;
    targetAddress: string;
    conditionId?: string;
    outcomeLabel?: string;
    groupItemTitle?: string;
    eventTitle?: string;
    marketQuestion?: string;
    side: "BUY" | "SELL";
    targetPrice?: number;
    executedPrice: number;
    shares: number;
    costUsdc: number;
    status: string;
    rejectionReason?: string;
    rejectionCategory?: RejectionCategory;
    whaleShares?: number;
    whaleSizeUsdc?: number;
    intendedOrderUsdc?: number;
    intendedShares?: number;
    executedAt: number;
}

export interface TimelinePositionDoc {
    conditionId?: string;
    outcomeLabel?: string;
    groupItemTitle?: string;
    eventTitle?: string;
    marketQuestion?: string;
    targetAddress?: string;
    status?: string;
    closeReason?: string;
    totalShares?: number;
    avgEntryPrice?: number;
    totalInvestedUsdc?: number;
    currentMarketPrice?: number;
    currentMarketValueUsdc?: number;
    settledPayoutUsdc?: number;
    realizedPnlUsdc?: number;
    closedAt?: number;
    updatedAt?: number;
}

export interface TimelineWhaleTradeDoc {
    detectedTradeId: string;
    targetAddress: string;
    conditionId: string;
    marketQuestion?: string;
    outcomeLabel?: string;
    groupItemTitle?: string;
    eventTitle?: string;
    side: "BUY" | "SELL";
    price: number;
    sizeShares: number;
    sizeUsdc: number;
    detectedAt: number;
    botAction: WhaleTradeBotAction;
    botTradeId?: string;
    botCostUsdc?: number;
    botShares?: number;
    botExecutedPrice?: number;
    rejectionReason?: string;
    rejectionCategory?: RejectionCategory;
    intendedOrderUsdc?: number;
    intendedShares?: number;
    intendedPrice?: number;
    resolutionStatus?: WhaleTradeResolutionStatus;
    resolvedOutcome?: string;
    payoutPricePerShare?: number;
    currentMarketPrice?: number;
    resolvedAt?: number;
}

interface MarketResolutionSnapshot {
    status: WhaleTradeResolutionStatus;
    payoutPricePerShare: number;
    resolvedAt?: number;
}

interface WhalePositionBucket {
    targetAddress: string;
    targetAlias: string;
    conditionId: string;
    outcomeLabel: string;
    shares: number;
    costUsdc: number;
}

function toMs(ts: number | undefined): number {
    const val = Number(ts || 0);
    if (val <= 0) return 0;
    return val < 100_000_000_000 ? val * 1000 : val;
}

function round2(n: number): number {
    return Math.round(n * 100) / 100;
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

function resolvePayoutFromPosition(pos: TimelinePositionDoc): MarketResolutionSnapshot | null {
    if (pos.status !== "CLOSED") return null;
    if (pos.closeReason === "RESOLVED_WIN") {
        return {
            status: "RESOLVED_WIN",
            payoutPricePerShare: 1.0,
            resolvedAt: toMs(pos.closedAt ?? pos.updatedAt),
        };
    }
    if (pos.closeReason === "RESOLVED_LOSS") {
        return {
            status: "RESOLVED_LOSS",
            payoutPricePerShare: 0.0,
            resolvedAt: toMs(pos.closedAt ?? pos.updatedAt),
        };
    }
    if (pos.closeReason === "RESOLVED_CANCELLED") {
        const shares = Number(pos.totalShares || 0);
        const payout = Number(pos.settledPayoutUsdc || 0);
        const pricePerShare = shares > 0 ? Math.min(1, Math.max(0, payout / shares)) : 0.5;
        return {
            status: "RESOLVED_CANCELLED",
            payoutPricePerShare: pricePerShare,
            resolvedAt: toMs(pos.closedAt ?? pos.updatedAt),
        };
    }
    return null;
}

export function buildPerformanceTimeline(params: {
    targets: readonly TimelineTargetDoc[];
    trades: readonly TimelineTradeDoc[];
    closedPositions: readonly TimelinePositionDoc[];
    openPositions: readonly TimelinePositionDoc[];
    whaleTrades: readonly TimelineWhaleTradeDoc[];
    initialCapital: number;
    riskConfig?: RiskConfig;
    nowMs?: number;
}): PerformancePoint[] {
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

    const filledTradesByDetectedId = new Map<string, TimelineTradeDoc>();
    for (const tr of params.trades) {
        if (tr.status === "FILLED" && tr.detectedTradeId) {
            filledTradesByDetectedId.set(tr.detectedTradeId, tr);
        }
    }

    const whaleTradeByDetectedId = new Map<string, TimelineWhaleTradeDoc>();
    for (const wt of params.whaleTrades) {
        whaleTradeByDetectedId.set(wt.detectedTradeId, wt);
    }

    // Index des résolutions et cours actuels connus (Positions + WhaleTrades)
    const resolutionByMarket = new Map<string, MarketResolutionSnapshot>();
    const currentPriceByMarket = new Map<string, number>();

    for (const pos of params.closedPositions) {
        if (!pos.conditionId) continue;
        const key = makeMarketOutcomeKey(pos.conditionId, pos.outcomeLabel);
        const snap = resolvePayoutFromPosition(pos);
        if (snap && !resolutionByMarket.has(key)) {
            resolutionByMarket.set(key, snap);
        }
    }

    for (const pos of params.openPositions) {
        if (!pos.conditionId) continue;
        const key = makeMarketOutcomeKey(pos.conditionId, pos.outcomeLabel);
        const price = Number(pos.currentMarketPrice || 0);
        if (price > 0 && price < 1) {
            currentPriceByMarket.set(key, price);
        }
    }

    for (const wt of params.whaleTrades) {
        if (!wt.conditionId) continue;
        const key = makeMarketOutcomeKey(wt.conditionId, wt.outcomeLabel);
        if (wt.resolutionStatus && wt.resolutionStatus !== "OPEN") {
            const payout =
                wt.payoutPricePerShare !== undefined
                    ? Number(wt.payoutPricePerShare)
                    : wt.resolutionStatus === "RESOLVED_WIN"
                      ? 1
                      : wt.resolutionStatus === "RESOLVED_LOSS"
                        ? 0
                        : 0.5;
            if (!resolutionByMarket.has(key)) {
                resolutionByMarket.set(key, {
                    status: wt.resolutionStatus,
                    payoutPricePerShare: payout,
                    resolvedAt: toMs(wt.resolvedAt),
                });
            }
        }
        const curPrice = Number(wt.currentMarketPrice ?? wt.price ?? 0);
        if (curPrice > 0 && curPrice < 1) {
            currentPriceByMarket.set(key, curPrice);
        }
    }

    type InternalEvent =
        | { kind: "BOT_CLOSE"; timestamp: number; position: TimelinePositionDoc }
        | {
              kind: "BOT_TRADE";
              timestamp: number;
              trade: TimelineTradeDoc;
              whaleTrade?: TimelineWhaleTradeDoc;
          }
        | { kind: "WHALE_SIGNAL"; timestamp: number; whaleTrade: TimelineWhaleTradeDoc }
        | { kind: "LEGACY_REJECTED"; timestamp: number; trade: TimelineTradeDoc }
        | {
              kind: "REJECTION_OUTCOME";
              timestamp: number;
              targetAddress: string;
              marketQuestion?: string;
              outcomeLabel?: string;
              groupItemTitle?: string;
              eventTitle?: string;
              detectedTradeId?: string;
              tradeId?: string;
              rejectionCategory: RejectionCategory;
              resolutionStatus: WhaleTradeResolutionStatus;
              potentialPnlDeltaUsdc: number;
          };

    const events: InternalEvent[] = [];

    for (const pos of params.closedPositions) {
        const ts = toMs(pos.closedAt ?? pos.updatedAt);
        if (ts > 0) {
            events.push({ kind: "BOT_CLOSE", timestamp: ts, position: pos });
        }
    }

    const resolveRejectionCounterfactual = (item: {
        detectedTradeId?: string;
        tradeId?: string;
        targetAddress: string;
        conditionId?: string;
        outcomeLabel?: string;
        groupItemTitle?: string;
        eventTitle?: string;
        marketQuestion?: string;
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
            events.push({
                kind: "REJECTION_OUTCOME",
                timestamp: outcomeTs,
                targetAddress: item.targetAddress,
                marketQuestion: item.marketQuestion,
                outcomeLabel: item.outcomeLabel,
                ...(item.groupItemTitle ? { groupItemTitle: item.groupItemTitle } : {}),
                ...(item.eventTitle ? { eventTitle: item.eventTitle } : {}),
                detectedTradeId: item.detectedTradeId,
                tradeId: item.tradeId,
                rejectionCategory: category,
                resolutionStatus: closedSnap.status,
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

    const rejectionMetaById = new Map<string, ReturnType<typeof resolveRejectionCounterfactual>>();

    // Ajout des trades FILLED (éventuellement enrichis par leur WhaleTrade associé)
    for (const trade of params.trades) {
        const ts = toMs(trade.executedAt);
        if (ts <= 0) continue;

        if (!trade.status || trade.status === "FILLED") {
            const linkedWhale = trade.detectedTradeId
                ? whaleTradeByDetectedId.get(trade.detectedTradeId)
                : undefined;
            events.push({
                kind: "BOT_TRADE",
                timestamp: ts,
                trade,
                whaleTrade: linkedWhale,
            });
        } else if (trade.status === "REJECTED") {
            // Si déjà couvert par whale_trades, l'événement viendra de whaleTrades ci-dessous
            if (trade.detectedTradeId && whaleTradeByDetectedId.has(trade.detectedTradeId)) {
                continue;
            }
            const meta = resolveRejectionCounterfactual({
                detectedTradeId: trade.detectedTradeId,
                tradeId: trade.tradeId,
                targetAddress: trade.targetAddress,
                conditionId: trade.conditionId,
                outcomeLabel: trade.outcomeLabel,
                groupItemTitle: trade.groupItemTitle,
                eventTitle: trade.eventTitle,
                marketQuestion: trade.marketQuestion,
                side: trade.side,
                price: trade.executedPrice || trade.targetPrice || 0.5,
                whaleSizeUsdc: Number(trade.whaleSizeUsdc || 0),
                rejectionReason: trade.rejectionReason,
                rejectionCategory: trade.rejectionCategory,
                intendedOrderUsdc: trade.intendedOrderUsdc,
                intendedShares: trade.intendedShares,
                timestamp: ts,
            });
            rejectionMetaById.set(trade.tradeId, meta);
            events.push({ kind: "LEGACY_REJECTED", timestamp: ts, trade });
        }
    }

    // Ajout des trades baleines qui n'ont PAS été fusionnés dans un BOT_TRADE FILLED
    for (const wt of params.whaleTrades) {
        const ts = toMs(wt.detectedAt);
        if (ts <= 0) continue;

        if (wt.botAction === "REPLICATED" && filledTradesByDetectedId.has(wt.detectedTradeId)) {
            continue;
        }

        if (wt.botAction === "REJECTED" || wt.botAction === "PAUSED") {
            const meta = resolveRejectionCounterfactual({
                detectedTradeId: wt.detectedTradeId,
                tradeId: wt.botTradeId,
                targetAddress: wt.targetAddress,
                conditionId: wt.conditionId,
                outcomeLabel: wt.outcomeLabel,
                groupItemTitle: wt.groupItemTitle,
                eventTitle: wt.eventTitle,
                marketQuestion: wt.marketQuestion,
                side: wt.side,
                price: wt.intendedPrice ?? wt.price,
                whaleSizeUsdc: wt.sizeUsdc,
                rejectionReason: wt.rejectionReason,
                rejectionCategory: wt.rejectionCategory,
                intendedOrderUsdc: wt.intendedOrderUsdc,
                intendedShares: wt.intendedShares,
                timestamp: ts,
            });
            rejectionMetaById.set(wt.detectedTradeId, meta);
        }

        events.push({ kind: "WHALE_SIGNAL", timestamp: ts, whaleTrade: wt });
    }

    const kindOrder: Record<InternalEvent["kind"], number> = {
        BOT_CLOSE: 0,
        REJECTION_OUTCOME: 1,
        BOT_TRADE: 2,
        WHALE_SIGNAL: 3,
        LEGACY_REJECTED: 4,
    };

    events.sort((a, b) => {
        if (a.timestamp !== b.timestamp) return a.timestamp - b.timestamp;
        return kindOrder[a.kind] - kindOrder[b.kind];
    });

    // Grand livre virtuel des baleines pour calculer leur PnL réel suivi + ROI
    const whaleBuckets = new Map<string, WhalePositionBucket>();
    const settledWhaleMarkets = new Set<string>();
    const lastBuyTsByWhaleBucket = new Map<string, number>();

    for (const wt of params.whaleTrades) {
        if (wt.side === "BUY") {
            const bKey = makeWhaleBucketKey(wt.targetAddress, wt.conditionId, wt.outcomeLabel);
            const prev = lastBuyTsByWhaleBucket.get(bKey) ?? 0;
            const ts = toMs(wt.detectedAt);
            if (ts > prev) lastBuyTsByWhaleBucket.set(bKey, ts);
        }
    }

    // Insertion d'événements de résolution pour les positions ouvertes des baleines sur des marchés clôturés
    type WhaleResolutionEvent = {
        kind: "WHALE_RESOLVE";
        timestamp: number;
        bucketKey: string;
        targetAddress: string;
        outcomeLabel: string;
        payoutPricePerShare: number;
        resolutionStatus: WhaleTradeResolutionStatus;
    };
    const whaleResolutionEvents: WhaleResolutionEvent[] = [];

    for (const [bKey, lastBuyTs] of lastBuyTsByWhaleBucket.entries()) {
        const parts = bKey.split("::");
        const targetAddr = parts[0] || "";
        const condId = parts[1] || "";
        const outcome = parts[2] || "yes";
        const mKey = `${condId}::${outcome}`;
        const snap = resolutionByMarket.get(mKey);
        if (snap && !settledWhaleMarkets.has(bKey)) {
            settledWhaleMarkets.add(bKey);
            const ts = Math.max(
                lastBuyTs + 1,
                snap.resolvedAt && snap.resolvedAt > 0 ? snap.resolvedAt : lastBuyTs + 1
            );
            whaleResolutionEvents.push({
                kind: "WHALE_RESOLVE",
                timestamp: ts,
                bucketKey: bKey,
                targetAddress: targetAddr,
                outcomeLabel: outcome,
                payoutPricePerShare: snap.payoutPricePerShare,
                resolutionStatus: snap.status,
            });
        }
    }

    type CombinedEvent = InternalEvent | WhaleResolutionEvent;
    const timelineEvents: CombinedEvent[] = [...events, ...whaleResolutionEvents].sort((a, b) => {
        if (a.timestamp !== b.timestamp) return a.timestamp - b.timestamp;
        const rankA = a.kind === "WHALE_RESOLVE" ? 0 : kindOrder[a.kind];
        const rankB = b.kind === "WHALE_RESOLVE" ? 0 : kindOrder[b.kind];
        return rankA - rankB;
    });

    let runningBotPnl = 0;
    let runningBotInvested = 0;
    let runningWhaleVolume = 0;
    let runningWhalePnl = 0;
    let runningWhaleInvested = 0;

    const points: PerformancePoint[] = [];
    const firstEvent = timelineEvents[0];
    const startTimestamp =
        firstEvent !== undefined ? firstEvent.timestamp - 60_000 : nowMs - 3_600_000;

    points.push({
        timestamp: startTimestamp,
        eventKind: "BASELINE",
        myCumulativePnlUsdc: 0,
        botCumulativeInvestedUsdc: 0,
        portfolioValueUsdc: round2(params.initialCapital),
        whaleCumulativeUsdc: 0,
        whaleCumulativePnlUsdc: 0,
        whaleCumulativeInvestedUsdc: 0,
    });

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

    for (let i = 0; i < timelineEvents.length; i++) {
        const evt = timelineEvents[i];
        if (!evt) continue;

        if (evt.kind === "WHALE_RESOLVE") {
            const bucket = whaleBuckets.get(evt.bucketKey);
            if (!bucket || bucket.shares <= 0) continue;
            const settledPayout = bucket.shares * evt.payoutPricePerShare;
            const pnl = settledPayout - bucket.costUsdc;
            bucket.shares = 0;
            bucket.costUsdc = 0;
            runningWhalePnl += pnl;

            points.push({
                timestamp: evt.timestamp,
                eventKind: "WHALE_ONLY",
                targetAddress: bucket.targetAddress,
                targetAlias: bucket.targetAlias,
                outcomeLabel: bucket.outcomeLabel,
                resolutionStatus: evt.resolutionStatus,
                whaleTradePnlUsdc: round2(pnl),
                whalePnlDeltaUsdc: round2(pnl),
                myCumulativePnlUsdc: round2(runningBotPnl),
                botCumulativeInvestedUsdc: round2(runningBotInvested),
                portfolioValueUsdc: Math.max(0, round2(params.initialCapital + runningBotPnl)),
                whaleCumulativeUsdc: round2(runningWhaleVolume),
                whaleCumulativePnlUsdc: round2(runningWhalePnl),
                whaleCumulativeInvestedUsdc: round2(runningWhaleInvested),
            });
            continue;
        }

        if (evt.kind === "BOT_CLOSE") {
            const pnlDelta = Number(evt.position.realizedPnlUsdc || 0);
            runningBotPnl += pnlDelta;
            const nextEvt = timelineEvents[i + 1];
            if (nextEvt && nextEvt.kind === "BOT_TRADE" && nextEvt.timestamp === evt.timestamp) {
                continue;
            }
            const targetAddr = evt.position.targetAddress;
            points.push({
                timestamp: evt.timestamp,
                eventKind: "BOT_CLOSE",
                targetAddress: targetAddr,
                targetAlias: resolveAlias(targetAddr),
                marketQuestion: evt.position.marketQuestion,
                outcomeLabel: evt.position.outcomeLabel,
                ...(evt.position.groupItemTitle
                    ? { groupItemTitle: evt.position.groupItemTitle }
                    : {}),
                ...(evt.position.eventTitle ? { eventTitle: evt.position.eventTitle } : {}),
                botPnlDeltaUsdc: round2(pnlDelta),
                myCumulativePnlUsdc: round2(runningBotPnl),
                botCumulativeInvestedUsdc: round2(runningBotInvested),
                portfolioValueUsdc: Math.max(0, round2(params.initialCapital + runningBotPnl)),
                whaleCumulativeUsdc: round2(runningWhaleVolume),
                whaleCumulativePnlUsdc: round2(runningWhalePnl),
                whaleCumulativeInvestedUsdc: round2(runningWhaleInvested),
            });
            continue;
        }

        if (evt.kind === "REJECTION_OUTCOME") {
            points.push({
                timestamp: evt.timestamp,
                eventKind: "REJECTION_OUTCOME",
                tradeId: evt.tradeId,
                detectedTradeId: evt.detectedTradeId,
                targetAddress: evt.targetAddress,
                targetAlias: resolveAlias(evt.targetAddress),
                marketQuestion: evt.marketQuestion,
                outcomeLabel: evt.outcomeLabel,
                ...(evt.groupItemTitle ? { groupItemTitle: evt.groupItemTitle } : {}),
                ...(evt.eventTitle ? { eventTitle: evt.eventTitle } : {}),
                rejectionCategory: evt.rejectionCategory,
                resolutionStatus: evt.resolutionStatus,
                potentialPnlUsdc: evt.potentialPnlDeltaUsdc,
                potentialPnlDeltaUsdc: evt.potentialPnlDeltaUsdc,
                isUnrealizedPotential: false,
                myCumulativePnlUsdc: round2(runningBotPnl),
                botCumulativeInvestedUsdc: round2(runningBotInvested),
                portfolioValueUsdc: Math.max(0, round2(params.initialCapital + runningBotPnl)),
                whaleCumulativeUsdc: round2(runningWhaleVolume),
                whaleCumulativePnlUsdc: round2(runningWhalePnl),
                whaleCumulativeInvestedUsdc: round2(runningWhaleInvested),
            });
            continue;
        }

        if (evt.kind === "BOT_TRADE") {
            const tr = evt.trade;
            const wt = evt.whaleTrade;
            const whaleCost = Number(wt?.sizeUsdc ?? tr.whaleSizeUsdc ?? tr.costUsdc ?? 0);
            const whaleShares = wt?.sizeShares ?? tr.whaleShares;
            runningWhaleVolume += whaleCost;

            let whaleDelta = { pnlDelta: 0, investedDelta: 0 };
            if (wt) {
                whaleDelta = applyWhaleTradeToLedger(wt);
            }

            const botInvestedDelta = tr.side === "BUY" ? Number(tr.costUsdc || 0) : 0;
            runningBotInvested += botInvestedDelta;

            points.push({
                timestamp: evt.timestamp,
                eventKind: "REPLICATED",
                tradeId: tr.tradeId,
                detectedTradeId: tr.detectedTradeId ?? wt?.detectedTradeId,
                side: tr.side,
                shares: tr.shares,
                price: tr.executedPrice,
                costUsdc: tr.costUsdc,
                targetAddress: tr.targetAddress,
                targetAlias: resolveAlias(tr.targetAddress),
                marketQuestion: tr.marketQuestion ?? wt?.marketQuestion,
                outcomeLabel: tr.outcomeLabel ?? wt?.outcomeLabel,
                ...((tr.groupItemTitle ?? wt?.groupItemTitle)
                    ? { groupItemTitle: tr.groupItemTitle ?? wt?.groupItemTitle }
                    : {}),
                ...((tr.eventTitle ?? wt?.eventTitle)
                    ? { eventTitle: tr.eventTitle ?? wt?.eventTitle }
                    : {}),
                tradeStatus: "FILLED",
                botAction: "REPLICATED",
                whaleShares,
                whaleSizeUsdc: wt?.sizeUsdc ?? tr.whaleSizeUsdc,
                whaleTradePnlUsdc: whaleDelta.pnlDelta !== 0 ? whaleDelta.pnlDelta : undefined,
                whalePnlDeltaUsdc: whaleDelta.pnlDelta,
                whaleInvestedDeltaUsdc: whaleDelta.investedDelta,
                botInvestedDeltaUsdc: round2(botInvestedDelta),
                myCumulativePnlUsdc: round2(runningBotPnl),
                botCumulativeInvestedUsdc: round2(runningBotInvested),
                portfolioValueUsdc: Math.max(0, round2(params.initialCapital + runningBotPnl)),
                whaleCumulativeUsdc: round2(runningWhaleVolume),
                whaleCumulativePnlUsdc: round2(runningWhalePnl),
                whaleCumulativeInvestedUsdc: round2(runningWhaleInvested),
            });
            continue;
        }

        if (evt.kind === "WHALE_SIGNAL") {
            const wt = evt.whaleTrade;
            runningWhaleVolume += Number(wt.sizeUsdc || 0);
            const whaleDelta = applyWhaleTradeToLedger(wt);
            const isRejected = wt.botAction === "REJECTED" || wt.botAction === "PAUSED";
            const meta = rejectionMetaById.get(wt.detectedTradeId);

            points.push({
                timestamp: evt.timestamp,
                eventKind: isRejected ? "REJECTED" : "WHALE_ONLY",
                tradeId: wt.botTradeId,
                detectedTradeId: wt.detectedTradeId,
                side: wt.side,
                shares: wt.sizeShares,
                price: wt.intendedPrice ?? wt.price,
                costUsdc: 0,
                targetAddress: wt.targetAddress,
                targetAlias: resolveAlias(wt.targetAddress),
                marketQuestion: wt.marketQuestion,
                outcomeLabel: wt.outcomeLabel,
                ...(wt.groupItemTitle ? { groupItemTitle: wt.groupItemTitle } : {}),
                ...(wt.eventTitle ? { eventTitle: wt.eventTitle } : {}),
                tradeStatus: isRejected ? "REJECTED" : "WHALE_ONLY",
                botAction: wt.botAction,
                rejectionReason: wt.rejectionReason,
                rejectionCategory: meta?.rejectionCategory ?? wt.rejectionCategory,
                whaleShares: wt.sizeShares,
                whaleSizeUsdc: wt.sizeUsdc,
                intendedOrderUsdc: meta?.intendedOrderUsdc ?? wt.intendedOrderUsdc,
                intendedShares: meta?.intendedShares ?? wt.intendedShares,
                resolutionStatus: meta?.resolutionStatus ?? wt.resolutionStatus ?? "OPEN",
                potentialPnlUsdc: meta?.potentialPnlUsdc,
                isUnrealizedPotential: meta?.isUnrealizedPotential ?? false,
                whaleTradePnlUsdc: whaleDelta.pnlDelta !== 0 ? whaleDelta.pnlDelta : undefined,
                whalePnlDeltaUsdc: whaleDelta.pnlDelta,
                whaleInvestedDeltaUsdc: whaleDelta.investedDelta,
                myCumulativePnlUsdc: round2(runningBotPnl),
                botCumulativeInvestedUsdc: round2(runningBotInvested),
                portfolioValueUsdc: Math.max(0, round2(params.initialCapital + runningBotPnl)),
                whaleCumulativeUsdc: round2(runningWhaleVolume),
                whaleCumulativePnlUsdc: round2(runningWhalePnl),
                whaleCumulativeInvestedUsdc: round2(runningWhaleInvested),
            });
            continue;
        }

        if (evt.kind === "LEGACY_REJECTED") {
            const tr = evt.trade;
            const meta = rejectionMetaById.get(tr.tradeId);
            const whaleSize = Number(tr.whaleSizeUsdc || 0);
            runningWhaleVolume += whaleSize;

            points.push({
                timestamp: evt.timestamp,
                eventKind: "REJECTED",
                tradeId: tr.tradeId,
                detectedTradeId: tr.detectedTradeId,
                side: tr.side,
                shares: tr.shares,
                price: tr.executedPrice || tr.targetPrice,
                costUsdc: 0,
                targetAddress: tr.targetAddress,
                targetAlias: resolveAlias(tr.targetAddress),
                marketQuestion: tr.marketQuestion,
                outcomeLabel: tr.outcomeLabel,
                ...(tr.groupItemTitle ? { groupItemTitle: tr.groupItemTitle } : {}),
                ...(tr.eventTitle ? { eventTitle: tr.eventTitle } : {}),
                tradeStatus: "REJECTED",
                botAction: "REJECTED",
                rejectionReason: tr.rejectionReason,
                rejectionCategory:
                    meta?.rejectionCategory ??
                    resolveRejectionCategoryWithExtensions(tr.rejectionReason),
                whaleShares: tr.whaleShares,
                whaleSizeUsdc: tr.whaleSizeUsdc,
                intendedOrderUsdc: meta?.intendedOrderUsdc ?? tr.intendedOrderUsdc,
                intendedShares: meta?.intendedShares ?? tr.intendedShares,
                resolutionStatus: meta?.resolutionStatus ?? "OPEN",
                potentialPnlUsdc: meta?.potentialPnlUsdc,
                isUnrealizedPotential: meta?.isUnrealizedPotential ?? false,
                myCumulativePnlUsdc: round2(runningBotPnl),
                botCumulativeInvestedUsdc: round2(runningBotInvested),
                portfolioValueUsdc: Math.max(0, round2(params.initialCapital + runningBotPnl)),
                whaleCumulativeUsdc: round2(runningWhaleVolume),
                whaleCumulativePnlUsdc: round2(runningWhalePnl),
                whaleCumulativeInvestedUsdc: round2(runningWhaleInvested),
            });
        }
    }

    // Valorisation live (positions ouvertes du bot + positions ouvertes suivies des baleines)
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
    const lastPoint = points[points.length - 1];
    const portfolioChanged =
        lastPoint !== undefined &&
        Math.abs(livePortfolioValue - lastPoint.portfolioValueUsdc) > 0.005;
    const whalePnlChanged =
        lastPoint !== undefined &&
        Math.abs(totalWhalePnlWithOpen - lastPoint.whaleCumulativePnlUsdc) > 0.005;

    if (
        lastPoint &&
        (timelineEvents.length > 0 || params.openPositions.length > 0) &&
        (portfolioChanged || whalePnlChanged)
    ) {
        points.push({
            timestamp: Math.max(nowMs, lastPoint.timestamp + 1),
            eventKind: "LIVE_VALUATION",
            whalePnlDeltaUsdc: round2(whaleUnrealizedPnl),
            myCumulativePnlUsdc: round2(runningBotPnl),
            botCumulativeInvestedUsdc: round2(runningBotInvested),
            portfolioValueUsdc: livePortfolioValue,
            whaleCumulativeUsdc: round2(runningWhaleVolume),
            whaleCumulativePnlUsdc: totalWhalePnlWithOpen,
            whaleCumulativeInvestedUsdc: round2(runningWhaleInvested),
        });
    }

    return points;
}
