import "reflect-metadata";
import { assertEquals, assertMatch, assertRejects } from "jsr:@std/assert";
import {
    AuthSessionStatusSchema,
    type CreateUserInput,
    UserProfileSchema,
} from "@lotso-trading/shared";
import {
    BadRequestException,
    ConflictException,
    type ExecutionContext,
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
import { WebSocket as WsClient } from "ws";
import { AllowedRoles, Public } from "../src/common/decorators/auth.decorator.ts";
import { HttpExceptionFilter } from "../src/common/filters/http-exception.filter.ts";
import { AuthGuard, type RequestWithAuth } from "../src/common/guards/auth.guard.ts";
import { TransformInterceptor } from "../src/common/interceptors/transform.interceptor.ts";
import {
    generateAsymmetricKeyPairPem,
    importJwtKeyPair,
    importJwtPublicKey,
    signDashboardJwt,
    signTwoFactorChallengeJwt,
    verifyDashboardJwt,
    verifyTwoFactorChallengeJwt,
} from "../src/common/utils/jwt.util.ts";
import { computeTotpCode } from "../src/common/utils/totp.util.ts";
import {
    type ApiAuthConfig,
    AUTH_COOKIE_NAME,
    DEFAULT_REFRESH_TOKEN_TTL_SECONDS,
    REFRESH_COOKIE_NAME,
} from "../src/config/env.config.ts";
import type { ConfigDocument } from "../src/database/schemas/config.schema.ts";
import { ConfigModel } from "../src/database/schemas/config.schema.ts";
import type { SystemConfigDocument } from "../src/database/schemas/system-config.schema.ts";
import { SystemConfigModel } from "../src/database/schemas/system-config.schema.ts";
import type { SystemLogDocument } from "../src/database/schemas/system-log.schema.ts";
import { SystemLogModel } from "../src/database/schemas/system-log.schema.ts";
import type { UserDocument } from "../src/database/schemas/user.schema.ts";
import { UserModel } from "../src/database/schemas/user.schema.ts";
import type { UserSessionDocument } from "../src/database/schemas/user-session.schema.ts";
import { UserSessionModel } from "../src/database/schemas/user-session.schema.ts";
import { AuthController } from "../src/modules/auth/auth.controller.ts";
import { AuthModule } from "../src/modules/auth/auth.module.ts";
import { AuthService } from "../src/modules/auth/auth.service.ts";
import { EventsGateway } from "../src/modules/gateway/events.gateway.ts";
import { EventsModule } from "../src/modules/gateway/events.module.ts";
import { LogsController } from "../src/modules/logs/logs.controller.ts";
import { LogsModule } from "../src/modules/logs/logs.module.ts";
import { type LogsQueryOptions, LogsService } from "../src/modules/logs/logs.service.ts";
import { SystemConfigModule } from "../src/modules/system-config/system-config.module.ts";
import type { SystemConfigService } from "../src/modules/system-config/system-config.service.ts";
import { UsersModule } from "../src/modules/users/users.module.ts";
import { UsersService } from "../src/modules/users/users.service.ts";

const ED25519_KEYS = await generateAsymmetricKeyPairPem("EdDSA");
const ES256_KEYS = await generateAsymmetricKeyPairPem("ES256");

const TEST_AUTH_CONFIG: ApiAuthConfig = {
    jwtPrivateKey: ED25519_KEYS.privateKeyPem,
    jwtPublicKey: ED25519_KEYS.publicKeyPem,
    botInternalApiKey: "bot-secret-v2-test",
    configEncryptionKey: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    jwtTtlSeconds: 3600,
    refreshTokenTtlSeconds: DEFAULT_REFRESH_TOKEN_TTL_SECONDS,
    cookieSecure: "auto",
};

const DEFAULT_PREFS = {
    browserPushEnabled: false,
    onlyWhenTabHidden: true,
    soundEnabled: false,
    notifyOnBuy: true,
    notifyOnSell: true,
    notifyOnReject: false,
    notifyOnClose: true,
    notifyOnError: true,
    dailySummaryEnabled: true,
    dailySummaryHourUtc: 21,
    dailySummaryMinuteUtc: 0,
    dailyGainAlertUsdc: 0,
    dailyLossAlertUsdc: 0,
};

function matchesCondition(docVal: unknown, cond: unknown): boolean {
    if (cond && typeof cond === "object" && !Array.isArray(cond) && !(cond instanceof Date)) {
        const ops = cond as Record<string, unknown>;
        for (const [op, target] of Object.entries(ops)) {
            if (op === "$ne") {
                if (String(docVal) === String(target)) return false;
            } else if (op === "$lt") {
                const a = docVal instanceof Date ? docVal.getTime() : Number(docVal);
                const b = target instanceof Date ? target.getTime() : Number(target);
                if (!(a < b)) return false;
            } else if (op === "$gt") {
                const a = docVal instanceof Date ? docVal.getTime() : Number(docVal);
                const b = target instanceof Date ? target.getTime() : Number(target);
                if (!(a > b)) return false;
            } else if (op === "$gte") {
                const a = docVal instanceof Date ? docVal.getTime() : Number(docVal);
                const b = target instanceof Date ? target.getTime() : Number(target);
                if (!(a >= b)) return false;
            } else if (op === "$exists") {
                const exists = docVal !== undefined;
                if (Boolean(target) !== exists) return false;
            } else if (op === "$nin") {
                if (Array.isArray(target) && target.includes(docVal)) return false;
            }
        }
        return true;
    }

    if (Array.isArray(docVal)) {
        return docVal.includes(cond);
    }
    if (cond === null) {
        return docVal === null || docVal === undefined;
    }
    return docVal === cond;
}

function matchesFilter(doc: Record<string, unknown>, filter: Record<string, unknown>): boolean {
    for (const [key, val] of Object.entries(filter)) {
        if (key === "$or" && Array.isArray(val)) {
            const anyMatch = val.some((sub) => matchesFilter(doc, sub as Record<string, unknown>));
            if (!anyMatch) return false;
            continue;
        }
        if (!matchesCondition(doc[key], val)) {
            return false;
        }
    }
    return true;
}

function applyUpdate(doc: Record<string, unknown>, update: Record<string, unknown>): void {
    const setObj = update.$set as Record<string, unknown> | undefined;
    const unsetObj = update.$unset as Record<string, unknown> | undefined;
    const pullObj = update.$pull as Record<string, unknown> | undefined;

    if (setObj) {
        for (const [key, val] of Object.entries(setObj)) {
            if (key.includes(".")) {
                const parts = key.split(".");
                let cursor: Record<string, unknown> = doc;
                for (let i = 0; i < parts.length - 1; i++) {
                    const part = parts[i] ?? "";
                    if (!cursor[part] || typeof cursor[part] !== "object") {
                        cursor[part] = {};
                    }
                    cursor = cursor[part] as Record<string, unknown>;
                }
                const last = parts[parts.length - 1] ?? "";
                cursor[last] = val;
            } else {
                doc[key] = val;
            }
        }
    }

    if (unsetObj) {
        for (const key of Object.keys(unsetObj)) {
            delete doc[key];
        }
    }

    if (pullObj) {
        for (const [key, val] of Object.entries(pullObj)) {
            const arr = doc[key];
            if (Array.isArray(arr)) {
                doc[key] = arr.filter((item) => item !== val);
            }
        }
    }

    doc.updatedAt = new Date();
}

function cloneDoc(doc: Record<string, unknown>): Record<string, unknown> {
    return structuredClone(doc);
}

interface InMemoryModel<T> {
    model: Model<T>;
    docs: Array<Record<string, unknown>>;
    getFindOneCalls: () => number;
}

function createInMemoryCollection<T>(
    kind: "users" | "sessions" | "logs" | "system_configs" | "configs"
): InMemoryModel<T> {
    const docs: Array<Record<string, unknown>> = [];
    let idSeq = 1;
    let findOneCalls = 0;

    const makeId = () => `507f1f77bcf86cd79943${String(idSeq++).padStart(4, "0")}`;

    const checkUnique = (candidate: Record<string, unknown>, excludeId?: unknown) => {
        if (kind === "users") {
            for (const d of docs) {
                if (excludeId !== undefined && d._id === excludeId) continue;
                if (d.username === candidate.username) {
                    throw Object.assign(new Error("E11000 duplicate key username"), {
                        name: "MongoServerError",
                        code: 11000,
                    });
                }
                if (candidate.email !== undefined && d.email === candidate.email) {
                    throw Object.assign(new Error("E11000 duplicate key email"), {
                        name: "MongoServerError",
                        code: 11000,
                    });
                }
            }
        }
        if (kind === "sessions") {
            for (const d of docs) {
                if (excludeId !== undefined && d._id === excludeId) continue;
                if (d.sessionId === candidate.sessionId || d.jti === candidate.jti) {
                    throw Object.assign(new Error("E11000 duplicate key session"), {
                        name: "MongoServerError",
                        code: 11000,
                    });
                }
            }
        }
    };

    const wrapResult = (val: Record<string, unknown> | null) => ({
        lean: () => ({
            exec: () => Promise.resolve(val ? cloneDoc(val) : null),
        }),
        exec: () => Promise.resolve(val ? cloneDoc(val) : null),
    });

    const wrapArrayQuery = (items: Array<Record<string, unknown>>) => {
        let current = [...items];
        const query = {
            sort: (spec: Record<string, 1 | -1>) => {
                const entries = Object.entries(spec);
                current.sort((a, b) => {
                    for (const [k, dir] of entries) {
                        const va =
                            a[k] instanceof Date ? (a[k] as Date).getTime() : Number(a[k] ?? 0);
                        const vb =
                            b[k] instanceof Date ? (b[k] as Date).getTime() : Number(b[k] ?? 0);
                        if (va !== vb) return (va - vb) * dir;
                    }
                    return 0;
                });
                return query;
            },
            skip: (n: number) => {
                current = current.slice(n);
                return query;
            },
            limit: (n: number) => {
                current = current.slice(0, n);
                return query;
            },
            lean: () => ({
                exec: () => Promise.resolve(current.map(cloneDoc)),
            }),
            exec: () => Promise.resolve(current.map(cloneDoc)),
        };
        return query;
    };

    const model = {
        countDocuments: (filter: Record<string, unknown> = {}) => ({
            exec: () => Promise.resolve(docs.filter((d) => matchesFilter(d, filter)).length),
        }),
        find: (filter: Record<string, unknown> = {}) =>
            wrapArrayQuery(docs.filter((d) => matchesFilter(d, filter))),
        findOne: (filter: Record<string, unknown>) => {
            findOneCalls++;
            const found = docs.find((d) => matchesFilter(d, filter)) ?? null;
            return wrapResult(found);
        },
        findById: (id: string) => {
            const found = docs.find((d) => String(d._id) === String(id)) ?? null;
            return wrapResult(found);
        },
        create: (payload: Record<string, unknown>) => {
            const now = new Date();
            const doc: Record<string, unknown> = {
                _id: makeId(),
                ...structuredClone(payload),
                createdAt: now,
                updatedAt: now,
            };
            if (kind === "users") {
                doc.isActive = doc.isActive ?? true;
                doc.role = doc.role ?? "VIEWER";
                doc.twoFactorEnabled = doc.twoFactorEnabled ?? false;
                doc.twoFactorSecretEncrypted = doc.twoFactorSecretEncrypted ?? null;
                doc.twoFactorBackupCodesHash = doc.twoFactorBackupCodesHash ?? [];
                doc.lastUsedTotpStep = doc.lastUsedTotpStep ?? null;
                doc.failedLoginAttempts = doc.failedLoginAttempts ?? 0;
                doc.lockedUntil = doc.lockedUntil ?? null;
                doc.notificationPreferences = {
                    ...DEFAULT_PREFS,
                    ...((doc.notificationPreferences as Record<string, unknown> | undefined) ?? {}),
                };
            }
            checkUnique(doc);
            docs.push(doc);
            const copy = cloneDoc(doc);
            return Promise.resolve({
                ...copy,
                toObject: () => cloneDoc(doc),
            });
        },
        findOneAndUpdate: (
            filter: Record<string, unknown>,
            update: Record<string, unknown>,
            opts?: { upsert?: boolean; returnDocument?: "before" | "after" }
        ) => {
            let found = docs.find((d) => matchesFilter(d, filter)) ?? null;
            if (!found && opts?.upsert) {
                const now = new Date();
                found = {
                    _id: makeId(),
                    ...filter,
                    createdAt: now,
                    updatedAt: now,
                };
                docs.push(found);
            }
            if (!found) {
                return wrapResult(null);
            }
            const before = cloneDoc(found);
            const draft = cloneDoc(found);
            applyUpdate(draft, update);
            checkUnique(draft, found._id);
            Object.keys(found).forEach((k) => {
                if (!(k in draft)) delete found[k];
            });
            Object.assign(found, draft);
            return wrapResult(opts?.returnDocument === "before" ? before : found);
        },
        findByIdAndUpdate: (
            id: string,
            update: Record<string, unknown>,
            opts?: { returnDocument?: "before" | "after" }
        ) => {
            const found = docs.find((d) => String(d._id) === String(id)) ?? null;
            if (!found) return wrapResult(null);
            const before = cloneDoc(found);
            const draft = cloneDoc(found);
            applyUpdate(draft, update);
            checkUnique(draft, found._id);
            Object.keys(found).forEach((k) => {
                if (!(k in draft)) delete found[k];
            });
            Object.assign(found, draft);
            return wrapResult(opts?.returnDocument === "before" ? before : found);
        },
        updateOne: (filter: Record<string, unknown>, update: Record<string, unknown>) => {
            const found = docs.find((d) => matchesFilter(d, filter)) ?? null;
            if (!found) return { exec: () => Promise.resolve({ modifiedCount: 0 }) };
            applyUpdate(found, update);
            return { exec: () => Promise.resolve({ modifiedCount: 1 }) };
        },
        updateMany: (filter: Record<string, unknown>, update: Record<string, unknown>) => {
            let modifiedCount = 0;
            for (const d of docs) {
                if (matchesFilter(d, filter)) {
                    applyUpdate(d, update);
                    modifiedCount++;
                }
            }
            return { exec: () => Promise.resolve({ modifiedCount }) };
        },
        deleteOne: (filter: Record<string, unknown>) => {
            const idx = docs.findIndex((d) => matchesFilter(d, filter));
            if (idx === -1) return { exec: () => Promise.resolve({ deletedCount: 0 }) };
            docs.splice(idx, 1);
            return { exec: () => Promise.resolve({ deletedCount: 1 }) };
        },
        deleteMany: (filter: Record<string, unknown>) => {
            let deletedCount = 0;
            for (let i = docs.length - 1; i >= 0; i--) {
                const d = docs[i];
                if (d && matchesFilter(d, filter)) {
                    docs.splice(i, 1);
                    deletedCount++;
                }
            }
            return { exec: () => Promise.resolve({ deletedCount }) };
        },
        aggregate: () => Promise.resolve([]),
    } as unknown as Model<T>;

    return {
        model,
        docs,
        getFindOneCalls: () => findOneCalls,
    };
}

function createTestSuiteContext(requireTwoFactorForAdmins = false) {
    const usersCol = createInMemoryCollection<UserDocument>("users");
    const sessionsCol = createInMemoryCollection<UserSessionDocument>("sessions");
    const logsCol = createInMemoryCollection<SystemLogDocument>("logs");
    const logsService = new LogsService(logsCol.model);
    const mockSysConfig = {
        getPublicConfig: () => Promise.resolve({ requireTwoFactorForAdmins }),
    } as unknown as SystemConfigService;

    const authService = new AuthService(
        TEST_AUTH_CONFIG,
        usersCol.model,
        sessionsCol.model,
        logsService,
        mockSysConfig
    );
    const usersService = new UsersService(usersCol.model, authService, logsService);

    return { usersCol, sessionsCol, logsCol, logsService, authService, usersService };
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

class RbacProbeController {
    @AllowedRoles("ADMIN")
    adminOnly() {}

    @AllowedRoles("OPERATOR", "ADMIN")
    operatorOrAdmin() {}

    @AllowedRoles("ADMIN", "OPERATOR", "VIEWER")
    anyAuthenticatedUser() {}

    @Public()
    publicReadonlyRoute() {}

    @AllowedRoles("bot")
    botOnly() {}
}

Deno.test("JwtUtil V2 - signe claims RBAC/session et rejette les challenge tokens 2FA et claims incomplets", async () => {
    const edPair = await importJwtKeyPair(ED25519_KEYS.privateKeyPem, ED25519_KEYS.publicKeyPem);
    const esPair = await importJwtKeyPair(ES256_KEYS.privateKeyPem, ES256_KEYS.publicKeyPem);
    const edPub = await importJwtPublicKey(edPair.publicKeyPem, "EdDSA", edPair.kid);
    const esPub = await importJwtPublicKey(esPair.publicKeyPem, "ES256", esPair.kid);

    const now = 1_765_000_000;
    const { token, jti } = await signDashboardJwt(
        edPair,
        600,
        {
            sub: "user_1",
            username: "alice",
            userRole: "ADMIN",
            sid: "sid-123",
        },
        now
    );

    const verified = await verifyDashboardJwt(token, edPub, now + 10);
    assertEquals(verified?.sub, "user_1");
    assertEquals(verified?.username, "alice");
    assertEquals(verified?.userRole, "ADMIN");
    assertEquals(verified?.sid, "sid-123");
    assertEquals(verified?.jti, jti);
    assertEquals(verified?.role, "dashboard");

    // ES256 support
    const { token: esToken } = await signDashboardJwt(
        esPair,
        600,
        { sub: "user_2", username: "bob", userRole: "OPERATOR", sid: "sid-456", jti: "jti-456" },
        now
    );
    assertEquals((await verifyDashboardJwt(esToken, esPub, now + 10))?.userRole, "OPERATOR");
    assertEquals(await verifyDashboardJwt(esToken, edPub, now + 10), null);

    // 2FA challenge token MUST be rejected by verifyDashboardJwt even with valid signature!
    const { token: challengeToken } = await signTwoFactorChallengeJwt(
        edPair,
        "user_1",
        "alice",
        300,
        now
    );
    assertEquals(await verifyDashboardJwt(challengeToken, edPub, now + 10), null);

    const verifiedChallenge = await verifyTwoFactorChallengeJwt(challengeToken, edPub, now + 10);
    assertEquals(verifiedChallenge?.sub, "user_1");
    assertEquals(verifiedChallenge?.username, "alice");
    assertEquals(verifiedChallenge?.scope, "2fa_challenge");

    // Dashboard JWT MUST be rejected by verifyTwoFactorChallengeJwt
    assertEquals(await verifyTwoFactorChallengeJwt(token, edPub, now + 10), null);
    // Expired challenge rejected
    assertEquals(await verifyTwoFactorChallengeJwt(challengeToken, edPub, now + 400), null);
});

Deno.test("AuthService Setup Wizard - crée le premier ADMIN, rejette mot de passe faible avec username et verrouille les appels concurrents (403)", async () => {
    const { authService, logsCol } = createTestSuiteContext();
    await authService.onModuleInit();

    assertEquals((await authService.getSetupStatus()).setupRequired, true);

    // Rejects password containing username
    await assertRejects(
        () =>
            authService.setupInitialAdmin({
                username: "superadmin",
                password: "SuperAdmin$2026!",
            }),
        BadRequestException
    );

    // Concurrent race test: two setup calls at once -> only 1 succeeds, the 2nd gets 403 ForbiddenException
    const results = await Promise.allSettled([
        authService.setupInitialAdmin(
            {
                username: "boss",
                email: "boss@lotso.io",
                displayName: "Boss",
                password: "Valid$Password2026!",
            },
            { ipAddress: "127.0.0.1", userAgent: "DenoTest/1.0" }
        ),
        authService.setupInitialAdmin(
            { username: "attacker", password: "Valid$Password2026!" },
            { ipAddress: "127.0.0.2", userAgent: "DenoTest/1.0" }
        ),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    assertEquals(fulfilled.length, 1);
    assertEquals(rejected.length, 1);
    assertEquals((rejected[0] as PromiseRejectedResult).reason instanceof ForbiddenException, true);

    assertEquals((await authService.getSetupStatus()).setupRequired, false);

    // Subsequent call also rejected with ForbiddenException
    await assertRejects(
        () =>
            authService.setupInitialAdmin({
                username: "another",
                password: "Valid$Password2026!",
            }),
        ForbiddenException
    );

    const setupLog = logsCol.docs.find((l) => l.category === "AUTH_SETUP_ADMIN");
    assertEquals(setupLog?.source, "AUTH");
});

Deno.test("AuthService Login & 2FA TOTP - challenge rejeté comme Bearer, anti-replay TOTP et backup codes à usage unique", async () => {
    const { authService, usersService, logsCol } = createTestSuiteContext(false);
    await authService.onModuleInit();

    const setupRes = await authService.setupInitialAdmin(
        { username: "alice", password: "Strong$Pass2026!" },
        { ipAddress: "10.0.0.1", userAgent: "TestAgent" }
    );
    assertEquals(setupRes.authenticated, true);
    assertEquals(setupRes.userRole, "ADMIN");
    assertEquals(await authService.isSessionActive(setupRes.sessionId), true);

    // Login without 2FA returns full JWT with userRole & sid
    const directLogin = await authService.login(
        { username: "alice", password: "Strong$Pass2026!" },
        { ipAddress: "10.0.0.1" }
    );
    assertEquals(directLogin.authenticated, true);
    if (directLogin.authenticated) {
        assertEquals(directLogin.userRole, "ADMIN");
        assertEquals(await authService.isSessionActive(directLogin.sessionId), true);
    }

    // Begin & confirm 2FA setup
    const setup2fa = await authService.beginTwoFactorSetup(setupRes.user.id);
    assertMatch(setup2fa.secret, /^[A-Z2-7]{32}$/);
    assertMatch(setup2fa.otpauthUri, /^otpauth:\/\/totp\//);

    const currentStep = Math.floor(Date.now() / 1000 / 30);
    const confirmCode = await computeTotpCode(setup2fa.secret, currentStep);
    const confirmed = await authService.confirmTwoFactorSetup(setupRes.user.id, confirmCode);
    assertEquals(confirmed.twoFactorEnabled, true);
    assertEquals(confirmed.backupCodes.length, 8);

    // Login now returns 2FA challenge instead of full session
    const challengeRes = await authService.login(
        { username: "alice", password: "Strong$Pass2026!" },
        { ipAddress: "10.0.0.1" }
    );
    assertEquals(challengeRes.authenticated, false);
    assertEquals(challengeRes.requiresTwoFactor, true);
    if (challengeRes.authenticated) throw new Error("Expected 2FA challenge");

    // Challenge token MUST be rejected by verifyDashboardToken and AuthGuard!
    assertEquals(await authService.verifyDashboardToken(challengeRes.challengeToken), null);
    const guard = new AuthGuard(new Reflector(), authService);
    const probe = new RbacProbeController();
    await assertRejects(
        () =>
            guard.canActivate(
                createExecutionContext(probe.adminOnly, RbacProbeController, {
                    headers: { authorization: `Bearer ${challengeRes.challengeToken}` },
                })
            ),
        UnauthorizedException
    );

    // Same step used during confirmTwoFactorSetup is rejected for anti-replay
    await assertRejects(
        () =>
            authService.verifyTwoFactorLogin(
                { challengeToken: challengeRes.challengeToken, code: confirmCode },
                { ipAddress: "10.0.0.1" }
            ),
        UnauthorizedException
    );

    // Next step succeeds, and replaying that same step fails!
    const nextStepCode = await computeTotpCode(setup2fa.secret, currentStep + 1);
    const completed2fa = await authService.verifyTwoFactorLogin(
        { challengeToken: challengeRes.challengeToken, code: nextStepCode },
        { ipAddress: "10.0.0.1" }
    );
    assertEquals(completed2fa.authenticated, true);
    assertEquals(completed2fa.userRole, "ADMIN");

    await assertRejects(
        () =>
            authService.verifyTwoFactorLogin(
                { challengeToken: challengeRes.challengeToken, code: nextStepCode },
                { ipAddress: "10.0.0.1" }
            ),
        UnauthorizedException
    );

    // Backup code succeeds once, then fails on 2nd use
    const backupCode = confirmed.backupCodes[0] as string;
    const backupLogin = await authService.verifyTwoFactorLogin(
        { challengeToken: challengeRes.challengeToken, code: backupCode.toLowerCase() },
        { ipAddress: "10.0.0.1" }
    );
    assertEquals(backupLogin.authenticated, true);

    await assertRejects(
        () =>
            authService.verifyTwoFactorLogin(
                { challengeToken: challengeRes.challengeToken, code: backupCode },
                { ipAddress: "10.0.0.1" }
            ),
        UnauthorizedException
    );

    const backupAudit = logsCol.docs.find((l) => l.category === "AUTH_2FA_BACKUP_USED");
    assertEquals(backupAudit?.source, "AUTH");

    // Disable 2FA blocked when requireTwoFactorForAdmins === true
    const ctxStrict = createTestSuiteContext(true);
    await ctxStrict.authService.onModuleInit();
    const strictSetup = await ctxStrict.authService.setupInitialAdmin({
        username: "strictadmin",
        password: "Strong$Pass2026!",
    });
    const strict2fa = await ctxStrict.authService.beginTwoFactorSetup(strictSetup.user.id);
    const strictCode = await computeTotpCode(strict2fa.secret, Math.floor(Date.now() / 1000 / 30));
    await ctxStrict.authService.confirmTwoFactorSetup(strictSetup.user.id, strictCode);
    await assertRejects(
        () =>
            ctxStrict.authService.disableTwoFactor(
                strictSetup.user.id,
                "Strong$Pass2026!",
                strictCode
            ),
        ForbiddenException
    );

    // Non-strict context can disable 2FA with valid password and remaining backup code
    const backupCode2 = confirmed.backupCodes[1] as string;
    const disabledRes = await authService.disableTwoFactor(
        setupRes.user.id,
        "Strong$Pass2026!",
        backupCode2
    );
    assertEquals(disabledRes.twoFactorEnabled, false);
    const profileAfter = await usersService.getUserById(setupRes.user.id);
    assertEquals(profileAfter.twoFactorEnabled, false);
});

Deno.test("AuthService Rate Limiting & Lockout - verrouillage par compte (5 échecs) et par IP (10 échecs) avec logs AUTH", async () => {
    const { authService, logsCol } = createTestSuiteContext();
    await authService.onModuleInit();
    await authService.setupInitialAdmin({
        username: "lockeduser",
        password: "Strong$Pass2026!",
    });

    // 5 failures across different IPs lock the account (429 even from a fresh IP)
    for (let i = 0; i < 5; i++) {
        await assertRejects(
            () =>
                authService.login(
                    { username: "lockeduser", password: "WrongPassword1!" },
                    { ipAddress: `10.1.0.${i + 1}` }
                ),
            UnauthorizedException
        );
    }

    let accountLockedStatus = 0;
    try {
        await authService.login(
            { username: "lockeduser", password: "Strong$Pass2026!" },
            { ipAddress: "10.1.0.99" }
        );
    } catch (err: unknown) {
        accountLockedStatus = (err as { getStatus?: () => number }).getStatus?.() ?? 0;
    }
    assertEquals(accountLockedStatus, 429);

    // 10 failures against non-existent usernames from one IP lock the IP (429)
    for (let i = 0; i < 10; i++) {
        await assertRejects(
            () =>
                authService.login(
                    { username: `ghost_${i}`, password: "WrongPassword1!" },
                    { ipAddress: "192.168.99.99" }
                ),
            UnauthorizedException
        );
    }

    let ipLockedStatus = 0;
    try {
        await authService.login(
            { username: "ghost_x", password: "WrongPassword1!" },
            { ipAddress: "192.168.99.99" }
        );
    } catch (err: unknown) {
        ipLockedStatus = (err as { getStatus?: () => number }).getStatus?.() ?? 0;
    }
    assertEquals(ipLockedStatus, 429);
    assertEquals(
        logsCol.docs.some((d) => d.category === "AUTH_LOGIN_LOCKED"),
        true
    );
});

Deno.test("Sessions révocables - cache LRU et invalidation instantanée sur révocation, changement de mot de passe et désactivation utilisateur", async () => {
    const { authService, usersService, sessionsCol } = createTestSuiteContext();
    await authService.onModuleInit();

    const adminRes = await authService.setupInitialAdmin({
        username: "admin1",
        password: "Strong$Pass2026!",
    });
    const opUser = await usersService.createUser({
        username: "operator1",
        password: "Operator$Pass2026!",
        role: "OPERATOR",
        isActive: true,
    });

    const opLogin1 = await authService.login({
        username: "operator1",
        password: "Operator$Pass2026!",
    });
    const opLogin2 = await authService.login({
        username: "operator1",
        password: "Operator$Pass2026!",
    });
    if (!opLogin1.authenticated || !opLogin2.authenticated) {
        throw new Error("Expected authenticated sessions");
    }

    // Populate cache via isSessionActive
    assertEquals(await authService.isSessionActive(opLogin1.sessionId), true);
    assertEquals(await authService.isSessionActive(opLogin2.sessionId), true);
    const readsAfterCacheWarm = sessionsCol.getFindOneCalls();
    assertEquals(await authService.isSessionActive(opLogin1.sessionId), true);
    assertEquals(sessionsCol.getFindOneCalls(), readsAfterCacheWarm); // served from cache!

    // User cannot revoke another user's session
    await assertRejects(
        () => authService.revokeSession(opUser.id, adminRes.sessionId),
        NotFoundException
    );

    // Revoke session 1 -> instant cache invalidation!
    await authService.revokeSession(opUser.id, opLogin1.sessionId);
    assertEquals(await authService.isSessionActive(opLogin1.sessionId), false);
    assertEquals(await authService.isSessionActive(opLogin2.sessionId), true);

    // Create a 3rd session, warm cache, and revokeOtherSessions keeping opLogin2
    const opLoginExtra = await authService.login({
        username: "operator1",
        password: "Operator$Pass2026!",
    });
    if (!opLoginExtra.authenticated) throw new Error("Expected session");
    assertEquals(await authService.isSessionActive(opLoginExtra.sessionId), true);
    const otherRevoked = await authService.revokeOtherSessions(opUser.id, opLogin2.sessionId);
    assertEquals(otherRevoked.revokedCount, 1);
    assertEquals(await authService.isSessionActive(opLoginExtra.sessionId), false);
    assertEquals(await authService.isSessionActive(opLogin2.sessionId), true);

    // Password change invalidates remaining active session 2 instantly!
    await usersService.changePassword(opUser.id, {
        currentPassword: "Operator$Pass2026!",
        newPassword: "Operator$NewPass2026!",
    });
    assertEquals(await authService.isSessionActive(opLogin2.sessionId), false);

    // Login with new password, then disable user -> invalidates session instantly!
    const opLogin3 = await authService.login({
        username: "operator1",
        password: "Operator$NewPass2026!",
    });
    if (!opLogin3.authenticated) throw new Error("Expected login");
    assertEquals(await authService.isSessionActive(opLogin3.sessionId), true);

    await usersService.updateUser(opUser.id, { isActive: false }, { userId: adminRes.user.id });
    assertEquals(await authService.isSessionActive(opLogin3.sessionId), false);

    // Disabled user cannot login
    await assertRejects(
        () =>
            authService.login({
                username: "operator1",
                password: "Operator$NewPass2026!",
            }),
        UnauthorizedException
    );
});

Deno.test("UsersService - protège le dernier ADMIN actif contre suppression, désactivation et rétrogradation", async () => {
    const { authService, usersService } = createTestSuiteContext();
    await authService.onModuleInit();

    const admin1Setup = await authService.setupInitialAdmin({
        username: "adminone",
        password: "Strong$Pass2026!",
    });
    const admin1 = admin1Setup.user;

    // Create an inactive ADMIN and a VIEWER: admin1 is still the ONLY active ADMIN
    const inactiveAdmin = await usersService.createUser({
        username: "inactiveadmin",
        password: "Strong$Pass2026!",
        role: "ADMIN",
        isActive: false,
    });
    const viewer = await usersService.createUser({
        username: "viewerone",
        password: "Strong$Pass2026!",
        role: "VIEWER",
        isActive: true,
    });

    await assertRejects(() => usersService.deleteUser(admin1.id), BadRequestException);
    await assertRejects(
        () => usersService.updateUser(admin1.id, { isActive: false }),
        BadRequestException
    );
    await assertRejects(
        () => usersService.updateUser(admin1.id, { role: "OPERATOR" }),
        BadRequestException
    );

    // Inactive admin and viewer can be deleted freely
    await usersService.deleteUser(inactiveAdmin.id);
    await usersService.deleteUser(viewer.id);

    // Add a 2nd active admin -> now admin1 can be demoted, but admin2 then becomes last active ADMIN
    const admin2 = await usersService.createUser({
        username: "admintwo",
        password: "Strong$Pass2026!",
        role: "ADMIN",
        isActive: true,
    });
    const demoted = await usersService.updateUser(admin1.id, { role: "OPERATOR" });
    assertEquals(demoted.role, "OPERATOR");
    assertEquals(await authService.isSessionActive(admin1Setup.sessionId), false);
    assertEquals((await authService.listUserSessions(admin1.id)).length, 0);

    await assertRejects(() => usersService.deleteUser(admin2.id), BadRequestException);

    // Duplicate username / email rejected with ConflictException
    await assertRejects(
        () =>
            usersService.createUser({
                username: "admintwo",
                password: "Strong$Pass2026!",
                role: "VIEWER",
                isActive: true,
            }),
        ConflictException
    );

    // Username inside password rejected in createUser & updateUser
    await assertRejects(
        () =>
            usersService.createUser({
                username: "bobtrader",
                password: "BobTrader$Pass2026!",
                role: "OPERATOR",
                isActive: true,
            } as CreateUserInput),
        BadRequestException
    );
});

Deno.test("AuthGuard RBAC & LogsController - applique ADMIN / OPERATOR / VIEWER / dashboard / bot et filtre AUTH pour OPERATOR", async () => {
    const { authService, usersService } = createTestSuiteContext();
    await authService.onModuleInit();

    const admin = await authService.setupInitialAdmin({
        username: "rbacadmin",
        password: "Strong$Pass2026!",
    });
    await usersService.createUser({
        username: "rbacop",
        password: "Strong$Pass2026!",
        role: "OPERATOR",
        isActive: true,
    });
    await usersService.createUser({
        username: "rbacviewer",
        password: "Strong$Pass2026!",
        role: "VIEWER",
        isActive: true,
    });

    const opLogin = await authService.login({ username: "rbacop", password: "Strong$Pass2026!" });
    const viewerLogin = await authService.login({
        username: "rbacviewer",
        password: "Strong$Pass2026!",
    });
    if (!opLogin.authenticated || !viewerLogin.authenticated) {
        throw new Error("Expected logins");
    }

    const guard = new AuthGuard(new Reflector(), authService);
    const probe = new RbacProbeController();

    const checkAccess = async (
        handler: (...args: unknown[]) => unknown,
        headers: Record<string, string>
    ): Promise<RequestWithAuth> => {
        const req: RequestWithAuth = { headers };
        await guard.canActivate(createExecutionContext(handler, RbacProbeController, req));
        return req;
    };

    // ADMIN passes ADMIN, OPERATOR|ADMIN, anyUser, @Public(); fails bot
    const adminReq = await checkAccess(probe.adminOnly, {
        authorization: `Bearer ${admin.accessToken}`,
    });
    assertEquals(adminReq.auth?.userRole, "ADMIN");
    assertEquals(adminReq.auth?.username, "rbacadmin");
    assertEquals(adminReq.auth?.sid, admin.sessionId);
    await checkAccess(probe.operatorOrAdmin, { authorization: `Bearer ${admin.accessToken}` });
    await checkAccess(probe.anyAuthenticatedUser, { authorization: `Bearer ${admin.accessToken}` });
    const adminPubReq = await checkAccess(probe.publicReadonlyRoute, {
        authorization: `Bearer ${admin.accessToken}`,
    });
    assertEquals(adminPubReq.auth?.userRole, "ADMIN");
    await assertRejects(
        () => checkAccess(probe.botOnly, { authorization: `Bearer ${admin.accessToken}` }),
        ForbiddenException
    );

    // OPERATOR fails ADMIN; passes OPERATOR|ADMIN, anyUser, @Public()
    await assertRejects(
        () => checkAccess(probe.adminOnly, { authorization: `Bearer ${opLogin.accessToken}` }),
        ForbiddenException
    );
    const opReq = await checkAccess(probe.operatorOrAdmin, {
        authorization: `Bearer ${opLogin.accessToken}`,
    });
    await checkAccess(probe.anyAuthenticatedUser, {
        authorization: `Bearer ${opLogin.accessToken}`,
    });
    const opPubReq = await checkAccess(probe.publicReadonlyRoute, {
        authorization: `Bearer ${opLogin.accessToken}`,
    });
    assertEquals(opPubReq.auth?.userRole, "OPERATOR");
    const anonPubReq = await checkAccess(probe.publicReadonlyRoute, {});
    assertEquals(anonPubReq.auth, undefined);

    // VIEWER fails ADMIN & OPERATOR|ADMIN; passes anyUser & legacy dashboard
    await assertRejects(
        () => checkAccess(probe.adminOnly, { authorization: `Bearer ${viewerLogin.accessToken}` }),
        ForbiddenException
    );
    await assertRejects(
        () =>
            checkAccess(probe.operatorOrAdmin, {
                authorization: `Bearer ${viewerLogin.accessToken}`,
            }),
        ForbiddenException
    );
    await checkAccess(probe.anyAuthenticatedUser, {
        authorization: `Bearer ${viewerLogin.accessToken}`,
    });

    // LogsController excludes AUTH source when authenticated as OPERATOR via AuthGuard!
    let capturedExcluded: unknown;
    const logsController = new LogsController({
        findAll: (_q: unknown, opts?: LogsQueryOptions) => {
            capturedExcluded = opts?.excludeSources;
            return Promise.resolve({ items: [], total: 0, page: 1, limit: 20, totalPages: 1 });
        },
        getStats24h: () =>
            Promise.resolve({
                total: 0,
                debugCount: 0,
                infoCount: 0,
                warnCount: 0,
                errorCount: 0,
                criticalCount: 0,
            }),
        recordBatch: () => Promise.resolve({ insertedCount: 0 }),
        pruneOlderThan: () => Promise.resolve({ deletedCount: 0 }),
    } as unknown as LogsService);

    await logsController.findAll({ page: 1, limit: 20 }, opReq);
    assertEquals(capturedExcluded, ["AUTH"]);
    await logsController.findAll({ page: 1, limit: 20 }, adminReq);
    assertEquals(capturedExcluded, undefined);
});

Deno.test("Intégration HTTP Fastify/NestJS - AuthModule + UsersModule + Account + 2FA + Sessions + RBAC", async () => {
    const prevEnv: Record<string, string | undefined> = {
        JWT_PRIVATE_KEY: Deno.env.get("JWT_PRIVATE_KEY"),
        JWT_PUBLIC_KEY: Deno.env.get("JWT_PUBLIC_KEY"),
        BOT_INTERNAL_API_KEY: Deno.env.get("BOT_INTERNAL_API_KEY"),
        CONFIG_ENCRYPTION_KEY: Deno.env.get("CONFIG_ENCRYPTION_KEY"),
        WS_PORT: Deno.env.get("WS_PORT"),
        WS_HOST: Deno.env.get("WS_HOST"),
        CORS_ORIGIN: Deno.env.get("CORS_ORIGIN"),
    };
    Deno.env.set("JWT_PRIVATE_KEY", TEST_AUTH_CONFIG.jwtPrivateKey);
    Deno.env.set("JWT_PUBLIC_KEY", TEST_AUTH_CONFIG.jwtPublicKey);
    Deno.env.set("BOT_INTERNAL_API_KEY", TEST_AUTH_CONFIG.botInternalApiKey);
    Deno.env.set("CONFIG_ENCRYPTION_KEY", TEST_AUTH_CONFIG.configEncryptionKey ?? "");
    Deno.env.set("WS_PORT", "0");
    Deno.env.set("WS_HOST", "127.0.0.1");
    Deno.env.set("CORS_ORIGIN", "http://localhost:5173");

    const usersCol = createInMemoryCollection<UserDocument>("users");
    const sessionsCol = createInMemoryCollection<UserSessionDocument>("sessions");
    const logsCol = createInMemoryCollection<SystemLogDocument>("logs");
    const sysCfgCol = createInMemoryCollection<SystemConfigDocument>("system_configs");
    const cfgCol = createInMemoryCollection<ConfigDocument>("configs");

    const modelsMap: Record<string, unknown> = {
        [UserModel.name]: usersCol.model,
        [UserSessionModel.name]: sessionsCol.model,
        [SystemLogModel.name]: logsCol.model,
        [SystemConfigModel.name]: sysCfgCol.model,
        [ConfigModel.name]: cfgCol.model,
    };

    const fakeConnection = {
        models: modelsMap,
        model: (name: string) => modelsMap[name],
    };

    @Global()
    @Module({
        providers: [{ provide: getConnectionToken(), useValue: fakeConnection }],
        exports: [getConnectionToken()],
    })
    class FakeDatabaseModule {}

    @Module({
        imports: [
            FakeDatabaseModule,
            EventsModule,
            LogsModule,
            SystemConfigModule,
            AuthModule,
            UsersModule,
        ],
        providers: [{ provide: APP_GUARD, useClass: AuthGuard }],
    })
    class TestV2AuthHttpModule {}

    const app = await NestFactory.create<NestFastifyApplication>(
        TestV2AuthHttpModule,
        new FastifyAdapter({ trustProxy: ["10.0.0.0/8"], bodyLimit: 1024 * 1024 }),
        { logger: false }
    );
    app.setGlobalPrefix("api");
    app.useGlobalFilters(new HttpExceptionFilter(app.get(HttpAdapterHost)));
    app.useGlobalInterceptors(new TransformInterceptor());

    await app.listen(0, "127.0.0.1");
    const httpServer = app.getHttpServer() as { address(): { port: number } };
    const baseUrl = `http://127.0.0.1:${httpServer.address().port}/api`;
    const gateway = app.get(EventsGateway);
    const wsPort = await gateway.whenReady();

    try {
        // 1. Setup status = true initially
        const statusRes = await fetch(`${baseUrl}/auth/setup/status`);
        assertEquals(statusRes.status, 200);
        const statusJson = (await statusRes.json()) as { data: { setupRequired: boolean } };
        assertEquals(statusJson.data.setupRequired, true);

        // 2. Setup initial admin (forged X-Forwarded-For from untrusted 127.0.0.1 must be ignored)
        const setupRes = await fetch(`${baseUrl}/auth/setup`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "X-Forwarded-For": "198.51.100.77",
            },
            body: JSON.stringify({
                username: "chiefadmin",
                email: "chief@lotso.io",
                displayName: "Chief",
                password: "Chief$Password2026!",
            }),
        });
        assertEquals(setupRes.status === 200 || setupRes.status === 201, true);
        const adminCookie = (setupRes.headers.get("set-cookie") || "").split(";")[0] || "";
        assertMatch(adminCookie, new RegExp(`^${AUTH_COOKIE_NAME}=`));
        const setupJson = (await setupRes.json()) as { data: { sessionId: string } };
        const adminSessionDoc = sessionsCol.docs.find(
            (s) => s.sessionId === setupJson.data.sessionId
        );
        assertEquals(adminSessionDoc?.ipAddress, "127.0.0.1");

        // 3. Second setup blocked with 403
        const setupAgain = await fetch(`${baseUrl}/auth/setup`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                username: "second",
                password: "Valid$Password2026!",
            }),
        });
        assertEquals(setupAgain.status, 403);
        await setupAgain.text();

        // 4. GET /auth/session validates schema
        const sessRes = await fetch(`${baseUrl}/auth/session`, {
            headers: { Cookie: adminCookie },
        });
        assertEquals(sessRes.status, 200);
        const sessJson = (await sessRes.json()) as { data: unknown };
        const parsedSession = AuthSessionStatusSchema.parse(sessJson.data);
        assertEquals(parsedSession.authenticated, true);
        assertEquals(parsedSession.userRole, "ADMIN");

        // 5. ADMIN creates a VIEWER user
        const createUserRes = await fetch(`${baseUrl}/users`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Cookie: adminCookie },
            body: JSON.stringify({
                username: "readonlybob",
                password: "Viewer$Password2026!",
                role: "VIEWER",
            }),
        });
        assertEquals(createUserRes.status === 200 || createUserRes.status === 201, true);
        const createUserJson = (await createUserRes.json()) as { data: unknown };
        const viewerProfile = UserProfileSchema.parse(createUserJson.data);
        assertEquals(viewerProfile.role, "VIEWER");

        // 6. VIEWER logs in, updates own profile & 2FA, but gets 403 on /users and /system-config
        const viewerLoginRes = await fetch(`${baseUrl}/auth/login`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ username: "readonlybob", password: "Viewer$Password2026!" }),
        });
        assertEquals(viewerLoginRes.status, 200);
        const viewerLoginJson = (await viewerLoginRes.json()) as {
            data: { accessToken: string; sessionId: string };
        };
        const viewerBearer = `Bearer ${viewerLoginJson.data.accessToken}`;

        const viewerUsersForbidden = await fetch(`${baseUrl}/users`, {
            headers: { Authorization: viewerBearer },
        });
        assertEquals(viewerUsersForbidden.status, 403);
        await viewerUsersForbidden.text();

        const meRes = await fetch(`${baseUrl}/account/me`, {
            headers: { Authorization: viewerBearer },
        });
        assertEquals(meRes.status, 200);
        await meRes.text();

        const patchProfRes = await fetch(`${baseUrl}/account/profile`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json", Authorization: viewerBearer },
            body: JSON.stringify({ displayName: "Bob V2", email: "bob@lotso.io" }),
        });
        assertEquals(patchProfRes.status, 200);
        const patchProfJson = (await patchProfRes.json()) as { data: { displayName: string } };
        assertEquals(patchProfJson.data.displayName, "Bob V2");

        // 7. Enable 2FA on viewer, logout, login -> challenge (no cookie!) -> verify 2FA
        const begin2faRes = await fetch(`${baseUrl}/account/2fa/setup`, {
            method: "POST",
            headers: { Authorization: viewerBearer },
        });
        assertEquals(begin2faRes.status, 200);
        const begin2faJson = (await begin2faRes.json()) as { data: { secret: string } };

        const step = Math.floor(Date.now() / 1000 / 30);
        const confirmRes = await fetch(`${baseUrl}/account/2fa/confirm`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: viewerBearer },
            body: JSON.stringify({ code: await computeTotpCode(begin2faJson.data.secret, step) }),
        });
        assertEquals(confirmRes.status, 200);
        const confirmJson = (await confirmRes.json()) as { data: { backupCodes: string[] } };
        assertEquals(confirmJson.data.backupCodes.length, 8);

        const login2faRes = await fetch(`${baseUrl}/auth/login`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ username: "readonlybob", password: "Viewer$Password2026!" }),
        });
        assertEquals(login2faRes.status, 200);
        assertEquals(login2faRes.headers.get("set-cookie"), null);
        const login2faJson = (await login2faRes.json()) as {
            data: { requiresTwoFactor: boolean; challengeToken: string };
        };
        assertEquals(login2faJson.data.requiresTwoFactor, true);

        // Challenge token rejected on /account/me
        const challengeAsBearer = await fetch(`${baseUrl}/account/me`, {
            headers: { Authorization: `Bearer ${login2faJson.data.challengeToken}` },
        });
        assertEquals(challengeAsBearer.status, 401);
        await challengeAsBearer.text();

        // Complete 2FA with backup code
        const verify2faRes = await fetch(`${baseUrl}/auth/2fa/verify`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                challengeToken: login2faJson.data.challengeToken,
                code: confirmJson.data.backupCodes[0],
            }),
        });
        assertEquals(verify2faRes.status, 200);
        const verify2faJson = (await verify2faRes.json()) as {
            data: { accessToken: string; sessionId: string };
        };
        const newViewerBearer = `Bearer ${verify2faJson.data.accessToken}`;

        // 7b. Account notifications + sessions endpoints + admin PATCH/DELETE /users
        const notifRes = await fetch(`${baseUrl}/account/notifications`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json", Authorization: newViewerBearer },
            body: JSON.stringify({ browserPushEnabled: true, dailyGainAlertUsdc: 250 }),
        });
        assertEquals(notifRes.status, 200);
        const notifJson = (await notifRes.json()) as {
            data: {
                notificationPreferences: {
                    browserPushEnabled: boolean;
                    dailyGainAlertUsdc: number;
                };
            };
        };
        assertEquals(notifJson.data.notificationPreferences.browserPushEnabled, true);
        assertEquals(notifJson.data.notificationPreferences.dailyGainAlertUsdc, 250);

        const sessionsListRes = await fetch(`${baseUrl}/account/sessions`, {
            headers: { Authorization: newViewerBearer },
        });
        assertEquals(sessionsListRes.status, 200);
        const sessionsListJson = (await sessionsListRes.json()) as {
            data: Array<{ sessionId: string; isCurrent: boolean }>;
        };
        assertEquals(sessionsListJson.data.length >= 2, true);
        assertEquals(
            sessionsListJson.data.some(
                (s) => s.sessionId === verify2faJson.data.sessionId && s.isCurrent
            ),
            true
        );

        const revokeOthersRes = await fetch(`${baseUrl}/account/sessions`, {
            method: "DELETE",
            headers: { Authorization: newViewerBearer },
        });
        assertEquals(revokeOthersRes.status, 200);
        await revokeOthersRes.text();

        const usersListRes = await fetch(`${baseUrl}/users`, {
            headers: { Cookie: adminCookie },
        });
        assertEquals(usersListRes.status, 200);
        const usersListJson = (await usersListRes.json()) as { data: Array<{ id: string }> };
        assertEquals(usersListJson.data.length, 2);

        const promoteRes = await fetch(`${baseUrl}/users/${viewerProfile.id}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json", Cookie: adminCookie },
            body: JSON.stringify({ displayName: "Bob Promoted" }),
        });
        assertEquals(promoteRes.status, 200);
        await promoteRes.text();

        // 8. Change password revokes active session (HTTP -> 401 AND WS upgrade -> 401!)
        const pwChangeRes = await fetch(`${baseUrl}/account/password`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: newViewerBearer },
            body: JSON.stringify({
                currentPassword: "Viewer$Password2026!",
                newPassword: "Viewer$Rotated2026!",
            }),
        });
        assertEquals(pwChangeRes.status, 200);
        await pwChangeRes.text();

        const revokedHttpRes = await fetch(`${baseUrl}/account/me`, {
            headers: { Authorization: newViewerBearer },
        });
        assertEquals(revokedHttpRes.status, 401);
        await revokedHttpRes.text();

        const wsRejected = await new Promise<boolean>((resolve, reject) => {
            const ws = new WsClient(`ws://127.0.0.1:${wsPort}/ws`, {
                headers: { Authorization: newViewerBearer },
            });
            ws.on("unexpected-response", (_req: unknown, res: { statusCode?: number }) => {
                resolve(res.statusCode === 401);
                ws.terminate();
            });
            ws.on("open", () => {
                ws.close();
                resolve(false);
            });
            ws.on("error", reject);
        });
        assertEquals(wsRejected, true);

        // 8b. Verify NestJS DI wired SystemConfigService & LogsService into AuthService
        const enableReq2faRes = await fetch(`${baseUrl}/system-config`, {
            method: "PUT",
            headers: { "Content-Type": "application/json", Cookie: adminCookie },
            body: JSON.stringify({ requireTwoFactorForAdmins: true }),
        });
        assertEquals(enableReq2faRes.status, 200);
        await enableReq2faRes.text();

        const adminReloginRes = await fetch(`${baseUrl}/auth/login`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ username: "chiefadmin", password: "Chief$Password2026!" }),
        });
        assertEquals(adminReloginRes.status, 200);
        const adminReloginJson = (await adminReloginRes.json()) as {
            data: { twoFactorSetupRequired?: boolean; accessToken: string };
        };
        assertEquals(adminReloginJson.data.twoFactorSetupRequired, true);

        const admin2faSetupRes = await fetch(`${baseUrl}/account/2fa/setup`, {
            method: "POST",
            headers: { Cookie: adminCookie },
        });
        assertEquals(admin2faSetupRes.status, 200);
        const admin2faSetupJson = (await admin2faSetupRes.json()) as { data: { secret: string } };
        const adminStep = Math.floor(Date.now() / 1000 / 30);
        const adminTotpCode = await computeTotpCode(admin2faSetupJson.data.secret, adminStep);

        const admin2faConfirmRes = await fetch(`${baseUrl}/account/2fa/confirm`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Cookie: adminCookie },
            body: JSON.stringify({ code: adminTotpCode }),
        });
        assertEquals(admin2faConfirmRes.status, 200);
        const admin2faConfirmJson = (await admin2faConfirmRes.json()) as {
            data: { backupCodes: string[] };
        };

        const adminDisableBlockedRes = await fetch(`${baseUrl}/account/2fa/disable`, {
            method: "POST",
            headers: { "Content-Type": "application/json", Cookie: adminCookie },
            body: JSON.stringify({
                password: "Chief$Password2026!",
                code: admin2faConfirmJson.data.backupCodes[0],
            }),
        });
        assertEquals(adminDisableBlockedRes.status, 403);
        await adminDisableBlockedRes.text();

        // 9. Logout clears cookie and revokes admin session, while ADMIN delete user works before logout
        const delUserRes = await fetch(`${baseUrl}/users/${viewerProfile.id}`, {
            method: "DELETE",
            headers: { Cookie: adminCookie },
        });
        assertEquals(delUserRes.status, 200);
        await delUserRes.text();

        const logoutRes = await fetch(`${baseUrl}/auth/logout`, {
            method: "POST",
            headers: { Cookie: adminCookie },
        });
        assertEquals(logoutRes.status, 200);
        assertMatch(logoutRes.headers.get("set-cookie") || "", /Max-Age=0/);
        await logoutRes.text();

        const adminAfterLogout = await fetch(`${baseUrl}/users`, {
            headers: { Cookie: adminCookie },
        });
        assertEquals(adminAfterLogout.status, 401);
        await adminAfterLogout.text();

        // 10. Rotating forged X-Forwarded-For headers from untrusted client does NOT bypass IP rate-limit
        for (let i = 0; i < 10; i++) {
            const failRes = await fetch(`${baseUrl}/auth/login`, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "X-Forwarded-For": `203.0.113.${i + 1}`,
                },
                body: JSON.stringify({
                    username: `spoof_probe_${i}`,
                    password: "Wrong$Password2026!",
                }),
            });
            assertEquals(failRes.status, 401);
            await failRes.text();
        }

        const rateLimitedRes = await fetch(`${baseUrl}/auth/login`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "X-Forwarded-For": "198.51.100.250",
            },
            body: JSON.stringify({
                username: "spoof_probe_final",
                password: "Wrong$Password2026!",
            }),
        });
        assertEquals(rateLimitedRes.status, 429);
        await rateLimitedRes.text();

        // Verify AuthService & UsersService recorded audit logs via NestJS DI
        const recordedCategories = new Set(logsCol.docs.map((d) => String(d.category ?? "")));
        for (const expectedCategory of [
            "AUTH_SETUP_ADMIN",
            "AUTH_LOGIN_SUCCESS",
            "AUTH_LOGIN_CHALLENGE_2FA",
            "AUTH_2FA_ENABLED",
            "AUTH_2FA_BACKUP_USED",
            "AUTH_PASSWORD_CHANGED",
            "USER_CREATED",
            "USER_UPDATED",
            "USER_DELETED",
            "AUTH_LOGOUT",
            "AUTH_LOGIN_FAILED",
        ]) {
            assertEquals(recordedCategories.has(expectedCategory), true);
        }
    } finally {
        await app.close();
        for (const [key, val] of Object.entries(prevEnv)) {
            if (val !== undefined) Deno.env.set(key, val);
            else Deno.env.delete(key);
        }
    }
});

