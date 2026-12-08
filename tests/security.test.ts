import "reflect-metadata";
import { assertEquals, assertMatch, assertRejects, assertThrows } from "jsr:@std/assert";
import { createHmac } from "node:crypto";
import {
    type ArgumentsHost,
    BadRequestException,
    type ExecutionContext,
    ForbiddenException,
    Global,
    Module,
    UnauthorizedException,
} from "@nestjs/common";
import { APP_GUARD, HttpAdapterHost, NestFactory, Reflector } from "@nestjs/core";
import { getConnectionToken } from "@nestjs/mongoose";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import type { Model } from "mongoose";
import { WebSocket as WsClient } from "ws";
import { ZodError, z } from "zod";
import {
    ALLOWED_ROLES_KEY,
    AllowedRoles,
    IS_PUBLIC_KEY,
    Public,
} from "../src/common/decorators/auth.decorator.ts";
import { HttpExceptionFilter } from "../src/common/filters/http-exception.filter.ts";
import { AuthGuard, type RequestWithAuth } from "../src/common/guards/auth.guard.ts";
import { TransformInterceptor } from "../src/common/interceptors/transform.interceptor.ts";
import { ParseObjectIdPipe } from "../src/common/pipes/parse-object-id.pipe.ts";
import { ZodValidationPipe } from "../src/common/pipes/zod-validation.pipe.ts";
import { TARGETS_SERVICE_TOKEN } from "../src/common/tokens/service.tokens.ts";
import {
    constantTimeEquals,
    generateAsymmetricKeyPairPem,
    importJwtKeyPair,
    importJwtPublicKey,
    signDashboardJwt,
    verifyDashboardJwt,
} from "../src/common/utils/jwt.util.ts";
import {
    type ApiAuthConfig,
    AUTH_COOKIE_NAME,
    parseCorsAllowedOrigins,
    validateRequiredStartupEnv,
    validateStartupSecurityConfig,
} from "../src/config/env.config.ts";
import { ConfigModel } from "../src/database/schemas/config.schema.ts";
import { SystemConfigModel } from "../src/database/schemas/system-config.schema.ts";
import { SystemLogModel } from "../src/database/schemas/system-log.schema.ts";
import { type UserDocument, UserModel } from "../src/database/schemas/user.schema.ts";
import {
    type UserSessionDocument,
    UserSessionModel,
} from "../src/database/schemas/user-session.schema.ts";
import { AuthController } from "../src/modules/auth/auth.controller.ts";
import { AuthModule } from "../src/modules/auth/auth.module.ts";
import { AuthService } from "../src/modules/auth/auth.service.ts";
import { ConfigController, HeartbeatInputSchema } from "../src/modules/config/config.controller.ts";
import { BotConfigService } from "../src/modules/config/config.service.ts";
import { EventsGateway } from "../src/modules/gateway/events.gateway.ts";
import { EventsModule } from "../src/modules/gateway/events.module.ts";
import { LogsController } from "../src/modules/logs/logs.controller.ts";
import { LogsModule } from "../src/modules/logs/logs.module.ts";
import type { CreateSystemLogInput, LogsService } from "../src/modules/logs/logs.service.ts";
import {
    MetricsController,
    PerformanceHistoryQuerySchema,
} from "../src/modules/metrics/metrics.controller.ts";
import { MetricsService } from "../src/modules/metrics/metrics.service.ts";
import {
    ClosedPositionsOptionalQuerySchema,
    ConditionIdParamSchema,
    RedeemPositionBodySchema,
} from "../src/modules/positions/dto/positions-query.schema.ts";
import { PositionsController } from "../src/modules/positions/positions.controller.ts";
import { PositionsService } from "../src/modules/positions/positions.service.ts";
import { SystemController } from "../src/modules/system/system.controller.ts";
import { SystemService } from "../src/modules/system/system.service.ts";
import { SystemConfigController } from "../src/modules/system-config/system-config.controller.ts";
import { SystemConfigModule } from "../src/modules/system-config/system-config.module.ts";
import { TargetsController } from "../src/modules/targets/targets.controller.ts";
import { TargetsService } from "../src/modules/targets/targets.service.ts";
import {
    TradeExistsQuerySchema,
    TradesController,
} from "../src/modules/trades/trades.controller.ts";
import { TradesService } from "../src/modules/trades/trades.service.ts";
import { AccountController, UsersController } from "../src/modules/users/users.controller.ts";
import { UsersModule } from "../src/modules/users/users.module.ts";
import {
    UnresolvedMarketsQuerySchema,
    WhaleTradesController,
} from "../src/modules/whale-trades/whale-trades.controller.ts";
import { WhaleTradesService } from "../src/modules/whale-trades/whale-trades.service.ts";

const ED25519_KEYS = await generateAsymmetricKeyPairPem("EdDSA");
const ES256_KEYS = await generateAsymmetricKeyPairPem("ES256");

const TEST_ADMIN_USERNAME = "secadmin";
const TEST_ADMIN_PASSWORD = "Correct$Horse2026!";

const TEST_AUTH_CONFIG = {
    jwtPrivateKey: ED25519_KEYS.privateKeyPem,
    jwtPublicKey: ED25519_KEYS.publicKeyPem,
    botInternalApiKey: "super-secret-bot-internal-key",
    jwtTtlSeconds: 3600,
    cookieSecure: "auto" as const,
} satisfies ApiAuthConfig;

