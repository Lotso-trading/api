import "reflect-metadata";
import { assertEquals, assertRejects } from "jsr:@std/assert";
import {
    type ExecutedTrade,
    type OpenPosition,
    WebNotificationSchema as SharedWebNotificationSchema,
    type WebNotification,
    WebNotificationsListResponseSchema,
    WebNotificationsQuerySchema,
} from "@lotso-trading/shared";
import {
    BadRequestException,
    ForbiddenException,
    Global,
    Module,
    NotFoundException,
    UnauthorizedException,
} from "@nestjs/common";
import { APP_GUARD, HttpAdapterHost, NestFactory, Reflector } from "@nestjs/core";
import { getConnectionToken } from "@nestjs/mongoose";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import type { Model } from "mongoose";
import { ALLOWED_ROLES_KEY } from "../src/common/decorators/auth.decorator.ts";
import { HttpExceptionFilter } from "../src/common/filters/http-exception.filter.ts";
import { AuthGuard, type RequestWithAuth } from "../src/common/guards/auth.guard.ts";
import { TransformInterceptor } from "../src/common/interceptors/transform.interceptor.ts";
import { ParseObjectIdPipe } from "../src/common/pipes/parse-object-id.pipe.ts";
import { ZodValidationPipe } from "../src/common/pipes/zod-validation.pipe.ts";
import { deriveEncryptionKey, encryptSecret } from "../src/common/utils/crypto-secrets.util.ts";
import { generateAsymmetricKeyPairPem } from "../src/common/utils/jwt.util.ts";
import { ConfigModel } from "../src/database/schemas/config.schema.ts";
import { type PositionDocument, PositionModel } from "../src/database/schemas/position.schema.ts";
import { SystemConfigModel } from "../src/database/schemas/system-config.schema.ts";
import { SystemLogModel } from "../src/database/schemas/system-log.schema.ts";
import { type TargetDocument, TargetModel } from "../src/database/schemas/target.schema.ts";
import { type TradeDocument, TradeModel } from "../src/database/schemas/trade.schema.ts";
import { type UserDocument, UserModel } from "../src/database/schemas/user.schema.ts";
import { UserSessionModel } from "../src/database/schemas/user-session.schema.ts";
import {
    type WebNotificationDocument,
    WebNotificationModel,
    WebNotificationSchema,
} from "../src/database/schemas/web-notification.schema.ts";
import { WhaleTradeModel } from "../src/database/schemas/whale-trade.schema.ts";
import { AuthModule } from "../src/modules/auth/auth.module.ts";
import { AuthService } from "../src/modules/auth/auth.service.ts";
import { ConfigModule } from "../src/modules/config/config.module.ts";
import { DashboardWsModule } from "../src/modules/gateway/dashboard-ws.module.ts";
import type { EventsGateway, UserSocketPrincipal } from "../src/modules/gateway/events.gateway.ts";
import { EventsModule } from "../src/modules/gateway/events.module.ts";
import { LogsModule } from "../src/modules/logs/logs.module.ts";
import { MetricsModule } from "../src/modules/metrics/metrics.module.ts";
import { DiscordNotifierService } from "../src/modules/notifications/discord-notifier.service.ts";
import { NotificationsModule } from "../src/modules/notifications/notifications.module.ts";
import { PositionsModule } from "../src/modules/positions/positions.module.ts";
import { PositionsService } from "../src/modules/positions/positions.service.ts";
import { SystemModule } from "../src/modules/system/system.module.ts";
import { SystemConfigModule } from "../src/modules/system-config/system-config.module.ts";
import type { SystemConfigService } from "../src/modules/system-config/system-config.service.ts";
import { TargetsModule } from "../src/modules/targets/targets.module.ts";
import type { TargetsService } from "../src/modules/targets/targets.service.ts";
import { TradesModule } from "../src/modules/trades/trades.module.ts";
import { TradesService } from "../src/modules/trades/trades.service.ts";
import { UsersModule } from "../src/modules/users/users.module.ts";
import { WebNotificationsController } from "../src/modules/web-notifications/web-notifications.controller.ts";
import { WebNotificationsModule } from "../src/modules/web-notifications/web-notifications.module.ts";
import { WebNotificationsService } from "../src/modules/web-notifications/web-notifications.service.ts";
import { WhaleTradesModule } from "../src/modules/whale-trades/whale-trades.module.ts";

const WHALE_ADDR = "0x1111111111111111111111111111111111111111";
const CONDITION_ID = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const SAMPLE_HEX_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

function findSchemaIndex(
    schemaIndexes: Array<[Record<string, unknown>, Record<string, unknown>]>,
    expectedKeys: Record<string, number>
): Record<string, unknown> | undefined {
    const expectedJson = JSON.stringify(expectedKeys);
    const match = schemaIndexes.find(([keys]) => JSON.stringify(keys) === expectedJson);
    return match?.[1];
}

function createInMemoryWebNotificationModel() {
    const docs: Array<Record<string, unknown>> = [];
    let seq = 1;

    const matchesFilter = (
        doc: Record<string, unknown>,
        filter: Record<string, unknown>
    ): boolean => {
        for (const [k, v] of Object.entries(filter)) {
            if (k === "readByUserIds" && v && typeof v === "object" && "$ne" in v) {
                const excludedUser = String((v as { $ne: unknown }).$ne);
                const readers = Array.isArray(doc.readByUserIds)
                    ? doc.readByUserIds.map(String)
                    : [];
                if (readers.includes(excludedUser)) return false;
                continue;
            }
            if (doc[k] !== v) return false;
        }
        return true;
    };

    const model = {
        docs,
        create: (payload: Record<string, unknown>) => {
            if (typeof payload.dedupKey === "string") {
                const dup = docs.find((d) => d.dedupKey === payload.dedupKey);
                if (dup) {
                    const dupErr = Object.assign(new Error("E11000 duplicate key error"), {
                        code: 11000,
                        name: "MongoServerError",
                    });
                    return Promise.reject(dupErr);
                }
            }
            const id = `507f1f77bcf86cd799439${String(seq++).padStart(3, "0")}`;
            const stored = {
                readByUserIds: [],
                ...structuredClone(payload),
                _id: id,
            };
            docs.push(stored);
            return Promise.resolve({
                ...structuredClone(stored),
                toObject: () => structuredClone(stored),
            });
        },
        findOne: (filter: Record<string, unknown>) => ({
            lean: () => ({
                exec: () => {
                    const found = docs.find((d) => matchesFilter(d, filter));
                    return Promise.resolve(found ? structuredClone(found) : null);
                },
            }),
        }),
        find: (filter: Record<string, unknown>) => {
            const matched = docs.filter((d) => matchesFilter(d, filter));
            return {
                sort: (sortSpec: Record<string, number>) => {
                    const sorted = [...matched].sort((a, b) => {
                        const dir = sortSpec.createdAt === 1 ? 1 : -1;
                        return (Number(a.createdAt ?? 0) - Number(b.createdAt ?? 0)) * dir;
                    });
                    return {
                        skip: (skip: number) => ({
                            limit: (limit: number) => ({
                                lean: () => ({
                                    exec: () =>
                                        Promise.resolve(
                                            sorted
                                                .slice(skip, skip + limit)
                                                .map((d) => structuredClone(d))
                                        ),
                                }),
                            }),
                        }),
                    };
                },
            };
        },
        countDocuments: (filter: Record<string, unknown>) => ({
            exec: () => Promise.resolve(docs.filter((d) => matchesFilter(d, filter)).length),
        }),
        findByIdAndUpdate: (id: string, update: { $addToSet?: { readByUserIds?: string } }) => ({
            lean: () => ({
                exec: () => {
                    const found = docs.find((d) => String(d._id) === id);
                    if (!found) return Promise.resolve(null);
                    const addUser = update.$addToSet?.readByUserIds;
                    if (addUser) {
                        const readers = Array.isArray(found.readByUserIds)
                            ? found.readByUserIds.map(String)
                            : [];
                        if (!readers.includes(addUser)) {
                            readers.push(addUser);
                        }
                        found.readByUserIds = readers;
                    }
                    return Promise.resolve(structuredClone(found));
                },
            }),
        }),
        updateMany: (
            filter: Record<string, unknown>,
            update: { $addToSet?: { readByUserIds?: string } }
        ) => ({
            exec: () => {
                let modifiedCount = 0;
                const addUser = update.$addToSet?.readByUserIds;
                for (const doc of docs) {
                    if (!matchesFilter(doc, filter)) continue;
                    if (addUser) {
                        const readers = Array.isArray(doc.readByUserIds)
                            ? doc.readByUserIds.map(String)
                            : [];
                        if (!readers.includes(addUser)) {
                            readers.push(addUser);
                            doc.readByUserIds = readers;
                            modifiedCount++;
                        }
                    }
                }
                return Promise.resolve({ modifiedCount });
            },
        }),
    };

    return model;
}

