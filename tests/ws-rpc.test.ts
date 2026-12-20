import "reflect-metadata";
import { assertEquals } from "jsr:@std/assert";
import type { Model } from "mongoose";
import { WebSocket as WsClient } from "ws";
import {
    generateAsymmetricKeyPairPem,
    importJwtKeyPair,
    signDashboardJwt,
} from "../src/common/utils/jwt.util.ts";
import { type ApiAuthConfig, AUTH_COOKIE_NAME } from "../src/config/env.config.ts";
import type { SystemLogDocument } from "../src/database/schemas/system-log.schema.ts";
import type { UserDocument } from "../src/database/schemas/user.schema.ts";
import type { UserSessionDocument } from "../src/database/schemas/user-session.schema.ts";
import { AuthService } from "../src/modules/auth/auth.service.ts";
import type { BotConfigService } from "../src/modules/config/config.service.ts";
import { DashboardWsService } from "../src/modules/gateway/dashboard-ws.service.ts";
import { EventsGateway } from "../src/modules/gateway/events.gateway.ts";
import { LogsService } from "../src/modules/logs/logs.service.ts";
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
    refreshTokenTtlSeconds: 2_592_000,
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
        updateOne: (filter: Record<string, unknown>, update: Record<string, unknown>) => {
            const target = sessions.find((s) => s.sessionId === filter.sessionId);
            if (target && update.$set) Object.assign(target, update.$set);
            return { exec: () => Promise.resolve({ modifiedCount: target ? 1 : 0 }) };
        },
    } as unknown as Model<UserSessionDocument>;

    return { userModel, sessionModel };
}

interface WsMsg {
    event?: string;
    requestId?: string;
    ok?: boolean;
    data?: unknown;
    error?: { code?: string; message?: string };
}

