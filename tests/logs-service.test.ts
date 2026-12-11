import "reflect-metadata";
import { assertEquals, assertMatch, assertRejects } from "jsr:@std/assert";
import {
    type CreateBotLogInput,
    CreateBotLogsBatchInputSchema,
    type SystemLogsQuery,
} from "@lotso-trading/shared";
import {
    type ArgumentsHost,
    BadRequestException,
    Controller,
    ForbiddenException,
    Get,
    Global,
    HttpException,
    HttpStatus,
    Module,
    NotFoundException,
    UnauthorizedException,
} from "@nestjs/common";
import { APP_FILTER, NestFactory } from "@nestjs/core";
import { getConnectionToken } from "@nestjs/mongoose";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import type { Model } from "mongoose";
import { ALLOWED_ROLES_KEY } from "../src/common/decorators/auth.decorator.ts";
import { HttpExceptionFilter } from "../src/common/filters/http-exception.filter.ts";
import type { RequestWithAuth } from "../src/common/guards/auth.guard.ts";
import { ZodValidationPipe } from "../src/common/pipes/zod-validation.pipe.ts";
import { sanitizeLogPayload } from "../src/common/utils/log-sanitizer.util.ts";
import { SystemConfigSchema } from "../src/database/schemas/system-config.schema.ts";
import {
    type SystemLogDocument,
    SystemLogModel,
    SystemLogSchema,
} from "../src/database/schemas/system-log.schema.ts";
import { UserSchema } from "../src/database/schemas/user.schema.ts";
import { UserSessionSchema } from "../src/database/schemas/user-session.schema.ts";
import { EventsGateway, type UserSocketPrincipal } from "../src/modules/gateway/events.gateway.ts";
import { LogsController, PruneLogsQuerySchema } from "../src/modules/logs/logs.controller.ts";
import { LogsModule } from "../src/modules/logs/logs.module.ts";
import type { CreateSystemLogInput } from "../src/modules/logs/logs.service.ts";
import { type LogsQueryOptions, LogsService } from "../src/modules/logs/logs.service.ts";
import { DiscordNotifierService } from "../src/modules/notifications/discord-notifier.service.ts";
import type { SystemConfigService } from "../src/modules/system-config/system-config.service.ts";

function findSchemaIndex(
    schemaIndexes: Array<[Record<string, unknown>, Record<string, unknown>]>,
    expectedKeys: Record<string, number>
): Record<string, unknown> | undefined {
    const expectedJson = JSON.stringify(expectedKeys);
    const match = schemaIndexes.find(([keys]) => JSON.stringify(keys) === expectedJson);
    return match?.[1];
}

