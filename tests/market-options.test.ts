import "reflect-metadata";
import { assertEquals } from "jsr:@std/assert";
import type { ExecutedTrade, WhaleTradeRecord } from "@lotso-trading/shared";
import type { Model } from "mongoose";
import { PolymarketMetadataService } from "../src/common/services/polymarket-metadata.service.ts";
import { buildPerformanceDashboard } from "../src/common/utils/performance-downsampler.util.ts";
import { buildPerformanceTimeline } from "../src/common/utils/performance-history.util.ts";
import type { PositionDocument } from "../src/database/schemas/position.schema.ts";
import type { TargetDocument } from "../src/database/schemas/target.schema.ts";
import type { TradeDocument } from "../src/database/schemas/trade.schema.ts";
import type { WhaleTradeDocument } from "../src/database/schemas/whale-trade.schema.ts";
import type { EventsGateway } from "../src/modules/gateway/events.gateway.ts";
import type { DiscordNotifierService } from "../src/modules/notifications/discord-notifier.service.ts";
import { PositionsService } from "../src/modules/positions/positions.service.ts";
import { TradesService } from "../src/modules/trades/trades.service.ts";
import { WhaleTradesService } from "../src/modules/whale-trades/whale-trades.service.ts";

Deno.test("PolymarketMetadataService - résout groupItemTitle, eventTitle, options et l'issue par token sans mélanger Oui/Non", async () => {
    const originalFetch = globalThis.fetch;
    const cid = "0x3333444455556666777788889999000011112222333344445555666677778888";
    const yesToken = "1000000000000000000001";
    const noToken = "2000000000000000000002";

    globalThis.fetch = ((url: string | URL | Request) => {
        const urlStr = String(url);
        if (urlStr.includes("clob.polymarket.com")) {
            return Promise.resolve(new Response("Not Found", { status: 404 }));
        }
        if (urlStr.includes("gamma-api.polymarket.com/markets?condition_ids=")) {
            return Promise.resolve(
                new Response(
                    JSON.stringify([
                        {
                            conditionId: cid,
                            question: "Will Arsenal vs. Chelsea end in a draw?",
                            groupItemTitle: "Draw",
                            endDate: "2026-12-20T18:00:00Z",
                            outcomes: JSON.stringify(["Yes", "No"]),
                            clobTokenIds: JSON.stringify([yesToken, noToken]),
                            events: [{ slug: "epl-ars-che", title: "Arsenal vs. Chelsea" }],
                        },
                    ]),
                    { status: 200 }
                )
            );
        }
        return Promise.resolve(new Response("{}", { status: 404 }));
    }) as typeof fetch;

    try {
        const metadata = new PolymarketMetadataService();

        const metaYes = await metadata.resolveMarketMetadata(cid, "epl-ars-che-draw", yesToken);
        assertEquals(metaYes.groupItemTitle, "Draw");
        assertEquals(metaYes.eventTitle, "Arsenal vs. Chelsea");
        assertEquals(metaYes.outcomeLabel, "Yes");
        assertEquals(metaYes.outcomeOptions, ["Yes", "No"]);

        // Token opposé sur le même conditionId doit retourner "No" sans être écrasé par "Yes"
        const metaNo = await metadata.resolveMarketMetadata(cid, "epl-ars-che-draw", noToken);
        assertEquals(metaNo.groupItemTitle, "Draw");
        assertEquals(metaNo.eventTitle, "Arsenal vs. Chelsea");
        assertEquals(metaNo.outcomeLabel, "No");
    } finally {
        globalThis.fetch = originalFetch;
    }
});