function createInMemorySecurityAuthModels() {
    const users: Array<Record<string, unknown>> = [];
    const sessions: Array<Record<string, unknown>> = [];

    const userModel = {
        countDocuments: () => ({ exec: () => Promise.resolve(users.length) }),
        find: () => ({
            sort: () => ({
                lean: () => ({
                    exec: () => Promise.resolve([...users]),
                }),
            }),
        }),
        findById: (id: string) => ({
            lean: () => ({
                exec: () =>
                    Promise.resolve(users.find((u) => String(u._id) === String(id)) ?? null),
            }),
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
                _id: `sec_user_${users.length + 1}`,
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
                _id: `sec_sess_${sessions.length + 1}`,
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

function createExecutionContext(
    handler: (...args: unknown[]) => unknown,
    targetClass: new (...args: unknown[]) => unknown,
    request: RequestWithAuth
): ExecutionContext {
    return {
        getHandler: () => handler,
        getClass: () => targetClass,
        switchToHttp: () => ({
            getRequest: () => request,
        }),
    } as unknown as ExecutionContext;
}

function signBotHmac(secret: string, timestamp: string, method: string, path: string): string {
    return createHmac("sha256", secret)
        .update(`${timestamp}:${method.toUpperCase()}:${path}`)
        .digest("hex");
}

class TestProtectedController {
    @Public()
    publicEndpoint() {}

    @AllowedRoles("bot")
    botOnlyEndpoint() {}

    @AllowedRoles("OPERATOR", "ADMIN")
    operatorOrAdminEndpoint() {}

    @AllowedRoles("ADMIN")
    adminOnlyEndpoint() {}

    @AllowedRoles("ADMIN", "OPERATOR", "VIEWER")
    authenticatedUserEndpoint() {}

    sharedEndpoint() {}
}

Deno.test("EnvConfig - refuse de démarrer si les secrets ou la paire de clés manquent / ne correspondent pas", async () => {
    const prevEnv: Record<string, string | undefined> = {
        MONGODB_URI: Deno.env.get("MONGODB_URI"),
        JWT_PRIVATE_KEY: Deno.env.get("JWT_PRIVATE_KEY"),
        JWT_PUBLIC_KEY: Deno.env.get("JWT_PUBLIC_KEY"),
        BOT_INTERNAL_API_KEY: Deno.env.get("BOT_INTERNAL_API_KEY"),
        DASHBOARD_PASSWORD: Deno.env.get("DASHBOARD_PASSWORD"),
    };

    try {
        for (const key of Object.keys(prevEnv)) {
            Deno.env.delete(key);
        }
        assertThrows(
            () => validateRequiredStartupEnv(),
            Error,
            "MONGODB_URI, JWT_PRIVATE_KEY, JWT_PUBLIC_KEY, BOT_INTERNAL_API_KEY"
        );

        // Paire de clés discordante (clé privée Ed25519 + autre clé publique) -> fail-fast
        // Sans DASHBOARD_PASSWORD (supprimé des variables obligatoires en V2)
        const otherKeys = await generateAsymmetricKeyPairPem("EdDSA");
        Deno.env.set("MONGODB_URI", "mongodb://u:p@localhost:27017/db");
        Deno.env.set("JWT_PRIVATE_KEY", ED25519_KEYS.privateKeyPem.replace(/\n/g, "\\n"));
        Deno.env.set("JWT_PUBLIC_KEY", otherKeys.publicKeyPem.replace(/\n/g, "\\n"));
        Deno.env.set("BOT_INTERNAL_API_KEY", TEST_AUTH_CONFIG.botInternalApiKey);

        await assertRejects(
            () => validateStartupSecurityConfig(),
            Error,
            "ne forment pas une paire de clés valide"
        );
    } finally {
        for (const [key, val] of Object.entries(prevEnv)) {
            if (val !== undefined) Deno.env.set(key, val);
            else Deno.env.delete(key);
        }
    }
});

Deno.test("CORS - interdit origin='*' et normalise les origines explicites", () => {
    assertThrows(() => parseCorsAllowedOrigins("*"), Error, "interdit");
    assertThrows(() => parseCorsAllowedOrigins("http://localhost:5173,*"), Error, "interdit");

    const origins = parseCorsAllowedOrigins("http://localhost:5173/, https://bot.example.com/app");
    assertEquals(origins.has("http://localhost:5173"), true);
    assertEquals(origins.has("https://bot.example.com"), true);
    assertEquals(origins.size, 2);
});

Deno.test("JWT asymétrique (EdDSA & ES256) - signe, vérifie avec la clé publique et bloque la confusion d'algorithme", async () => {
    assertEquals(await constantTimeEquals("abc-123", "abc-123"), true);
    assertEquals(await constantTimeEquals("abc-123", "abc-124"), false);
    assertEquals(await constantTimeEquals("short", "much-longer"), false);

    // 1. Ed25519 (EdDSA)
    const edPair = await importJwtKeyPair(ED25519_KEYS.privateKeyPem, ED25519_KEYS.publicKeyPem);
    assertEquals(edPair.algorithm, "EdDSA");
    const edPubOnly = await importJwtPublicKey(edPair.publicKeyPem, "EdDSA", edPair.kid);
    const { token: edToken } = await signDashboardJwt(
        edPair,
        120,
        { sub: "u_1", username: "edadmin", userRole: "ADMIN", sid: "sid_ed", jti: "jti_ed" },
        1_700_000_000
    );

    const validEd = await verifyDashboardJwt(edToken, edPubOnly, 1_700_000_050);
    assertEquals(validEd?.role, "dashboard");
    assertEquals(validEd?.sub, "u_1");
    assertEquals(validEd?.userRole, "ADMIN");
    assertEquals(validEd?.sid, "sid_ed");

    // Expiré
    assertEquals(await verifyDashboardJwt(edToken, edPubOnly, 1_700_000_200), null);

    // Signature altérée
    const tampered = `${edToken.slice(0, -4)}AAAA`;
    assertEquals(await verifyDashboardJwt(tampered, edPubOnly, 1_700_000_050), null);

    // Autre clé publique Ed25519
    const otherEd = await generateAsymmetricKeyPairPem("EdDSA");
    const otherPubOnly = await importJwtPublicKey(otherEd.publicKeyPem, "EdDSA");
    assertEquals(await verifyDashboardJwt(edToken, otherPubOnly, 1_700_000_050), null);

    // 2. ECDSA P-256 (ES256) + rejet algorithme croisé
    const esPair = await importJwtKeyPair(ES256_KEYS.privateKeyPem, ES256_KEYS.publicKeyPem);
    assertEquals(esPair.algorithm, "ES256");
    const { token: esToken } = await signDashboardJwt(
        esPair,
        120,
        { sub: "u_2", username: "esadmin", userRole: "OPERATOR", sid: "sid_es", jti: "jti_es" },
        1_700_000_000
    );
    const esPubOnly = await importJwtPublicKey(esPair.publicKeyPem);
    assertEquals((await verifyDashboardJwt(esToken, esPubOnly, 1_700_000_050))?.role, "dashboard");
    assertEquals(await verifyDashboardJwt(esToken, edPubOnly, 1_700_000_050), null);
});

Deno.test("AuthService - authentifie via compte MongoDB, génère un cookie HttpOnly et limite le brute-force", async () => {
    const { userModel, sessionModel } = createInMemorySecurityAuthModels();
    const authService = new AuthService(TEST_AUTH_CONFIG, userModel, sessionModel);
    await authService.onModuleInit();

    const pubInfo = await authService.getPublicKeyInfo();
    assertEquals(pubInfo.algorithm, "EdDSA");

    await authService.setupInitialAdmin(
        { username: TEST_ADMIN_USERNAME, password: TEST_ADMIN_PASSWORD },
        { ipAddress: "10.0.0.1" }
    );
    const loginResult = await authService.login(
        { username: TEST_ADMIN_USERNAME, password: TEST_ADMIN_PASSWORD },
        { ipAddress: "10.0.0.1" }
    );
    assertEquals(loginResult.authenticated, true);
    if (!loginResult.authenticated) throw new Error("Expected authenticated");
    assertEquals(loginResult.role, "dashboard");
    assertEquals(loginResult.userRole, "ADMIN");

    const httpCookie = authService.buildAuthCookieHeader(loginResult.accessToken, 3600, false);
    assertMatch(httpCookie, new RegExp(`${AUTH_COOKIE_NAME}=`));
    assertMatch(httpCookie, /HttpOnly/);
    assertMatch(httpCookie, /SameSite=Lax/);
    assertEquals(httpCookie.includes("; Secure"), false);

    const httpsCookie = authService.buildAuthCookieHeader(loginResult.accessToken, 3600, true);
    assertMatch(httpsCookie, /; Secure/);

    for (let i = 0; i < 10; i++) {
        await assertRejects(
            () =>
                authService.login(
                    { username: `unknown_${i}`, password: "wrong-password" },
                    { ipAddress: "10.0.0.2" }
                ),
            UnauthorizedException
        );
    }

    let lockedStatus = 0;
    try {
        await authService.login(
            { username: TEST_ADMIN_USERNAME, password: TEST_ADMIN_PASSWORD },
            { ipAddress: "10.0.0.2" }
        );
    } catch (err: unknown) {
        lockedStatus = (err as { getStatus?: () => number }).getStatus?.() ?? 0;
    }
    assertEquals(lockedStatus, 429);
});

Deno.test("AuthGuard - valide JWT asymétrique cookie/Bearer, principal optionnel @Public, HMAC bot et RBAC granulaire", async () => {
    const { userModel, sessionModel } = createInMemorySecurityAuthModels();
    const authLogs: CreateSystemLogInput[] = [];
    const mockLogsService = {
        record: (input: CreateSystemLogInput) => {
            authLogs.push(input);
            return Promise.resolve({
                id: `log_${authLogs.length}`,
                ...input,
                createdAt: Date.now(),
            });
        },
    } as unknown as Pick<LogsService, "record">;
    const authService = new AuthService(TEST_AUTH_CONFIG, userModel, sessionModel, mockLogsService);
    await authService.onModuleInit();
    const guard = new AuthGuard(new Reflector(), authService);
    const controller = new TestProtectedController();
    const { accessToken: adminToken } = await authService.setupInitialAdmin(
        { username: TEST_ADMIN_USERNAME, password: TEST_ADMIN_PASSWORD },
        { ipAddress: "test" }
    );

    const edPair = await importJwtKeyPair(ED25519_KEYS.privateKeyPem, ED25519_KEYS.publicKeyPem);
    const operatorDoc = await userModel.create({
        username: "opuser",
        passwordHash: "hash",
        role: "OPERATOR",
        isActive: true,
    });
    const viewerDoc = await userModel.create({
        username: "viewuser",
        passwordHash: "hash",
        role: "VIEWER",
        isActive: true,
    });
    const opSid = "sid_op_guard";
    const viewSid = "sid_view_guard";
    await sessionModel.create({
        sessionId: opSid,
        userId: String((operatorDoc as { _id?: unknown })._id ?? "sec_user_2"),
        jti: "jti_op",
        expiresAt: new Date(Date.now() + 3600_000),
        revokedAt: null,
    });
    await sessionModel.create({
        sessionId: viewSid,
        userId: String((viewerDoc as { _id?: unknown })._id ?? "sec_user_3"),
        jti: "jti_view",
        expiresAt: new Date(Date.now() + 3600_000),
        revokedAt: null,
    });
    const { token: operatorToken } = await signDashboardJwt(edPair, 3600, {
        sub: String((operatorDoc as { _id?: unknown })._id ?? "sec_user_2"),
        username: "opuser",
        userRole: "OPERATOR",
        sid: opSid,
    });
    const { token: viewerToken } = await signDashboardJwt(edPair, 3600, {
        sub: String((viewerDoc as { _id?: unknown })._id ?? "sec_user_3"),
        username: "viewuser",
        userRole: "VIEWER",
        sid: viewSid,
    });
    const { token: expiredToken } = await signDashboardJwt(
        edPair,
        60,
        {
            sub: "sec_user_1",
            username: TEST_ADMIN_USERNAME,
            userRole: "ADMIN",
            sid: "sid_expired",
        },
        Math.floor(Date.now() / 1000) - 3600
    );

    assertEquals(Reflect.getMetadata(IS_PUBLIC_KEY, controller.publicEndpoint), true);
    assertEquals(Reflect.getMetadata(ALLOWED_ROLES_KEY, controller.botOnlyEndpoint), ["bot"]);

    // @Public() sans cookie -> autorisé avec auth === undefined
    const publicAnonReq: RequestWithAuth = { headers: {} };
    assertEquals(
        await guard.canActivate(
            createExecutionContext(
                controller.publicEndpoint,
                TestProtectedController,
                publicAnonReq
            )
        ),
        true
    );
    assertEquals(publicAnonReq.auth, undefined);

    // @Public() avec JWT expiré -> autorisé avec auth === undefined (lecture seule visiteur!)
    const publicExpiredReq: RequestWithAuth = {
        headers: { cookie: `${AUTH_COOKIE_NAME}=${encodeURIComponent(expiredToken)}` },
    };
    assertEquals(
        await guard.canActivate(
            createExecutionContext(
                controller.publicEndpoint,
                TestProtectedController,
                publicExpiredReq
            )
        ),
        true
    );
    assertEquals(publicExpiredReq.auth, undefined);

    // @Public() avec cookie valide -> autorisé ET request.auth résolu
    const publicAuthedReq: RequestWithAuth = {
        headers: { cookie: `${AUTH_COOKIE_NAME}=${encodeURIComponent(adminToken)}` },
    };
    assertEquals(
        await guard.canActivate(
            createExecutionContext(
                controller.publicEndpoint,
                TestProtectedController,
                publicAuthedReq
            )
        ),
        true
    );
    assertEquals(publicAuthedReq.auth?.role, "ADMIN");
    assertEquals(publicAuthedReq.auth?.userRole, "ADMIN");

    // @Public() avec x-bot-api-key valide -> autorisé ET request.auth.role === "bot"
    const publicBotReq: RequestWithAuth = {
        headers: { "x-bot-api-key": TEST_AUTH_CONFIG.botInternalApiKey },
    };
    assertEquals(
        await guard.canActivate(
            createExecutionContext(controller.publicEndpoint, TestProtectedController, publicBotReq)
        ),
        true
    );
    assertEquals(publicBotReq.auth?.role, "bot");

    await assertRejects(
        () =>
            guard.canActivate(
                createExecutionContext(controller.sharedEndpoint, TestProtectedController, {
                    headers: {},
                })
            ),
        UnauthorizedException
    );

    // ADMIN passe OPERATOR|ADMIN et ADMIN; refusé sur bot
    const dashCookieReq: RequestWithAuth = {
        headers: { cookie: `foo=bar; ${AUTH_COOKIE_NAME}=${encodeURIComponent(adminToken)}` },
    };
    assertEquals(
        await guard.canActivate(
            createExecutionContext(
                controller.operatorOrAdminEndpoint,
                TestProtectedController,
                dashCookieReq
            )
        ),
        true
    );
    assertEquals(dashCookieReq.auth?.role, "ADMIN");
    assertEquals(dashCookieReq.auth?.userRole, "ADMIN");

    await assertRejects(
        () =>
            guard.canActivate(
                createExecutionContext(controller.botOnlyEndpoint, TestProtectedController, {
                    headers: { authorization: `Bearer ${adminToken}` },
                })
            ),
        ForbiddenException
    );

    // OPERATOR passe OPERATOR|ADMIN et authenticatedUser; refusé sur ADMIN
    assertEquals(
        await guard.canActivate(
            createExecutionContext(controller.operatorOrAdminEndpoint, TestProtectedController, {
                headers: { authorization: `Bearer ${operatorToken}` },
            })
        ),
        true
    );
    await assertRejects(
        () =>
            guard.canActivate(
                createExecutionContext(controller.adminOnlyEndpoint, TestProtectedController, {
                    headers: { authorization: `Bearer ${operatorToken}` },
                })
            ),
        ForbiddenException
    );

    // VIEWER passe authenticatedUser; refusé sur OPERATOR|ADMIN et ADMIN
    assertEquals(
        await guard.canActivate(
            createExecutionContext(controller.authenticatedUserEndpoint, TestProtectedController, {
                headers: { authorization: `Bearer ${viewerToken}` },
            })
        ),
        true
    );
    await assertRejects(
        () =>
            guard.canActivate(
                createExecutionContext(
                    controller.operatorOrAdminEndpoint,
                    TestProtectedController,
                    {
                        headers: { authorization: `Bearer ${viewerToken}` },
                    }
                )
            ),
        ForbiddenException
    );

    // Bot sans HMAC (compatibilité) puis avec HMAC horodaté valide
    const botReq: RequestWithAuth = {
        headers: { "x-bot-api-key": TEST_AUTH_CONFIG.botInternalApiKey },
    };
    assertEquals(
        await guard.canActivate(
            createExecutionContext(controller.botOnlyEndpoint, TestProtectedController, botReq)
        ),
        true
    );
    assertEquals(botReq.auth?.role, "bot");

    const nowTs = String(Date.now());
    const validHmacSig = signBotHmac(
        TEST_AUTH_CONFIG.botInternalApiKey,
        nowTs,
        "POST",
        "/api/trades"
    );
    const botHmacReq: RequestWithAuth = {
        method: "POST",
        url: "/api/trades?dryRun=true",
        headers: {
            "x-bot-api-key": TEST_AUTH_CONFIG.botInternalApiKey,
            "x-bot-timestamp": nowTs,
            "x-bot-signature": validHmacSig,
        },
    };
    assertEquals(
        await guard.canActivate(
            createExecutionContext(controller.botOnlyEndpoint, TestProtectedController, botHmacReq)
        ),
        true
    );

    // HMAC avec un seul des 2 headers -> 401 + log WARN BOT_AUTH_FAILED
    const logsBeforeFail = authLogs.length;
    await assertRejects(
        () =>
            guard.canActivate(
                createExecutionContext(controller.botOnlyEndpoint, TestProtectedController, {
                    method: "POST",
                    url: "/api/trades",
                    headers: {
                        "x-bot-api-key": TEST_AUTH_CONFIG.botInternalApiKey,
                        "x-bot-signature": validHmacSig,
                    },
                })
            ),
        UnauthorizedException
    );
    assertEquals(authLogs.length, logsBeforeFail + 1);
    assertEquals(authLogs.at(-1)?.source, "AUTH");
    assertEquals(authLogs.at(-1)?.category, "BOT_AUTH_FAILED");

    // HMAC expiré (> 60_000 ms) -> 401 + log WARN BOT_AUTH_FAILED
    const staleTs = String(Date.now() - 65_000);
    await assertRejects(
        () =>
            guard.canActivate(
                createExecutionContext(controller.botOnlyEndpoint, TestProtectedController, {
                    method: "POST",
                    url: "/api/trades",
                    headers: {
                        "x-bot-api-key": TEST_AUTH_CONFIG.botInternalApiKey,
                        "x-bot-timestamp": staleTs,
                        "x-bot-signature": signBotHmac(
                            TEST_AUTH_CONFIG.botInternalApiKey,
                            staleTs,
                            "POST",
                            "/api/trades"
                        ),
                    },
                })
            ),
        UnauthorizedException
    );
    assertEquals(authLogs.at(-1)?.category, "BOT_AUTH_FAILED");

    // HMAC signature altérée -> 401 + log WARN BOT_AUTH_FAILED
    await assertRejects(
        () =>
            guard.canActivate(
                createExecutionContext(controller.botOnlyEndpoint, TestProtectedController, {
                    method: "POST",
                    url: "/api/trades",
                    headers: {
                        "x-bot-api-key": TEST_AUTH_CONFIG.botInternalApiKey,
                        "x-bot-timestamp": nowTs,
                        "x-bot-signature": "0".repeat(64),
                    },
                })
            ),
        UnauthorizedException
    );
    assertEquals(authLogs.at(-1)?.category, "BOT_AUTH_FAILED");

    await assertRejects(
        () =>
            guard.canActivate(
                createExecutionContext(
                    controller.operatorOrAdminEndpoint,
                    TestProtectedController,
                    {
                        headers: { "x-bot-api-key": TEST_AUTH_CONFIG.botInternalApiKey },
                    }
                )
            ),
        ForbiddenException
    );

    await assertRejects(
        () =>
            guard.canActivate(
                createExecutionContext(controller.botOnlyEndpoint, TestProtectedController, {
                    headers: { "x-bot-api-key": "invalid-key" },
                })
            ),
        UnauthorizedException
    );
    assertEquals(authLogs.at(-1)?.category, "BOT_AUTH_FAILED");
});

Deno.test("EventsGateway - bloque l'usurpation role=bot/dryRun et authentifie WS", async () => {
    const prevPort = Deno.env.get("WS_PORT");
    const prevHost = Deno.env.get("WS_HOST");
    const prevCors = Deno.env.get("CORS_ORIGIN");
    Deno.env.set("WS_PORT", "0");
    Deno.env.set("WS_HOST", "127.0.0.1");
    Deno.env.set("CORS_ORIGIN", "http://localhost:5173");

    const { userModel, sessionModel } = createInMemorySecurityAuthModels();
    const authService = new AuthService(TEST_AUTH_CONFIG, userModel, sessionModel);
    await authService.onModuleInit();
    const gateway = new EventsGateway(authService);
    gateway.onModuleInit();

    const boundPort = await gateway.whenReady();
    const { accessToken: token } = await authService.setupInitialAdmin(
        { username: TEST_ADMIN_USERNAME, password: TEST_ADMIN_PASSWORD },
        { ipAddress: "ws-test" }
    );

    try {
        const anonRejected = await new Promise<boolean>((resolve, reject) => {
            const client = new WsClient(`ws://127.0.0.1:${boundPort}/?role=bot&dryRun=false`);
            client.on("unexpected-response", (_req: unknown, res: { statusCode?: number }) => {
                resolve(res.statusCode === 401);
                client.terminate();
            });
            client.on("open", () => {
                client.close();
                resolve(false);
            });
            client.on("error", reject);
        });
        assertEquals(anonRejected, true);
        assertEquals(gateway.isBotConnected(), false);
        assertEquals(gateway.getBotDryRun(), null);

        const guestBotSpoofClose = await new Promise<number>((resolve, reject) => {
            const client = new WsClient(`ws://127.0.0.1:${boundPort}/ws`, {
                headers: { Origin: "http://localhost:5173" },
            });
            client.on("open", () => {
                client.send(JSON.stringify({ event: "bot:identify", role: "bot", dryRun: false }));
            });
            client.on("close", (code: number) => resolve(code));
            client.on("error", reject);
        });
        assertEquals(guestBotSpoofClose, 1008);
        assertEquals(gateway.isBotConnected(), false);
        assertEquals(gateway.getBotDryRun(), null);

        const badOriginRejected = await new Promise<boolean>((resolve, reject) => {
            const client = new WsClient(`ws://127.0.0.1:${boundPort}`, {
                headers: {
                    Origin: "https://evil.example",
                    Authorization: `Bearer ${token}`,
                },
            });
            client.on("unexpected-response", (_req: unknown, res: { statusCode?: number }) => {
                resolve(res.statusCode === 403);
                client.terminate();
            });
            client.on("open", () => {
                client.close();
                resolve(false);
            });
            client.on("error", reject);
        });
        assertEquals(badOriginRejected, true);

        const proxiedSameOriginAllowed = await new Promise<boolean>((resolve, reject) => {
            const client = new WsClient(`ws://127.0.0.1:${boundPort}/ws`, {
                headers: {
                    Host: "188.245.173.61:5173",
                    Origin: "http://188.245.173.61:5173",
                    "X-Forwarded-Proto": "http",
                    Cookie: `${AUTH_COOKIE_NAME}=${encodeURIComponent(token)}`,
                },
            });
            client.on("unexpected-response", (_req: unknown, res: { statusCode?: number }) => {
                client.terminate();
                resolve(res.statusCode === 101);
            });
            client.on("open", () => {
                client.close();
                resolve(true);
            });
            client.on("error", reject);
        });
        assertEquals(proxiedSameOriginAllowed, true);

        const crossPortSameHostRejected = await new Promise<boolean>((resolve, reject) => {
            const client = new WsClient(`ws://127.0.0.1:${boundPort}/ws`, {
                headers: {
                    Host: "188.245.173.61:5173",
                    Origin: "http://188.245.173.61:8080",
                    "X-Forwarded-Proto": "http",
                    Cookie: `${AUTH_COOKIE_NAME}=${encodeURIComponent(token)}`,
                },
            });
            client.on("unexpected-response", (_req: unknown, res: { statusCode?: number }) => {
                resolve(res.statusCode === 403);
                client.terminate();
            });
            client.on("open", () => {
                client.close();
                resolve(false);
            });
            client.on("error", reject);
        });
        assertEquals(crossPortSameHostRejected, true);

        const spoofCloseCode = await new Promise<number>((resolve) => {
            const client = new WsClient(`ws://127.0.0.1:${boundPort}`, {
                headers: {
                    Origin: "http://localhost:5173",
                    Cookie: `${AUTH_COOKIE_NAME}=${encodeURIComponent(token)}`,
                },
            });
            client.on("open", () => {
                client.send(
                    JSON.stringify({
                        event: "bot:identify",
                        role: "bot",
                        version: "9.9.9",
                        dryRun: false,
                    })
                );
            });
            client.on("close", (code: number) => resolve(code));
        });
        assertEquals(spoofCloseCode, 1008);
        assertEquals(gateway.isBotConnected(), false);
        assertEquals(gateway.getBotDryRun(), null);
        assertEquals(gateway.getBotVersion(), null);

        const botHmacTs = String(Date.now());
        const botHmacRejected = await new Promise<boolean>((resolve, reject) => {
            const client = new WsClient(`ws://127.0.0.1:${boundPort}/?role=bot`, {
                headers: {
                    "x-bot-api-key": TEST_AUTH_CONFIG.botInternalApiKey,
                    "x-bot-timestamp": botHmacTs,
                    "x-bot-signature": "f".repeat(64),
                },
            });
            client.on("unexpected-response", (_req: unknown, res: { statusCode?: number }) => {
                resolve(res.statusCode === 401);
                client.terminate();
            });
            client.on("open", () => {
                client.close();
                resolve(false);
            });
            client.on("error", reject);
        });
        assertEquals(botHmacRejected, true);

        await new Promise<void>((resolve, reject) => {
            const wsTs = String(Date.now());
            const wsSig = signBotHmac(TEST_AUTH_CONFIG.botInternalApiKey, wsTs, "GET", "/");
            const botSocket = new WsClient(
                `ws://127.0.0.1:${boundPort}/?role=bot&version=1.2.3&dryRun=false`,
                {
                    headers: {
                        "x-bot-api-key": TEST_AUTH_CONFIG.botInternalApiKey,
                        "x-bot-timestamp": wsTs,
                        "x-bot-signature": wsSig,
                    },
                }
            );
            botSocket.on("open", () => {
                setTimeout(() => {
                    try {
                        assertEquals(gateway.isBotConnected(), true);
                        assertEquals(gateway.getBotVersion(), "1.2.3");
                        assertEquals(gateway.getBotDryRun(), false);
                        botSocket.close();
                    } catch (err) {
                        botSocket.terminate();
                        reject(err);
                    }
                }, 40);
            });
            botSocket.on("close", () => resolve());
            botSocket.on("error", reject);
        });
    } finally {
        gateway.onModuleDestroy();
        if (prevPort !== undefined) Deno.env.set("WS_PORT", prevPort);
        else Deno.env.delete("WS_PORT");
        if (prevHost !== undefined) Deno.env.set("WS_HOST", prevHost);
        else Deno.env.delete("WS_HOST");
        if (prevCors !== undefined) Deno.env.set("CORS_ORIGIN", prevCors);
        else Deno.env.delete("CORS_ORIGIN");
    }
});

Deno.test("HttpExceptionFilter - masque les erreurs internes et formate CastError/11000/ZodError", () => {
    const filter = new HttpExceptionFilter();
    const invokeFilter = (
        exception: unknown
    ): { status: number; body: Record<string, unknown> } => {
        let capturedStatus = 0;
        let capturedBody: Record<string, unknown> = {};
        const host = {
            switchToHttp: () => ({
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
        const internal = invokeFilter(new Error("mongodb://admin:secret@db:27017 ECONNREFUSED"));
        assertEquals(internal.status, 500);
        const errObj = internal.body.error as { code: string; message: string };
        assertEquals(errObj.code, "INTERNAL_SERVER_ERROR");
        assertEquals(errObj.message.includes("secret"), false);
        assertEquals(errObj.message.includes("mongodb://"), false);
    } finally {
        console.error = origConsoleError;
    }

    const castErr = new Error("Cast to ObjectId failed for value 'abc'");
    castErr.name = "CastError";
    const castRes = invokeFilter(castErr);
    assertEquals(castRes.status, 400);

    const dupErr = Object.assign(new Error("E11000 duplicate key index_foo"), {
        name: "MongoServerError",
        code: 11000,
    });
    const dupRes = invokeFilter(dupErr);
    assertEquals(dupRes.status, 409);

    const parsed = z.object({ limit: z.number().int() }).safeParse({ limit: "oops" });
    assertEquals(parsed.success, false);
    if (!parsed.success) {
        const zodRes = invokeFilter(new ZodError(parsed.error.issues));
        assertEquals(zodRes.status, 400);
    }
});

Deno.test("Pipes & schémas Zod des contrôleurs - rejettent les paramètres invalides en 400", () => {
    const objectIdPipe = new ParseObjectIdPipe();
    assertEquals(objectIdPipe.transform("507f1f77bcf86cd799439011"), "507f1f77bcf86cd799439011");
    assertThrows(() => objectIdPipe.transform("invalid-id"), BadRequestException);

    const closedPipe = new ZodValidationPipe(ClosedPositionsOptionalQuerySchema);
    assertThrows(() => closedPipe.transform({ page: "abc" }), BadRequestException);
    assertThrows(() => closedPipe.transform({ limit: 500 }), BadRequestException);

    const redeemPipe = new ZodValidationPipe(RedeemPositionBodySchema);
    assertEquals(redeemPipe.transform({ txHash: "sim_tx_multi_1" }).txHash, "sim_tx_multi_1");
    assertThrows(() => redeemPipe.transform({ txHash: "bad tx / hash" }), BadRequestException);

    const conditionPipe = new ZodValidationPipe(ConditionIdParamSchema);
    assertEquals(conditionPipe.transform("0xabc123"), "0xabc123");
    assertThrows(() => conditionPipe.transform("$ne:null"), BadRequestException);

    const heartbeatPipe = new ZodValidationPipe(HeartbeatInputSchema);
    assertEquals(heartbeatPipe.transform({ dryRun: true, liveBalanceUsdc: 100 }).dryRun, true);
    assertThrows(() => heartbeatPipe.transform({ liveBalanceUsdc: -5 }), BadRequestException);

    const existsPipe = new ZodValidationPipe(TradeExistsQuerySchema);
    assertThrows(() => existsPipe.transform({ isDryRun: "maybe" }), BadRequestException);

    const unresolvedPipe = new ZodValidationPipe(UnresolvedMarketsQuerySchema);
    assertEquals(unresolvedPipe.transform({}).limit, 30);
    assertThrows(() => unresolvedPipe.transform({ limit: 999 }), BadRequestException);

    const perfHistoryPipe = new ZodValidationPipe(PerformanceHistoryQuerySchema);
    assertEquals(perfHistoryPipe.transform({}).limit, 300);
    assertThrows(() => perfHistoryPipe.transform({ raw: "yes" }), BadRequestException);
});

Deno.test("Contrôleurs REST - audit complet RBAC (@Public / @AllowedRoles, zéro rôle legacy 'dashboard')", () => {
    const assertPublic = (proto: object, method: string) => {
        const handler = (proto as Record<string, unknown>)[method] as object;
        assertEquals(
            Reflect.getMetadata(IS_PUBLIC_KEY, handler),
            true,
            `${method} must be @Public`
        );
        assertEquals(
            Reflect.getMetadata(ALLOWED_ROLES_KEY, handler),
            undefined,
            `${method} must not have @AllowedRoles`
        );
    };
    const assertRoles = (proto: object, method: string, expected: string[]) => {
        const handler = (proto as Record<string, unknown>)[method] as object;
        assertEquals(
            Reflect.getMetadata(ALLOWED_ROLES_KEY, handler),
            expected,
            `${method} roles mismatch`
        );
    };

    assertPublic(AuthController.prototype, "getPublicKey");
    assertPublic(AuthController.prototype, "getSetupStatus");
    assertPublic(AuthController.prototype, "setupInitialAdmin");
    assertPublic(AuthController.prototype, "getSession");
    assertPublic(AuthController.prototype, "login");
    assertPublic(AuthController.prototype, "verifyTwoFactor");
    assertPublic(AuthController.prototype, "logout");
    assertPublic(SystemController.prototype, "getVersions");

    assertPublic(TargetsController.prototype, "findAll");
    assertPublic(TargetsController.prototype, "findById");
    assertRoles(TargetsController.prototype, "create", ["OPERATOR", "ADMIN", "bot"]);
    assertRoles(TargetsController.prototype, "update", ["OPERATOR", "ADMIN"]);
    assertRoles(TargetsController.prototype, "delete", ["OPERATOR", "ADMIN"]);

    assertPublic(PositionsController.prototype, "findAll");
    assertPublic(PositionsController.prototype, "getClosedSummary");
    assertPublic(PositionsController.prototype, "findClosed");
    assertPublic(PositionsController.prototype, "findById");
    assertRoles(PositionsController.prototype, "findUnredeemed", ["OPERATOR", "ADMIN", "bot"]);
    assertRoles(PositionsController.prototype, "requestSync", ["OPERATOR", "ADMIN"]);
    assertRoles(PositionsController.prototype, "settle", ["OPERATOR", "ADMIN"]);
    assertRoles(PositionsController.prototype, "closePosition", ["bot"]);
    assertRoles(PositionsController.prototype, "recordRedeem", ["bot"]);

    assertPublic(TradesController.prototype, "hasExecutedTrade");
    assertPublic(TradesController.prototype, "findAll");
    assertRoles(TradesController.prototype, "recordTrade", ["bot"]);
    assertRoles(TradesController.prototype, "resetSimulation", ["OPERATOR", "ADMIN"]);

    assertPublic(MetricsController.prototype, "getMetrics");
    assertPublic(MetricsController.prototype, "getPerformanceHistory");
    assertPublic(MetricsController.prototype, "getPerformanceDashboard");
    assertPublic(MetricsController.prototype, "getPeriodSummary");

    assertPublic(ConfigController.prototype, "getConfig");
    assertRoles(ConfigController.prototype, "updateConfig", ["ADMIN", "OPERATOR"]);
    assertRoles(ConfigController.prototype, "deposit", ["OPERATOR", "ADMIN"]);
    assertRoles(ConfigController.prototype, "withdraw", ["OPERATOR", "ADMIN"]);
    assertRoles(ConfigController.prototype, "adjust", ["OPERATOR", "ADMIN"]);
    assertRoles(ConfigController.prototype, "heartbeat", ["bot"]);
    assertRoles(ConfigController.prototype, "shutdown", ["bot"]);

    assertRoles(WhaleTradesController.prototype, "recordWhaleTrade", ["bot"]);
    assertRoles(WhaleTradesController.prototype, "getUnresolvedMarkets", [
        "OPERATOR",
        "ADMIN",
        "bot",
    ]);
    assertRoles(WhaleTradesController.prototype, "syncResolutions", ["bot"]);

    assertRoles(LogsController.prototype, "findAll", ["OPERATOR", "ADMIN"]);
    assertRoles(LogsController.prototype, "getStats24h", ["OPERATOR", "ADMIN"]);
    assertRoles(LogsController.prototype, "recordBotLogs", ["bot"]);
    assertRoles(LogsController.prototype, "prune", ["ADMIN"]);

    assertEquals(Reflect.getMetadata(ALLOWED_ROLES_KEY, UsersController), ["ADMIN"]);
    assertEquals(Reflect.getMetadata(ALLOWED_ROLES_KEY, AccountController), [
        "ADMIN",
        "OPERATOR",
        "VIEWER",
    ]);

    assertRoles(SystemConfigController.prototype, "getPublicConfig", ["ADMIN"]);
    assertRoles(SystemConfigController.prototype, "updateSystemConfig", ["ADMIN"]);
    assertRoles(SystemConfigController.prototype, "getBotRuntimeConfig", ["bot"]);
    assertRoles(SystemConfigController.prototype, "getBotRuntimeTargets", ["bot"]);
});

Deno.test("Intégration HTTP Fastify/NestJS - lecture seule publique, RBAC VIEWER/OPERATOR/ADMIN, Bot HMAC et CORS", async () => {
    const prevEnv: Record<string, string | undefined> = {
        JWT_PRIVATE_KEY: Deno.env.get("JWT_PRIVATE_KEY"),
        JWT_PUBLIC_KEY: Deno.env.get("JWT_PUBLIC_KEY"),
        BOT_INTERNAL_API_KEY: Deno.env.get("BOT_INTERNAL_API_KEY"),
        CORS_ORIGIN: Deno.env.get("CORS_ORIGIN"),
        WS_PORT: Deno.env.get("WS_PORT"),
        WS_HOST: Deno.env.get("WS_HOST"),
    };
    Deno.env.set("JWT_PRIVATE_KEY", TEST_AUTH_CONFIG.jwtPrivateKey);
    Deno.env.set("JWT_PUBLIC_KEY", TEST_AUTH_CONFIG.jwtPublicKey);
    Deno.env.set("BOT_INTERNAL_API_KEY", TEST_AUTH_CONFIG.botInternalApiKey);
    Deno.env.set("CORS_ORIGIN", "http://localhost:5173");
    Deno.env.set("WS_PORT", "0");
    Deno.env.set("WS_HOST", "127.0.0.1");

    const { userModel, sessionModel } = createInMemorySecurityAuthModels();
    const recordedSystemLogs: Array<Record<string, unknown>> = [];
    const emptyFindOne = () => ({ lean: () => ({ exec: () => Promise.resolve(null) }) });
    const stubSysConfigModel = {
        findOne: emptyFindOne,
        create: (d: Record<string, unknown>) => Promise.resolve(d),
    };
    const stubConfigModel = {
        findOne: emptyFindOne,
        create: (d: Record<string, unknown>) => Promise.resolve(d),
    };
    const stubLogModel = {
        create: (doc: Record<string, unknown>) => {
            const stored = { _id: `sec_log_${recordedSystemLogs.length + 1}`, ...doc };
            recordedSystemLogs.push(stored);
            return Promise.resolve({ ...stored, toObject: () => stored });
        },
        insertMany: (docs: Array<Record<string, unknown>>) => {
            const stored = docs.map((d, i) => ({
                _id: `sec_log_batch_${recordedSystemLogs.length + i + 1}`,
                ...d,
            }));
            recordedSystemLogs.push(...stored);
            return Promise.resolve(stored);
        },
        find: (filter: Record<string, unknown> = {}) => {
            const matched = recordedSystemLogs.filter((doc) => {
                const sourceCond = filter.source as { $nin?: string[] } | string | undefined;
                if (typeof sourceCond === "string" && doc.source !== sourceCond) return false;
                if (
                    sourceCond &&
                    typeof sourceCond === "object" &&
                    Array.isArray(sourceCond.$nin) &&
                    sourceCond.$nin.includes(String(doc.source))
                ) {
                    return false;
                }
                return true;
            });
            return {
                sort: () => ({
                    skip: () => ({
                        limit: () => ({
                            lean: () => ({ exec: () => Promise.resolve(matched) }),
                        }),
                    }),
                }),
            };
        },
        countDocuments: (filter: Record<string, unknown> = {}) => ({
            exec: () =>
                Promise.resolve(
                    recordedSystemLogs.filter((doc) => {
                        const sourceCond = filter.source as
                            | { $nin?: string[] }
                            | string
                            | undefined;
                        if (typeof sourceCond === "string" && doc.source !== sourceCond)
                            return false;
                        if (
                            sourceCond &&
                            typeof sourceCond === "object" &&
                            Array.isArray(sourceCond.$nin) &&
                            sourceCond.$nin.includes(String(doc.source))
                        ) {
                            return false;
                        }
                        return true;
                    }).length
                ),
        }),
        aggregate: () => Promise.resolve([]),
        deleteMany: () => ({ exec: () => Promise.resolve({ deletedCount: 0 }) }),
    };

    const fakeModelsMap: Record<string, unknown> = {
        [UserModel.name]: userModel,
        [UserSessionModel.name]: sessionModel,
        [SystemConfigModel.name]: stubSysConfigModel,
        [ConfigModel.name]: stubConfigModel,
        [SystemLogModel.name]: stubLogModel,
    };
    const fakeConnection = {
        models: fakeModelsMap,
        model: (name: string) => fakeModelsMap[name],
    };

    let currentDryRun = true;
    const publicTargetSample = {
        id: "507f1f77bcf86cd799439011",
        address: "0x4bfb41d5b3570defd03c39a9a4d8de6bd8b8982e",
        alias: "Public Whale",
        enabled: true,
        weightMultiplier: 1,
        simulationMode: false,
        notifications: {
            webEnabled: true,
            discordEnabled: true,
            notifyOnBuy: true,
            notifyOnSell: true,
            notifyOnReject: true,
            notifyOnClose: true,
            hasCustomDiscordWebhook: true,
        },
        stats: {
            totalCopiedTrades: 0,
            totalCopiedVolumeUsdc: 0,
            realizedPnlUsdc: 0,
            winRatePercent: 0,
        },
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
    };
    const botTargetSample = {
        ...publicTargetSample,
        notifications: {
            ...publicTargetSample.notifications,
            discordWebhookUrl: "https://discord.com/api/webhooks/123/secret",
        },
    };
    const mockTargetsService = {
        findAll: () => Promise.resolve([publicTargetSample]),
        findAllForBot: () => Promise.resolve([botTargetSample]),
        findById: () => Promise.resolve(publicTargetSample),
        create: (dto: Record<string, unknown>) =>
            Promise.resolve({ ...publicTargetSample, ...dto }),
        update: (_id: string, dto: Record<string, unknown>) =>
            Promise.resolve({ ...publicTargetSample, ...dto }),
        delete: () => Promise.resolve(true),
    };

    @Global()
    @Module({
        providers: [{ provide: getConnectionToken(), useValue: fakeConnection }],
        exports: [getConnectionToken()],
    })
    class FakeSecurityDatabaseModule {}

    @Module({
        imports: [
            FakeSecurityDatabaseModule,
            EventsModule,
            LogsModule,
            SystemConfigModule,
            AuthModule,
            UsersModule,
        ],
        controllers: [
            SystemController,
            TargetsController,
            PositionsController,
            TradesController,
            MetricsController,
            ConfigController,
            WhaleTradesController,
        ],
        providers: [
            {
                provide: SystemService,
                useValue: {
                    getVersions: () => ({
                        api: "1.0.0",
                        bot: null,
                        shared: "1.0.0",
                        botOnline: false,
                        updatedAt: Date.now(),
                    }),
                },
            },
            { provide: TargetsService, useValue: mockTargetsService },
            { provide: TARGETS_SERVICE_TOKEN, useValue: mockTargetsService },
            {
                provide: PositionsService,
                useValue: {
                    findAll: () => Promise.resolve([]),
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
                    findClosed: () => Promise.resolve([]),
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
                    findUnredeemedWinningPositions: () => Promise.resolve([]),
                    requestPositionSync: () => ({
                        requested: true,
                        botOnline: false,
                        message: "ok",
                        requestedAt: Date.now(),
                    }),
                    closePosition: () => Promise.resolve(null),
                    recordPositionRedeemed: () => Promise.resolve({}),
                    findById: () => Promise.resolve({ id: "507f1f77bcf86cd799439011" }),
                },
            },
            {
                provide: TradesService,
                useValue: {
                    hasExecutedTrade: () => Promise.resolve({ exists: false }),
                    findAll: () =>
                        Promise.resolve({ items: [], total: 0, page: 1, limit: 20, totalPages: 1 }),
                    recordTrade: (t: Record<string, unknown>) => Promise.resolve(t),
                    resetSimulation: () =>
                        Promise.resolve({ success: true, deletedTradesCount: 0 }),
                },
            },
            {
                provide: MetricsService,
                useValue: {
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
                            activeTargetsCount: 1,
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
                },
            },
            {
                provide: BotConfigService,
                useValue: {
                    getConfig: () => Promise.resolve({ dryRun: currentDryRun }),
                    updateConfig: (dto: { dryRun?: boolean }) => {
                        if (dto.dryRun !== undefined) currentDryRun = dto.dryRun;
                        return Promise.resolve({ dryRun: currentDryRun, ...dto });
                    },
                    adjustVirtualWallet: () =>
                        Promise.resolve({
                            success: true,
                            simulatedBalanceUsdc: 1000,
                            availableCashUsdc: 1000,
                        }),
                    recordHeartbeat: () => Promise.resolve(),
                    recordShutdown: () => Promise.resolve(),
                },
            },
            {
                provide: WhaleTradesService,
                useValue: {
                    recordWhaleTrade: (dto: Record<string, unknown>) => Promise.resolve(dto),
                    findUnresolvedMarkets: () => Promise.resolve([]),
                    syncResolutions: () => Promise.resolve({ updatedCount: 0 }),
                },
            },
            { provide: APP_GUARD, useClass: AuthGuard },
        ],
    })
    class TestSecurityAppModule {}

    const app = await NestFactory.create<NestFastifyApplication>(
        TestSecurityAppModule,
        new FastifyAdapter({ trustProxy: true, bodyLimit: 1024 * 1024 }),
        { logger: false }
    );
    const fastifyInstance = app.getHttpAdapter().getInstance() as {
        addHook(
            hook: "onSend",
            fn: (
                req: unknown,
                reply: { header(name: string, value: string): void },
                payload: unknown,
                done: (err: Error | null, payload?: unknown) => void
            ) => void
        ): void;
    };
    fastifyInstance.addHook("onSend", (_req, reply, payload, done) => {
        reply.header("X-Content-Type-Options", "nosniff");
        reply.header("X-Frame-Options", "DENY");
        done(null, payload);
    });

    const corsOrigins = parseCorsAllowedOrigins();
    app.enableCors({
        origin: (origin: string | undefined, cb: (err: Error | null, allow: boolean) => void) => {
            if (!origin) return cb(null, true);
            cb(null, corsOrigins.has(origin));
        },
        credentials: true,
        methods: ["GET", "HEAD", "PUT", "PATCH", "POST", "DELETE", "OPTIONS"],
        allowedHeaders: ["Content-Type", "Authorization", "X-Bot-Api-Key"],
    });
    app.setGlobalPrefix("api");
    app.useGlobalFilters(new HttpExceptionFilter(app.get(HttpAdapterHost)));
    app.useGlobalInterceptors(new TransformInterceptor());

    await app.listen(0, "127.0.0.1");
    const httpServer = app.getHttpServer() as { address(): { port: number } };
    const port = httpServer.address().port;
    const baseUrl = `http://127.0.0.1:${port}/api`;

    try {
        // 1. Endpoint @Public() + headers Fastify + CORS autorisé
        const versionsRes = await fetch(`${baseUrl}/system/versions`, {
            headers: { Origin: "http://localhost:5173" },
        });
        assertEquals(versionsRes.status, 200);
        assertEquals(
            versionsRes.headers.get("access-control-allow-origin"),
            "http://localhost:5173"
        );
        assertEquals(versionsRes.headers.get("access-control-allow-credentials"), "true");
        assertEquals(versionsRes.headers.get("x-content-type-options"), "nosniff");
        assertEquals(versionsRes.headers.get("x-frame-options"), "DENY");
        assertEquals(versionsRes.headers.get("x-powered-by"), null);
        await versionsRes.text();

        // 2. Origine tierce refusée par @fastify/cors
        const badCorsRes = await fetch(`${baseUrl}/system/versions`, {
            headers: { Origin: "https://evil.example" },
        });
        assertEquals(badCorsRes.headers.get("access-control-allow-origin"), null);
        await badCorsRes.text();

        // 3. Récupération publique de la clé publique SPKI
        const pubRes = await fetch(`${baseUrl}/auth/public-key`);
        assertEquals(pubRes.status, 200);
        const pubJson = (await pubRes.json()) as {
            success: boolean;
            data: { algorithm: "EdDSA" | "ES256"; kid: string; publicKeyPem: string };
        };
        assertEquals(pubJson.data.algorithm, "EdDSA");

        // 4. Visiteur non connecté (@Public() lecture seule -> 200 sans secrets)
        for (const publicPath of [
            "/targets",
            "/targets/507f1f77bcf86cd799439011",
            "/positions",
            "/positions/closed-summary",
            "/positions/closed",
            "/positions/507f1f77bcf86cd799439011",
            "/trades",
            "/trades/exists",
            "/metrics",
            "/metrics/performance-history",
            "/metrics/performance-dashboard",
            "/metrics/period-summary",
            "/config",
            "/auth/setup/status",
            "/auth/session",
        ]) {
            const res = await fetch(`${baseUrl}${publicPath}`);
            assertEquals(res.status, 200, `Expected 200 on public GET ${publicPath}`);
            const text = await res.text();
            assertEquals(
                text.includes("discord.com/api/webhooks"),
                false,
                `Public GET ${publicPath} must not leak webhooks`
            );
        }

        // Visiteur non connecté avec cookie expiré -> toujours 200 sur @Public()
        const edPair = await importJwtKeyPair(
            ED25519_KEYS.privateKeyPem,
            ED25519_KEYS.publicKeyPem
        );
        const { token: staleToken } = await signDashboardJwt(
            edPair,
            60,
            { sub: "stale", username: "stale", userRole: "ADMIN", sid: "stale_sid" },
            Math.floor(Date.now() / 1000) - 3600
        );
        const stalePublicRes = await fetch(`${baseUrl}/targets`, {
            headers: { Cookie: `${AUTH_COOKIE_NAME}=${encodeURIComponent(staleToken)}` },
        });
        assertEquals(stalePublicRes.status, 200);
        await stalePublicRes.text();

        // Visiteur non connecté -> 401 sur mutations, /users, /system-config, /logs, /account
        for (const [method, path, body] of [
            [
                "POST",
                "/targets",
                { address: "0x4bfb41d5b3570defd03c39a9a4d8de6bd8b8982e", alias: "W1" },
            ],
            ["PATCH", "/targets/507f1f77bcf86cd799439011", { enabled: false }],
            ["DELETE", "/targets/507f1f77bcf86cd799439011"],
            ["POST", "/positions/sync-request"],
            ["POST", "/positions/settle"],
            ["GET", "/positions/unredeemed"],
            ["POST", "/trades/reset-simulation"],
            ["PUT", "/config", { fixedTradeAmountUsdc: 20 }],
            ["POST", "/config/wallet/deposit", { amountUsdc: 50 }],
            ["GET", "/whale-trades/unresolved-markets"],
            ["GET", "/logs"],
            ["DELETE", "/logs/prune"],
            ["GET", "/users"],
            ["GET", "/system-config"],
            ["GET", "/account/me"],
        ] as Array<[string, string, Record<string, unknown>?]>) {
            const res = await fetch(`${baseUrl}${path}`, {
                method,
                headers: body ? { "Content-Type": "application/json" } : {},
                ...(body ? { body: JSON.stringify(body) } : {}),
            });
            assertEquals(res.status, 401, `Expected 401 for anon ${method} ${path}`);
            await res.text();
        }

        // 5. Setup initial ADMIN + création OPERATOR et VIEWER
        const setupRes = await fetch(`${baseUrl}/auth/setup`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                username: TEST_ADMIN_USERNAME,
                password: TEST_ADMIN_PASSWORD,
            }),
        });
        assertEquals(setupRes.status === 200 || setupRes.status === 201, true);
        await setupRes.text();

        const loginRes = await fetch(`${baseUrl}/auth/login`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                username: TEST_ADMIN_USERNAME,
                password: TEST_ADMIN_PASSWORD,
            }),
        });
        assertEquals(loginRes.status, 200);
        const setCookie = loginRes.headers.get("set-cookie") || "";
        assertMatch(setCookie, new RegExp(`^${AUTH_COOKIE_NAME}=`));
        assertMatch(setCookie, /HttpOnly/);
        const loginJson = (await loginRes.json()) as {
            success: boolean;
            data: { accessToken: string };
        };
        assertEquals(loginJson.success, true);

        const remoteVerifier = await importJwtPublicKey(
            pubJson.data.publicKeyPem,
            pubJson.data.algorithm,
            pubJson.data.kid
        );
        const verifiedPayload = await verifyDashboardJwt(
            loginJson.data.accessToken,
            remoteVerifier
        );
        assertEquals(verifiedPayload?.role, "dashboard");

        const adminCookie = setCookie.split(";")[0] || "";

        const createOpRes = await fetch(`${baseUrl}/users`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Cookie: adminCookie },
            body: JSON.stringify({
                username: "secoperator",
                password: "Operator$Horse2026!",
                role: "OPERATOR",
            }),
        });
        assertEquals(createOpRes.status === 200 || createOpRes.status === 201, true);
        await createOpRes.text();

        const createViewerRes = await fetch(`${baseUrl}/users`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Cookie: adminCookie },
            body: JSON.stringify({
                username: "secviewer",
                password: "Viewer$Horse2026!",
                role: "VIEWER",
            }),
        });
        assertEquals(createViewerRes.status === 200 || createViewerRes.status === 201, true);
        await createViewerRes.text();

        const loginUser = async (username: string, password: string): Promise<string> => {
            const res = await fetch(`${baseUrl}/auth/login`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ username, password }),
            });
            assertEquals(res.status, 200);
            const data = (await res.json()) as { data: { accessToken: string } };
            return `Bearer ${data.data.accessToken}`;
        };
        const operatorAuth = await loginUser("secoperator", "Operator$Horse2026!");
        const viewerAuth = await loginUser("secviewer", "Viewer$Horse2026!");

        // 6. VIEWER : autorisé sur /account/me, bloqué 403 sur mutations/logs/users/system-config
        const viewerMeRes = await fetch(`${baseUrl}/account/me`, {
            headers: { Authorization: viewerAuth },
        });
        assertEquals(viewerMeRes.status, 200);
        await viewerMeRes.text();

        for (const [method, path, body] of [
            [
                "POST",
                "/targets",
                { address: "0x4bfb41d5b3570defd03c39a9a4d8de6bd8b8982e", alias: "W1" },
            ],
            ["PATCH", "/targets/507f1f77bcf86cd799439011", { enabled: false }],
            ["PUT", "/config", { fixedTradeAmountUsdc: 20 }],
            ["POST", "/config/wallet/deposit", { amountUsdc: 50 }],
            ["POST", "/positions/sync-request"],
            ["POST", "/trades/reset-simulation"],
            ["GET", "/logs"],
            ["GET", "/users"],
            ["GET", "/system-config"],
        ] as Array<[string, string, Record<string, unknown>?]>) {
            const res = await fetch(`${baseUrl}${path}`, {
                method,
                headers: {
                    Authorization: viewerAuth,
                    ...(body ? { "Content-Type": "application/json" } : {}),
                },
                ...(body ? { body: JSON.stringify(body) } : {}),
            });
            assertEquals(res.status, 403, `Expected 403 for VIEWER ${method} ${path}`);
            await res.text();
        }

        // 7. OPERATOR : autorisé sur mutations cibles/wallet/sync/logs, bloqué 403 sur /users, /system-config, dryRun toggle et /logs/prune
        const opPatchTargetRes = await fetch(`${baseUrl}/targets/507f1f77bcf86cd799439011`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json", Authorization: operatorAuth },
            body: JSON.stringify({ enabled: false }),
        });
        assertEquals(opPatchTargetRes.status, 200);
        await opPatchTargetRes.text();

        const opLogsRes = await fetch(`${baseUrl}/logs`, {
            headers: { Authorization: operatorAuth },
        });
        assertEquals(opLogsRes.status, 200);
        const opLogsJson = (await opLogsRes.json()) as {
            data: { items: Array<{ source?: string }> };
        };
        assertEquals(
            opLogsJson.data.items.some((entry) => entry.source === "AUTH"),
            false
        );

        const opConfigOkRes = await fetch(`${baseUrl}/config`, {
            method: "PUT",
            headers: { "Content-Type": "application/json", Authorization: operatorAuth },
            body: JSON.stringify({ fixedTradeAmountUsdc: 25 }),
        });
        assertEquals(opConfigOkRes.status, 200);
        await opConfigOkRes.text();

        const opDryRunForbidden = await fetch(`${baseUrl}/config`, {
            method: "PUT",
            headers: { "Content-Type": "application/json", Authorization: operatorAuth },
            body: JSON.stringify({ dryRun: false }),
        });
        assertEquals(opDryRunForbidden.status, 403);
        await opDryRunForbidden.text();

        for (const [method, path] of [
            ["GET", "/users"],
            ["GET", "/system-config"],
            ["DELETE", "/logs/prune"],
        ] as const) {
            const res = await fetch(`${baseUrl}${path}`, {
                method,
                headers: { Authorization: operatorAuth },
            });
            assertEquals(res.status, 403, `Expected 403 for OPERATOR ${method} ${path}`);
            await res.text();
        }

        // 8. ADMIN : autorisé sur dryRun toggle, /users, /system-config, /logs/prune
        const adminDryRunRes = await fetch(`${baseUrl}/config`, {
            method: "PUT",
            headers: { "Content-Type": "application/json", Cookie: adminCookie },
            body: JSON.stringify({ dryRun: false }),
        });
        assertEquals(adminDryRunRes.status, 200);
        await adminDryRunRes.text();

        const adminUsersRes = await fetch(`${baseUrl}/users`, {
            headers: { Cookie: adminCookie },
        });
        assertEquals(adminUsersRes.status, 200);
        await adminUsersRes.text();

        const adminLogsRes = await fetch(`${baseUrl}/logs`, {
            headers: { Cookie: adminCookie },
        });
        assertEquals(adminLogsRes.status, 200);
        const adminLogsJson = (await adminLogsRes.json()) as {
            data: { items: Array<{ source?: string }> };
        };
        assertEquals(
            adminLogsJson.data.items.some((entry) => entry.source === "AUTH"),
            true
        );

        const adminPruneRes = await fetch(`${baseUrl}/logs/prune`, {
            method: "DELETE",
            headers: { Cookie: adminCookie },
        });
        assertEquals(adminPruneRes.status, 200);
        await adminPruneRes.text();

        // 9. ID invalide avec Cookie -> 400 Bad Request via ParseObjectIdPipe
        const badIdRes = await fetch(`${baseUrl}/targets/not-an-objectid`, {
            headers: { Cookie: adminCookie },
        });
        assertEquals(badIdRes.status, 400);
        await badIdRes.text();

        // 10. Bot key + HMAC-SHA256 sur routes bot vs interdit sur routes OPERATOR/ADMIN
        const botTs = String(Date.now());
        const botSig = signBotHmac(
            TEST_AUTH_CONFIG.botInternalApiKey,
            botTs,
            "GET",
            "/api/bot-runtime/targets"
        );
        const botRuntimeRes = await fetch(`${baseUrl}/bot-runtime/targets`, {
            headers: {
                "x-bot-api-key": TEST_AUTH_CONFIG.botInternalApiKey,
                "x-bot-timestamp": botTs,
                "x-bot-signature": botSig,
            },
        });
        assertEquals(botRuntimeRes.status, 200);
        await botRuntimeRes.text();

        const botBadHmacRes = await fetch(`${baseUrl}/bot-runtime/targets`, {
            headers: {
                "x-bot-api-key": TEST_AUTH_CONFIG.botInternalApiKey,
                "x-bot-timestamp": botTs,
                "x-bot-signature": "a".repeat(64),
            },
        });
        assertEquals(botBadHmacRes.status, 401);
        await botBadHmacRes.text();
        assertEquals(
            recordedSystemLogs.some((l) => l.source === "AUTH" && l.category === "BOT_AUTH_FAILED"),
            true
        );

        const botPatchRes = await fetch(`${baseUrl}/targets/507f1f77bcf86cd799439011`, {
            method: "PATCH",
            headers: {
                "Content-Type": "application/json",
                "x-bot-api-key": TEST_AUTH_CONFIG.botInternalApiKey,
            },
            body: JSON.stringify({ enabled: false }),
        });
        assertEquals(botPatchRes.status, 403);
        await botPatchRes.text();

        // 11. AuthGuard sur routes @Public() : une mauvaise x-bot-api-key ne génère PAS de log BOT_AUTH_FAILED
        const logCountBeforeSpoof = recordedSystemLogs.filter(
            (l) => l.category === "BOT_AUTH_FAILED"
        ).length;
        const spoofedPublicRes = await fetch(`${baseUrl}/positions?isDryRun=true`, {
            headers: { "x-bot-api-key": "spoofed-wrong-key" },
        });
        assertEquals(spoofedPublicRes.status, 200);
        await spoofedPublicRes.text();
        const logCountAfterSpoof = recordedSystemLogs.filter(
            (l) => l.category === "BOT_AUTH_FAILED"
        ).length;
        assertEquals(logCountAfterSpoof, logCountBeforeSpoof);
    } finally {
        await app.close();
        for (const [key, val] of Object.entries(prevEnv)) {
            if (val !== undefined) Deno.env.set(key, val);
            else Deno.env.delete(key);
        }
    }
});