Deno.test("Schémas V2 MongoDB - déclarent les champs par défaut et tous les index obligatoires", () => {
    const userIndexes = UserSchema.indexes();
    assertEquals(findSchemaIndex(userIndexes, { username: 1 })?.unique, true);
    const emailIdx = findSchemaIndex(userIndexes, { email: 1 });
    assertEquals(emailIdx?.unique, true);
    assertEquals(emailIdx?.sparse, true);
    assertEquals(UserSchema.path("role").options.default, "VIEWER");
    assertEquals(UserSchema.path("isActive").options.default, true);
    assertEquals(UserSchema.path("twoFactorEnabled").options.default, false);
    assertEquals(UserSchema.path("failedLoginAttempts").options.default, 0);

    const sessionIndexes = UserSessionSchema.indexes();
    assertEquals(findSchemaIndex(sessionIndexes, { sessionId: 1 })?.unique, true);
    assertEquals(findSchemaIndex(sessionIndexes, { jti: 1 })?.unique, true);
    assertEquals(findSchemaIndex(sessionIndexes, { userId: 1, revokedAt: 1 }) !== undefined, true);
    assertEquals(findSchemaIndex(sessionIndexes, { expiresAt: 1 })?.expireAfterSeconds, 0);

    const sysCfgIndexes = SystemConfigSchema.indexes();
    assertEquals(findSchemaIndex(sysCfgIndexes, { key: 1 })?.unique, true);
    assertEquals(SystemConfigSchema.path("key").options.default, "runtime");
    assertEquals(SystemConfigSchema.path("polymarketSignatureType").options.default, 1);
    assertEquals(SystemConfigSchema.path("logRetentionDays").options.default, 30);
    assertEquals(SystemConfigSchema.path("pollingIntervalMs").options.default, 500);
    assertEquals(SystemConfigSchema.path("requireTwoFactorForAdmins").options.default, false);

    const logIndexes = SystemLogSchema.indexes();
    assertEquals(findSchemaIndex(logIndexes, { createdAt: -1 }) !== undefined, true);
    assertEquals(findSchemaIndex(logIndexes, { level: 1, createdAt: -1 }) !== undefined, true);
    assertEquals(findSchemaIndex(logIndexes, { source: 1, createdAt: -1 }) !== undefined, true);
    assertEquals(findSchemaIndex(logIndexes, { createdAtDate: 1 }) !== undefined, true);
    assertEquals(findSchemaIndex(logIndexes, { createdAtDate: 1 })?.expireAfterSeconds, undefined);
});

Deno.test("LogsService.record - sanitise details, tronque la stack > 4000 chars et diffuse via sendToUsers selon rôle", async () => {
    const persistedDocs: Array<Record<string, unknown>> = [];
    const userEmissions: Array<{
        event: string;
        payload: unknown;
        deliveredToRoles: string[];
    }> = [];
    let botBroadcastCalls = 0;

    const mockLogModel = {
        create: (doc: Record<string, unknown>) => {
            const stored = { _id: "log_1", ...doc };
            persistedDocs.push(stored);
            return Promise.resolve({
                ...stored,
                toObject: () => stored,
            });
        },
    };

    const samplePrincipals: UserSocketPrincipal[] = [
        { role: "user", userId: "u_adm", username: "adm", userRole: "ADMIN", sid: "s1" },
        { role: "user", userId: "u_op", username: "op", userRole: "OPERATOR", sid: "s2" },
        { role: "user", userId: "u_view", username: "view", userRole: "VIEWER", sid: "s3" },
    ];

    const mockGateway = {
        sendToUsers: (
            event: string,
            payload: unknown,
            predicate?: (principal: UserSocketPrincipal) => boolean
        ) => {
            const delivered = samplePrincipals
                .filter((p) => (predicate ? predicate(p) : true))
                .map((p) => p.userRole);
            userEmissions.push({ event, payload, deliveredToRoles: delivered });
            return delivered.length;
        },
        sendToDashboards: () => {
            botBroadcastCalls++;
        },
        sendToBots: () => {
            botBroadcastCalls++;
            return true;
        },
        broadcast: () => {
            botBroadcastCalls++;
        },
    } as unknown as EventsGateway;

    const service = new LogsService(
        mockLogModel as unknown as Model<SystemLogDocument>,
        mockGateway
    );

    const longStack = `Error: boom\n${"a".repeat(4500)}`;
    const entry = await service.record({
        level: "ERROR",
        source: "API",
        category: "ORDER_FAILED",
        message:
            "Échec envoi ordre mongodb://admin:superpass@db:27017 avec Bearer eyJhbGciOiJIUzI1NiJ9.abcdefgh",
        details: {
            privateKey: "0xdeadbeef1234",
            botApiKey: "secret-bot-key",
            nested: {
                password: "MySecretPassword!",
                discordWebhookUrl: "https://discord.com/api/webhooks/12345/abcdef",
                token: "jwt-token-value",
                safeValue: 42,
            },
            note: "Webhook https://discord.com/api/webhooks/999/secret",
        },
        stack: longStack,
        targetAddress: "0x4bFb41d5B3570DeFd03C39a9A4D8dE6Bd8B8982E",
        createdAt: 1_765_000_000_000,
    });

    assertEquals(persistedDocs.length, 1);
    const saved = persistedDocs[0] ?? {};
    assertEquals(saved.createdAt, 1_765_000_000_000);
    assertEquals(saved.createdAtDate instanceof Date, true);
    assertEquals((saved.createdAtDate as Date).getTime(), 1_765_000_000_000);
    assertEquals(saved.targetAddress, "0x4bfb41d5b3570defd03c39a9a4d8de6bd8b8982e");

    const savedDetails = saved.details as Record<string, unknown>;
    assertEquals(savedDetails.privateKey, "[REDACTED]");
    assertEquals(savedDetails.botApiKey, "[REDACTED]");
    const savedNested = savedDetails.nested as Record<string, unknown>;
    assertEquals(savedNested.password, "[REDACTED]");
    assertEquals(savedNested.discordWebhookUrl, "[REDACTED]");
    assertEquals(savedNested.token, "[REDACTED]");
    assertEquals(savedNested.safeValue, 42);
    assertEquals(String(savedDetails.note).includes("999/secret"), false);

    assertEquals(entry.message.includes("eyJhbGciOiJIUzI1NiJ9"), false);
    assertEquals(entry.message.includes("superpass"), false);
    assertEquals(entry.message.includes("mongodb://[REDACTED]@db:27017"), true);
    assertEquals(typeof entry.stack, "string");
    assertEquals((entry.stack ?? "").length <= 4000, true);
    assertMatch(entry.stack ?? "", /\.\.\.\[TRUNCATED\]$/);

    assertEquals(botBroadcastCalls, 0);
    assertEquals(userEmissions.length, 1);
    assertEquals(userEmissions[0]?.event, "log:created");
    assertEquals((userEmissions[0]?.payload as { id?: string } | undefined)?.id, "log_1");
    assertEquals(userEmissions[0]?.deliveredToRoles, ["ADMIN", "OPERATOR"]);

    await service.record({
        level: "WARN",
        source: "AUTH",
        category: "BOT_AUTH_FAILED",
        message: "Clé bot invalide",
    });
    assertEquals(userEmissions[1]?.deliveredToRoles, ["ADMIN"]);
});