Deno.test("AuthService & AuthController - confirmTwoFactorSetup atomique/déchiffrement, verifyRequestSession twoFactorSetupRequired et isHttpsRequest", async () => {
    const { authService, usersCol } = createTestSuiteContext(true);
    await authService.onModuleInit();

    const admin = await authService.setupInitialAdmin({
        username: "twofaadmin",
        password: "Strong$Password2026!",
    });

    // verifyRequestSession retourne twoFactorSetupRequired=true pour ADMIN sans 2FA
    const sessBefore = await authService.verifyRequestSession(`Bearer ${admin.accessToken}`);
    assertEquals(sessBefore.authenticated, true);
    assertEquals(sessBefore.twoFactorSetupRequired, true);
    AuthSessionStatusSchema.parse(sessBefore);

    // Secret temporaire corrompu -> BadRequestException propre
    const setupRes = await authService.beginTwoFactorSetup(admin.user.id);
    const storedUser = usersCol.docs.find((u) => String(u._id) === admin.user.id);
    if (!storedUser) throw new Error("Missing user doc");
    const validEncrypted = storedUser.twoFactorSecretEncrypted;
    storedUser.twoFactorSecretEncrypted = "enc:v1:corrupted:ciphertext";

    await assertRejects(
        () => authService.confirmTwoFactorSetup(admin.user.id, "123456"),
        BadRequestException,
        "Secret 2FA temporaire illisible"
    );

    // Restauration secret valide + confirmations concurrentes -> une seule réussit, l'autre rejette
    storedUser.twoFactorSecretEncrypted = validEncrypted;
    const step = Math.floor(Date.now() / 1000 / 30);
    const validTotp = await computeTotpCode(setupRes.secret, step);
    const settled = await Promise.allSettled([
        authService.confirmTwoFactorSetup(admin.user.id, validTotp),
        authService.confirmTwoFactorSetup(admin.user.id, validTotp),
    ]);
    const fulfilled = settled.filter((r) => r.status === "fulfilled");
    const rejected = settled.filter((r) => r.status === "rejected");
    assertEquals(fulfilled.length, 1);
    assertEquals(rejected.length, 1);

    // Après activation 2FA, verifyRequestSession retourne twoFactorSetupRequired=false
    const sessAfter = await authService.verifyRequestSession(`Bearer ${admin.accessToken}`);
    assertEquals(sessAfter.twoFactorSetupRequired, false);

    // AuthController ignore X-Forwarded-Proto: https forgé si req.secure/protocol sont http
    const controller = new AuthController(authService);
    const setCookieValues: Array<string | string[]> = [];
    await controller.login(
        { username: "twofaadmin", password: "Strong$Password2026!" },
        {
            ip: "127.0.0.1",
            protocol: "http",
            secure: false,
            headers: { "x-forwarded-proto": "https" },
        },
        { header: (_name: string, value: string | string[]) => setCookieValues.push(value) }
    );
    // Challenge 2FA (pas de cookie émis), testons sur logout qui émet toujours les deux cookies de nettoyage
    setCookieValues.length = 0;
    await controller.logout(
        undefined,
        undefined,
        {
            ip: "127.0.0.1",
            protocol: "http",
            secure: false,
            headers: { "x-forwarded-proto": "https" },
        },
        { header: (_name: string, value: string | string[]) => setCookieValues.push(value) }
    );
    assertEquals(setCookieValues.length, 1);
    const httpClearCookies = Array.isArray(setCookieValues[0])
        ? setCookieValues[0]
        : [setCookieValues[0] ?? ""];
    assertEquals(httpClearCookies.length, 2);
    assertEquals(
        httpClearCookies.some((c) => c.startsWith(`${AUTH_COOKIE_NAME}=`) && c.includes("Path=/;")),
        true
    );
    assertEquals(
        httpClearCookies.some(
            (c) => c.startsWith(`${REFRESH_COOKIE_NAME}=`) && c.includes("Path=/api/auth;")
        ),
        true
    );
    assertEquals(
        httpClearCookies.every((c) => !c.includes("; Secure")),
        true
    );

    setCookieValues.length = 0;
    await controller.logout(
        undefined,
        undefined,
        { ip: "127.0.0.1", protocol: "https", secure: true, headers: {} },
        { setHeader: (_name: string, value: string | string[]) => setCookieValues.push(value) }
    );
    const httpsClearCookies = Array.isArray(setCookieValues[0])
        ? setCookieValues[0]
        : [setCookieValues[0] ?? ""];
    assertEquals(httpsClearCookies.length, 2);
    assertEquals(
        httpsClearCookies.every((c) => c.includes("; Secure")),
        true
    );
});