Deno.test("PositionsController & MetricsController - restreignent ?isDryRun= à bot/ADMIN sur @Public() et transmettent sur endpoints bot/opérateur", async () => {
    const findAllCalls: Array<boolean | undefined> = [];
    const findUnredeemedCalls: Array<boolean | undefined> = [];
    const closeCalls: Array<boolean | undefined> = [];
    const redeemCalls: Array<boolean | undefined> = [];
    const metricsCalls: Array<boolean | undefined> = [];

    const posController = new PositionsController({
        findAll: (isDryRun?: boolean) => {
            findAllCalls.push(isDryRun);
            return Promise.resolve([]);
        },
        findUnredeemedWinningPositions: (isDryRun?: boolean) => {
            findUnredeemedCalls.push(isDryRun);
            return Promise.resolve([]);
        },
        closePosition: (_cid: string, _dto: unknown, isDryRun?: boolean) => {
            closeCalls.push(isDryRun);
            return Promise.resolve(null);
        },
        recordPositionRedeemed: (_cid: string, _tx: string, isDryRun?: boolean) => {
            redeemCalls.push(isDryRun);
            return Promise.resolve({});
        },
    } as unknown as PositionsService);

    const metricsController = new MetricsController({
        getMetrics: (isDryRun?: boolean) => {
            metricsCalls.push(isDryRun);
            return Promise.resolve({});
        },
    } as unknown as MetricsService);

    const guestReq = { headers: {} } as RequestWithAuth;
    const viewerReq = {
        headers: {},
        auth: { role: "VIEWER", userRole: "VIEWER" },
    } as RequestWithAuth;
    const operatorReq = {
        headers: {},
        auth: { role: "OPERATOR", userRole: "OPERATOR" },
    } as RequestWithAuth;
    const adminReq = { headers: {}, auth: { role: "ADMIN", userRole: "ADMIN" } } as RequestWithAuth;
    const botReq = { headers: {}, auth: { role: "bot" } } as RequestWithAuth;

    await posController.findAll(true, guestReq);
    await posController.findAll(true, viewerReq);
    await posController.findAll(true, operatorReq);
    await posController.findAll(true, adminReq);
    await posController.findAll(true, botReq);
    assertEquals(findAllCalls, [undefined, undefined, undefined, true, true]);

    await metricsController.getMetrics(true, guestReq);
    await metricsController.getMetrics(true, operatorReq);
    await metricsController.getMetrics(true, adminReq);
    await metricsController.getMetrics(false, botReq);
    assertEquals(metricsCalls, [undefined, undefined, true, false]);

    await posController.findUnredeemed(true, botReq);
    await posController.closePosition("0xcond1", { closeReason: "RESOLVED_WIN" }, true, botReq);
    await posController.recordRedeem("0xcond1", { txHash: "sim_tx_1" }, true, botReq);
    assertEquals(findUnredeemedCalls, [true]);
    assertEquals(closeCalls, [true]);
    assertEquals(redeemCalls, [true]);
});