Deno.test("LogsService.recordBatch - sanitise et insère un lot de logs bot", async () => {
    let insertedBatch: Array<Record<string, unknown>> = [];
    const emittedEvents: string[] = [];

    const mockLogModel = {
        insertMany: (docs: Array<Record<string, unknown>>) => {
            insertedBatch = docs;
            return Promise.resolve(
                docs.map((doc, idx) => ({
                    _id: `batch_${idx + 1}`,
                    ...doc,
                }))
            );
        },
    };

    const mockGateway = {
        sendToUsers: (event: string) => {
            emittedEvents.push(event);
            return 1;
        },
    } as unknown as EventsGateway;

    const service = new LogsService(
        mockLogModel as unknown as Model<SystemLogDocument>,
        mockGateway
    );

    const res = await service.recordBatch([
        {
            level: "WARN",
            source: "BOT",
            category: "CLOB_RETRY",
            message: "Retry CLOB call",
            details: { authorization: "Bearer super-secret-token", attempt: 2 },
        },
        {
            level: "ERROR",
            source: "TRADING",
            category: "EXECUTION_FAIL",
            message: "Order failed",
        },
    ]);

    assertEquals(res.insertedCount, 2);
    assertEquals(insertedBatch.length, 2);
    const firstBatchDetails = (insertedBatch[0]?.details ?? {}) as Record<string, unknown>;
    assertEquals(firstBatchDetails.authorization, "[REDACTED]");
    assertEquals(firstBatchDetails.attempt, 2);
    assertEquals(emittedEvents, ["log:created", "log:created"]);
});