function makeSampleTrade(overrides: Partial<ExecutedTrade> = {}): ExecutedTrade {
    return {
        id: "trade_notif_1",
        detectedTradeId: "det_notif_1",
        targetAddress: WHALE_ADDR,
        conditionId: CONDITION_ID,
        assetAddress: "123456789",
        marketSlug: "btc-100k",
        marketQuestion: "Will BTC hit 100k?",
        outcomeLabel: "Yes",
        side: "BUY",
        targetPrice: 0.55,
        executedPrice: 0.56,
        slippagePercent: 1.8,
        shares: 25,
        costUsdc: 14,
        status: "FILLED",
        isDryRun: false,
        executedAt: 1_765_100_000_000,
        ...overrides,
    };
}

function makeSamplePosition(overrides: Partial<OpenPosition> = {}): OpenPosition {
    return {
        id: "pos_notif_1",
        conditionId: CONDITION_ID,
        assetAddress: "123456789",
        marketSlug: "btc-100k",
        marketQuestion: "Will BTC hit 100k?",
        outcomeLabel: "Yes",
        status: "CLOSED",
        closeReason: "RESOLVED_WIN",
        settledPayoutUsdc: 50,
        realizedPnlUsdc: 25,
        totalShares: 50,
        avgEntryPrice: 0.5,
        totalInvestedUsdc: 25,
        currentMarketPrice: 1.0,
        currentMarketValueUsdc: 50,
        unrealizedPnlUsdc: 0,
        unrealizedPnlPercent: 0,
        targetAddress: WHALE_ADDR,
        isDryRun: false,
        openedAt: 1_765_000_000_000,
        updatedAt: 1_765_100_000_000,
        closedAt: 1_765_100_000_000,
        ...overrides,
    };
}

Deno.test("WebNotificationSchema - déclare les index requis (createdAt, dedupKey unique sparse, TTL 30j)", () => {
    const indexes = WebNotificationSchema.indexes();
    assertEquals(findSchemaIndex(indexes, { createdAt: -1 }) !== undefined, true);
    assertEquals(findSchemaIndex(indexes, { category: 1, createdAt: -1 }) !== undefined, true);

    const dedupIdx = findSchemaIndex(indexes, { dedupKey: 1 });
    assertEquals(dedupIdx?.unique, true);
    assertEquals(dedupIdx?.sparse, true);

    const ttlIdx = findSchemaIndex(indexes, { createdAtDate: 1 });
    assertEquals(ttlIdx?.expireAfterSeconds, 30 * 86400);
});