Deno.test("TradesService & PositionsService & WhaleTradesService - persistent groupItemTitle/eventTitle et corrigent un fallback Yes sur token No", async () => {
    const originalFetch = globalThis.fetch;
    const cid = "0x4444555566667777888899990000111122223333444455556666777788889999";
    const candidateAToken = "3000000000000000000003";
    const candidateBToken = "4000000000000000000004";

    globalThis.fetch = ((url: string | URL | Request) => {
        const urlStr = String(url);
        if (urlStr.includes("clob.polymarket.com")) {
            return Promise.resolve(new Response("Not Found", { status: 404 }));
        }
        if (urlStr.includes("gamma-api.polymarket.com/markets?condition_ids=")) {
            return Promise.resolve(
                new Response(
                    JSON.stringify([
                        {
                            conditionId: cid,
                            question: "Will JD Vance win the 2028 Presidential Election?",
                            groupItemTitle: "JD Vance",
                            endDate: "2028-11-08T05:00:00Z",
                            outcomes: JSON.stringify(["Yes", "No"]),
                            clobTokenIds: JSON.stringify([candidateAToken, candidateBToken]),
                            events: [
                                {
                                    slug: "presidential-election-winner-2028",
                                    title: "Presidential Election Winner 2028",
                                },
                            ],
                        },
                    ]),
                    { status: 200 }
                )
            );
        }
        return Promise.resolve(new Response("{}", { status: 404 }));
    }) as typeof fetch;

    try {
        const metadataService = new PolymarketMetadataService();
        const savedPositions: Array<Record<string, unknown>> = [];
        const savedTrades: Array<Record<string, unknown>> = [];
        const savedWhales: Array<Record<string, unknown>> = [];

        class MockPositionModel {
            constructor(public readonly payload: Record<string, unknown>) {}
            save(): Promise<{ toObject: () => Record<string, unknown> }> {
                savedPositions.push(this.payload);
                return Promise.resolve({ toObject: () => this.payload });
            }
            static findOne(): Promise<null> {
                return Promise.resolve(null);
            }
        }

        class MockTradeModel {
            constructor(public readonly payload: Record<string, unknown>) {}
            save(): Promise<{ toObject: () => Record<string, unknown> }> {
                savedTrades.push(this.payload);
                return Promise.resolve({ toObject: () => this.payload });
            }
            static findOne() {
                return { lean: () => ({ exec: () => Promise.resolve(null) }) };
            }
        }

        class MockWhaleModel {
            constructor(public readonly payload: Record<string, unknown>) {}
            save(): Promise<{ toObject: () => Record<string, unknown> }> {
                savedWhales.push(this.payload);
                return Promise.resolve({ toObject: () => this.payload });
            }
            static findOne() {
                return { lean: () => ({ exec: () => Promise.resolve(null) }) };
            }
        }

        const gateway = {
            broadcast: () => {},
            getBotDryRun: () => true,
        } as unknown as EventsGateway;
        const mockTargetModel = {
            findOneAndUpdate: () => Promise.resolve(null),
        } as unknown as Model<TargetDocument>;

        const positionsService = new PositionsService(
            MockPositionModel as unknown as Model<PositionDocument>,
            mockTargetModel,
            gateway,
            {} as unknown as DiscordNotifierService,
            metadataService
        );
        const tradesService = new TradesService(
            MockTradeModel as unknown as Model<TradeDocument>,
            mockTargetModel,
            positionsService,
            gateway,
            undefined,
            undefined,
            metadataService
        );
        const whaleService = new WhaleTradesService(
            MockWhaleModel as unknown as Model<WhaleTradeDocument>,
            gateway,
            metadataService
        );

        const tradeInput: ExecutedTrade = {
            id: "tr_opt_1",
            detectedTradeId: "det_opt_1",
            targetAddress: "0x2005d16a84ceefa912d4e380cd32e7ff827875ea",
            conditionId: cid,
            assetAddress: candidateBToken, // Token "No" sur JD Vance, même si outcomeLabel initial était fallback "Yes"
            marketSlug: "will-jd-vance-win-2028",
            marketQuestion: "Will JD Vance win the 2028 Presidential Election?",
            outcomeLabel: "Yes",
            side: "BUY",
            targetPrice: 0.7,
            executedPrice: 0.7,
            slippagePercent: 0,
            shares: 10,
            costUsdc: 7,
            status: "FILLED",
            isDryRun: true,
            executedAt: 1796500000000,
        };

        const whaleInput: WhaleTradeRecord = {
            detectedTradeId: "det_opt_1",
            targetAddress: "0x2005d16a84ceefa912d4e380cd32e7ff827875ea",
            conditionId: cid,
            assetAddress: candidateBToken,
            marketSlug: "will-jd-vance-win-2028",
            marketQuestion: "Will JD Vance win the 2028 Presidential Election?",
            outcomeLabel: "Yes",
            side: "BUY",
            price: 0.7,
            sizeShares: 100,
            sizeUsdc: 70,
            detectedAt: 1796500000000,
            source: "POLYMARKET_API",
            isDryRun: true,
            botAction: "REPLICATED",
            botCostUsdc: 7,
            botShares: 10,
            intendedOrderUsdc: 7,
            intendedShares: 10,
            resolutionStatus: "OPEN",
        };

        const [recordedTrade, recordedWhale] = await Promise.all([
            tradesService.recordTrade(tradeInput),
            whaleService.recordWhaleTrade(whaleInput),
        ]);

        const enrichedTrade = recordedTrade as ExecutedTrade & {
            groupItemTitle?: string;
            eventTitle?: string;
        };
        const enrichedWhale = recordedWhale as WhaleTradeRecord & {
            groupItemTitle?: string;
            eventTitle?: string;
        };

        assertEquals(enrichedTrade.groupItemTitle, "JD Vance");
        assertEquals(enrichedTrade.eventTitle, "Presidential Election Winner 2028");
        assertEquals(enrichedTrade.outcomeLabel, "No");

        assertEquals(enrichedWhale.groupItemTitle, "JD Vance");
        assertEquals(enrichedWhale.eventTitle, "Presidential Election Winner 2028");
        assertEquals(enrichedWhale.outcomeLabel, "No");

        assertEquals(savedPositions.length, 1);
        assertEquals(savedPositions[0]?.groupItemTitle, "JD Vance");
        assertEquals(savedPositions[0]?.eventTitle, "Presidential Election Winner 2028");
        assertEquals(savedPositions[0]?.outcomeLabel, "No");
    } finally {
        globalThis.fetch = originalFetch;
    }
});

