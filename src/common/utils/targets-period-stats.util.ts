import { type PeriodGranularity, PeriodGranularitySchema } from "@lotso-trading/shared";
import { z } from "zod";
import { formatClosedPositionsTotals, type RawClosedStatsDoc } from "./position-stats.util.ts";

export const TargetsPeriodStatsQuerySchema = z.object({
    granularity: PeriodGranularitySchema.default("day"),
    periodKey: z
        .string()
        .trim()
        .regex(
            /^(\d{4}-\d{2}-\d{2}|\d{4}-W(?:0[1-9]|[1-4]\d|5[0-3])|\d{4}-(?:0[1-9]|1[0-2])|\d{4})$/,
            "Format de periodKey invalide"
        )
        .optional(),
    tz: z.string().trim().min(1).max(64).default("UTC"),
});

export type TargetsPeriodStatsQuery = z.infer<typeof TargetsPeriodStatsQuerySchema>;

export interface TargetPeriodStatRow {
    readonly targetAddress: string;
    readonly trades: number;
    readonly volumeUsdc: number;
    readonly wins: number;
    readonly losses: number;
    readonly cancelled: number;
    readonly totalClosed: number;
    readonly winRatePercent: number;
    readonly realizedPnlUsdc: number;
    readonly totalInvestedUsdc: number;
    readonly totalPayoutUsdc: number;
    readonly roiPercent: number;
}

export interface TargetAvailablePeriod {
    readonly periodKey: string;
    readonly periodLabel: string;
    readonly startTimestamp: number;
    readonly endTimestamp: number;
    readonly netPnlUsdc: number;
    readonly tradesCount: number;
    readonly closedCount: number;
}

export interface TargetsPeriodStatsTotals {
    readonly netPnlUsdc: number;
    readonly volumeUsdc: number;
    readonly trades: number;
    readonly wins: number;
    readonly losses: number;
    readonly cancelled: number;
    readonly totalClosed: number;
    readonly winRatePercent: number;
    readonly totalInvestedUsdc: number;
    readonly totalPayoutUsdc: number;
    readonly roiPercent: number;
}

export interface TargetsPeriodStatsResponse {
    readonly granularity: PeriodGranularity;
    readonly periodKey: string;
    readonly periodLabel: string;
    readonly currentPeriodKey: string;
    readonly startTimestamp: number;
    readonly endTimestamp: number;
    readonly totals: TargetsPeriodStatsTotals;
    readonly items: readonly TargetPeriodStatRow[];
    readonly availablePeriods: readonly TargetAvailablePeriod[];
}

export interface RawTargetPeriodPositionRow extends RawClosedStatsDoc {
    _id: string | null;
}

export interface RawTargetPeriodTradeRow {
    _id: string | null;
    tradesCount?: number;
    volumeUsdc?: number;
}

export interface RawPeriodSummaryCountRow {
    _id: string | null;
    netPnl?: number;
    count?: number;
    tradesCount?: number;
}

function round2(value: number): number {
    return Math.round(value * 100) / 100;
}

export function buildTargetPeriodStatsRows(
    posRows: readonly RawTargetPeriodPositionRow[],
    tradeRows: readonly RawTargetPeriodTradeRow[]
): {
    items: TargetPeriodStatRow[];
    totals: TargetsPeriodStatsTotals;
} {
    const posByAddr = new Map<string, RawTargetPeriodPositionRow>();
    for (const row of posRows) {
        if (!row._id) continue;
        posByAddr.set(String(row._id).toLowerCase(), row);
    }

    const tradeByAddr = new Map<string, { trades: number; volumeUsdc: number }>();
    for (const row of tradeRows) {
        if (!row._id) continue;
        tradeByAddr.set(String(row._id).toLowerCase(), {
            trades: Math.max(0, Math.round(Number(row.tradesCount || 0))),
            volumeUsdc: round2(Math.max(0, Number(row.volumeUsdc || 0))),
        });
    }

    const allAddresses = new Set<string>([...posByAddr.keys(), ...tradeByAddr.keys()]);
    const globalPosAcc: RawClosedStatsDoc = {
        count: 0,
        totalInvested: 0,
        totalPayout: 0,
        netPnl: 0,
        totalShares: 0,
        winCount: 0,
        lossCount: 0,
        cancelledCount: 0,
        totalGains: 0,
        totalLosses: 0,
    };
    let globalTrades = 0;
    let globalVolume = 0;

    const items: TargetPeriodStatRow[] = [];
    for (const addr of allAddresses) {
        const rawPos = posByAddr.get(addr);
        const formatted = formatClosedPositionsTotals(rawPos);
        const tradeStats = tradeByAddr.get(addr) ?? { trades: 0, volumeUsdc: 0 };

        globalPosAcc.count = (globalPosAcc.count || 0) + formatted.count;
        globalPosAcc.totalInvested = (globalPosAcc.totalInvested || 0) + formatted.totalInvested;
        globalPosAcc.totalPayout = (globalPosAcc.totalPayout || 0) + formatted.totalPayout;
        globalPosAcc.netPnl = (globalPosAcc.netPnl || 0) + formatted.netPnl;
        globalPosAcc.totalShares = (globalPosAcc.totalShares || 0) + formatted.totalShares;
        globalPosAcc.winCount = (globalPosAcc.winCount || 0) + formatted.winCount;
        globalPosAcc.lossCount = (globalPosAcc.lossCount || 0) + formatted.lossCount;
        globalPosAcc.cancelledCount = (globalPosAcc.cancelledCount || 0) + formatted.cancelledCount;
        globalPosAcc.totalGains = (globalPosAcc.totalGains || 0) + formatted.totalGains;
        globalPosAcc.totalLosses = (globalPosAcc.totalLosses || 0) + formatted.totalLosses;
        globalTrades += tradeStats.trades;
        globalVolume += tradeStats.volumeUsdc;

        items.push({
            targetAddress: addr,
            trades: tradeStats.trades,
            volumeUsdc: tradeStats.volumeUsdc,
            wins: formatted.winCount,
            losses: formatted.lossCount,
            cancelled: formatted.cancelledCount,
            totalClosed: formatted.count,
            winRatePercent: formatted.winRate,
            realizedPnlUsdc: formatted.netPnl,
            totalInvestedUsdc: formatted.totalInvested,
            totalPayoutUsdc: formatted.totalPayout,
            roiPercent: formatted.roiPercent,
        });
    }

    items.sort((a, b) => {
        if (b.realizedPnlUsdc !== a.realizedPnlUsdc) {
            return b.realizedPnlUsdc - a.realizedPnlUsdc;
        }
        return a.targetAddress.localeCompare(b.targetAddress);
    });

    const globalFormatted = formatClosedPositionsTotals(globalPosAcc);
    return {
        items,
        totals: {
            netPnlUsdc: globalFormatted.netPnl,
            volumeUsdc: round2(globalVolume),
            trades: globalTrades,
            wins: globalFormatted.winCount,
            losses: globalFormatted.lossCount,
            cancelled: globalFormatted.cancelledCount,
            totalClosed: globalFormatted.count,
            winRatePercent: globalFormatted.winRate,
            totalInvestedUsdc: globalFormatted.totalInvested,
            totalPayoutUsdc: globalFormatted.totalPayout,
            roiPercent: globalFormatted.roiPercent,
        },
    };
}