Deno.test("WebNotificationsService.notifyTradeEvent - respecte webEnabled, notifyOnBuy/Sell/Reject et diffuse uniquement aux utilisateurs connectés", async () => {
    const model = createInMemoryWebNotificationModel();
    const userEmissions: Array<{ event: string; payload: WebNotification }> = [];
    let guestOrBotBroadcasts = 0;

    const mockGateway = {
        sendToUsers: (
            event: string,
            payload: WebNotification,
            _pred?: (p: UserSocketPrincipal) => boolean
        ) => {
            userEmissions.push({ event, payload });
            return 2;
        },
        sendToDashboards: () => {
            guestOrBotBroadcasts++;
        },
        broadcast: () => {
            guestOrBotBroadcasts++;
        },
    } as unknown as EventsGateway;

    const service = new WebNotificationsService(
        model as unknown as Model<WebNotificationDocument>,
        undefined,
        mockGateway
    );

    // 1. webEnabled: false -> bloqué
    const blockedByWeb = await service.notifyTradeEvent(makeSampleTrade(), {
        alias: "AlphaWhale",
        notifications: {
            webEnabled: false,
            discordEnabled: true,
            notifyOnBuy: true,
            notifyOnSell: true,
            notifyOnReject: true,
            notifyOnClose: true,
        },
    });
    assertEquals(blockedByWeb, null);
    assertEquals(model.docs.length, 0);

    // 2. notifyOnReject: false (défaut) sur REJECTED -> bloqué
    const blockedReject = await service.notifyTradeEvent(
        makeSampleTrade({
            id: "trade_rej_1",
            status: "REJECTED",
            rejectionReason: "Slippage max dépassé",
            rejectionCategory: "SLIPPAGE",
        }),
        {
            alias: "AlphaWhale",
            notifications: {
                webEnabled: true,
                discordEnabled: true,
                notifyOnBuy: true,
                notifyOnSell: true,
                notifyOnReject: false,
                notifyOnClose: true,
            },
        }
    );
    assertEquals(blockedReject, null);
    assertEquals(model.docs.length, 0);

    // 3. BUY FILLED avec webEnabled + notifyOnBuy -> créé + diffusé WS notification:created
    const buyNotif = await service.notifyTradeEvent(makeSampleTrade(), {
        alias: "AlphaWhale",
        notifications: {
            webEnabled: true,
            discordEnabled: true,
            notifyOnBuy: true,
            notifyOnSell: false,
            notifyOnReject: false,
            notifyOnClose: true,
        },
    });
    assertEquals(buyNotif !== null, true);
    SharedWebNotificationSchema.parse(buyNotif);
    assertEquals(buyNotif?.category, "TRADE");
    assertEquals(buyNotif?.severity, "success");
    assertEquals(buyNotif?.targetAlias, "AlphaWhale");
    assertEquals(buyNotif?.dedupKey, undefined);
    assertEquals("dedupKey" in (model.docs[0] ?? {}), false);

    // 4. SELL FILLED avec notifyOnSell: false -> bloqué
    const blockedSell = await service.notifyTradeEvent(
        makeSampleTrade({ id: "trade_sell_1", side: "SELL" }),
        {
            alias: "AlphaWhale",
            notifications: {
                webEnabled: true,
                discordEnabled: true,
                notifyOnBuy: true,
                notifyOnSell: false,
                notifyOnReject: true,
                notifyOnClose: true,
            },
        }
    );
    assertEquals(blockedSell, null);

    // 5. REJECTED avec notifyOnReject: true -> créé avec severity warning
    const allowedReject = await service.notifyTradeEvent(
        makeSampleTrade({
            id: "trade_rej_2",
            status: "REJECTED",
            rejectionReason: "Solde insuffisant",
            rejectionCategory: "CAPITAL_BALANCE",
        }),
        {
            alias: "AlphaWhale",
            notifications: {
                webEnabled: true,
                discordEnabled: true,
                notifyOnBuy: true,
                notifyOnSell: true,
                notifyOnReject: true,
                notifyOnClose: true,
            },
        }
    );
    assertEquals(allowedReject?.category, "TRADE");
    assertEquals(allowedReject?.severity, "warning");
    assertEquals(userEmissions.length, 2);
    assertEquals(userEmissions[0]?.event, "notification:created");
    assertEquals(userEmissions[1]?.event, "notification:created");

    // 6. Position clôturée : RESOLVED_LOSS (warning), RESOLVED_CANCELLED (info), notifyOnClose: false (ignoré)
    const blockedClose = await service.notifyPositionClosed(makeSamplePosition(), {
        alias: "AlphaWhale",
        notifications: {
            webEnabled: true,
            discordEnabled: true,
            notifyOnBuy: true,
            notifyOnSell: true,
            notifyOnReject: false,
            notifyOnClose: false,
        },
    });
    assertEquals(blockedClose, null);

    const lossClose = await service.notifyPositionClosed(
        makeSamplePosition({
            id: "pos_loss_1",
            closeReason: "RESOLVED_LOSS",
            settledPayoutUsdc: 0,
            realizedPnlUsdc: -25,
        }),
        {
            alias: "AlphaWhale",
            notifications: {
                webEnabled: true,
                discordEnabled: true,
                notifyOnBuy: true,
                notifyOnSell: true,
                notifyOnReject: false,
                notifyOnClose: true,
            },
        }
    );
    assertEquals(lossClose?.category, "POSITION");
    assertEquals(lossClose?.severity, "warning");
    assertEquals(lossClose?.title.includes("-25.00 USDC"), true);

    const cancelClose = await service.notifyPositionClosed(
        makeSamplePosition({
            id: "pos_cancel_1",
            closeReason: "RESOLVED_CANCELLED",
            settledPayoutUsdc: 25,
            realizedPnlUsdc: 0,
        }),
        {
            alias: "AlphaWhale",
            notifications: {
                webEnabled: true,
                discordEnabled: true,
                notifyOnBuy: true,
                notifyOnSell: true,
                notifyOnReject: false,
                notifyOnClose: true,
            },
        }
    );
    assertEquals(cancelClose?.category, "POSITION");
    assertEquals(cancelClose?.severity, "info");
    assertEquals(userEmissions.length, 4);
    assertEquals(guestOrBotBroadcasts, 0);
});

Deno.test("WebNotificationsService.evaluateDailySummaryAndThresholds - émet bilan et seuils journaliers avec montant exact et déduplication UTC", async () => {
    const model = createInMemoryWebNotificationModel();
    const emitted: WebNotification[] = [];

    let currentSummary = {
        count: 4,
        totalInvested: 100,
        totalPayout: 185,
        totalGains: 100,
        totalLosses: 15,
        netPnl: 85,
        totalShares: 185,
        avgEntryPrice: 0.54,
        winCount: 3,
        lossCount: 1,
        cancelledCount: 0,
        winRate: 75,
        roiPercent: 85,
    };

    const adminsAndOps = [
        {
            _id: "u_admin_1",
            role: "ADMIN",
            isActive: true,
            notificationPreferences: {
                dailySummaryEnabled: true,
                dailySummaryHourUtc: 21,
                dailySummaryMinuteUtc: 0,
                dailyGainAlertUsdc: 50,
                dailyLossAlertUsdc: 40,
            },
        },
    ];

    const mockUserModel = {
        find: () => ({
            lean: () => ({
                exec: () => Promise.resolve(adminsAndOps),
            }),
        }),
    };

    const mockPositionsService = {
        getClosedSummary: () => Promise.resolve(currentSummary),
    } as unknown as Pick<PositionsService, "getClosedSummary">;

    const mockGateway = {
        sendToUsers: (_event: string, payload: WebNotification) => {
            emitted.push(payload);
            return 1;
        },
        getConfiguredDryRun: () => false,
    } as unknown as EventsGateway;

    const service = new WebNotificationsService(
        model as unknown as Model<WebNotificationDocument>,
        mockUserModel as unknown as Model<UserDocument>,
        mockGateway,
        mockPositionsService
    );

    // 1. Avant 21:00 UTC (15:30 UTC), gain threshold +50 dépassé (+85) -> DAILY_THRESHOLD gain uniquement
    const before21Utc = Date.UTC(2026, 11, 7, 15, 30, 0);
    const res1 = await service.evaluateDailySummaryAndThresholds(before21Utc);
    assertEquals(res1.length, 1);
    assertEquals(res1[0]?.category, "DAILY_THRESHOLD");
    assertEquals(res1[0]?.dedupKey, "daily_gain_2026-12-07");
    assertEquals(res1[0]?.title.includes("85.00"), true);
    assertEquals(res1[0]?.metadata?.dailyPnlUsdc, 85);

    // 2. Second appel le même jour à 16:00 UTC -> aucun doublon DAILY_THRESHOLD
    const at16Utc = Date.UTC(2026, 11, 7, 16, 0, 0);
    const res2 = await service.evaluateDailySummaryAndThresholds(at16Utc);
    assertEquals(res2.length, 0);

    // 3. À 21:05 UTC -> DAILY_SUMMARY émis une seule fois avec le montant exact
    const after21Utc = Date.UTC(2026, 11, 7, 21, 5, 0);
    const res3 = await service.evaluateDailySummaryAndThresholds(after21Utc);
    assertEquals(res3.length, 1);
    assertEquals(res3[0]?.category, "DAILY_SUMMARY");
    assertEquals(res3[0]?.dedupKey, "daily_summary_2026-12-07");
    assertEquals(res3[0]?.title.includes("+85.00 USDC"), true);
    assertEquals(res3[0]?.body.includes("3 gain(s), 1 perte(s)"), true);

    // 4. Appel répété à 21:10 UTC -> 0 doublon
    const res4 = await service.evaluateDailySummaryAndThresholds(Date.UTC(2026, 11, 7, 21, 10, 0));
    assertEquals(res4.length, 0);
    assertEquals(emitted.length, 2);

    // 5. Le lendemain, perte journalière -60 <= -40 -> DAILY_THRESHOLD perte
    currentSummary = {
        count: 2,
        totalInvested: 100,
        totalPayout: 40,
        totalGains: 0,
        totalLosses: 60,
        netPnl: -60,
        totalShares: 40,
        avgEntryPrice: 0.5,
        winCount: 0,
        lossCount: 2,
        cancelledCount: 0,
        winRate: 0,
        roiPercent: -60,
    };
    const nextDayLoss = await service.evaluateDailySummaryAndThresholds(
        Date.UTC(2026, 11, 8, 12, 0, 0)
    );
    assertEquals(nextDayLoss.length, 1);
    assertEquals(nextDayLoss[0]?.category, "DAILY_THRESHOLD");
    assertEquals(nextDayLoss[0]?.dedupKey, "daily_loss_2026-12-08");
    assertEquals(nextDayLoss[0]?.title.includes("-60.00"), true);
});

