import "reflect-metadata";
import { assertEquals, assertMatch, assertRejects, assertThrows } from "jsr:@std/assert";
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
import { type UserDocument, UserModel } from "../src/database/schemas/user.schema.ts";
import {
    type UserSessionDocument,
    UserSessionModel,
} from "../src/database/schemas/user-session.schema.ts";
import { AuthModule } from "../src/modules/auth/auth.module.ts";
import { AuthService } from "../src/modules/auth/auth.service.ts";
import { HeartbeatInputSchema } from "../src/modules/config/config.controller.ts";
import { EventsGateway } from "../src/modules/gateway/events.gateway.ts";
import { PerformanceHistoryQuerySchema } from "../src/modules/metrics/metrics.controller.ts";
import {
    ClosedPositionsOptionalQuerySchema,
    ConditionIdParamSchema,
    RedeemPositionBodySchema,
} from "../src/modules/positions/dto/positions-query.schema.ts";
import { SystemController } from "../src/modules/system/system.controller.ts";
import { SystemService } from "../src/modules/system/system.service.ts";
import { TargetsController } from "../src/modules/targets/targets.controller.ts";
import { TargetsService } from "../src/modules/targets/targets.service.ts";
import { TradeExistsQuerySchema } from "../src/modules/trades/trades.controller.ts";
import { UnresolvedMarketsQuerySchema } from "../src/modules/whale-trades/whale-trades.controller.ts";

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

class TestProtectedController {
    @Public()
    publicEndpoint() {}

    @AllowedRoles("bot")
    botOnlyEndpoint() {}