Deno.test("LogsService.findAll - filtre par level, source, category, search regex échappé et pagine 20/page", async () => {
    let capturedFilter: Record<string, unknown> = {};
    let capturedSort: Record<string, number> = {};
    let capturedSkip = -1;
    let capturedLimit = -1;

    const mockLogModel = {
        find: (filter: Record<string, unknown>) => {
            capturedFilter = filter;
            return {
                sort: (sort: Record<string, number>) => {
                    capturedSort = sort;
                    return {
                        skip: (skip: number) => {
                            capturedSkip = skip;
                            return {
                                limit: (limit: number) => {
                                    capturedLimit = limit;
                                    return {
                                        lean: () => ({
                                            exec: () =>
                                                Promise.resolve([
                                                    {
                                                        _id: "l1",
                                                        level: "ERROR",
                                                        source: "BOT",
                                                        category: "CLOB_TIMEOUT",
                                                        message: "Err foo.bar[1](test)",
                                                        createdAt: 1_765_000_000_000,
                                                    },
                                                ]),
                                        }),
                                    };
                                },
                            };
                        },
                    };
                },
            };
        },
        countDocuments: () => ({ exec: () => Promise.resolve(45) }),
    };

    const service = new LogsService(mockLogModel as unknown as Model<SystemLogDocument>);

    const result = await service.findAll({
        page: 2,
        limit: 20,
        level: "ERROR",
        source: "BOT",
        category: "CLOB_TIMEOUT",
        search: "foo.bar[1](test)",
        since: 1_764_900_000_000,
        until: 1_765_100_000_000,
    });

    assertEquals(capturedFilter.level, "ERROR");
    assertEquals(capturedFilter.source, "BOT");
    assertEquals(capturedFilter.category, "CLOB_TIMEOUT");
    assertEquals(capturedFilter.createdAt, {
        $gte: 1_764_900_000_000,
        $lte: 1_765_100_000_000,
    });
    const orClauses = capturedFilter.$or as Array<Record<string, RegExp>>;
    assertEquals(Array.isArray(orClauses), true);
    const searchRegex = orClauses[0]?.message;
    assertEquals(searchRegex instanceof RegExp, true);
    assertEquals(searchRegex?.test("foo.bar[1](test)"), true);
    assertEquals(searchRegex?.test("fooXbar1test"), false);

    assertEquals(capturedSort.createdAt, -1);
    assertEquals(capturedSkip, 20);
    assertEquals(capturedLimit, 20);
    assertEquals(result.page, 2);
    assertEquals(result.limit, 20);
    assertEquals(result.total, 45);
    assertEquals(result.totalPages, 3);
    assertEquals(result.items[0]?.id, "l1");

    // Exclusion de source AUTH (ex: OPERATOR)
    const blockedAuth = await service.findAll(
        { page: 1, limit: 20, source: "AUTH" },
        { excludeSources: ["AUTH"] }
    );
    assertEquals(blockedAuth.total, 0);
    assertEquals(blockedAuth.items.length, 0);

    await service.findAll({ page: 1, limit: 20 }, { excludeSources: ["AUTH"] });
    assertEquals(capturedFilter.source, { $nin: ["AUTH"] });
});