Deno.test("WebNotificationsService - listForUser, markAsRead et markAllAsRead isolent l'état de lecture par userId", async () => {
    const model = createInMemoryWebNotificationModel();
    const service = new WebNotificationsService(model as unknown as Model<WebNotificationDocument>);

    const n1 = await service.createAndBroadcast({
        category: "TRADE",
        severity: "success",
        title: "Notif 1",
        body: "Premier trade",
        createdAt: 1_765_100_001_000,
    });
    const n2 = await service.createAndBroadcast({
        category: "POSITION",
        severity: "info",
        title: "Notif 2",
        body: "Position clôturée",
        createdAt: 1_765_100_002_000,
    });
    if (!n1 || !n2) {
        throw new Error("Expected notifications n1 and n2 to be created");
    }

    const listA1 = await service.listForUser("user_A", { page: 1, limit: 20 });
    WebNotificationsListResponseSchema.parse(listA1);
    assertEquals(listA1.total, 2);
    assertEquals(listA1.unreadCount, 2);
    assertEquals(listA1.items[0]?.title, "Notif 2");
    assertEquals(
        listA1.items.every((i) => !i.isRead),
        true
    );

    // User A lit n2 uniquement
    const readByA = await service.markAsRead("user_A", n2.id);
    assertEquals(readByA.isRead, true);

    const listA2 = await service.listForUser("user_A", { page: 1, limit: 20 });
    assertEquals(listA2.unreadCount, 1);
    assertEquals(listA2.items.find((i) => i.id === n2.id)?.isRead, true);
    assertEquals(listA2.items.find((i) => i.id === n1.id)?.isRead, false);

    const unreadOnlyA = await service.listForUser("user_A", {
        page: 1,
        limit: 20,
        unreadOnly: true,
    });
    assertEquals(unreadOnlyA.total, 1);
    assertEquals(unreadOnlyA.items[0]?.id, n1.id);

    // User B garde 2 notifications non lues
    const listB1 = await service.listForUser("user_B", { page: 1, limit: 20 });
    assertEquals(listB1.unreadCount, 2);
    assertEquals(
        listB1.items.every((i) => !i.isRead),
        true
    );

    // User A marque tout comme lu -> n'affecte pas User B
    const markAllA = await service.markAllAsRead("user_A");
    assertEquals(markAllA.updatedCount, 1);

    const listA3 = await service.listForUser("user_A", { page: 1, limit: 20 });
    assertEquals(listA3.unreadCount, 0);

    const listB2 = await service.listForUser("user_B", { page: 1, limit: 20 });
    assertEquals(listB2.unreadCount, 2);

    await assertRejects(
        () => service.markAsRead("user_A", "507f1f77bcf86cd799439999"),
        NotFoundException
    );
});

Deno.test("WebNotificationsController - applique RBAC ADMIN/OPERATOR/VIEWER, ParseObjectIdPipe et ZodValidationPipe", async () => {
    const calls: string[] = [];
    const mockService: Pick<
        WebNotificationsService,
        "listForUser" | "markAsRead" | "markAllAsRead"
    > = {
        listForUser: (userId, query) => {
            calls.push(`list:${userId}:${query.page}:${query.limit}:${String(query.unreadOnly)}`);
            return Promise.resolve({
                items: [],
                total: 0,
                unreadCount: 0,
                page: query.page,
                limit: query.limit,
                totalPages: 1,
            });
        },
        markAsRead: (userId, id) => {
            calls.push(`read:${userId}:${id}`);
            return Promise.resolve({
                id,
                category: "TRADE",
                severity: "success",
                title: "OK",
                body: "Body",
                isRead: true,
                createdAt: Date.now(),
            });
        },
        markAllAsRead: (userId) => {
            calls.push(`readAll:${userId}`);
            return Promise.resolve({ updatedCount: 3 });
        },
    };

    const controller = new WebNotificationsController(
        mockService as unknown as WebNotificationsService
    );
    assertEquals(Reflect.getMetadata(ALLOWED_ROLES_KEY, WebNotificationsController), [
        "ADMIN",
        "OPERATOR",
        "VIEWER",
    ]);

    const stubAuthService = {
        verifyDashboardToken: (token: string) => {
            if (token === "viewer-tok") {
                return Promise.resolve({
                    role: "dashboard",
                    sub: "u_viewer",
                    username: "viewer",
                    userRole: "VIEWER",
                    sid: "sid_v",
                    jti: "jti_v",
                });
            }
            return Promise.resolve(null);
        },
        isSessionActive: () => Promise.resolve(true),
        verifyBotRequest: () => Promise.resolve(true),
    } as unknown as AuthService;

    const guard = new AuthGuard(new Reflector(), stubAuthService);
    const makeCtx = (headers: Record<string, string>) =>
        ({
            getHandler: () => controller.listNotifications,
            getClass: () => WebNotificationsController,
            switchToHttp: () => ({ getRequest: () => ({ headers }) }),
        }) as unknown as Parameters<AuthGuard["canActivate"]>[0];

    await assertRejects(() => guard.canActivate(makeCtx({})), UnauthorizedException);
    await assertRejects(
        () => guard.canActivate(makeCtx({ "x-bot-api-key": "bot-key" })),
        ForbiddenException
    );
    assertEquals(await guard.canActivate(makeCtx({ authorization: "Bearer viewer-tok" })), true);

    const queryPipe = new ZodValidationPipe(WebNotificationsQuerySchema);
    const parsedQuery = queryPipe.transform({ page: "2", limit: "15", unreadOnly: "true" });
    const req = { headers: {}, auth: { role: "VIEWER", sub: "u_viewer" } } as RequestWithAuth;

    await controller.listNotifications(parsedQuery, req);
    const idPipe = new ParseObjectIdPipe();
    const validId = idPipe.transform("507f1f77bcf86cd799439011");
    await controller.markAsRead(validId, req);
    const readAllRes = await controller.markAllAsRead(req);

    assertEquals(readAllRes.updatedCount, 3);
    assertEquals(calls, [
        "list:u_viewer:2:15:true",
        "read:u_viewer:507f1f77bcf86cd799439011",
        "readAll:u_viewer",
    ]);

    try {
        idPipe.transform("invalid-id");
        throw new Error("Expected BadRequestException");
    } catch (err) {
        assertEquals(err instanceof BadRequestException, true);
    }
});

