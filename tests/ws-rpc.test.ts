import "reflect-metadata";
import { assertEquals } from "jsr:@std/assert";
import type { Model } from "mongoose";
import { WebSocket as WsClient } from "ws";
import { generateAsymmetricKeyPairPem } from "../src/common/utils/jwt.util.ts";
import { type ApiAuthConfig, AUTH_COOKIE_NAME } from "../src/config/env.config.ts";
import type { UserDocument } from "../src/database/schemas/user.schema.ts";
import type { UserSessionDocument } from "../src/database/schemas/user-session.schema.ts";
import { AuthService } from "../src/modules/auth/auth.service.ts";
import type { BotConfigService } from "../src/modules/config/config.service.ts";
import { DashboardWsService } from "../src/modules/gateway/dashboard-ws.service.ts";
import { EventsGateway } from "../src/modules/gateway/events.gateway.ts";
import type { MetricsService } from "../src/modules/metrics/metrics.service.ts";
import type { PositionsService } from "../src/modules/positions/positions.service.ts";
import type { SystemService } from "../src/modules/system/system.service.ts";
import type { TargetsService } from "../src/modules/targets/targets.service.ts";
import type { TradesService } from "../src/modules/trades/trades.service.ts";

const KEYS = await generateAsymmetricKeyPairPem("EdDSA");
const TEST_CONFIG = {
    jwtPrivateKey: KEYS.privateKeyPem,
    jwtPublicKey: KEYS.publicKeyPem,
    botInternalApiKey: "ws-rpc-bot-key",
    jwtTtlSeconds: 3600,
    cookieSecure: "auto" as const,
} satisfies ApiAuthConfig;

function createWsAuthModels(): {
    userModel: Model<UserDocument>;
    sessionModel: Model<UserSessionDocument>;
} {
    const users: Array<Record<string, unknown>> = [];
    const sessions: Array<Record<string, unknown>> = [];
    const matchById = (arr: Array<Record<string, unknown>>, id: string) =>
        arr.find((d) => String(d._id) === String(id)) ?? null;

    const userModel = {
        countDocuments: () => ({ exec: () => Promise.resolve(users.length) }),
        findById: (id: string) => ({
            lean: () => ({ exec: () => Promise.resolve(matchById(users, id)) }),
        }),
        findOne: (filter: Record<string, unknown>) => ({
            lean: () => ({
                exec: () =>
                    Promise.resolve(
                        users.find((u) => {
                            const ors = filter.$or as Array<Record<string, unknown>> | undefined;
                            if (ors) {
                                return ors.some(
                                    (c) =>
                                        (c.username !== undefined && u.username === c.username) ||
                                        (c.email !== undefined && u.email === c.email)
                                );
                            }
                            return u.username === filter.username;
                        }) ?? null
                    ),
            }),
        }),
        create: (doc: Record<string, unknown>) => {
            const saved = {
                _id: `u_${users.length + 1}`,
                ...doc,
                createdAt: new Date(),
                updatedAt: new Date(),
            };
            users.push(saved);
            return Promise.resolve({ ...saved, toObject: () => saved });
        },
        updateOne: (filter: Record<string, unknown>, update: Record<string, unknown>) => {
            const target = users.find((u) => String(u._id) === String(filter._id));
            if (target && update.$set) Object.assign(target, update.$set);
            return { exec: () => Promise.resolve({ modifiedCount: target ? 1 : 0 }) };
        },
    } as unknown as Model<UserDocument>;

    const sessionModel = {
        findOne: (filter: Record<string, unknown>) => ({
            lean: () => ({
                exec: () =>
                    Promise.resolve(sessions.find((s) => s.sessionId === filter.sessionId) ?? null),
            }),
        }),
        create: (doc: Record<string, unknown>) => {
            const saved = {
                _id: `s_${sessions.length + 1}`,
                ...doc,
                createdAt: new Date(),
                updatedAt: new Date(),
            };
            sessions.push(saved);
            return Promise.resolve({ ...saved, toObject: () => saved });
        },
        updateOne: () => ({ exec: () => Promise.resolve({ modifiedCount: 1 }) }),
    } as unknown as Model<UserSessionDocument>;

    return { userModel, sessionModel };
}

