import type { PerformanceWindow } from "@lotso-trading/shared";
import { z } from "zod";

export const WhaleSnapshotSourceSchema = z.enum(["USER_PNL_SERIES", "LIVE_SNAPSHOT"]);

export const WhaleSnapshotInputItemSchema = z.object({
    targetAddress: z.string().trim().min(1),
    walletAddress: z.string().trim().min(1),
    timestamp: z.coerce.number().finite().positive(),
    realizedPnlUsdc: z.coerce.number().finite(),
    unrealizedPnlUsdc: z.coerce.number().finite().nullable().optional(),
    totalPnlUsdc: z.coerce.number().finite(),
    volumeUsdc: z.coerce.number().finite().min(0).default(0),
    tradeCount: z.coerce.number().int().min(0).default(0),
    positionsValueUsdc: z.coerce.number().finite().min(0).nullable().optional(),
    biggestWinUsdc: z.coerce.number().finite().min(0).nullable().optional(),
    source: WhaleSnapshotSourceSchema.default("USER_PNL_SERIES"),
});

export const BatchWhaleSnapshotsInputSchema = z.object({
    items: z.array(WhaleSnapshotInputItemSchema).min(1).max(500),
});

export type WhaleSnapshotInputItem = z.infer<typeof WhaleSnapshotInputItemSchema>;
export type BatchWhaleSnapshotsInput = z.infer<typeof BatchWhaleSnapshotsInputSchema>;

export const OfficialWhalePnlQuerySchema = z.object({
    period: z.enum(["1H", "24H", "3J", "1M", "ALL"]).default("ALL"),
    targetAddress: z.string().trim().min(1).default("ALL"),
    maxPoints: z.coerce.number().int().min(30).max(400).default(200),
});

export type OfficialWhalePnlQuery = z.infer<typeof OfficialWhalePnlQuerySchema>;

export interface OfficialWhalePnlPoint {
    readonly timestamp: number;
    readonly totalPnlUsdc: number;
    readonly realizedPnlUsdc: number;
    readonly unrealizedPnlUsdc: number;
    readonly volumeUsdc: number;
    readonly roiPercent: number;
    readonly positionsValueUsdc: number;
}

export interface OfficialWhaleSummaryRow {
    readonly targetAddress: string;
    readonly targetAlias: string;
    readonly walletAddress: string;
    readonly lastTimestamp: number;
    readonly totalPnlUsdc: number;
    readonly realizedPnlUsdc: number;
    readonly unrealizedPnlUsdc: number | null;
    readonly periodDeltaPnlUsdc: number;
    readonly volumeUsdc: number;
    readonly tradeCount: number;
    readonly roiPercent: number;
    readonly positionsValueUsdc: number | null;
    readonly biggestWinUsdc: number | null;
}

export interface OfficialWhalePnlResponse {
    readonly period: PerformanceWindow;
    readonly targetAddress: string;
    readonly timeRange: {
        readonly min: number;
        readonly max: number;
    };
    readonly totalWhalesWithData: number;
    readonly lastSyncedAt: number | null;
    readonly series: readonly OfficialWhalePnlPoint[];
    readonly whales: readonly OfficialWhaleSummaryRow[];
}

export interface RawWhaleSnapshotDoc {
    readonly targetAddress: string;
    readonly walletAddress: string;
    readonly timestamp: number;
    readonly realizedPnlUsdc: number;
    readonly unrealizedPnlUsdc?: number | null;
    readonly totalPnlUsdc: number;
    readonly volumeUsdc?: number;
    readonly tradeCount?: number;
    readonly positionsValueUsdc?: number | null;
    readonly biggestWinUsdc?: number | null;
    readonly source?: "USER_PNL_SERIES" | "LIVE_SNAPSHOT";
}

export interface WhaleSnapshotTargetRef {
    readonly address: string;
    readonly alias: string;
}