Deno.test("DiscordNotifierService - lit les webhooks depuis SystemConfigService (sans env DISCORD_*) et gère les surcharges par baleine", async () => {
    const prevClosedEnv = Deno.env.get("DISCORD_CLOSED_POSITIONS_WEBHOOK_URL");
    const prevGlobalEnv = Deno.env.get("DISCORD_WEBHOOK_URL");
    Deno.env.set(
        "DISCORD_CLOSED_POSITIONS_WEBHOOK_URL",
        "https://discord.com/api/webhooks/env/should-be-ignored"
    );
    Deno.env.set(
        "DISCORD_WEBHOOK_URL",
        "https://discord.com/api/webhooks/env/should-also-be-ignored"
    );

    const fetchTargets: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = ((url: string | URL | Request) => {
        fetchTargets.push(String(url));
        return Promise.resolve(new Response(null, { status: 204 }));
    }) as typeof fetch;

    try {
        // 1. Sans SystemConfigService ni override -> n'utilise PAS Deno.env.get("DISCORD_*")
        const envOnlyNotifier = new DiscordNotifierService();
        await envOnlyNotifier.sendClosedPositionAlert(makeSamplePosition({ id: "pos_env_ignore" }));
        assertEquals(fetchTargets.length, 0);

        // 2. Avec SystemConfigService DB-backed + surcharges par baleine
        let dbClosedWebhook: string | undefined =
            "https://discord.com/api/webhooks/db/global-closed";
        const mockSysConfig = {
            getBotRuntimeConfig: () =>
                Promise.resolve({
                    discordClosedPositionsWebhookUrl: dbClosedWebhook,
                    discordWebhookUrl: "https://discord.com/api/webhooks/db/fallback",
                }),
        } as unknown as SystemConfigService;

        const dbNotifier = new DiscordNotifierService(undefined, mockSysConfig);

        // a) discordEnabled: false -> ignoré
        await dbNotifier.sendClosedPositionAlert(
            makeSamplePosition({ id: "pos_disabled_discord" }),
            "WhaleA",
            {
                webEnabled: true,
                discordEnabled: false,
                notifyOnBuy: true,
                notifyOnSell: true,
                notifyOnReject: false,
                notifyOnClose: true,
            }
        );
        assertEquals(fetchTargets.length, 0);

        // b) notifyOnClose: false -> ignoré
        await dbNotifier.sendClosedPositionAlert(
            makeSamplePosition({ id: "pos_disabled_close" }),
            "WhaleA",
            {
                webEnabled: true,
                discordEnabled: true,
                notifyOnBuy: true,
                notifyOnSell: true,
                notifyOnReject: false,
                notifyOnClose: false,
            }
        );
        assertEquals(fetchTargets.length, 0);

        // c) Webhook dédié baleine -> prioritaire sur le webhook global DB
        await dbNotifier.sendClosedPositionAlert(
            makeSamplePosition({ id: "pos_custom_wh" }),
            "WhaleA",
            {
                webEnabled: true,
                discordEnabled: true,
                notifyOnBuy: true,
                notifyOnSell: true,
                notifyOnReject: false,
                notifyOnClose: true,
                discordWebhookUrl: "https://discord.com/api/webhooks/whale/dedicated",
            }
        );
        assertEquals(fetchTargets, ["https://discord.com/api/webhooks/whale/dedicated"]);

        // d) Sans webhook dédié -> utilise le webhook DB global (dynamique)
        await dbNotifier.sendClosedPositionAlert(
            makeSamplePosition({ id: "pos_global_1" }),
            "WhaleB"
        );
        assertEquals(fetchTargets[1], "https://discord.com/api/webhooks/db/global-closed");

        // e) Changement dynamique en BDD sans redémarrage -> prend la nouvelle URL
        dbClosedWebhook = "https://discord.com/api/webhooks/db/updated-closed";
        await dbNotifier.sendSummaryAlert({
            totalCount: 1,
            wonCount: 1,
            lostCount: 0,
            whaleSellCount: 0,
            totalInvestedUsdc: 10,
            totalPayoutUsdc: 20,
            totalRealizedPnlUsdc: 10,
            winRatePercent: 100,
        });
        assertEquals(fetchTargets[2], "https://discord.com/api/webhooks/db/updated-closed");
    } finally {
        globalThis.fetch = originalFetch;
        if (prevClosedEnv !== undefined) {
            Deno.env.set("DISCORD_CLOSED_POSITIONS_WEBHOOK_URL", prevClosedEnv);
        } else {
            Deno.env.delete("DISCORD_CLOSED_POSITIONS_WEBHOOK_URL");
        }
        if (prevGlobalEnv !== undefined) {
            Deno.env.set("DISCORD_WEBHOOK_URL", prevGlobalEnv);
        } else {
            Deno.env.delete("DISCORD_WEBHOOK_URL");
        }
    }
});