Deno.test("DashboardWsService & EventsGateway - RPC complet, validation Zod, blocage bot et push réactif sans HTTP", async () => {
    const prevPort = Deno.env.get("WS_PORT");
    const prevHost = Deno.env.get("WS_HOST");
    const prevCors = Deno.env.get("CORS_ORIGIN");
    Deno.env.set("WS_PORT", "0");
    Deno.env.set("WS_HOST", "127.0.0.1");
    Deno.env.set("CORS_ORIGIN", "http://localhost:5173");

    const { userModel, sessionModel } = createWsAuthModels();
    const authService = new AuthService(TEST_CONFIG, userModel, sessionModel);
    await authService.onModuleInit();
    const gateway = new EventsGateway(authService);
    gateway.onModuleInit();

    let currentPortfolioValue = 1200;
    let metricsCalls = 0;

    const wsBridge = new DashboardWsService(
        gateway,
        {
            getVersions: () => ({
                api: "1.0.0",
                bot: "1.0.0",
                shared: "1.0.0",
                botOnline: true,
                updatedAt: 1000,
            }),
        } as unknown as SystemService,
        {
            getMetrics: () => {
                metricsCalls++;
                return Promise.resolve({
                    totalTradedVolumeUsdc: 500,
                    totalCopiedTrades: 5,
                    totalRejectedTrades: 1,
                    activePositionsCount: 2,
                    closedPositionsCount: 3,
                    initialCapitalUsdc: 1000,
                    totalInvestedUsdc: 200,
                    currentPositionsValueUsdc: 250,
                    unrealizedPnlUsdc: 50,
                    realizedPnlUsdc: 150,
                    dailyRealizedPnlUsdc: 20,
                    peakRealizedPnlUsdc: 150,
                    totalSettledPayoutUsdc: 300,
                    availableCashUsdc: 950,
                    totalPortfolioValueUsdc: currentPortfolioValue,
                    activeTargetsCount: 1,
                });
            },
            getPerformanceHistory: () => Promise.resolve([]),
            getPerformanceHistoryDownsampled: () => Promise.resolve([]),
            getPerformanceDashboard: () =>
                Promise.resolve({
                    period: "ALL",
                    targetAddress: "ALL",
                    timeRange: { min: 1000, max: 1000 },
                    totalRawPoints: 1,
                    series: [
                        {
                            timestamp: 1000,
                            botPnlUsdc: 150,
                            counterfactualPnlUsdc: 150,
                            whalePnlUsdc: 200,
                            portfolioValueUsdc: currentPortfolioValue,
                            botInvestedUsdc: 200,
                            whaleInvestedUsdc: 200,
                            botCumulativeInvestedUsdc: 200,
                            whaleCumulativeInvestedUsdc: 200,
                        },
                    ],
                    markers: [],
                    rejectionSummary: {
                        totalRejected: 1,
                        missedGainsUsdc: 0,
                        avoidedLossesUsdc: 0,
                        netImpactUsdc: 0,
                        byCategory: [],
                    },
                    byTarget: [],
                }),
            getPeriodSummary: () =>
                Promise.resolve({
                    items: [],
                    total: 0,
                    page: 1,
                    limit: 20,
                    totalPages: 1,
                    totals: {
                        count: 0,
                        wins: 0,
                        losses: 0,
                        cancelled: 0,
                        totalInvestedUsdc: 0,
                        totalPayoutUsdc: 0,
                        totalPnlUsdc: 0,
                        winRatePercent: 0,
                        roiPercent: 0,
                    },
                    bestPeriod: null,
                    worstPeriod: null,
                    avgNetPnlPerPeriod: 0,
                }),
        } as unknown as MetricsService,
        {
            findAll: () => Promise.resolve([]),
            create: (dto: { alias: string; address: string }) =>
                Promise.resolve({ id: "507f1f77bcf86cd799439011", ...dto }),
            update: (id: string, dto: Record<string, unknown>) => Promise.resolve({ id, ...dto }),
            delete: () => Promise.resolve(true),
        } as unknown as TargetsService,
        {
            findAll: () => Promise.resolve([]),
            findClosed: () => Promise.resolve([]),
            getClosedSummary: () =>
                Promise.resolve({
                    count: 1,
                    wins: 1,
                    losses: 0,
                    cancelled: 0,
                    totalInvestedUsdc: 50,
                    totalPayoutUsdc: 100,
                    totalPnlUsdc: 50,
                    winRatePercent: 100,
                    roiPercent: 100,
                }),
            findClosedPaginated: () =>
                Promise.resolve({
                    items: [],
                    total: 0,
                    page: 1,
                    limit: 20,
                    totalPages: 1,
                    totals: {
                        count: 0,
                        wins: 0,
                        losses: 0,
                        cancelled: 0,
                        totalInvestedUsdc: 0,
                        totalPayoutUsdc: 0,
                        totalPnlUsdc: 0,
                        winRatePercent: 0,
                        roiPercent: 0,
                    },
                }),
            requestPositionSync: () => ({
                requested: false,
                botOnline: false,
                message: "offline",
                requestedAt: Date.now(),
            }),
        } as unknown as PositionsService,
        {
            findAll: () =>
                Promise.resolve({ items: [], total: 0, page: 1, limit: 20, totalPages: 1 }),
            resetSimulation: () => Promise.resolve({ success: true, deletedTradesCount: 0 }),
        } as unknown as TradesService,
        {
            getConfig: () => Promise.resolve({ dryRun: true }),
            updateConfig: (dto: Record<string, unknown>) => Promise.resolve(dto),
            adjustVirtualWallet: () =>
                Promise.resolve({
                    success: true,
                    simulatedBalanceUsdc: 1000,
                    availableCashUsdc: 1000,
                }),
        } as unknown as BotConfigService
    );
    wsBridge.onModuleInit();

    const boundPort = await gateway.whenReady();
    const { accessToken } = await authService.setupInitialAdmin(
        { username: "wsrpcadmin", password: "WsRpc$Password2026!" },
        { ipAddress: "ws-rpc-test" }
    );

    try {
        const receivedMessages: Array<{
            event?: string;
            requestId?: string;
            ok?: boolean;
            data?: unknown;
            error?: { code?: string };
        }> = [];
        const ws = new WsClient(`ws://127.0.0.1:${boundPort}/ws`, {
            headers: {
                Origin: "http://localhost:5173",
                Cookie: `${AUTH_COOKIE_NAME}=${encodeURIComponent(accessToken)}`,
            },
        });

        await new Promise<void>((resolve, reject) => {
            ws.on("open", () => resolve());
            ws.on("error", reject);
        });

        ws.on("message", (raw: unknown) => {
            receivedMessages.push(JSON.parse(String(raw)));
        });

        // 1. RPC system:versions + RPC validation error (bad ObjectId on targets:delete)
        ws.send(
            JSON.stringify({ event: "ws:request", requestId: "req-1", action: "system:versions" })
        );
        ws.send(
            JSON.stringify({
                event: "ws:request",
                requestId: "req-bad-id",
                action: "targets:delete",
                data: { id: "not-object-id" },
            })
        );
        ws.send(
            JSON.stringify({
                event: "ws:subscribe",
                data: {
                    overviewActive: true,
                    performanceDashboard: { period: "24H", maxPoints: 100, maxMarkers: 30 },
                },
            })
        );

        await new Promise((r) => setTimeout(r, 80));

        const sysResp = receivedMessages.find((m) => m.requestId === "req-1");
        assertEquals(sysResp?.ok, true);
        assertEquals((sysResp?.data as { api?: string })?.api, "1.0.0");

        const badIdResp = receivedMessages.find((m) => m.requestId === "req-bad-id");
        assertEquals(badIdResp?.ok, false);
        assertEquals(badIdResp?.error?.code, "BadRequestException");

        // 2. Push réactif sur broadcast position:closed -> pousse metrics:updated, performance-dashboard:updated et closed-summaries:updated
        currentPortfolioValue = 1350;
        gateway.broadcast("position:closed", { conditionId: "0x1" });

        await new Promise((r) => setTimeout(r, 180));

        const pushedMetrics = receivedMessages.find(
            (m) =>
                m.event === "metrics:updated" &&
                (m.data as { totalPortfolioValueUsdc?: number })?.totalPortfolioValueUsdc === 1350
        );
        const pushedDash = receivedMessages.find(
            (m) => m.event === "performance-dashboard:updated"
        );
        const pushedSummaries = receivedMessages.find(
            (m) => m.event === "closed-summaries:updated"
        );

        assertEquals(Boolean(pushedMetrics), true);
        assertEquals(Boolean(pushedDash), true);
        assertEquals(Boolean(pushedSummaries), true);
        assertEquals(metricsCalls >= 1, true);

        // 3. Un socket bot NE DOIT PAS pouvoir invoquer ws:request
        const botCloseCode = await new Promise<number>((resolve, reject) => {
            const botWs = new WsClient(`ws://127.0.0.1:${boundPort}/?role=bot`, {
                headers: { "x-bot-api-key": TEST_CONFIG.botInternalApiKey },
            });
            botWs.on("open", () => {
                botWs.send(
                    JSON.stringify({
                        event: "ws:request",
                        requestId: "bot-req",
                        action: "metrics:get",
                    })
                );
            });
            botWs.on("close", (code: number) => resolve(code));
            botWs.on("error", reject);
        });
        assertEquals(botCloseCode, 1008);

        ws.close();
        await new Promise((r) => setTimeout(r, 30));
    } finally {
        wsBridge.onModuleDestroy();
        gateway.onModuleDestroy();
        if (prevPort !== undefined) Deno.env.set("WS_PORT", prevPort);
        else Deno.env.delete("WS_PORT");
        if (prevHost !== undefined) Deno.env.set("WS_HOST", prevHost);
        else Deno.env.delete("WS_HOST");
        if (prevCors !== undefined) Deno.env.set("CORS_ORIGIN", prevCors);
        else Deno.env.delete("CORS_ORIGIN");
    }
});