    @AllowedRoles("dashboard")
    dashboardOnlyEndpoint() {}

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

Deno.test("AuthGuard - valide JWT asymétrique cookie/Bearer, clé bot interne et @AllowedRoles/@Public", async () => {
    const { userModel, sessionModel } = createInMemorySecurityAuthModels();
    const authService = new AuthService(TEST_AUTH_CONFIG, userModel, sessionModel);
    await authService.onModuleInit();
    const guard = new AuthGuard(new Reflector(), authService);
    const controller = new TestProtectedController();
    const { accessToken: token } = await authService.setupInitialAdmin(
        { username: TEST_ADMIN_USERNAME, password: TEST_ADMIN_PASSWORD },
        { ipAddress: "test" }
    );

    assertEquals(Reflect.getMetadata(IS_PUBLIC_KEY, controller.publicEndpoint), true);
    assertEquals(Reflect.getMetadata(ALLOWED_ROLES_KEY, controller.botOnlyEndpoint), ["bot"]);

    assertEquals(
        await guard.canActivate(
            createExecutionContext(controller.publicEndpoint, TestProtectedController, {
                headers: {},
            })
        ),
        true
    );

    await assertRejects(
        () =>
            guard.canActivate(
                createExecutionContext(controller.sharedEndpoint, TestProtectedController, {
                    headers: {},
                })
            ),
        UnauthorizedException
    );

    const dashCookieReq: RequestWithAuth = {
        headers: { cookie: `foo=bar; ${AUTH_COOKIE_NAME}=${encodeURIComponent(token)}` },
    };
    assertEquals(
        await guard.canActivate(
            createExecutionContext(
                controller.dashboardOnlyEndpoint,
                TestProtectedController,
                dashCookieReq
            )
        ),
        true
    );
    assertEquals(dashCookieReq.auth?.role, "dashboard");

    await assertRejects(
        () =>
            guard.canActivate(
                createExecutionContext(controller.botOnlyEndpoint, TestProtectedController, {
                    headers: { authorization: `Bearer ${token}` },
                })
            ),
        ForbiddenException
    );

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

    await assertRejects(
        () =>
            guard.canActivate(
                createExecutionContext(controller.dashboardOnlyEndpoint, TestProtectedController, {
                    headers: { "x-bot-api-key": TEST_AUTH_CONFIG.botInternalApiKey },
                })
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

        await new Promise<void>((resolve, reject) => {
            const botSocket = new WsClient(
                `ws://127.0.0.1:${boundPort}/?role=bot&version=1.2.3&dryRun=false`,
                {
                    headers: { "x-bot-api-key": TEST_AUTH_CONFIG.botInternalApiKey },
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

Deno.test("Intégration HTTP Fastify/NestJS - AuthGuard asymétrique, public-key, login HttpOnly, CORS et headers sécurité", async () => {
    const prevEnv: Record<string, string | undefined> = {
        JWT_PRIVATE_KEY: Deno.env.get("JWT_PRIVATE_KEY"),
        JWT_PUBLIC_KEY: Deno.env.get("JWT_PUBLIC_KEY"),
        BOT_INTERNAL_API_KEY: Deno.env.get("BOT_INTERNAL_API_KEY"),
        CORS_ORIGIN: Deno.env.get("CORS_ORIGIN"),
    };
    Deno.env.set("JWT_PRIVATE_KEY", TEST_AUTH_CONFIG.jwtPrivateKey);
    Deno.env.set("JWT_PUBLIC_KEY", TEST_AUTH_CONFIG.jwtPublicKey);
    Deno.env.set("BOT_INTERNAL_API_KEY", TEST_AUTH_CONFIG.botInternalApiKey);
    Deno.env.set("CORS_ORIGIN", "http://localhost:5173");

    const { userModel, sessionModel } = createInMemorySecurityAuthModels();
    const emptyFindOne = () => ({ lean: () => ({ exec: () => Promise.resolve(null) }) });
    const stubSysConfigModel = {
        findOne: emptyFindOne,
        create: (d: Record<string, unknown>) => Promise.resolve(d),
    };
    const stubConfigModel = {
        findOne: emptyFindOne,
        create: (d: Record<string, unknown>) => Promise.resolve(d),
    };
    const fakeModelsMap: Record<string, unknown> = {
        [UserModel.name]: userModel,
        [UserSessionModel.name]: sessionModel,
        [SystemConfigModel.name]: stubSysConfigModel,
        [ConfigModel.name]: stubConfigModel,
    };
    const fakeConnection = {
        models: fakeModelsMap,
        model: (name: string) => fakeModelsMap[name],
    };

    @Global()
    @Module({
        providers: [
            {
                provide: getConnectionToken(),
                useValue: fakeConnection,
            },
        ],
        exports: [getConnectionToken()],
    })
    class FakeSecurityDatabaseModule {}

    @Module({
        imports: [FakeSecurityDatabaseModule, AuthModule],
        controllers: [SystemController, TargetsController],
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
            {
                provide: TargetsService,
                useValue: {
                    findAll: () => Promise.resolve([]),
                    findById: () => Promise.resolve({}),
                    create: () => Promise.resolve({}),
                    update: () => Promise.resolve({}),
                    delete: () => Promise.resolve(true),
                },
            },
            {
                provide: APP_GUARD,
                useClass: AuthGuard,
            },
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

        // 4. Route protégée sans identifiants -> 401 via Fastify HttpAdapterHost
        const unauthRes = await fetch(`${baseUrl}/targets`);
        assertEquals(unauthRes.status, 401);
        await unauthRes.text();

        // 5. Setup initial admin + Login valide -> 200 + Set-Cookie HttpOnly + JWT vérifiable par la seule clé publique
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

        const cookiePair = setCookie.split(";")[0] || "";

        // 6. Accès avec Cookie HttpOnly -> 200
        const authedRes = await fetch(`${baseUrl}/targets`, {
            headers: { Cookie: cookiePair },
        });
        assertEquals(authedRes.status, 200);
        await authedRes.text();

        // 7. ID invalide avec Cookie -> 400 Bad Request via ParseObjectIdPipe
        const badIdRes = await fetch(`${baseUrl}/targets/not-an-objectid`, {
            headers: { Cookie: cookiePair },
        });
        assertEquals(badIdRes.status, 400);
        await badIdRes.text();

        // 8. Bot key autorisée sur GET /targets (200) mais interdite sur PATCH /targets/:id (403)
        const botGetRes = await fetch(`${baseUrl}/targets`, {
            headers: { "x-bot-api-key": TEST_AUTH_CONFIG.botInternalApiKey },
        });
        assertEquals(botGetRes.status, 200);
        await botGetRes.text();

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
    } finally {
        await app.close();
        for (const [key, val] of Object.entries(prevEnv)) {
            if (val !== undefined) Deno.env.set(key, val);
            else Deno.env.delete(key);
        }
    }
});