Deno.test("TradesService & PositionsService - déclenchent WebNotificationsService sans bloquer et passent les notifications cible", async () => {
    const notifiedTrades: ExecutedTrade[] = [];
    const notifiedClosedPositions: Array<{ pos: OpenPosition; alias?: string }> = [];
    const notifiedRedeemed: Array<{ pos: OpenPosition; txHash: string }> = [];
    let dailyEvalCalls = 0;

    const mockWebNotifService = {
        notifyTradeEvent: (trade: ExecutedTrade) => {
            notifiedTrades.push(trade);
            return Promise.reject(new Error("Simulated non-blocking notification failure"));
        },
        notifyPositionClosed: (pos: OpenPosition, target?: { alias?: string }) => {
            notifiedClosedPositions.push({ pos, alias: target?.alias });
            return Promise.resolve(null);
        },
        notifyPositionRedeemed: (pos: OpenPosition, txHash: string) => {
            notifiedRedeemed.push({ pos, txHash });
            return Promise.resolve(null);
        },
        evaluateDailySummaryAndThresholds: () => {
            dailyEvalCalls++;
            return Promise.resolve([]);
        },
    } as unknown as WebNotificationsService;

    const savedTradeDoc = {
        _id: "trade_db_1",
        tradeId: "t_hook_1",
        detectedTradeId: "det_hook_1",
        targetAddress: WHALE_ADDR,
        conditionId: CONDITION_ID,
        side: "BUY",
        targetPrice: 0.5,
        executedPrice: 0.5,
        slippagePercent: 0,
        shares: 20,
        costUsdc: 10,
        status: "FILLED",
        isDryRun: false,
        executedAt: 1_765_100_000_000,
    };

    class FakeTradeModel {
        private readonly data: Record<string, unknown>;
        constructor(data: Record<string, unknown>) {
            this.data = data;
        }
        save() {
            return Promise.resolve({ toObject: () => ({ ...savedTradeDoc, ...this.data }) });
        }
        static findOne() {
            return { lean: () => ({ exec: () => Promise.resolve(null) }) };
        }
    }
    const mockTradeModel = FakeTradeModel as unknown as Model<TradeDocument>;

    const mockTargetModel = {
        findOne: () => ({
            lean: () => ({
                exec: () =>
                    Promise.resolve({
                        alias: "WhaleHook",
                        notifications: {
                            webEnabled: true,
                            discordEnabled: true,
                            notifyOnBuy: true,
                            notifyOnSell: true,
                            notifyOnReject: true,
                            notifyOnClose: true,
                        },
                    }),
            }),
        }),
        findOneAndUpdate: () => Promise.resolve({}),
        updateOne: () => Promise.resolve({ modifiedCount: 1 }),
    } as unknown as Model<TargetDocument>;

    const mockPosDoc = {
        _id: "pos_hook_1",
        positionId: "pos_hook_1",
        conditionId: CONDITION_ID,
        assetAddress: "123456",
        marketSlug: "btc-100k",
        marketQuestion: "Will BTC hit 100k?",
        outcomeLabel: "Yes",
        status: "OPEN",
        totalShares: 20,
        avgEntryPrice: 0.5,
        totalInvestedUsdc: 10,
        currentMarketPrice: 0.5,
        currentMarketValueUsdc: 10,
        unrealizedPnlUsdc: 0,
        unrealizedPnlPercent: 0,
        targetAddress: WHALE_ADDR,
        isDryRun: false,
        openedAt: 1_765_000_000_000,
        updatedAt: 1_765_100_000_000,
    };

    const mockPositionModel = {
        findOne: () => Promise.resolve(mockPosDoc),
        findOneAndUpdate: (_filter: unknown, update: { $set: Record<string, unknown> }) =>
            Promise.resolve({
                ...mockPosDoc,
                ...update.$set,
                toObject: () => ({ ...mockPosDoc, ...update.$set }),
            }),
        updateMany: () => Promise.resolve({ modifiedCount: 0 }),
    };
    (mockPositionModel as unknown as Record<string, unknown>).findOneAndUpdate = (
        _filter: unknown,
        update: { $set: Record<string, unknown> }
    ) => {
        const merged = { ...mockPosDoc, ...update.$set };
        return {
            ...merged,
            toObject: () => merged,
            lean: () => ({ exec: () => Promise.resolve(merged) }),
        };
    };

    const discordCalls: Array<{ alias?: string; webhook?: string }> = [];
    const mockDiscordNotifier = {
        sendClosedPositionAlert: (
            _pos: OpenPosition,
            alias?: string,
            notif?: { discordWebhookUrl?: string }
        ) => {
            discordCalls.push({ alias, webhook: notif?.discordWebhookUrl });
            return Promise.resolve();
        },
    } as unknown as DiscordNotifierService;

    const mockTargetsService = {
        findByAddressForBot: () =>
            Promise.resolve({
                id: "t1",
                address: WHALE_ADDR,
                alias: "WhaleHook",
                enabled: true,
                weightMultiplier: 1,
                notifications: {
                    webEnabled: true,
                    discordEnabled: true,
                    notifyOnBuy: true,
                    notifyOnSell: true,
                    notifyOnReject: true,
                    notifyOnClose: true,
                    discordWebhookUrl: "https://discord.com/api/webhooks/decrypted/whale",
                },
                stats: {
                    totalCopiedTrades: 0,
                    totalCopiedVolumeUsdc: 0,
                    realizedPnlUsdc: 0,
                    winRatePercent: 0,
                },
                createdAt: Date.now(),
                updatedAt: Date.now(),
            }),
    } as unknown as TargetsService;

    const mockGateway = {
        broadcast: () => {},
        getConfiguredDryRun: () => false,
    } as unknown as EventsGateway;

    const positionsService = new PositionsService(
        mockPositionModel as unknown as Model<PositionDocument>,
        mockTargetModel,
        mockGateway,
        mockDiscordNotifier,
        undefined,
        mockWebNotifService,
        mockTargetsService
    );

    const mockPositionsForTrades = {
        recordBuy: () => Promise.resolve(makeSamplePosition({ status: "OPEN" })),
        recordSell: () => Promise.resolve(null),
    } as unknown as PositionsService;

    const tradesService = new TradesService(
        mockTradeModel,
        mockTargetModel,
        mockPositionsForTrades,
        mockGateway,
        undefined,
        undefined,
        undefined,
        mockWebNotifService
    );

    // Même si notifyTradeEvent rejette, recordTrade doit réussir sans erreur
    const origWarn = console.warn;
    console.warn = () => {};
    try {
        const recorded = await tradesService.recordTrade(makeSampleTrade({ id: "t_hook_1" }));
        assertEquals(recorded.id, "t_hook_1");
        await new Promise((r) => setTimeout(r, 15));
        assertEquals(notifiedTrades.length, 1);

        const closed = await positionsService.closePosition(CONDITION_ID, {
            closeReason: "RESOLVED_WIN",
        });
        assertEquals(closed?.status, "CLOSED");
        await new Promise((r) => setTimeout(r, 15));

        assertEquals(discordCalls.length, 1);
        assertEquals(discordCalls[0]?.alias, "WhaleHook");
        assertEquals(discordCalls[0]?.webhook, "https://discord.com/api/webhooks/decrypted/whale");
        assertEquals(notifiedClosedPositions.length, 1);
        assertEquals(notifiedClosedPositions[0]?.alias, "WhaleHook");
        assertEquals(dailyEvalCalls, 1);

        const redeemed = await positionsService.recordPositionRedeemed(CONDITION_ID, "0xtx_123");
        assertEquals(redeemed.settleTxHash, "0xtx_123");
        await new Promise((r) => setTimeout(r, 15));
        assertEquals(notifiedRedeemed.length, 1);
        assertEquals(notifiedRedeemed[0]?.txHash, "0xtx_123");

        // Trade déjà existant (doublon) -> pas de seconde notification
        (mockTradeModel as unknown as Record<string, unknown>).findOne = () => ({
            lean: () => ({ exec: () => Promise.resolve(savedTradeDoc) }),
        });
        await tradesService.recordTrade(makeSampleTrade({ id: "t_hook_1" }));
        await new Promise((r) => setTimeout(r, 15));
        assertEquals(notifiedTrades.length, 1);
    } finally {
        console.warn = origWarn;
    }
});