const PERIOD_DURATIONS_MS: Record<Exclude<PerformanceWindow, "ALL">, number> = {
    "1H": 60 * 60 * 1000,
    "24H": 24 * 60 * 60 * 1000,
    "3J": 3 * 24 * 60 * 60 * 1000,
    "1M": 30 * 24 * 60 * 60 * 1000,
};

function round2(value: number): number {
    return Math.round(value * 100) / 100;
}

function calcRoiPercent(pnl: number, volume: number): number {
    if (!Number.isFinite(volume) || volume <= 0.01) return 0;
    return round2((pnl / volume) * 100);
}

function toMs(raw: number): number {
    if (!Number.isFinite(raw) || raw <= 0) return 0;
    return raw < 100_000_000_000 ? raw * 1000 : raw;
}

function downsampleOfficialSeries(
    points: readonly OfficialWhalePnlPoint[],
    maxPoints: number
): OfficialWhalePnlPoint[] {
    if (points.length <= maxPoints || maxPoints < 4) {
        return [...points];
    }
    const first = points[0];
    const last = points[points.length - 1];
    if (!first || !last) return [...points];

    const interior = points.slice(1, -1);
    const bucketCount = Math.max(1, Math.floor((maxPoints - 2) / 2));
    const bucketSize = Math.ceil(interior.length / bucketCount);
    const out: OfficialWhalePnlPoint[] = [first];

    for (let i = 0; i < interior.length; i += bucketSize) {
        const slice = interior.slice(i, i + bucketSize);
        if (slice.length === 0) continue;
        let minPt = slice[0] as OfficialWhalePnlPoint;
        let maxPt = slice[0] as OfficialWhalePnlPoint;
        for (const pt of slice) {
            if (pt.totalPnlUsdc < minPt.totalPnlUsdc) minPt = pt;
            if (pt.totalPnlUsdc > maxPt.totalPnlUsdc) maxPt = pt;
        }
        if (minPt.timestamp <= maxPt.timestamp) {
            out.push(minPt);
            if (maxPt !== minPt) out.push(maxPt);
        } else {
            out.push(maxPt);
            out.push(minPt);
        }
    }

    out.push(last);
    return out;
}

/**
 * Agrège les snapshots officiels Polymarket (`whale_snapshots`) sur la période
 * et la cible demandées, avec carry-forward propre entre baleines pour éviter
 * toute chute artificielle à 0 lorsque les timestamps diffèrent.
 */