Deno.test("TradesService.findAll - inclut groupItemTitle et eventTitle dans la recherche", async () => {
    let capturedFilter: Record<string, unknown> = {};
    const mockTradeModel = {
        find: (filter: Record<string, unknown>) => {
            capturedFilter = filter;
            return {
                sort: () => ({
                    skip: () => ({
                        limit: () => ({
                            lean: () => ({
                                exec: () => Promise.resolve([]),
                            }),
                        }),
                    }),
                }),
            };
        },
        countDocuments: () => ({ exec: () => Promise.resolve(0) }),
    };

    const service = new TradesService(
        mockTradeModel as unknown as Model<TradeDocument>,
        {} as unknown as Model<TargetDocument>,
        {} as unknown as PositionsService,
        { broadcast: () => {} } as unknown as EventsGateway
    );

    await service.findAll({
        page: 1,
        limit: 20,
        search: "Draw",
        sortBy: "executedAt",
        sortOrder: "desc",
    });

    const orClauses = capturedFilter.$or as Array<Record<string, unknown>>;
    assertEquals(
        orClauses.some((clause) => "groupItemTitle" in clause),
        true
    );
    assertEquals(
        orClauses.some((clause) => "eventTitle" in clause),
        true
    );
});

Deno.test("buildPerformanceTimeline & buildPerformanceDashboard - propagent groupItemTitle et eventTitle sur les marqueurs", () => {
    const rawPoints = buildPerformanceTimeline({
        targets: [
            {
                address: "0x2005d16a84ceefa912d4e380cd32e7ff827875ea",
                alias: "RN1",
            },
        ],
        trades: [
            {
                tradeId: "tr-m1",
                detectedTradeId: "det-m1",
                targetAddress: "0x2005d16a84ceefa912d4e380cd32e7ff827875ea",
                conditionId: "0xc1",
                marketQuestion: "Will Real Madrid win on 2026-12-10?",
                eventTitle: "Real Madrid vs. Barcelona",
                groupItemTitle: "Real Madrid",
                outcomeLabel: "Yes",
                side: "BUY",
                executedPrice: 0.55,
                shares: 20,
                costUsdc: 11,
                status: "FILLED",
                executedAt: 1796500000000,
            },
        ],
        closedPositions: [],
        openPositions: [],
        whaleTrades: [],
        initialCapital: 1000,
    });

    const dashboard = buildPerformanceDashboard({
        rawPoints,
        targets: [
            {
                address: "0x2005d16a84ceefa912d4e380cd32e7ff827875ea",
                alias: "RN1",
            },
        ],
        query: {
            period: "ALL",
            targetAddress: "ALL",
            maxPoints: 100,
            maxMarkers: 20,
        },
        initialCapital: 1000,
    });

    const marker = dashboard.markers[0] as
        | ((typeof dashboard.markers)[number] & { groupItemTitle?: string; eventTitle?: string })
        | undefined;
    assertEquals(marker?.groupItemTitle, "Real Madrid");
    assertEquals(marker?.eventTitle, "Real Madrid vs. Barcelona");
    assertEquals(marker?.outcomeLabel, "Yes");
});