Deno.test("LogsService.getStats24h & pruneOlderThan - agrège les niveaux sur 24h et purge les logs expirés", async () => {
    let capturedPipeline: Array<Record<string, unknown>> = [];
    let capturedDeleteFilter: Record<string, unknown> = {};

    const mockLogModel = {
        aggregate: (pipeline: Array<Record<string, unknown>>) => {
            capturedPipeline = pipeline;
            return Promise.resolve([
                { _id: "DEBUG", count: 3 },
                { _id: "INFO", count: 10 },
                { _id: "WARN", count: 4 },
                { _id: "ERROR", count: 2 },
                { _id: "CRITICAL", count: 1 },
            ]);
        },
        deleteMany: (filter: Record<string, unknown>) => {
            capturedDeleteFilter = filter;
            return { exec: () => Promise.resolve({ deletedCount: 18 }) };
        },
    };

    const service = new LogsService(mockLogModel as unknown as Model<SystemLogDocument>);

    const stats = await service.getStats24h({ excludeSources: ["AUTH"] });
    assertEquals(stats.total, 20);
    assertEquals(stats.debugCount, 3);
    assertEquals(stats.infoCount, 10);
    assertEquals(stats.warnCount, 4);
    assertEquals(stats.errorCount, 2);
    assertEquals(stats.criticalCount, 1);

    const matchStage = capturedPipeline[0]?.$match as Record<string, unknown>;
    assertEquals(matchStage.source, { $nin: ["AUTH"] });
    assertEquals(typeof (matchStage.createdAt as { $gte?: number })?.$gte, "number");

    const beforePrune = Date.now();
    const pruneRes = await service.pruneOlderThan(14);
    assertEquals(pruneRes.deletedCount, 18);
    const cutoff = (capturedDeleteFilter.createdAt as { $lt: number }).$lt;
    const expectedCutoff = beforePrune - 14 * 86_400_000;
    assertEquals(Math.abs(cutoff - expectedCutoff) < 1000, true);

    await assertRejects(() => service.pruneOlderThan(0), BadRequestException);
});

Deno.test("LogsController - applique RBAC OPERATOR/ADMIN/bot et validation Zod", async () => {
    const mockLogsService: Pick<
        LogsService,
        "findAll" | "getStats24h" | "recordBatch" | "pruneOlderThan"
    > = {
        findAll: (_q: SystemLogsQuery, opts?: LogsQueryOptions) =>
            Promise.resolve({
                items: [],
                total: opts?.excludeSources?.includes("AUTH") ? 1 : 2,
                page: 1,
                limit: 20,
                totalPages: 1,
            }),
        getStats24h: (opts?: LogsQueryOptions) =>
            Promise.resolve({
                total: opts?.excludeSources?.includes("AUTH") ? 5 : 8,
                debugCount: 0,
                infoCount: 5,
                warnCount: 0,
                errorCount: 0,
                criticalCount: 0,
            }),
        recordBatch: (entries: CreateBotLogInput[]) =>
            Promise.resolve({ insertedCount: entries.length }),
        pruneOlderThan: (days: number) => Promise.resolve({ deletedCount: days }),
    };

    const controller = new LogsController(mockLogsService as unknown as LogsService);

    assertEquals(Reflect.getMetadata(ALLOWED_ROLES_KEY, controller.findAll), ["OPERATOR", "ADMIN"]);
    assertEquals(Reflect.getMetadata(ALLOWED_ROLES_KEY, controller.getStats24h), [
        "OPERATOR",
        "ADMIN",
    ]);
    assertEquals(Reflect.getMetadata(ALLOWED_ROLES_KEY, controller.recordBotLogs), ["bot"]);
    assertEquals(Reflect.getMetadata(ALLOWED_ROLES_KEY, controller.prune), ["ADMIN"]);

    const operatorReq = { headers: {}, auth: { role: "OPERATOR" } } as RequestWithAuth;
    const adminReq = { headers: {}, auth: { role: "ADMIN" } } as RequestWithAuth;

    assertEquals((await controller.findAll({ page: 1, limit: 20 }, operatorReq)).total, 1);
    assertEquals((await controller.findAll({ page: 1, limit: 20 }, adminReq)).total, 2);
    assertEquals((await controller.getStats24h(operatorReq)).total, 5);
    assertEquals((await controller.getStats24h(adminReq)).total, 8);

    const botBatchPipe = new ZodValidationPipe(CreateBotLogsBatchInputSchema);
    const parsedBatch = botBatchPipe.transform({
        entries: [{ level: "INFO", category: "HEARTBEAT", message: "OK" }],
    });
    assertEquals((await controller.recordBotLogs(parsedBatch)).insertedCount, 1);

    const prunePipe = new ZodValidationPipe(PruneLogsQuerySchema);
    assertEquals(prunePipe.transform({}).days, 30);
    assertEquals((await controller.prune(prunePipe.transform({ days: "7" }))).deletedCount, 7);
});