export function buildOfficialWhalePnlResponse(params: {
    snapshots: readonly RawWhaleSnapshotDoc[];
    targets: readonly WhaleSnapshotTargetRef[];
    query: OfficialWhalePnlQuery;
    nowMs?: number;
}): OfficialWhalePnlResponse {
    const nowMs = params.nowMs ?? Date.now();
    const { period, targetAddress, maxPoints } = params.query;
    const isAllTargets = targetAddress.trim().toUpperCase() === "ALL";
    const normTarget = targetAddress.trim().toLowerCase();

    const aliasByAddress = new Map<string, string>();
    for (const t of params.targets) {
        aliasByAddress.set(t.address.trim().toLowerCase(), t.alias);
    }

    const byWhale = new Map<string, RawWhaleSnapshotDoc[]>();
    let lastSyncedAt: number | null = null;

    for (const raw of params.snapshots) {
        const ts = toMs(raw.timestamp);
        if (ts <= 0) continue;
        const addr = raw.targetAddress.trim().toLowerCase();
        if (lastSyncedAt === null || ts > lastSyncedAt) {
            lastSyncedAt = ts;
        }
        const normalized: RawWhaleSnapshotDoc = {
            ...raw,
            targetAddress: addr,
            walletAddress: raw.walletAddress.trim().toLowerCase(),
            timestamp: ts,
        };
        const list = byWhale.get(addr);
        if (list) list.push(normalized);
        else byWhale.set(addr, [normalized]);
    }

    for (const list of byWhale.values()) {
        list.sort((a, b) => a.timestamp - b.timestamp);
    }

    const cutoffMs =
        period === "ALL" ? Number.NEGATIVE_INFINITY : nowMs - PERIOD_DURATIONS_MS[period];

    const whales: OfficialWhaleSummaryRow[] = [];
    for (const [addr, list] of byWhale.entries()) {
        const latest = list[list.length - 1];
        if (!latest) continue;

        let baseline = list[0] ?? latest;
        for (const snap of list) {
            if (snap.timestamp <= cutoffMs) {
                baseline = snap;
            } else {
                break;
            }
        }
        if (period === "ALL") {
            baseline = list[0] ?? latest;
        }

        let latestPositionsValue: number | null = null;
        let latestBiggestWin: number | null = null;
        for (let i = list.length - 1; i >= 0; i--) {
            const s = list[i];
            if (!s) continue;
            if (
                latestPositionsValue === null &&
                typeof s.positionsValueUsdc === "number" &&
                Number.isFinite(s.positionsValueUsdc)
            ) {
                latestPositionsValue = s.positionsValueUsdc;
            }
            if (
                latestBiggestWin === null &&
                typeof s.biggestWinUsdc === "number" &&
                Number.isFinite(s.biggestWinUsdc)
            ) {
                latestBiggestWin = s.biggestWinUsdc;
            }
            if (latestPositionsValue !== null && latestBiggestWin !== null) {
                break;
            }
        }

        const totalPnl = round2(latest.totalPnlUsdc);
        const realizedPnl = round2(latest.realizedPnlUsdc);
        const unrealizedPnl =
            typeof latest.unrealizedPnlUsdc === "number" &&
            Number.isFinite(latest.unrealizedPnlUsdc)
                ? round2(latest.unrealizedPnlUsdc)
                : null;
        const volume = round2(Number(latest.volumeUsdc ?? 0));
        const deltaPnl = round2(latest.totalPnlUsdc - baseline.totalPnlUsdc);

        whales.push({
            targetAddress: addr,
            targetAlias: aliasByAddress.get(addr) ?? `${addr.slice(0, 8)}…`,
            walletAddress: latest.walletAddress,
            lastTimestamp: latest.timestamp,
            totalPnlUsdc: totalPnl,
            realizedPnlUsdc: realizedPnl,
            unrealizedPnlUsdc: unrealizedPnl,
            periodDeltaPnlUsdc: deltaPnl,
            volumeUsdc: volume,
            tradeCount: Number(latest.tradeCount ?? 0),
            roiPercent: calcRoiPercent(totalPnl, volume),
            positionsValueUsdc: latestPositionsValue !== null ? round2(latestPositionsValue) : null,
            biggestWinUsdc: latestBiggestWin !== null ? round2(latestBiggestWin) : null,
        });
    }

    whales.sort((a, b) => b.totalPnlUsdc - a.totalPnlUsdc);

    const selectedEntries = isAllTargets
        ? Array.from(byWhale.entries())
        : Array.from(byWhale.entries()).filter(([addr]) => addr === normTarget);

    if (selectedEntries.length === 0) {
        const min = period === "ALL" ? nowMs - 3_600_000 : cutoffMs;
        return {
            period,
            targetAddress: isAllTargets ? "ALL" : normTarget,
            timeRange: { min, max: nowMs },
            totalWhalesWithData: whales.length,
            lastSyncedAt,
            series: [],
            whales,
        };
    }

    // Construction d'une timeline multi-baleines propre avec carry-forward
    const currentByWhale = new Map<string, RawWhaleSnapshotDoc>();
    const lastPosValueByWhale = new Map<string, number>();
    const events: Array<{ timestamp: number; snap: RawWhaleSnapshotDoc }> = [];
    let earliestTs = Number.POSITIVE_INFINITY;

    for (const [addr, list] of selectedEntries) {
        for (const snap of list) {
            if (snap.timestamp < earliestTs) earliestTs = snap.timestamp;
            if (snap.timestamp < cutoffMs) {
                currentByWhale.set(addr, snap);
                if (
                    typeof snap.positionsValueUsdc === "number" &&
                    Number.isFinite(snap.positionsValueUsdc)
                ) {
                    lastPosValueByWhale.set(addr, snap.positionsValueUsdc);
                }
            } else if (snap.timestamp <= nowMs) {
                events.push({ timestamp: snap.timestamp, snap });
            }
        }
    }

    events.sort((a, b) => a.timestamp - b.timestamp);

    const makeAggPoint = (timestamp: number): OfficialWhalePnlPoint => {
        let totalPnl = 0;
        let realizedPnl = 0;
        let unrealizedPnl = 0;
        let volume = 0;
        let positionsValue = 0;

        for (const [addr, snap] of currentByWhale.entries()) {
            totalPnl += snap.totalPnlUsdc;
            realizedPnl += snap.realizedPnlUsdc;
            unrealizedPnl +=
                typeof snap.unrealizedPnlUsdc === "number" &&
                Number.isFinite(snap.unrealizedPnlUsdc)
                    ? snap.unrealizedPnlUsdc
                    : snap.totalPnlUsdc - snap.realizedPnlUsdc;
            volume += Number(snap.volumeUsdc ?? 0);
            positionsValue += lastPosValueByWhale.get(addr) ?? 0;
        }

        const roundedTotal = round2(totalPnl);
        const roundedVolume = round2(volume);
        return {
            timestamp,
            totalPnlUsdc: roundedTotal,
            realizedPnlUsdc: round2(realizedPnl),
            unrealizedPnlUsdc: round2(unrealizedPnl),
            volumeUsdc: roundedVolume,
            roiPercent: calcRoiPercent(roundedTotal, roundedVolume),
            positionsValueUsdc: round2(positionsValue),
        };
    };

    const windowStart =
        period === "ALL"
            ? Number.isFinite(earliestTs)
                ? earliestTs
                : nowMs - 3_600_000
            : cutoffMs;
    const rawSeries: OfficialWhalePnlPoint[] = [];

    if (currentByWhale.size > 0) {
        rawSeries.push(makeAggPoint(windowStart));
    }

    let i = 0;
    while (i < events.length) {
        const ts = events[i]?.timestamp;
        if (ts === undefined) break;
        while (i < events.length && events[i]?.timestamp === ts) {
            const ev = events[i];
            if (ev) {
                currentByWhale.set(ev.snap.targetAddress, ev.snap);
                if (
                    typeof ev.snap.positionsValueUsdc === "number" &&
                    Number.isFinite(ev.snap.positionsValueUsdc)
                ) {
                    lastPosValueByWhale.set(ev.snap.targetAddress, ev.snap.positionsValueUsdc);
                }
            }
            i++;
        }
        const nextPt = makeAggPoint(ts);
        const prevPt = rawSeries[rawSeries.length - 1];
        if (prevPt && prevPt.timestamp === nextPt.timestamp) {
            rawSeries[rawSeries.length - 1] = nextPt;
        } else {
            rawSeries.push(nextPt);
        }
    }

    const tail = rawSeries[rawSeries.length - 1];
    if (tail && tail.timestamp < nowMs) {
        rawSeries.push({ ...tail, timestamp: nowMs });
    }

    const series = downsampleOfficialSeries(rawSeries, maxPoints);
    const minRange = series[0]?.timestamp ?? windowStart;
    const maxRange = series[series.length - 1]?.timestamp ?? nowMs;

    return {
        period,
        targetAddress: isAllTargets ? "ALL" : normTarget,
        timeRange: {
            min: minRange,
            max: maxRange === minRange ? minRange + 1 : maxRange,
        },
        totalWhalesWithData: whales.length,
        lastSyncedAt,
        series,
        whales,
    };
}