async function openWsClient(
    url: string,
    headers: Record<string, string>
): Promise<{
    socket: WsClient;
    messages: WsMsg[];
    waitForResponse: (requestId: string) => Promise<WsMsg>;
    closePromise: Promise<number>;
}> {
    const messages: WsMsg[] = [];
    const socket = new WsClient(url, { headers });
    const closePromise = new Promise<number>((resolve) => {
        socket.on("close", (code: number) => resolve(code));
    });
    await new Promise<void>((resolve, reject) => {
        socket.on("open", () => resolve());
        socket.on("error", reject);
    });
    socket.on("message", (raw: unknown) => {
        messages.push(JSON.parse(String(raw)) as WsMsg);
    });
    const waitForResponse = async (requestId: string): Promise<WsMsg> => {
        const deadline = Date.now() + 2000;
        while (Date.now() < deadline) {
            const found = messages.find((m) => m.requestId === requestId);
            if (found) return found;
            await new Promise((r) => setTimeout(r, 15));
        }
        throw new Error(`Timeout waiting for WS response ${requestId}`);
    };
    return { socket, messages, waitForResponse, closePromise };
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

Deno.test("EventsGateway & DashboardWsService - RBAC WS (guest, VIEWER, OPERATOR, ADMIN, revocation 4001 & log:created scoping)", async () => {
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

    let mutationCount = 0;
    let currentDryRun = true;

    const wsBridge = new DashboardWsService(
        gateway,
        {
            getVersions: () => ({
                api: "1.0.0",
                bot: null,
                shared: "1.0.0",
                botOnline: false,
                updatedAt: 1000,
            }),
        } as unknown as SystemService,
        {
            getMetrics: () =>
                Promise.resolve({
                    totalTradedVolumeUsdc: 0,
                    totalCopiedTrades: 0,
                    totalRejectedTrades: 0,
                    activePositionsCount: 0,
                    closedPositionsCount: 0,
                    initialCapitalUsdc: 1000,
                    totalInvestedUsdc: 0,
                    currentPositionsValueUsdc: 0,
                    unrealizedPnlUsdc: 0,
                    realizedPnlUsdc: 0,
                    dailyRealizedPnlUsdc: 0,
                    peakRealizedPnlUsdc: 0,
                    totalSettledPayoutUsdc: 0,
                    availableCashUsdc: 1000,
                    totalPortfolioValueUsdc: 1000,
                    activeTargetsCount: 0,
                }),
            getPerformanceHistory: () => Promise.resolve([]),
            getPerformanceHistoryDownsampled: () => Promise.resolve([]),
            getPerformanceDashboard: () =>
                Promise.resolve({
                    period: "ALL",
                    targetAddress: "ALL",
                    timeRange: { min: 0, max: 0 },
                    totalRawPoints: 0,
                    series: [],
                    markers: [],
                    rejectionSummary: {
                        totalRejected: 0,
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
            create: (dto: { alias: string; address: string }) => {
                mutationCount++;
                return Promise.resolve({ id: "507f1f77bcf86cd799439011", ...dto });
            },
            update: (id: string, dto: Record<string, unknown>) => {
                mutationCount++;
                return Promise.resolve({ id, ...dto });
            },
            delete: () => {
                mutationCount++;
                return Promise.resolve(true);
            },
        } as unknown as TargetsService,
        {
            findAll: () => Promise.resolve([]),
            findClosed: () => Promise.resolve([]),
            getClosedSummary: () =>
                Promise.resolve({
                    count: 0,
                    wins: 0,
                    losses: 0,
                    cancelled: 0,
                    totalInvestedUsdc: 0,
                    totalPayoutUsdc: 0,
                    totalPnlUsdc: 0,
                    winRatePercent: 0,
                    roiPercent: 0,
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
            requestPositionSync: () => {
                mutationCount++;
                return {
                    requested: false,
                    botOnline: false,
                    message: "offline",
                    requestedAt: Date.now(),
                };
            },
        } as unknown as PositionsService,
        {
            findAll: () =>
                Promise.resolve({ items: [], total: 0, page: 1, limit: 20, totalPages: 1 }),
            resetSimulation: () => {
                mutationCount++;
                return Promise.resolve({ success: true, deletedTradesCount: 0 });
            },
        } as unknown as TradesService,
        {
            getConfig: () => Promise.resolve({ dryRun: currentDryRun }),
            updateConfig: (dto: { dryRun?: boolean }) => {
                mutationCount++;
                if (dto.dryRun !== undefined) currentDryRun = dto.dryRun;
                return Promise.resolve({ dryRun: currentDryRun, ...dto });
            },
            adjustVirtualWallet: () => {
                mutationCount++;
                return Promise.resolve({
                    success: true,
                    simulatedBalanceUsdc: 1000,
                    availableCashUsdc: 1000,
                });
            },
        } as unknown as BotConfigService
    );
    wsBridge.onModuleInit();

    const stubLogModel = {
        create: (doc: Record<string, unknown>) => {
            const stored = { _id: `wslog_${Date.now()}`, ...doc };
            return Promise.resolve({ ...stored, toObject: () => stored });
        },
        insertMany: (docs: Array<Record<string, unknown>>) =>
            Promise.resolve(docs.map((d, i) => ({ _id: `wslog_b_${i}`, ...d }))),
    } as unknown as Model<SystemLogDocument>;
    const logsService = new LogsService(stubLogModel, gateway);

    const boundPort = await gateway.whenReady();
    const { accessToken: adminToken } = await authService.setupInitialAdmin(
        { username: "wsadmin", password: "Correct$Horse2026!" },
        { ipAddress: "127.0.0.1" }
    );

    const keyPair = await importJwtKeyPair(KEYS.privateKeyPem, KEYS.publicKeyPem);
    const opUser = await userModel.create({
        username: "wsop",
        passwordHash: "h",
        role: "OPERATOR",
        isActive: true,
    });
    const viewerUser = await userModel.create({
        username: "wsviewer",
        passwordHash: "h",
        role: "VIEWER",
        isActive: true,
    });
    const opUserId = String((opUser as { _id?: unknown })._id ?? "u_2");
    const viewerUserId = String((viewerUser as { _id?: unknown })._id ?? "u_3");
    await sessionModel.create({
        sessionId: "ws_op_sid",
        userId: opUserId,
        jti: "jti_op",
        expiresAt: new Date(Date.now() + 3600_000),
        revokedAt: null,
    });
    await sessionModel.create({
        sessionId: "ws_viewer_sid",
        userId: viewerUserId,
        jti: "jti_view",
        expiresAt: new Date(Date.now() + 3600_000),
        revokedAt: null,
    });
    const { token: operatorToken } = await signDashboardJwt(keyPair, 3600, {
        sub: opUserId,
        username: "wsop",
        userRole: "OPERATOR",
        sid: "ws_op_sid",
    });
    const { token: viewerToken } = await signDashboardJwt(keyPair, 3600, {
        sub: viewerUserId,
        username: "wsviewer",
        userRole: "VIEWER",
        sid: "ws_viewer_sid",
    });
    const { token: expiredToken } = await signDashboardJwt(
        keyPair,
        60,
        {
            sub: opUserId,
            username: "wsop",
            userRole: "ADMIN",
            sid: "expired_sid",
        },
        Math.floor(Date.now() / 1000) - 3600
    );

    const guestConn = await openWsClient(`ws://127.0.0.1:${boundPort}/ws`, {
        Origin: "http://localhost:5173",
    });
    const expiredCookieGuestConn = await openWsClient(`ws://127.0.0.1:${boundPort}/ws`, {
        Origin: "http://localhost:5173",
        Cookie: `${AUTH_COOKIE_NAME}=${encodeURIComponent(expiredToken)}`,
    });
    const viewerConn = await openWsClient(`ws://127.0.0.1:${boundPort}/ws`, {
        Origin: "http://localhost:5173",
        Cookie: `${AUTH_COOKIE_NAME}=${encodeURIComponent(viewerToken)}`,
    });
    const operatorConn = await openWsClient(`ws://127.0.0.1:${boundPort}/ws`, {
        Origin: "http://localhost:5173",
        Cookie: `${AUTH_COOKIE_NAME}=${encodeURIComponent(operatorToken)}`,
    });
    const adminConn = await openWsClient(`ws://127.0.0.1:${boundPort}/ws`, {
        Origin: "http://localhost:5173",
        Cookie: `${AUTH_COOKIE_NAME}=${encodeURIComponent(adminToken)}`,
    });
    const botConn = await openWsClient(`ws://127.0.0.1:${boundPort}/?role=bot`, {
        "x-bot-api-key": TEST_CONFIG.botInternalApiKey,
    });

    try {
        // 1. Guest (no cookie & expired cookie) autorisé sur lectures publiques, bloqué UNAUTHORIZED sur mutations
        for (const [idx, action] of (
            ["metrics:get", "targets:list", "positions:list", "config:get", "trades:list"] as const
        ).entries()) {
            const reqId = `guest-read-${idx}`;
            guestConn.socket.send(
                JSON.stringify({ event: "ws:request", requestId: reqId, action })
            );
            const resp = await guestConn.waitForResponse(reqId);
            assertEquals(resp.ok, true, `Guest should read ${action}`);
        }

        expiredCookieGuestConn.socket.send(
            JSON.stringify({ event: "ws:request", requestId: "exp-read", action: "metrics:get" })
        );
        assertEquals((await expiredCookieGuestConn.waitForResponse("exp-read")).ok, true);

        for (const [idx, [action, data]] of (
            [
                [
                    "targets:create",
                    { address: "0x4bfb41d5b3570defd03c39a9a4d8de6bd8b8982e", alias: "W1" },
                ],
                ["config:update", { fixedTradeAmountUsdc: 20 }],
                ["config:wallet-deposit", { amountUsdc: 50 }],
                ["positions:sync-request", undefined],
                ["trades:reset-simulation", undefined],
            ] as const
        ).entries()) {
            const reqId = `guest-mut-${idx}`;
            guestConn.socket.send(
                JSON.stringify({
                    event: "ws:request",
                    requestId: reqId,
                    action,
                    ...(data ? { data } : {}),
                })
            );
            const resp = await guestConn.waitForResponse(reqId);
            assertEquals(resp.ok, false);
            assertEquals(resp.error?.code, "UNAUTHORIZED");
        }
        assertEquals(mutationCount, 0);

        // 2. VIEWER autorisé en lecture, bloqué FORBIDDEN sur mutations
        viewerConn.socket.send(
            JSON.stringify({ event: "ws:request", requestId: "v-read", action: "metrics:get" })
        );
        assertEquals((await viewerConn.waitForResponse("v-read")).ok, true);

        viewerConn.socket.send(
            JSON.stringify({
                event: "ws:request",
                requestId: "v-mut",
                action: "targets:create",
                data: { address: "0x4bfb41d5b3570defd03c39a9a4d8de6bd8b8982e", alias: "W1" },
            })
        );
        const viewerMutResp = await viewerConn.waitForResponse("v-mut");
        assertEquals(viewerMutResp.ok, false);
        assertEquals(viewerMutResp.error?.code, "FORBIDDEN");
        assertEquals(mutationCount, 0);

        // 3. OPERATOR autorisé sur targets:create & config:update normal, bloqué FORBIDDEN sur toggle dryRun
        operatorConn.socket.send(
            JSON.stringify({
                event: "ws:request",
                requestId: "op-create",
                action: "targets:create",
                data: { address: "0x4bfb41d5b3570defd03c39a9a4d8de6bd8b8982e", alias: "W1" },
            })
        );
        assertEquals((await operatorConn.waitForResponse("op-create")).ok, true);

        operatorConn.socket.send(
            JSON.stringify({
                event: "ws:request",
                requestId: "op-cfg-ok",
                action: "config:update",
                data: { fixedTradeAmountUsdc: 35 },
            })
        );
        assertEquals((await operatorConn.waitForResponse("op-cfg-ok")).ok, true);

        operatorConn.socket.send(
            JSON.stringify({
                event: "ws:request",
                requestId: "op-dryrun",
                action: "config:update",
                data: { dryRun: false },
            })
        );
        const opDryRunResp = await operatorConn.waitForResponse("op-dryrun");
        assertEquals(opDryRunResp.ok, false);
        assertEquals(opDryRunResp.error?.code, "FORBIDDEN");
        assertEquals(currentDryRun, true);

        // 4. ADMIN autorisé sur toggle dryRun
        adminConn.socket.send(
            JSON.stringify({
                event: "ws:request",
                requestId: "adm-dryrun",
                action: "config:update",
                data: { dryRun: false },
            })
        );
        const admDryRunResp = await adminConn.waitForResponse("adm-dryrun");
        assertEquals(admDryRunResp.ok, true);
        assertEquals(currentDryRun, false);

        // 5. Diffusion publique reçue par guest vs log:created scoped par rôle (jamais guest/VIEWER, AUTH jamais OPERATOR)
        gateway.broadcast("metrics:updated", { totalPortfolioValueUsdc: 1444 });
        await logsService.record({
            level: "INFO",
            source: "API",
            category: "TEST_API_LOG",
            message: "Public API operational log",
        });
        await logsService.record({
            level: "WARN",
            source: "AUTH",
            category: "TEST_AUTH_LOG",
            message: "Sensitive auth log",
        });

        await new Promise((r) => setTimeout(r, 80));

        assertEquals(
            guestConn.messages.some((m) => m.event === "metrics:updated"),
            true
        );
        const hasLog = (msgs: WsMsg[], category: string) =>
            msgs.some(
                (m) =>
                    m.event === "log:created" &&
                    (m.data as { category?: string } | undefined)?.category === category
            );

        assertEquals(hasLog(guestConn.messages, "TEST_API_LOG"), false);
        assertEquals(hasLog(guestConn.messages, "TEST_AUTH_LOG"), false);
        assertEquals(hasLog(viewerConn.messages, "TEST_API_LOG"), false);
        assertEquals(hasLog(viewerConn.messages, "TEST_AUTH_LOG"), false);
        assertEquals(hasLog(botConn.messages, "TEST_API_LOG"), false);
        assertEquals(hasLog(botConn.messages, "TEST_AUTH_LOG"), false);

        assertEquals(hasLog(operatorConn.messages, "TEST_API_LOG"), true);
        assertEquals(hasLog(operatorConn.messages, "TEST_AUTH_LOG"), false);

        assertEquals(hasLog(adminConn.messages, "TEST_API_LOG"), true);
        assertEquals(hasLog(adminConn.messages, "TEST_AUTH_LOG"), true);

        // 6. Révocation de session en cours de connexion -> UNAUTHORIZED + fermeture 4001
        await authService.revokeSession(viewerUserId, "ws_viewer_sid");
        viewerConn.socket.send(
            JSON.stringify({ event: "ws:request", requestId: "v-revoked", action: "metrics:get" })
        );
        const revokedResp = await viewerConn.waitForResponse("v-revoked");
        assertEquals(revokedResp.ok, false);
        assertEquals(revokedResp.error?.code, "UNAUTHORIZED");
        assertEquals(await viewerConn.closePromise, 4001);
        // 7. registerRpcHandler({ allowedRoles: [] }) échoue fermé (fail-closed)
        let closedHandlerCalls = 0;
        gateway.registerRpcHandler(
            "internal:locked",
            () => {
                closedHandlerCalls++;
                return { ok: true };
            },
            { allowedRoles: [] }
        );
        guestConn.socket.send(
            JSON.stringify({
                event: "ws:request",
                requestId: "locked-guest",
                action: "internal:locked",
            })
        );
        const lockedGuestResp = await guestConn.waitForResponse("locked-guest");
        assertEquals(lockedGuestResp.ok, false);
        assertEquals(lockedGuestResp.error?.code, "UNAUTHORIZED");

        adminConn.socket.send(
            JSON.stringify({
                event: "ws:request",
                requestId: "locked-admin",
                action: "internal:locked",
            })
        );
        const lockedAdminResp = await adminConn.waitForResponse("locked-admin");
        assertEquals(lockedAdminResp.ok, false);
        assertEquals(lockedAdminResp.error?.code, "FORBIDDEN");
        assertEquals(closedHandlerCalls, 0);
    } finally {
        guestConn.socket.close();
        expiredCookieGuestConn.socket.close();
        viewerConn.socket.close();
        operatorConn.socket.close();
        adminConn.socket.close();
        botConn.socket.close();
        await new Promise((r) => setTimeout(r, 40));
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