Deno.test("HttpExceptionFilter - enregistre 500 et 401/403/429 dans LogsService sans fuiter la stack au client", () => {
    const recordedLogs: CreateSystemLogInput[] = [];
    const mockLogsService = {
        record: (input: CreateSystemLogInput) => {
            recordedLogs.push(input);
            return Promise.resolve({
                id: "err_log_1",
                ...input,
                createdAt: Date.now(),
            });
        },
    } as unknown as LogsService;

    const filter = new HttpExceptionFilter(undefined, mockLogsService);
    const invoke = (
        exception: unknown,
        request?: Record<string, unknown>
    ): { status: number; body: Record<string, unknown> } => {
        let capturedStatus = 0;
        let capturedBody: Record<string, unknown> = {};
        const host = {
            switchToHttp: () => ({
                getRequest: () => request,
                getResponse: () => ({
                    code: (code: number) => {
                        capturedStatus = code;
                        return {
                            send: (body: Record<string, unknown>) => {
                                capturedBody = body;
                            },
                        };
                    },
                }),
            }),
        } as unknown as ArgumentsHost;

        filter.catch(exception, host);
        return { status: capturedStatus, body: capturedBody };
    };

    const origConsoleError = console.error;
    console.error = () => {};
    try {
        const internalErr = new Error("DB secret crash password=hunter2");
        const res500 = invoke(internalErr, {
            method: "POST",
            url: "/api/targets",
            ip: "127.0.0.1",
            headers: { "x-request-id": "req-500" },
        });
        assertEquals(res500.status, 500);
        const errPayload = res500.body.error as Record<string, unknown>;
        assertEquals(errPayload.code, "INTERNAL_SERVER_ERROR");
        assertEquals(errPayload.stack, undefined);
        assertEquals(String(errPayload.message).includes("hunter2"), false);
        assertEquals(String(errPayload.message).includes("DB secret crash"), false);

        assertEquals(recordedLogs.length, 1);
        assertEquals(recordedLogs[0]?.level, "ERROR");
        assertEquals(recordedLogs[0]?.source, "API");
        assertEquals(recordedLogs[0]?.category, "HTTP_INTERNAL_ERROR");
        assertEquals(recordedLogs[0]?.requestId, "req-500");
        assertEquals(typeof recordedLogs[0]?.stack, "string");
    } finally {
        console.error = origConsoleError;
    }

    const res401 = invoke(new UnauthorizedException("Authentification requise"), {
        method: "GET",
        url: "/api/system-config",
        ip: "10.0.0.5",
        headers: {},
    });
    assertEquals(res401.status, 401);
    assertEquals(recordedLogs.length, 2);
    assertEquals(recordedLogs[1]?.level, "WARN");
    assertEquals(recordedLogs[1]?.source, "AUTH");
    assertEquals(recordedLogs[1]?.category, "HTTP_UNAUTHORIZED");

    const res403 = invoke(new ForbiddenException("Privilèges insuffisants"), {
        method: "DELETE",
        url: "/api/users/123",
        auth: { role: "OPERATOR", sub: "u_op_1" },
        headers: {},
    });
    assertEquals(res403.status, 403);
    assertEquals(recordedLogs.length, 3);
    assertEquals(recordedLogs[2]?.source, "AUTH");
    assertEquals(recordedLogs[2]?.category, "HTTP_FORBIDDEN");
    assertEquals(recordedLogs[2]?.actorUserId, "u_op_1");

    const res429 = invoke(new HttpException("Trop de tentatives", HttpStatus.TOO_MANY_REQUESTS), {
        method: "POST",
        url: "/api/auth/login",
        ip: "192.168.1.50",
        headers: {},
    });
    assertEquals(res429.status, 429);
    assertEquals(recordedLogs.length, 4);
    assertEquals(recordedLogs[3]?.source, "AUTH");
    assertEquals(recordedLogs[3]?.category, "HTTP_RATE_LIMITED");

    // 404 standard ne pollue pas system_logs
    const res404 = invoke(new NotFoundException("Introuvable"));
    assertEquals(res404.status, 404);
    assertEquals(recordedLogs.length, 4);

    // resolveClientIp ignore un X-Forwarded-For forgé sans req.ip
    invoke(new UnauthorizedException("Forged header test"), {
        method: "GET",
        url: "/api/users",
        headers: { "x-forwarded-for": "198.51.100.42" },
    });
    assertEquals(recordedLogs[4]?.details?.ipAddress, undefined);
});