Deno.test("Intégration NestJS DI - App modules complets avec WebNotificationsModule sans cycle DI + routes /api/notifications", async () => {
    const edKeys = await generateAsymmetricKeyPairPem("EdDSA");
    const keyBytes = await deriveEncryptionKey(SAMPLE_HEX_KEY, "unused");
    const encryptedWebhook = encryptSecret(
        "https://discord.com/api/webhooks/integration/global",
        keyBytes
    );

    const prevEnv: Record<string, string | undefined> = {
        JWT_PRIVATE_KEY: Deno.env.get("JWT_PRIVATE_KEY"),
        JWT_PUBLIC_KEY: Deno.env.get("JWT_PUBLIC_KEY"),
        BOT_INTERNAL_API_KEY: Deno.env.get("BOT_INTERNAL_API_KEY"),
        CONFIG_ENCRYPTION_KEY: Deno.env.get("CONFIG_ENCRYPTION_KEY"),
        WS_PORT: Deno.env.get("WS_PORT"),
        WS_HOST: Deno.env.get("WS_HOST"),
    };
    Deno.env.set("JWT_PRIVATE_KEY", edKeys.privateKeyPem.replace(/\n/g, "\\n"));
    Deno.env.set("JWT_PUBLIC_KEY", edKeys.publicKeyPem.replace(/\n/g, "\\n"));
    Deno.env.set("BOT_INTERNAL_API_KEY", "bot-notif-integration-key");
    Deno.env.set("CONFIG_ENCRYPTION_KEY", SAMPLE_HEX_KEY);
    Deno.env.set("WS_PORT", "0");
    Deno.env.set("WS_HOST", "127.0.0.1");

    const usersList: Array<Record<string, unknown>> = [];
    const sessionsList: Array<Record<string, unknown>> = [];
    const notifModel = createInMemoryWebNotificationModel();
    const emptyFind = () => {
        const chain = {
            select: () => chain,
            sort: () => chain,
            lean: () => ({ exec: () => Promise.resolve([]) }),
        };
        return chain;
    };
    const emptyFindOne = () => ({ lean: () => ({ exec: () => Promise.resolve(null) }) });

    const fakeModels: Record<string, unknown> = {
        [WebNotificationModel.name]: notifModel,
        [SystemConfigModel.name]: {
            findOne: () => ({
                lean: () => ({
                    exec: () =>
                        Promise.resolve({
                            key: "runtime",
                            discordClosedPositionsWebhookUrlEncrypted: encryptedWebhook,
                        }),
                }),
            }),
            create: (d: Record<string, unknown>) => Promise.resolve(d),
        },
        [ConfigModel.name]: {
            findOne: () => ({
                lean: () => ({ exec: () => Promise.resolve({ key: "singleton", dryRun: true }) }),
            }),
            create: (d: Record<string, unknown>) => Promise.resolve(d),
            updateOne: () => ({ exec: () => Promise.resolve({ modifiedCount: 1 }) }),
        },
        [SystemLogModel.name]: {
            create: (d: Record<string, unknown>) => Promise.resolve(d),
        },
        [TargetModel.name]: {
            find: emptyFind,
            findOne: emptyFindOne,
            countDocuments: () => ({ exec: () => Promise.resolve(0) }),
        },
        [PositionModel.name]: {
            find: emptyFind,
            findOne: emptyFindOne,
            updateMany: () => Promise.resolve({ modifiedCount: 0 }),
            aggregate: () => Promise.resolve([]),
        },
        [TradeModel.name]: {
            find: emptyFind,
            findOne: emptyFindOne,
            aggregate: () => Promise.resolve([]),
            countDocuments: () => ({ exec: () => Promise.resolve(0) }),
        },
        [WhaleTradeModel.name]: {
            find: emptyFind,
            findOne: emptyFindOne,
            countDocuments: () => ({ exec: () => Promise.resolve(0) }),
        },
        [UserModel.name]: {
            countDocuments: () => ({ exec: () => Promise.resolve(usersList.length) }),
            find: () => ({
                lean: () => ({ exec: () => Promise.resolve(usersList.map((u) => ({ ...u }))) }),
            }),
            findById: (id: string) => ({
                lean: () => ({
                    exec: () =>
                        Promise.resolve(usersList.find((u) => String(u._id) === id) ?? null),
                }),
            }),
            findOne: (filter: Record<string, unknown>) => ({
                lean: () => ({
                    exec: () =>
                        Promise.resolve(
                            usersList.find((u) => u.username === filter.username) ?? null
                        ),
                }),
            }),
            create: (doc: Record<string, unknown>) => {
                const saved = { _id: `u_${usersList.length + 1}`, ...doc };
                usersList.push(saved);
                return Promise.resolve({ ...saved, toObject: () => saved });
            },
            updateOne: () => ({ exec: () => Promise.resolve({ modifiedCount: 1 }) }),
        },
        [UserSessionModel.name]: {
            findOne: (filter: Record<string, unknown>) => ({
                lean: () => ({
                    exec: () =>
                        Promise.resolve(
                            sessionsList.find((s) => s.sessionId === filter.sessionId) ?? null
                        ),
                }),
            }),
            create: (doc: Record<string, unknown>) => {
                const saved = { _id: `s_${sessionsList.length + 1}`, ...doc };
                sessionsList.push(saved);
                return Promise.resolve({ ...saved, toObject: () => saved });
            },
            updateOne: () => ({ exec: () => Promise.resolve({ modifiedCount: 1 }) }),
        },
    };

    const fakeConnection = {
        models: fakeModels,
        model: (name: string) => fakeModels[name],
    };

    @Global()
    @Module({
        providers: [{ provide: getConnectionToken(), useValue: fakeConnection }],
        exports: [getConnectionToken()],
    })
    class FakeDbModule {}

    @Module({
        imports: [
            FakeDbModule,
            LogsModule,
            EventsModule,
            SystemConfigModule,
            AuthModule,
            UsersModule,
            NotificationsModule,
            SystemModule,
            TargetsModule,
            TradesModule,
            WhaleTradesModule,
            PositionsModule,
            ConfigModule,
            MetricsModule,
            DashboardWsModule,
            WebNotificationsModule,
        ],
        providers: [{ provide: APP_GUARD, useClass: AuthGuard }],
    })
    class FullTestAppModule {}

    const app = await NestFactory.create<NestFastifyApplication>(
        FullTestAppModule,
        new FastifyAdapter({ logger: false }),
        { logger: false }
    );
    app.setGlobalPrefix("api");
    app.useGlobalFilters(new HttpExceptionFilter(app.get(HttpAdapterHost)));
    app.useGlobalInterceptors(new TransformInterceptor());

    await app.listen(0, "127.0.0.1");
    const httpServer = app.getHttpServer() as { address(): { port: number } };
    const baseUrl = `http://127.0.0.1:${httpServer.address().port}/api`;

    try {
        const authService = app.get(AuthService);
        const webNotifService = app.get(WebNotificationsService);
        const { accessToken } = await authService.setupInitialAdmin(
            { username: "notifadmin", password: "Strong$Password2026!" },
            { ipAddress: "127.0.0.1" }
        );

        // Anonyme -> 401
        const unauthRes = await fetch(`${baseUrl}/notifications`);
        assertEquals(unauthRes.status, 401);
        await unauthRes.text();

        // Création notification via service
        const created = await webNotifService.createAndBroadcast({
            category: "TRADE",
            severity: "success",
            title: "Test intégration",
            body: "Notification test HTTP",
        });
        if (!created) {
            throw new Error("Expected created notification");
        }

        // GET /api/notifications -> 200
        const listRes = await fetch(`${baseUrl}/notifications`, {
            headers: { Authorization: `Bearer ${accessToken}` },
        });
        assertEquals(listRes.status, 200);
        const listBody = (await listRes.json()) as {
            success: boolean;
            data: { items: WebNotification[]; unreadCount: number };
        };
        assertEquals(listBody.success, true);
        assertEquals(listBody.data.unreadCount, 1);
        assertEquals(listBody.data.items.length, 1);

        // PATCH /api/notifications/:id/read -> 200
        const readRes = await fetch(`${baseUrl}/notifications/${created.id}/read`, {
            method: "PATCH",
            headers: { Authorization: `Bearer ${accessToken}` },
        });
        assertEquals(readRes.status, 200);
        const readBody = (await readRes.json()) as { success: boolean; data: WebNotification };
        assertEquals(readBody.data.isRead, true);

        // POST /api/notifications/read-all -> 200
        await webNotifService.createAndBroadcast({
            category: "POSITION",
            severity: "info",
            title: "Position 2",
            body: "Body 2",
        });

        const readAllRes = await fetch(`${baseUrl}/notifications/read-all`, {
            method: "POST",
            headers: { Authorization: `Bearer ${accessToken}` },
        });
        assertEquals(readAllRes.status, 200);
        const readAllBody = (await readAllRes.json()) as {
            success: boolean;
            data: { updatedCount: number };
        };
        assertEquals(readAllBody.data.updatedCount, 1);

        // Vérifier que DiscordNotifierService résout SystemConfigService via ModuleRef dans FullTestAppModule
        const discordNotifier = app.get(DiscordNotifierService);
        let postedDiscordUrl = "";
        const origFetch = globalThis.fetch;
        globalThis.fetch = ((url: string | URL | Request) => {
            postedDiscordUrl = String(url);
            return Promise.resolve(new Response(null, { status: 204 }));
        }) as typeof fetch;
        try {
            await discordNotifier.sendClosedPositionAlert(makeSamplePosition({ id: "pos_di_1" }));
            assertEquals(postedDiscordUrl, "https://discord.com/api/webhooks/integration/global");
        } finally {
            globalThis.fetch = origFetch;
        }
    } finally {
        await app.close();
        for (const [k, v] of Object.entries(prevEnv)) {
            if (v !== undefined) Deno.env.set(k, v);
            else Deno.env.delete(k);
        }
    }
});