function extractCookiePair(setCookies: string[], name: string): string {
    const match = setCookies.find((entry) => entry.startsWith(`${name}=`));
    if (!match) {
        throw new Error(`Cookie '${name}' absent de Set-Cookie: ${JSON.stringify(setCookies)}`);
    }
    return match.split(";")[0] ?? "";
}

function extractRawCookieVal(setCookies: string[], name: string): string {
    const pair = extractCookiePair(setCookies, name);
    return decodeURIComponent(pair.slice(name.length + 1));
}

Deno.test("Refresh Token & Sliding Session - rotation, fenêtre de grâce 30s, détection de réutilisation, erreurs 401/5xx et logout via refresh cookie", async () => {
    const prevEnv: Record<string, string | undefined> = {
        JWT_PRIVATE_KEY: Deno.env.get("JWT_PRIVATE_KEY"),
        JWT_PUBLIC_KEY: Deno.env.get("JWT_PUBLIC_KEY"),
        BOT_INTERNAL_API_KEY: Deno.env.get("BOT_INTERNAL_API_KEY"),
        CONFIG_ENCRYPTION_KEY: Deno.env.get("CONFIG_ENCRYPTION_KEY"),
        JWT_TTL_SECONDS: Deno.env.get("JWT_TTL_SECONDS"),
        REFRESH_TOKEN_TTL_SECONDS: Deno.env.get("REFRESH_TOKEN_TTL_SECONDS"),
        WS_PORT: Deno.env.get("WS_PORT"),
        WS_HOST: Deno.env.get("WS_HOST"),
        CORS_ORIGIN: Deno.env.get("CORS_ORIGIN"),
    };
    Deno.env.set("JWT_PRIVATE_KEY", TEST_AUTH_CONFIG.jwtPrivateKey);
    Deno.env.set("JWT_PUBLIC_KEY", TEST_AUTH_CONFIG.jwtPublicKey);
    Deno.env.set("BOT_INTERNAL_API_KEY", TEST_AUTH_CONFIG.botInternalApiKey);
    Deno.env.set("CONFIG_ENCRYPTION_KEY", TEST_AUTH_CONFIG.configEncryptionKey ?? "");
    Deno.env.set("JWT_TTL_SECONDS", "900");
    Deno.env.set("REFRESH_TOKEN_TTL_SECONDS", "2592000");
    Deno.env.set("WS_PORT", "0");
    Deno.env.set("WS_HOST", "127.0.0.1");
    Deno.env.set("CORS_ORIGIN", "http://localhost:5173");

    const usersCol = createInMemoryCollection<UserDocument>("users");
    const sessionsCol = createInMemoryCollection<UserSessionDocument>("sessions");
    const logsCol = createInMemoryCollection<SystemLogDocument>("logs");
    const sysCfgCol = createInMemoryCollection<SystemConfigDocument>("system_configs");
    const cfgCol = createInMemoryCollection<ConfigDocument>("configs");

    const modelsMap: Record<string, unknown> = {
        [UserModel.name]: usersCol.model,
        [UserSessionModel.name]: sessionsCol.model,
        [SystemLogModel.name]: logsCol.model,
        [SystemConfigModel.name]: sysCfgCol.model,
        [ConfigModel.name]: cfgCol.model,
    };
    const fakeConnection = {
        models: modelsMap,
        model: (name: string) => modelsMap[name],
    };

    @Global()
    @Module({
        providers: [{ provide: getConnectionToken(), useValue: fakeConnection }],
        exports: [getConnectionToken()],
    })
    class FakeRefreshDbModule {}

    @Module({
        imports: [
            FakeRefreshDbModule,
            EventsModule,
            LogsModule,
            SystemConfigModule,
            AuthModule,
            UsersModule,
        ],
        providers: [{ provide: APP_GUARD, useClass: AuthGuard }],
    })
    class TestRefreshHttpModule {}

    const app = await NestFactory.create<NestFastifyApplication>(
        TestRefreshHttpModule,
        new FastifyAdapter({ trustProxy: ["10.0.0.0/8"], bodyLimit: 1024 * 1024 }),
        { logger: false }
    );
    app.setGlobalPrefix("api");
    app.useGlobalFilters(new HttpExceptionFilter(app.get(HttpAdapterHost)));
    app.useGlobalInterceptors(new TransformInterceptor());

    await app.listen(0, "127.0.0.1");
    const httpServer = app.getHttpServer() as { address(): { port: number } };
    const baseUrl = `http://127.0.0.1:${httpServer.address().port}/api`;
    const authService = app.get(AuthService);

    try {
        // 1. Setup + Login émettent les deux cookies Set-Cookie (HttpOnly, SameSite=Lax, bons Path et Max-Age)
        const setupRes = await fetch(`${baseUrl}/auth/setup`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                username: "refreshadmin",
                password: "Refresh$Password2026!",
            }),
        });
        assertEquals(setupRes.status === 200 || setupRes.status === 201, true);
        await setupRes.text();

        const loginRes = await fetch(`${baseUrl}/auth/login`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                username: "refreshadmin",
                password: "Refresh$Password2026!",
            }),
        });
        assertEquals(loginRes.status, 200);
        const loginCookies = loginRes.headers.getSetCookie();
        assertEquals(loginCookies.length, 2);

        const accessSetCookie =
            loginCookies.find((c) => c.startsWith(`${AUTH_COOKIE_NAME}=`)) ?? "";
        const refreshSetCookie =
            loginCookies.find((c) => c.startsWith(`${REFRESH_COOKIE_NAME}=`)) ?? "";
        assertMatch(accessSetCookie, /HttpOnly/);
        assertMatch(accessSetCookie, /Path=\/;/);
        assertMatch(accessSetCookie, /SameSite=Lax/);
        assertMatch(accessSetCookie, /Max-Age=900/);
        assertMatch(refreshSetCookie, /HttpOnly/);
        assertMatch(refreshSetCookie, /Path=\/api\/auth;/);
        assertMatch(refreshSetCookie, /SameSite=Lax/);
        assertMatch(refreshSetCookie, /Max-Age=2592000/);

        const loginJson = (await loginRes.json()) as {
            data: {
                sessionId: string;
                expiresAt: number;
                refreshExpiresAt: number;
                refreshToken?: string;
                user: { id: string };
            };
        };
        assertEquals(loginJson.data.refreshToken, undefined);
        assertEquals(loginJson.data.refreshExpiresAt > loginJson.data.expiresAt, true);
        const sid = loginJson.data.sessionId;
        const r1 = extractRawCookieVal(loginCookies, REFRESH_COOKIE_NAME);
        const r1CookiePair = extractCookiePair(loginCookies, REFRESH_COOKIE_NAME);

        // MongoDB TTL expiresAt correspond à l'expiration de session glissante (30j), pas au JWT court (15m)
        const sessionDoc = sessionsCol.docs.find((s) => s.sessionId === sid);
        if (!sessionDoc) throw new Error("Session doc introuvable");
        const initialExpiresAtMs = (sessionDoc.expiresAt as Date).getTime();
        assertEquals(initialExpiresAtMs > loginJson.data.expiresAt + 20 * 24 * 3600 * 1000, true);
        assertEquals(sessionDoc.refreshTokenHash !== r1, true);
        assertMatch(String(sessionDoc.refreshTokenHash ?? ""), /^[0-9a-f]{64}$/);
        const initialRefreshHash = String(sessionDoc.refreshTokenHash);

        // 2. Refresh valide : rotation du refresh token, même sid, expiration glissante étendue
        sessionDoc.expiresAt = new Date(Date.now() + 10 * 24 * 3600 * 1000);
        sessionDoc.refreshExpiresAt = new Date(Date.now() + 10 * 24 * 3600 * 1000);
        const beforeSlideMs = (sessionDoc.expiresAt as Date).getTime();

        const refreshRes1 = await fetch(`${baseUrl}/auth/refresh`, {
            method: "POST",
            headers: { Cookie: r1CookiePair },
        });
        assertEquals(refreshRes1.status, 200);
        const refreshCookies1 = refreshRes1.headers.getSetCookie();
        assertEquals(refreshCookies1.length, 2);
        const refreshJson1 = (await refreshRes1.json()) as {
            data: {
                authenticated: true;
                sessionId: string;
                expiresAt: number;
                refreshExpiresAt: number;
                refreshToken?: string;
            };
        };
        assertEquals(refreshJson1.data.authenticated, true);
        assertEquals(refreshJson1.data.sessionId, sid);
        assertEquals(refreshJson1.data.refreshToken, undefined);
        assertEquals(
            refreshJson1.data.refreshExpiresAt > beforeSlideMs + 15 * 24 * 3600 * 1000,
            true
        );
        const r2 = extractRawCookieVal(refreshCookies1, REFRESH_COOKIE_NAME);
        const r2CookiePair = extractCookiePair(refreshCookies1, REFRESH_COOKIE_NAME);
        assertEquals(r2 !== r1, true);
        assertEquals(sessionDoc.previousRefreshTokenHash, initialRefreshHash);
        assertEquals(sessionDoc.refreshTokenHash !== initialRefreshHash, true);
        assertEquals((sessionDoc.expiresAt as Date).getTime(), refreshJson1.data.refreshExpiresAt);

        // 3. Réutilisation concurrente de R1 pendant la fenêtre de grâce (30s) :
        //    réussit, renvoie un nouvel access token, NE révoque PAS la session,
        //    et NE renvoie PAS de cookie lotso_refresh_token (ne pas écraser R2 !)
        const graceRes = await fetch(`${baseUrl}/auth/refresh`, {
            method: "POST",
            headers: { Cookie: r1CookiePair },
        });
        assertEquals(graceRes.status, 200);
        const graceCookies = graceRes.headers.getSetCookie();
        assertEquals(graceCookies.length, 1);
        assertEquals(graceCookies[0]?.startsWith(`${AUTH_COOKIE_NAME}=`), true);
        const graceJson = (await graceRes.json()) as {
            data: { authenticated: true; sessionId: string };
        };
        assertEquals(graceJson.data.authenticated, true);
        assertEquals(graceJson.data.sessionId, sid);
        assertEquals(await authService.isSessionActive(sid), true);

        // 3b. Course parallèle réelle (Promise.all) sur R2 : une rotation + un hit grâce, aucune révocation
        const [raceA, raceB] = await Promise.all([
            fetch(`${baseUrl}/auth/refresh`, { method: "POST", headers: { Cookie: r2CookiePair } }),
            fetch(`${baseUrl}/auth/refresh`, { method: "POST", headers: { Cookie: r2CookiePair } }),
        ]);
        assertEquals(raceA.status, 200);
        assertEquals(raceB.status, 200);
        const raceCookiesA = raceA.headers.getSetCookie();
        const raceCookiesB = raceB.headers.getSetCookie();
        await raceA.text();
        await raceB.text();
        const rotatedCount = [raceCookiesA, raceCookiesB].filter((c) => c.length === 2).length;
        const graceOnlyCount = [raceCookiesA, raceCookiesB].filter((c) => c.length === 1).length;
        assertEquals(rotatedCount, 1);
        assertEquals(graceOnlyCount, 1);
        const winningCookies = raceCookiesA.length === 2 ? raceCookiesA : raceCookiesB;
        const r3CookiePair = extractCookiePair(winningCookies, REFRESH_COOKIE_NAME);
        assertEquals(await authService.isSessionActive(sid), true);

        // 4. Réutilisation de R2 APRÈS expiration de la fenêtre de grâce -> révocation + 401 + clear both cookies
        sessionDoc.previousRefreshTokenGraceUntil = new Date(Date.now() - 1000);
        const reuseRes = await fetch(`${baseUrl}/auth/refresh`, {
            method: "POST",
            headers: { Cookie: r2CookiePair },
        });
        assertEquals(reuseRes.status, 401);
        const reuseClearCookies = reuseRes.headers.getSetCookie();
        assertEquals(reuseClearCookies.length, 2);
        assertEquals(
            reuseClearCookies.every((c) => c.includes("Max-Age=0")),
            true
        );
        await reuseRes.text();
        assertEquals(Boolean(sessionDoc.revokedAt), true);
        assertEquals(sessionDoc.refreshTokenHash, undefined);
        assertEquals(sessionDoc.previousRefreshTokenHash, undefined);
        assertEquals(sessionDoc.previousRefreshTokenGraceUntil, undefined);
        assertEquals(await authService.isSessionActive(sid), false);
        assertEquals(
            logsCol.docs.some((l) => l.category === "AUTH_REFRESH_TOKEN_REUSE"),
            true
        );
        // Jamais de raw token dans les logs
        assertEquals(JSON.stringify(logsCol.docs).includes(r2), false);

        // R3 désormais refusé car session révoquée
        const afterRevokeRes = await fetch(`${baseUrl}/auth/refresh`, {
            method: "POST",
            headers: { Cookie: r3CookiePair },
        });
        assertEquals(afterRevokeRes.status, 401);
        assertEquals(afterRevokeRes.headers.getSetCookie().length, 2);
        await afterRevokeRes.text();

        // 5. Refresh échoue avec 401 (et clear des deux cookies) pour : manquant, expiré, utilisateur désactivé
        const missingRes = await fetch(`${baseUrl}/auth/refresh`, { method: "POST" });
        assertEquals(missingRes.status, 401);
        assertEquals(missingRes.headers.getSetCookie().length, 2);
        await missingRes.text();

        const login2 = await fetch(`${baseUrl}/auth/login`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                username: "refreshadmin",
                password: "Refresh$Password2026!",
            }),
        });
        const login2Cookies = login2.headers.getSetCookie();
        const login2Json = (await login2.json()) as { data: { sessionId: string } };
        const session2Doc = sessionsCol.docs.find((s) => s.sessionId === login2Json.data.sessionId);
        if (!session2Doc) throw new Error("Session 2 introuvable");
        session2Doc.expiresAt = new Date(Date.now() - 5000);
        session2Doc.refreshExpiresAt = new Date(Date.now() - 5000);

        const expiredRes = await fetch(`${baseUrl}/auth/refresh`, {
            method: "POST",
            headers: { Cookie: extractCookiePair(login2Cookies, REFRESH_COOKIE_NAME) },
        });
        assertEquals(expiredRes.status, 401);
        assertEquals(expiredRes.headers.getSetCookie().length, 2);
        await expiredRes.text();

        // Utilisateur désactivé -> 401 + session révoquée
        const login3 = await fetch(`${baseUrl}/auth/login`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                username: "refreshadmin",
                password: "Refresh$Password2026!",
            }),
        });
        const login3Cookies = login3.headers.getSetCookie();
        const login3Json = (await login3.json()) as {
            data: { sessionId: string; user: { id: string } };
        };
        const userDoc = usersCol.docs.find((u) => String(u._id) === login3Json.data.user.id);
        if (!userDoc) throw new Error("User doc introuvable");
        userDoc.isActive = false;

        const disabledRes = await fetch(`${baseUrl}/auth/refresh`, {
            method: "POST",
            headers: { Cookie: extractCookiePair(login3Cookies, REFRESH_COOKIE_NAME) },
        });
        assertEquals(disabledRes.status, 401);
        assertEquals(disabledRes.headers.getSetCookie().length, 2);
        await disabledRes.text();
        const session3Doc = sessionsCol.docs.find((s) => s.sessionId === login3Json.data.sessionId);
        assertEquals(Boolean(session3Doc?.revokedAt), true);

        // Réactiver et tester erreur 5xx -> NE doit PAS effacer les cookies
        userDoc.isActive = true;
        const originalFindOne = sessionsCol.model.findOne;
        sessionsCol.model.findOne = (() => {
            throw new Error("Simulated transient DB failure");
        }) as unknown as typeof sessionsCol.model.findOne;
        try {
            const err500Res = await fetch(`${baseUrl}/auth/refresh`, {
                method: "POST",
                headers: { Cookie: extractCookiePair(login3Cookies, REFRESH_COOKIE_NAME) },
            });
            assertEquals(err500Res.status, 500);
            assertEquals(err500Res.headers.getSetCookie().length, 0);
            await err500Res.text();
        } finally {
            sessionsCol.model.findOne = originalFindOne;
        }

        // 6. Logout avec UNIQUEMENT le refresh cookie révoque la session et nettoie les deux cookies
        const login4 = await fetch(`${baseUrl}/auth/login`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                username: "refreshadmin",
                password: "Refresh$Password2026!",
            }),
        });
        const login4Cookies = login4.headers.getSetCookie();
        const login4Json = (await login4.json()) as { data: { sessionId: string } };
        const login4RefreshPair = extractCookiePair(login4Cookies, REFRESH_COOKIE_NAME);
        assertEquals(await authService.isSessionActive(login4Json.data.sessionId), true);

        const logoutRes = await fetch(`${baseUrl}/auth/logout`, {
            method: "POST",
            headers: { Cookie: login4RefreshPair },
        });
        assertEquals(logoutRes.status, 200);
        const logoutCookies = logoutRes.headers.getSetCookie();
        assertEquals(logoutCookies.length, 2);
        assertEquals(
            logoutCookies.some(
                (c) =>
                    c.startsWith(`${AUTH_COOKIE_NAME}=`) &&
                    c.includes("Path=/;") &&
                    c.includes("Max-Age=0")
            ),
            true
        );
        assertEquals(
            logoutCookies.some(
                (c) =>
                    c.startsWith(`${REFRESH_COOKIE_NAME}=`) &&
                    c.includes("Path=/api/auth;") &&
                    c.includes("Max-Age=0")
            ),
            true
        );
        await logoutRes.text();
        assertEquals(await authService.isSessionActive(login4Json.data.sessionId), false);
    } finally {
        await app.close();
        for (const [key, val] of Object.entries(prevEnv)) {
            if (val !== undefined) Deno.env.set(key, val);
            else Deno.env.delete(key);
        }
    }
});