Deno.test("LogsService - onModuleInit supprime l'index TTL legacy et applique logRetentionDays dynamique", async () => {
    const droppedIndexes: string[] = [];
    const deletedFilters: Array<Record<string, unknown>> = [];

    const mockLogModel = {
        collection: {
            indexes: () =>
                Promise.resolve([
                    { name: "_id_", key: { _id: 1 } },
                    {
                        name: "createdAtDate_1",
                        key: { createdAtDate: 1 },
                        expireAfterSeconds: 2592000,
                    },
                ]),
            dropIndex: (name: string) => {
                droppedIndexes.push(name);
                return Promise.resolve();
            },
        },
        deleteMany: (filter: Record<string, unknown>) => {
            deletedFilters.push(filter);
            return { exec: () => Promise.resolve({ deletedCount: 4 }) };
        },
    };

    const mockSysCfg = {
        getPublicConfig: () => Promise.resolve({ logRetentionDays: 7 }),
    } as unknown as SystemConfigService;

    const service = new LogsService(
        mockLogModel as unknown as Model<SystemLogDocument>,
        undefined,
        undefined,
        mockSysCfg
    );

    try {
        await service.onModuleInit();
        assertEquals(droppedIndexes, ["createdAtDate_1"]);

        const before = Date.now();
        const res = await service.runScheduledRetentionPrune();
        assertEquals(res.deletedCount, 4);
        const cutoff = (deletedFilters[0]?.createdAt as { $lt?: number } | undefined)?.$lt ?? 0;
        assertEquals(Math.abs(cutoff - (before - 7 * 86_400_000)) < 1000, true);
    } finally {
        service.onModuleDestroy();
    }
});