Deno.test("PositionsService.triggerClosedNotifications & WebNotificationsService.evaluateDailySummaryAndThresholds - découplage et ré-évaluation concurrente", async () => {
    let evalCalls = 0;
    const mockPos = {
        _id: "pos_decouple",
        positionId: "pos_decouple",
        conditionId: CONDITION_ID,
        assetAddress: "123456",
        marketSlug: "btc-100k",
        marketQuestion: "BTC 100k?",
        outcomeLabel: "Yes",
        status: "OPEN",
        totalShares: 10,
        avgEntryPrice: 0.5,
        totalInvestedUsdc: 5,
        currentMarketPrice: 0.5,
        currentMarketValueUsdc: 5,
        unrealizedPnlUsdc: 0,
        unrealizedPnlPercent: 0,
        targetAddress: WHALE_ADDR,
        isDryRun: false,
        openedAt: Date.now() - 10_000,
        updatedAt: Date.now(),
    };
    const mockPositionModel = {
        findOne: () => Promise.resolve(mockPos),
        findOneAndUpdate: (_f: unknown, update: { $set: Record<string, unknown> }) =>
            Promise.resolve({
                ...mockPos,
                ...update.$set,
                toObject: () => ({ ...mockPos, ...update.$set }),
            }),
    };
    const mockTargetModel = {
        findOne: () => ({ lean: () => ({ exec: () => Promise.resolve({ alias: "W1" }) }) }),
        updateOne: () => Promise.resolve({ modifiedCount: 1 }),
    };

    const positionsService = new PositionsService(
        mockPositionModel as unknown as Model<PositionDocument>,
        mockTargetModel as unknown as Model<TargetDocument>,
        { broadcast: () => {}, getConfiguredDryRun: () => false } as unknown as EventsGateway,
        { sendClosedPositionAlert: () => Promise.resolve() } as unknown as DiscordNotifierService,
        undefined,
        {
            notifyPositionClosed: () => Promise.reject(new Error("Web notif write failed")),
            notifyPositionRedeemed: () => Promise.resolve(null),
            evaluateDailySummaryAndThresholds: () => {
                evalCalls++;
                return Promise.resolve([]);
            },
        }
    );

    const origWarn = console.warn;
    console.warn = () => {};
    try {
        await positionsService.closePosition(CONDITION_ID, { closeReason: "RESOLVED_WIN" });
        await new Promise((r) => setTimeout(r, 20));
        assertEquals(evalCalls, 1);
    } finally {
        console.warn = origWarn;
    }

    // Coalescing sur appels concurrents evaluateDailySummaryAndThresholds
    const notifModel = createInMemoryWebNotificationModel();
    let summaryFetchCalls = 0;
    let releaseFirstSummary: (() => void) | null = null;
    const svc = new WebNotificationsService(
        notifModel as unknown as Model<WebNotificationDocument>,
        undefined,
        undefined,
        {
            getClosedSummary: () => {
                summaryFetchCalls++;
                if (summaryFetchCalls === 1) {
                    return new Promise((resolve) => {
                        releaseFirstSummary = () =>
                            resolve({
                                count: 1,
                                totalInvested: 10,
                                totalPayout: 20,
                                totalGains: 10,
                                totalLosses: 0,
                                netPnl: 10,
                                totalShares: 20,
                                avgEntryPrice: 0.5,
                                winCount: 1,
                                lossCount: 0,
                                cancelledCount: 0,
                                winRate: 100,
                                roiPercent: 100,
                            });
                    });
                }
                return Promise.resolve({
                    count: 2,
                    totalInvested: 20,
                    totalPayout: 45,
                    totalGains: 25,
                    totalLosses: 0,
                    netPnl: 25,
                    totalShares: 45,
                    avgEntryPrice: 0.44,
                    winCount: 2,
                    lossCount: 0,
                    cancelledCount: 0,
                    winRate: 100,
                    roiPercent: 125,
                });
            },
        } as unknown as Pick<PositionsService, "getClosedSummary">
    );

    const fixedNow = Date.UTC(2026, 11, 8, 22, 0, 0);
    const p1 = svc.evaluateDailySummaryAndThresholds(fixedNow, {
        dailySummaryEnabled: false,
        dailyGainAlertUsdc: 20,
    });
    await new Promise((r) => setTimeout(r, 5));
    // Appel concurrent pendant isEvaluatingDaily === true
    const p2 = svc.evaluateDailySummaryAndThresholds(fixedNow, {
        dailySummaryEnabled: false,
        dailyGainAlertUsdc: 20,
    });
    assertEquals(await p2, []);
    (releaseFirstSummary as (() => void) | null)?.();
    await p1;
    await new Promise((r) => setTimeout(r, 25));

    // La ré-évaluation différée a bien tourné (netPnl=25 >= seuil 20) et créé l'alerte
    assertEquals(summaryFetchCalls, 2);
    assertEquals(notifModel.docs.length, 1);
    assertEquals(notifModel.docs[0]?.category, "DAILY_THRESHOLD");
});
