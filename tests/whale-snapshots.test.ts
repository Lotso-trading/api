import { assertEquals, assertExists } from "jsr:@std/assert@1";
import type { Model } from "mongoose";
import {
    buildOfficialWhalePnlResponse,
    type RawWhaleSnapshotDoc,
} from "../src/common/utils/whale-snapshots.util.ts";
import type { TargetDocument } from "../src/database/schemas/target.schema.ts";
import type { WhaleSnapshotDocument } from "../src/database/schemas/whale-snapshot.schema.ts";
import type { WhaleTradeDocument } from "../src/database/schemas/whale-trade.schema.ts";
import type { EventsGateway } from "../src/modules/gateway/events.gateway.ts";
import { WhaleTradesService } from "../src/modules/whale-trades/whale-trades.service.ts";

Deno.test("buildOfficialWhalePnlResponse - agrège plusieurs baleines avec carry-forward sans chute à 0", () => {
    const nowMs = Date.UTC(2026, 11, 20, 16, 0, 0);
    const h = 3_600_000;
    const snapshots: RawWhaleSnapshotDoc[] = [
        {
            targetAddress: "0xWhaleA",
            walletAddress: "0xProxyA",
            timestamp: nowMs - 48 * h,
            realizedPnlUsdc: 1000,
            unrealizedPnlUsdc: 200,
            totalPnlUsdc: 1200,
            volumeUsdc: 10000,
            tradeCount: 50,
            positionsValueUsdc: 3000,
            biggestWinUsdc: 600,
        },
        {
            targetAddress: "0xWhaleA",
            walletAddress: "0xProxyA",
            timestamp: nowMs - 2 * h,
            realizedPnlUsdc: 1400,
            unrealizedPnlUsdc: 100,
            totalPnlUsdc: 1500,
            volumeUsdc: 12000,
            tradeCount: 60,
            positionsValueUsdc: 2500,
            biggestWinUsdc: 600,
        },
        {
            targetAddress: "0xWhaleB",
            walletAddress: "0xWhaleB",
            timestamp: nowMs - 10 * h,
            realizedPnlUsdc: 500,
            unrealizedPnlUsdc: 0,
            totalPnlUsdc: 500,
            volumeUsdc: 5000,
            tradeCount: 20,
            positionsValueUsdc: 1000,
            biggestWinUsdc: 250,
        },
    ];
    const targets = [
        { address: "0xWhaleA", alias: "Alpha" },
        { address: "0xWhaleB", alias: "Beta" },
    ];

    const allRes = buildOfficialWhalePnlResponse({
        snapshots,
        targets,
        query: { period: "24H", targetAddress: "ALL", maxPoints: 200 },
        nowMs,
    });

    assertEquals(allRes.totalWhalesWithData, 2);
    // Carry-forward à cutoff (t-24h) : Alpha=1200, Beta pas encore présent -> 1200
    assertEquals(allRes.series[0]?.totalPnlUsdc, 1200);
    // À t-10h : Alpha carry-forward (1200) + Beta (500) = 1700 (jamais de chute à 0)
    assertEquals(allRes.series[1]?.totalPnlUsdc, 1700);
    // À t-2h et tail : Alpha (1500) + Beta carry-forward (500) = 2000
    const last = allRes.series[allRes.series.length - 1];
    assertExists(last);
    assertEquals(last.totalPnlUsdc, 2000);
    assertEquals(last.volumeUsdc, 17000);
    assertEquals(last.positionsValueUsdc, 3500);

    const alpha = allRes.whales.find((w) => w.targetAlias === "Alpha");
    assertExists(alpha);
    assertEquals(alpha.periodDeltaPnlUsdc, 300); // 1500 - 1200
    assertEquals(alpha.biggestWinUsdc, 600);

    // Filtre par baleine unique
    const onlyBeta = buildOfficialWhalePnlResponse({
        snapshots,
        targets,
        query: { period: "ALL", targetAddress: "0xwhaleb", maxPoints: 200 },
        nowMs,
    });
    assertEquals(onlyBeta.series[onlyBeta.series.length - 1]?.totalPnlUsdc, 500);
    assertEquals(onlyBeta.series[onlyBeta.series.length - 1]?.roiPercent, 10);
});

Deno.test("WhaleTradesService - recordSnapshots upsert idempotent (s->ms, lowercase) et getOfficialWhalePnl", async () => {
    const broadcasted: Array<{ event: string; payload: unknown }> = [];
    const capturedOps: unknown[] = [];
    const nowSec = Math.floor(Date.UTC(2026, 11, 20, 15, 0, 0) / 1000);

    const whaleTradeModel = {} as unknown as Model<WhaleTradeDocument>;
    const whaleSnapshotModel = {
        bulkWrite: (ops: unknown[]) => {
            capturedOps.push(...ops);
            return Promise.resolve({ upsertedCount: ops.length, modifiedCount: 0 });
        },
        find: () => ({
            select: () => ({
                sort: () => ({
                    lean: () => ({
                        exec: () =>
                            Promise.resolve([
                                {
                                    targetAddress: "0xwhale1",
                                    walletAddress: "0xproxy1",
                                    timestamp: nowSec * 1000,
                                    realizedPnlUsdc: 250,
                                    unrealizedPnlUsdc: 50,
                                    totalPnlUsdc: 300,
                                    volumeUsdc: 3000,
                                    tradeCount: 15,
                                    positionsValueUsdc: 1200,
                                    biggestWinUsdc: 180,
                                },
                            ]),
                    }),
                }),
            }),
        }),
    } as unknown as Model<WhaleSnapshotDocument>;
    const targetModel = {
        find: () => ({
            select: () => ({
                lean: () => ({
                    exec: () => Promise.resolve([{ address: "0xwhale1", alias: "RN1" }]),
                }),
            }),
        }),
    } as unknown as Model<TargetDocument>;
    const gateway = {
        broadcast: (event: string, payload: unknown) => {
            broadcasted.push({ event, payload });
        },
    } as unknown as EventsGateway;

    const service = new WhaleTradesService(
        whaleTradeModel,
        gateway,
        undefined,
        whaleSnapshotModel,
        targetModel
    );

    const saved = await service.recordSnapshots({
        items: [
            {
                targetAddress: "0xWhale1",
                walletAddress: "0xProxy1",
                timestamp: nowSec,
                realizedPnlUsdc: 250,
                unrealizedPnlUsdc: 50,
                totalPnlUsdc: 300,
                volumeUsdc: 3000,
                tradeCount: 15,
                positionsValueUsdc: 1200,
                biggestWinUsdc: 180,
                source: "LIVE_SNAPSHOT",
            },
        ],
    });
    assertEquals(saved.upsertedCount, 1);
    const op = capturedOps[0] as {
        updateOne: { filter: { targetAddress: string; timestamp: number } };
    };
    assertEquals(op.updateOne.filter.targetAddress, "0xwhale1");
    assertEquals(op.updateOne.filter.timestamp, nowSec * 1000);
    assertEquals(broadcasted[0]?.event, "whale-snapshots:updated");

    const official = await service.getOfficialWhalePnl({
        period: "ALL",
        targetAddress: "ALL",
        maxPoints: 200,
    });
    assertEquals(official.totalWhalesWithData, 1);
    assertEquals(official.whales[0]?.targetAlias, "RN1");
    assertEquals(official.whales[0]?.totalPnlUsdc, 300);
    assertEquals(official.whales[0]?.roiPercent, 10);
});