Deno.test("sanitizeLogPayload & DiscordNotifierService - rédige credentials URL, protège __proto__, préserve Error.cause et masque les erreurs webhook", async () => {
    const urlRedacted = sanitizeLogPayload(
        "RPC error https://alice:s3cr3t@polygon-rpc.example/v2/abc"
    );
    assertEquals(urlRedacted, "RPC error https://[REDACTED]:[REDACTED]@polygon-rpc.example/v2/abc");

    const protoPayload = JSON.parse('{"__proto__":{"polluted":true},"ok":"yes"}') as Record<
        string,
        unknown
    >;
    const sanitizedObj = sanitizeLogPayload(protoPayload) as Record<string, unknown>;
    assertEquals(sanitizedObj.ok, "yes");
    assertEquals(({} as { polluted?: boolean }).polluted, undefined);
    assertEquals(Object.getOwnPropertyDescriptor(sanitizedObj, "__proto__")?.enumerable, true);

    const rootCause = new Error("Bearer eyJhbGciOiJIUzI1NiJ9.abcdefgh");
    const wrappedErr = new Error("Outer failure", { cause: rootCause });
    const sanitizedErr = sanitizeLogPayload(wrappedErr) as Record<string, unknown>;
    const sanitizedCause = sanitizedErr.cause as Record<string, unknown>;
    assertEquals(sanitizedCause.name, "Error");
    assertEquals(String(sanitizedCause.message).includes("eyJhbGciOiJIUzI1NiJ9"), false);
    assertEquals(sanitizedCause.message, "Bearer [REDACTED]");

    const origFetch = globalThis.fetch;
    const origWarn = console.warn;
    const warnings: string[] = [];
    console.warn = (...args: unknown[]) => {
        warnings.push(args.map(String).join(" "));
    };
    globalThis.fetch = (() =>
        Promise.reject(
            new Error(
                "request to https://discord.com/api/webhooks/123456/ultra-secret-token failed"
            )
        )) as typeof fetch;

    try {
        const notifier = new DiscordNotifierService(
            "https://discord.com/api/webhooks/123456/ultra-secret-token"
        );
        await notifier.sendSummaryAlert({
            totalCount: 1,
            wonCount: 1,
            lostCount: 0,
            whaleSellCount: 0,
            totalInvestedUsdc: 10,
            totalPayoutUsdc: 15,
            totalRealizedPnlUsdc: 5,
            winRatePercent: 100,
        });
        assertEquals(warnings.length, 1);
        assertEquals(warnings[0]?.includes("ultra-secret-token"), false);
        assertEquals(warnings[0]?.includes("https://discord.com/api/webhooks/[REDACTED]"), true);
    } finally {
        globalThis.fetch = origFetch;
        console.warn = origWarn;
    }
});

Deno.test("APP_FILTER DI - HttpExceptionFilter reçoit LogsService via NestJS DI et journalise les 500", async () => {
    const recordedLogs: Array<Record<string, unknown>> = [];
    const stubLogModel = {
        create: (doc: Record<string, unknown>) => {
            const saved = { _id: `di_log_${recordedLogs.length + 1}`, ...doc };
            recordedLogs.push(saved);
            return Promise.resolve({ ...saved, toObject: () => saved });
        },
        deleteMany: () => ({ exec: () => Promise.resolve({ deletedCount: 0 }) }),
    };

    const fakeConnection = {
        models: { [SystemLogModel.name]: stubLogModel },
        model: () => stubLogModel,
    };

    @Global()
    @Module({
        providers: [{ provide: getConnectionToken(), useValue: fakeConnection }],
        exports: [getConnectionToken()],
    })
    class FakeFilterDbModule {}

    @Controller("probe-err")
    class ProbeErrController {
        @Get("boom")
        boom(): void {
            throw new Error("Simulated unhandled DB error");
        }
    }

    @Module({
        imports: [FakeFilterDbModule, LogsModule],
        controllers: [ProbeErrController],
        providers: [
            { provide: EventsGateway, useValue: { sendToUsers: () => 0 } },
            { provide: APP_FILTER, useClass: HttpExceptionFilter },
        ],
    })
    class TestAppFilterModule {}

    const app = await NestFactory.create<NestFastifyApplication>(
        TestAppFilterModule,
        new FastifyAdapter({ logger: false }),
        { logger: false }
    );
    app.setGlobalPrefix("api");
    await app.listen(0, "127.0.0.1");
    const httpServer = app.getHttpServer() as { address(): { port: number } };
    const baseUrl = `http://127.0.0.1:${httpServer.address().port}/api`;

    const origError = console.error;
    console.error = () => {};
    try {
        const res = await fetch(`${baseUrl}/probe-err/boom`, {
            headers: { "x-request-id": "req-di-500" },
        });
        assertEquals(res.status, 500);
        await res.text();
        await new Promise((r) => setTimeout(r, 15));
        assertEquals(recordedLogs.length, 1);
        assertEquals(recordedLogs[0]?.category, "HTTP_INTERNAL_ERROR");
        assertEquals(recordedLogs[0]?.requestId, "req-di-500");
    } finally {
        console.error = origError;
        await app.close();
    }
});
