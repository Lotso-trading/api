import { createHash, createHmac } from "node:crypto";
import type {
    AuthSessionStatus,
    LoginInput,
    SetupAdminInput,
    UserProfile,
    UserRole,
    UserSessionInfo,
    VerifyTwoFactorInput,
} from "@lotso-trading/shared";
import {
    BadRequestException,
    ForbiddenException,
    HttpException,
    HttpStatus,
    Inject,
    Injectable,
    InternalServerErrorException,
    NotFoundException,
    type OnModuleInit,
    Optional,
    UnauthorizedException,
} from "@nestjs/common";
import { ModuleRef } from "@nestjs/core";
import { InjectModel } from "@nestjs/mongoose";
import type { Model } from "mongoose";
import {
    LOGS_SERVICE_TOKEN,
    SYSTEM_CONFIG_SERVICE_TOKEN,
} from "../../common/tokens/service.tokens.ts";
import {
    decryptSecret,
    deriveEncryptionKey,
    encryptSecret,
} from "../../common/utils/crypto-secrets.util.ts";
import {
    constantTimeEquals,
    type DashboardJwtPayload,
    extractBearerToken,
    extractCookieValue,
    importJwtKeyPair,
    type JwtAsymmetricAlgorithm,
    type LoadedJwtKeyPair,
    signDashboardJwt,
    signTwoFactorChallengeJwt,
    verifyDashboardJwt,
    verifyTwoFactorChallengeJwt,
} from "../../common/utils/jwt.util.ts";
import {
    hashPassword,
    hasUsernameInPassword,
    verifyPassword,
} from "../../common/utils/password.util.ts";
import {
    buildOtpAuthUri,
    generateBackupCodes,
    generateTotpSecret,
    verifyTotpCode,
} from "../../common/utils/totp.util.ts";
import {
    isMongoDuplicateKeyError,
    mapUserToProfile,
} from "../../common/utils/user-profile.util.ts";
import {
    type ApiAuthConfig,
    AUTH_COOKIE_NAME,
    DEFAULT_REFRESH_TOKEN_TTL_SECONDS,
    getAuthConfig,
    REFRESH_COOKIE_NAME,
} from "../../config/env.config.ts";
import { type UserDocument, UserModel } from "../../database/schemas/user.schema.ts";
import {
    type UserSessionDocument,
    UserSessionModel,
} from "../../database/schemas/user-session.schema.ts";
import type { CreateSystemLogInput, LogsService } from "../logs/logs.service.ts";
import type { SystemConfigService } from "../system-config/system-config.service.ts";

export const AUTH_CONFIG_TOKEN = "AUTH_CONFIG_TOKEN";

export interface RequestSessionMetadata {
    readonly ipAddress?: string | null;
    readonly userAgent?: string | null;
}

export interface AuthLoginSuccessResult {
    authenticated: true;
    requiresTwoFactor: false;
    role: "dashboard";
    userRole: UserRole;
    sessionId: string;
    tokenType: "Bearer";
    accessToken: string;
    expiresAt: number;
    refreshExpiresAt?: number;
    user: UserProfile;
    twoFactorSetupRequired?: boolean;
}

export interface AuthTwoFactorChallengeResult {
    authenticated: false;
    requiresTwoFactor: true;
    challengeToken: string;
    expiresAt: number;
}

export type AuthLoginResult = AuthLoginSuccessResult | AuthTwoFactorChallengeResult;
export type LoginResult = AuthLoginResult;
export type AuthSessionStatusWithRefresh = AuthSessionStatus & { refreshExpiresAt?: number };
export type SessionStatus = AuthSessionStatusWithRefresh;

export interface AuthLoginSuccessWithRefresh {
    response: AuthLoginSuccessResult;
    refreshToken: string;
}

export type AuthLoginWithRefreshResult = AuthLoginSuccessWithRefresh | AuthTwoFactorChallengeResult;

export interface RefreshSessionResponseBody {
    authenticated: true;
    setupRequired: false;
    role: "dashboard";
    userRole: UserRole;
    sessionId: string;
    user: UserProfile;
    expiresAt: number;
    refreshExpiresAt: number;
    twoFactorSetupRequired: boolean;
}

export interface RefreshSessionResult {
    accessToken: string;
    refreshToken: string | null;
    rotated: boolean;
    response: RefreshSessionResponseBody;
}

export interface PublicKeyMetadata {
    algorithm: JwtAsymmetricAlgorithm;
    kid: string;
    publicKeyPem: string;
}

export interface BotRequestVerificationInput {
    readonly apiKey?: string;
    readonly timestamp?: string;
    readonly signature?: string;
    readonly method?: string;
    readonly url?: string;
    readonly ipAddress?: string;
    readonly nowMs?: number;
    readonly skipAuditLog?: boolean;
}

interface LoginAttemptBucket {
    failures: number;
    windowStartedAt: number;
    blockedUntil?: number;
}

interface CachedSessionEntry {
    active: boolean;
    userId: string;
    expiresAtMs: number;
    refreshExpiresAtMs?: number;
    cachedAtMs: number;
    lastSeenUpdateMs: number;
}

const LOGIN_WINDOW_MS = 60_000;
const LOGIN_MAX_FAILURES = 10;
const LOGIN_LOCKOUT_MS = 5 * 60_000;
const ACCOUNT_MAX_FAILURES = 5;
const ACCOUNT_LOCKOUT_MS = 15 * 60_000;
const TWO_FACTOR_MAX_FAILURES = 10;
const MAX_ATTEMPT_BUCKETS = 1000;
const SESSION_CACHE_TTL_MS = 15_000;
const MAX_SESSION_CACHE_SIZE = 2000;
const LAST_SEEN_UPDATE_INTERVAL_MS = 60_000;
const BOT_HMAC_REPLAY_WINDOW_MS = 60_000;
const REFRESH_TOKEN_GRACE_MS = 30_000;

function toBase64Url(bytes: Uint8Array): string {
    let binary = "";
    for (let i = 0; i < bytes.length; i++) {
        binary += String.fromCharCode(bytes[i] ?? 0);
    }
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function generateOpaqueRefreshToken(): string {
    const bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    return toBase64Url(bytes);
}

function hashRefreshToken(rawToken: string): string {
    return createHash("sha256").update(rawToken).digest("hex");
}

function extractCanonicalBotPath(rawUrl?: string): string {
    const trimmed = rawUrl?.trim() || "/";
    if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
        try {
            return new URL(trimmed).pathname || "/";
        } catch {
            return "/";
        }
    }
    const withoutQuery = trimmed.split("?")[0]?.split("#")[0] ?? "/";
    return withoutQuery.startsWith("/") ? withoutQuery : `/${withoutQuery}`;
}

// Empreinte scrypt factice valide pour équilibrer le temps de réponse si l'identifiant est inconnu
const DUMMY_SCRYPT_HASH = `scrypt:16384$8$1:${"A".repeat(22)}==:${"A".repeat(86)}==`;

function normalizeBackupCode(code: string): string {
    return code.trim().replace(/-/g, "").toUpperCase();
}

function toMs(value: unknown, fallbackMs: number): number {
    if (value instanceof Date) {
        const ms = value.getTime();
        return Number.isFinite(ms) ? Math.floor(ms) : fallbackMs;
    }
    if (typeof value === "number" && Number.isFinite(value)) {
        return Math.floor(value);
    }
    return fallbackMs;
}

function toPlainRecord(doc: unknown): Record<string, unknown> {
    if (doc && typeof doc === "object" && "toObject" in doc) {
        const candidate = doc as { toObject?: () => unknown };
        if (typeof candidate.toObject === "function") {
            return candidate.toObject() as Record<string, unknown>;
        }
    }
    return (doc ?? {}) as Record<string, unknown>;
}

@Injectable()
export class AuthService implements OnModuleInit {
    private readonly config: ApiAuthConfig;
    private readonly loginAttempts = new Map<string, LoginAttemptBucket>();
    private readonly sessionCache = new Map<string, CachedSessionEntry>();
    private keyPairPromise: Promise<LoadedJwtKeyPair> | null = null;
    private encryptionKeyPromise: Promise<Uint8Array> | null = null;
    private setupQueue: Promise<void> = Promise.resolve();
    private moduleRefResolved = false;

    constructor(
        @Optional()
        @Inject(AUTH_CONFIG_TOKEN)
        configOverride?: ApiAuthConfig,
        @Optional()
        @InjectModel(UserModel.name)
        private readonly userModel?: Model<UserDocument>,
        @Optional()
        @InjectModel(UserSessionModel.name)
        private readonly sessionModel?: Model<UserSessionDocument>,
        @Optional()
        @Inject("AUTH_OPTIONAL_LOGS_OVERRIDE")
        private logsService?: Pick<LogsService, "record">,
        @Optional()
        @Inject("AUTH_OPTIONAL_SYSCONFIG_OVERRIDE")
        private systemConfigService?: Pick<SystemConfigService, "getPublicConfig">,
        @Optional()
        @Inject(ModuleRef)
        private readonly moduleRef?: ModuleRef
    ) {
        this.config = configOverride ?? getAuthConfig();
    }

    private resolveModuleDependencies(): void {
        if (this.moduleRefResolved || !this.moduleRef) return;
        this.moduleRefResolved = true;

        if (!this.logsService) {
            try {
                this.logsService = this.moduleRef.get<Pick<LogsService, "record">>(
                    LOGS_SERVICE_TOKEN,
                    { strict: false }
                );
            } catch {
                // LogsModule non monté dans ce contexte
            }
        }

        if (!this.systemConfigService) {
            try {
                this.systemConfigService = this.moduleRef.get<
                    Pick<SystemConfigService, "getPublicConfig">
                >(SYSTEM_CONFIG_SERVICE_TOKEN, { strict: false });
            } catch {
                // SystemConfigModule non monté dans ce contexte
            }
        }
    }

    async onModuleInit(): Promise<void> {
        this.resolveModuleDependencies();
        await this.ensureKeyPairLoaded();
    }

    private ensureKeyPairLoaded(): Promise<LoadedJwtKeyPair> {
        if (!this.keyPairPromise) {
            this.keyPairPromise = importJwtKeyPair(
                this.config.jwtPrivateKey,
                this.config.jwtPublicKey,
                this.config.jwtKeyId
            );
        }
        return this.keyPairPromise;
    }

    private ensureEncryptionKey(): Promise<Uint8Array> {
        if (!this.encryptionKeyPromise) {
            this.encryptionKeyPromise = deriveEncryptionKey(
                this.config.configEncryptionKey,
                this.config.jwtPrivateKey
            ).catch((err) => {
                this.encryptionKeyPromise = null;
                throw err;
            });
        }
        return this.encryptionKeyPromise;
    }

    private requireDatabaseModels(): {
        userModel: Model<UserDocument>;
        sessionModel: Model<UserSessionDocument>;
    } {
        if (!this.userModel || !this.sessionModel) {
            throw new InternalServerErrorException(
                "Modèles utilisateurs ou sessions indisponibles."
            );
        }
        return { userModel: this.userModel, sessionModel: this.sessionModel };
    }

    private async safeRecordLog(input: CreateSystemLogInput): Promise<void> {
        this.resolveModuleDependencies();
        if (!this.logsService) return;
        try {
            await this.logsService.record(input);
        } catch (err: unknown) {
            console.warn(
                "[AuthService] Échec d'enregistrement dans LogsService:",
                err instanceof Error ? err.message : String(err)
            );
        }
    }

    async getPublicKeyInfo(): Promise<PublicKeyMetadata> {
        const keyPair = await this.ensureKeyPairLoaded();
        return {
            algorithm: keyPair.algorithm,
            kid: keyPair.kid,
            publicKeyPem: keyPair.publicKeyPem,
        };
    }

    getCookieTtlSeconds(): number {
        return this.config.jwtTtlSeconds;
    }

    getRefreshCookieTtlSeconds(): number {
        const configured = this.config.refreshTokenTtlSeconds;
        return Number.isFinite(configured) && configured > 0
            ? configured
            : DEFAULT_REFRESH_TOKEN_TTL_SECONDS;
    }

    private getSessionTtlSeconds(): number {
        return Math.max(this.config.jwtTtlSeconds, this.getRefreshCookieTtlSeconds());
    }

    isCookieSecure(isHttpsRequest: boolean): boolean {
        if (this.config.cookieSecure === "auto") {
            return isHttpsRequest;
        }
        return this.config.cookieSecure;
    }

    private formatCookieHeader(
        name: string,
        value: string,
        path: string,
        maxAgeSeconds: number,
        isHttpsRequest: boolean
    ): string {
        const parts = [
            `${name}=${encodeURIComponent(value)}`,
            "HttpOnly",
            `Path=${path}`,
            "SameSite=Lax",
            `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
        ];
        if (maxAgeSeconds <= 0) {
            parts.push("Expires=Thu, 01 Jan 1970 00:00:00 GMT");
        }
        if (this.isCookieSecure(isHttpsRequest)) {
            parts.push("Secure");
        }
        return parts.join("; ");
    }

    buildAuthCookieHeader(token: string, maxAgeSeconds: number, isHttpsRequest: boolean): string {
        return this.formatCookieHeader(AUTH_COOKIE_NAME, token, "/", maxAgeSeconds, isHttpsRequest);
    }

    buildRefreshCookieHeader(
        token: string,
        maxAgeSeconds: number,
        isHttpsRequest: boolean
    ): string {
        return this.formatCookieHeader(
            REFRESH_COOKIE_NAME,
            token,
            "/api/auth",
            maxAgeSeconds,
            isHttpsRequest
        );
    }

    private pruneAttempts(now: number): void {
        if (this.loginAttempts.size <= MAX_ATTEMPT_BUCKETS) return;
        for (const [key, bucket] of this.loginAttempts.entries()) {
            const expiredBlock = !bucket.blockedUntil || bucket.blockedUntil <= now;
            if (expiredBlock && now - bucket.windowStartedAt > LOGIN_WINDOW_MS) {
                this.loginAttempts.delete(key);
            }
        }
    }

    private assertNotRateLimited(clientKey: string, now: number): void {
        const bucket = this.loginAttempts.get(clientKey);
        if (!bucket) return;
        if (bucket.blockedUntil && bucket.blockedUntil > now) {
            throw new HttpException(
                "Trop de tentatives de connexion échouées. Réessayez dans quelques minutes.",
                HttpStatus.TOO_MANY_REQUESTS
            );
        }
    }

    private recordFailedAttempt(
        clientKey: string,
        now: number,
        maxFailures = LOGIN_MAX_FAILURES
    ): void {
        this.pruneAttempts(now);
        const existing = this.loginAttempts.get(clientKey);
        if (!existing || now - existing.windowStartedAt > LOGIN_WINDOW_MS) {
            this.loginAttempts.set(clientKey, { failures: 1, windowStartedAt: now });
            return;
        }
        const nextFailures = existing.failures + 1;
        this.loginAttempts.set(clientKey, {
            failures: nextFailures,
            windowStartedAt: existing.windowStartedAt,
            blockedUntil: nextFailures >= maxFailures ? now + LOGIN_LOCKOUT_MS : undefined,
        });
    }

    private setCachedSession(sessionId: string, entry: CachedSessionEntry): void {
        if (this.sessionCache.has(sessionId)) {
            this.sessionCache.delete(sessionId);
        } else if (this.sessionCache.size >= MAX_SESSION_CACHE_SIZE) {
            const oldestKey = this.sessionCache.keys().next().value;
            if (oldestKey !== undefined) {
                this.sessionCache.delete(oldestKey);
            }
        }
        this.sessionCache.set(sessionId, entry);
    }

    private markSessionRevokedInCache(sessionId: string, userId = ""): void {
        this.setCachedSession(sessionId, {
            active: false,
            userId,
            expiresAtMs: Date.now() + SESSION_CACHE_TTL_MS,
            cachedAtMs: Date.now(),
            lastSeenUpdateMs: 0,
        });
    }

    private withSetupLock<T>(task: () => Promise<T>): Promise<T> {
        const next = this.setupQueue.then(task, task);
        this.setupQueue = next.then(
            () => undefined,
            () => undefined
        );
        return next;
    }

    private async createSessionAndSignJwt(
        userDoc: Record<string, unknown>,
        meta?: RequestSessionMetadata,
        options?: { twoFactorSetupRequired?: boolean }
    ): Promise<AuthLoginSuccessWithRefresh> {
        const { userModel, sessionModel } = this.requireDatabaseModels();
        const profile = mapUserToProfile(userDoc);
        const userId = profile.id;
        const sessionId = crypto.randomUUID();
        const jti = crypto.randomUUID();
        const nowSec = Math.floor(Date.now() / 1000);
        const keyPair = await this.ensureKeyPairLoaded();
        const { token, expiresAt } = await signDashboardJwt(
            keyPair,
            this.config.jwtTtlSeconds,
            {
                sub: userId,
                username: profile.username,
                userRole: profile.role,
                sid: sessionId,
                jti,
            },
            nowSec
        );

        const refreshToken = generateOpaqueRefreshToken();
        const refreshTokenHash = hashRefreshToken(refreshToken);
        const sessionTtlSeconds = this.getSessionTtlSeconds();
        const nowDate = new Date(nowSec * 1000);
        const refreshExpiresAtMs = (nowSec + sessionTtlSeconds) * 1000;
        const refreshExpiresAtDate = new Date(refreshExpiresAtMs);

        await sessionModel.create({
            sessionId,
            userId,
            jti,
            ipAddress: meta?.ipAddress?.trim() || null,
            userAgent: meta?.userAgent?.trim().slice(0, 512) || null,
            lastSeenAt: nowDate,
            expiresAt: refreshExpiresAtDate,
            refreshExpiresAt: refreshExpiresAtDate,
            refreshTokenHash,
            revokedAt: null,
        });

        await userModel
            .updateOne(
                { _id: userId },
                {
                    $set: {
                        lastLoginAt: nowDate,
                        failedLoginAttempts: 0,
                        lockedUntil: null,
                    },
                }
            )
            .exec();

        this.setCachedSession(sessionId, {
            active: true,
            userId,
            expiresAtMs: refreshExpiresAtMs,
            refreshExpiresAtMs,
            cachedAtMs: Date.now(),
            lastSeenUpdateMs: Date.now(),
        });

        const updatedProfile: UserProfile = {
            ...profile,
            lastLoginAt: nowDate.getTime(),
        };

        return {
            refreshToken,
            response: {
                authenticated: true,
                requiresTwoFactor: false,
                role: "dashboard",
                userRole: updatedProfile.role,
                sessionId,
                tokenType: "Bearer",
                accessToken: token,
                expiresAt,
                refreshExpiresAt: refreshExpiresAtMs,
                user: updatedProfile,
                ...(options?.twoFactorSetupRequired ? { twoFactorSetupRequired: true } : {}),
            },
        };
    }

    private async isAdminTwoFactorRequired(): Promise<boolean> {
        this.resolveModuleDependencies();
        if (!this.systemConfigService) return false;
        try {
            const sysCfg = await this.systemConfigService.getPublicConfig();
            return Boolean(sysCfg.requireTwoFactorForAdmins);
        } catch {
            return false;
        }
    }

    private async verifyAndConsumeTwoFactorCode(
        user: Record<string, unknown>,
        rawCode: string
    ): Promise<{ ok: true; usedBackupCode: boolean } | { ok: false }> {
        const { userModel } = this.requireDatabaseModels();
        const userId = String(user._id ?? user.id ?? "");
        const trimmedCode = rawCode.trim();

        if (/^\d{6}$/.test(trimmedCode)) {
            const encryptedSecret =
                typeof user.twoFactorSecretEncrypted === "string"
                    ? user.twoFactorSecretEncrypted
                    : "";
            if (!encryptedSecret) {
                return { ok: false };
            }

            const keyBytes = await this.ensureEncryptionKey();
            let secret: string;
            try {
                secret = decryptSecret(encryptedSecret, keyBytes);
            } catch {
                return { ok: false };
            }

            const verification = await verifyTotpCode(secret, trimmedCode);
            if (!verification.valid || verification.matchedStep === null) {
                return { ok: false };
            }

            const lastStep =
                typeof user.lastUsedTotpStep === "number" ? user.lastUsedTotpStep : null;
            if (lastStep !== null && verification.matchedStep <= lastStep) {
                return { ok: false };
            }

            // Mise à jour atomique pour empêcher tout rejeu concurrent sur le même pas TOTP
            const updated = await userModel
                .findOneAndUpdate(
                    {
                        _id: userId,
                        $or: [
                            { lastUsedTotpStep: null },
                            { lastUsedTotpStep: { $exists: false } },
                            { lastUsedTotpStep: { $lt: verification.matchedStep } },
                        ],
                    },
                    { $set: { lastUsedTotpStep: verification.matchedStep } },
                    { returnDocument: "after" }
                )
                .lean()
                .exec();

            return updated ? { ok: true, usedBackupCode: false } : { ok: false };
        }

        const backupHashes = Array.isArray(user.twoFactorBackupCodesHash)
            ? user.twoFactorBackupCodesHash.filter((h): h is string => typeof h === "string")
            : [];
        if (backupHashes.length === 0) {
            return { ok: false };
        }

        const normalizedCandidate = normalizeBackupCode(trimmedCode);
        if (!normalizedCandidate) {
            return { ok: false };
        }

        let matchedHash: string | null = null;
        for (const storedHash of backupHashes) {
            if (await verifyPassword(normalizedCandidate, storedHash)) {
                matchedHash = storedHash;
                break;
            }
        }
        if (!matchedHash) {
            return { ok: false };
        }

        const consumed = await userModel
            .findOneAndUpdate(
                { _id: userId, twoFactorBackupCodesHash: matchedHash },
                { $pull: { twoFactorBackupCodesHash: matchedHash } },
                { returnDocument: "after" }
            )
            .lean()
            .exec();

        return consumed ? { ok: true, usedBackupCode: true } : { ok: false };
    }

    private async recordAccountFailure(
        user: Record<string, unknown>,
        now: number
    ): Promise<boolean> {
        const { userModel } = this.requireDatabaseModels();
        const userId = String(user._id ?? user.id ?? "");
        const prevLockedUntil =
            user.lockedUntil instanceof Date
                ? user.lockedUntil.getTime()
                : typeof user.lockedUntil === "number"
                  ? user.lockedUntil
                  : null;
        const lockExpired = prevLockedUntil !== null && prevLockedUntil <= now;
        const currentFailures = lockExpired
            ? 0
            : Math.max(0, Number(user.failedLoginAttempts ?? 0));
        const nextFailures = currentFailures + 1;
        const lockedNow = nextFailures >= ACCOUNT_MAX_FAILURES;

        await userModel
            .updateOne(
                { _id: userId },
                {
                    $set: {
                        failedLoginAttempts: nextFailures,
                        lockedUntil: lockedNow ? new Date(now + ACCOUNT_LOCKOUT_MS) : null,
                    },
                }
            )
            .exec();

        return lockedNow;
    }

    async getSetupStatus(): Promise<{ setupRequired: boolean }> {
        const { userModel } = this.requireDatabaseModels();
        const count = await userModel.countDocuments({}).exec();
        return { setupRequired: count === 0 };
    }

    async setupInitialAdmin(
        dto: SetupAdminInput,
        meta?: RequestSessionMetadata
    ): Promise<AuthLoginSuccessResult> {
        return (await this.setupInitialAdminWithRefresh(dto, meta)).response;
    }

    async setupInitialAdminWithRefresh(
        dto: SetupAdminInput,
        meta?: RequestSessionMetadata
    ): Promise<AuthLoginSuccessWithRefresh> {
        return await this.withSetupLock(async () => {
            const { userModel } = this.requireDatabaseModels();

            const existingCount = await userModel.countDocuments({}).exec();
            if (existingCount > 0) {
                throw new ForbiddenException(
                    "La configuration initiale est déjà terminée et verrouillée"
                );
            }

            if (hasUsernameInPassword(dto.password, dto.username)) {
                throw new BadRequestException(
                    "Le mot de passe ne doit pas contenir votre nom d'utilisateur"
                );
            }

            const passwordHash = await hashPassword(dto.password);
            const createPayload: Record<string, unknown> = {
                username: dto.username,
                displayName: dto.displayName?.trim() || null,
                passwordHash,
                role: "ADMIN",
                isActive: true,
                twoFactorEnabled: false,
                twoFactorSecretEncrypted: null,
                twoFactorBackupCodesHash: [],
                lastUsedTotpStep: null,
                notificationPreferences: {},
                failedLoginAttempts: 0,
                lockedUntil: null,
            };
            if (dto.email) {
                createPayload.email = dto.email;
            }

            let createdDoc: Record<string, unknown>;
            try {
                const saved = await userModel.create(createPayload);
                createdDoc = toPlainRecord(saved);
            } catch (err: unknown) {
                if (isMongoDuplicateKeyError(err)) {
                    throw new ForbiddenException(
                        "La configuration initiale est déjà terminée et verrouillée"
                    );
                }
                throw err;
            }

            const created = await this.createSessionAndSignJwt(createdDoc, meta);
            await this.safeRecordLog({
                level: "INFO",
                source: "AUTH",
                category: "AUTH_SETUP_ADMIN",
                message: `Compte administrateur initial '${created.response.user.username}' configuré`,
                actorUserId: created.response.user.id,
                actorUsername: created.response.user.username,
                details: {
                    ipAddress: meta?.ipAddress ?? undefined,
                    sessionId: created.response.sessionId,
                },
            });
            return created;
        });
    }

    async login(dto: LoginInput, meta?: RequestSessionMetadata): Promise<AuthLoginResult> {
        const result = await this.loginWithRefresh(dto, meta);
        return "response" in result ? result.response : result;
    }

    async loginWithRefresh(
        dto: LoginInput,
        meta?: RequestSessionMetadata
    ): Promise<AuthLoginWithRefreshResult> {
        const { userModel } = this.requireDatabaseModels();
        const now = Date.now();
        const clientIp = meta?.ipAddress?.trim() || "unknown";
        const ipBucketKey = `login-ip:${clientIp}`;
        this.assertNotRateLimited(ipBucketKey, now);

        const identifier = dto.username.trim().toLowerCase();
        const user = (await userModel
            .findOne({ $or: [{ username: identifier }, { email: identifier }] })
            .lean()
            .exec()) as Record<string, unknown> | null;

        if (user) {
            const lockedUntilMs =
                user.lockedUntil instanceof Date
                    ? user.lockedUntil.getTime()
                    : typeof user.lockedUntil === "number"
                      ? user.lockedUntil
                      : null;
            if (lockedUntilMs !== null && lockedUntilMs > now) {
                await this.safeRecordLog({
                    level: "WARN",
                    source: "AUTH",
                    category: "AUTH_LOGIN_LOCKED",
                    message: `Tentative de connexion sur compte verrouillé (${String(user.username ?? identifier)})`,
                    actorUserId: String(user._id ?? ""),
                    actorUsername: String(user.username ?? identifier),
                    details: { ipAddress: clientIp },
                });
                throw new HttpException(
                    "Compte temporairement verrouillé suite à trop de tentatives échouées.",
                    HttpStatus.TOO_MANY_REQUESTS
                );
            }
        }

        const storedHash =
            user && typeof user.passwordHash === "string" ? user.passwordHash : DUMMY_SCRYPT_HASH;
        const passwordValid = await verifyPassword(dto.password, storedHash);

        if (!user || !passwordValid) {
            this.recordFailedAttempt(ipBucketKey, now, LOGIN_MAX_FAILURES);
            let accountLockedNow = false;
            if (user) {
                accountLockedNow = await this.recordAccountFailure(user, now);
            }
            await this.safeRecordLog({
                level: "WARN",
                source: "AUTH",
                category: accountLockedNow ? "AUTH_LOGIN_LOCKED" : "AUTH_LOGIN_FAILED",
                message: accountLockedNow
                    ? `Compte verrouillé après ${ACCOUNT_MAX_FAILURES} échecs de connexion (${String(user?.username ?? identifier)})`
                    : `Échec de connexion pour '${identifier}'`,
                ...(user
                    ? {
                          actorUserId: String(user._id ?? ""),
                          actorUsername: String(user.username ?? ""),
                      }
                    : {}),
                details: { ipAddress: clientIp },
            });
            throw new UnauthorizedException("Identifiant ou mot de passe invalide");
        }

        if (user.isActive === false) {
            await this.safeRecordLog({
                level: "WARN",
                source: "AUTH",
                category: "AUTH_LOGIN_DISABLED",
                message: `Tentative de connexion refusée : compte désactivé (${String(user.username ?? identifier)})`,
                actorUserId: String(user._id ?? ""),
                actorUsername: String(user.username ?? ""),
                details: { ipAddress: clientIp },
            });
            throw new UnauthorizedException("Ce compte utilisateur est désactivé");
        }

        this.loginAttempts.delete(ipBucketKey);

        const userId = String(user._id ?? user.id ?? "");
        const username = String(user.username ?? identifier);

        if (user.twoFactorEnabled === true && user.twoFactorSecretEncrypted) {
            const keyPair = await this.ensureKeyPairLoaded();
            const { token: challengeToken, expiresAt } = await signTwoFactorChallengeJwt(
                keyPair,
                userId,
                username
            );
            await this.safeRecordLog({
                level: "INFO",
                source: "AUTH",
                category: "AUTH_LOGIN_CHALLENGE_2FA",
                message: `Challenge 2FA émis pour '${username}'`,
                actorUserId: userId,
                actorUsername: username,
                details: { ipAddress: clientIp },
            });
            return {
                authenticated: false,
                requiresTwoFactor: true,
                challengeToken,
                expiresAt,
            };
        }

        const twoFactorSetupRequired =
            user.role === "ADMIN" ? await this.isAdminTwoFactorRequired() : false;

        const sessionResult = await this.createSessionAndSignJwt(user, meta, {
            twoFactorSetupRequired,
        });
        await this.safeRecordLog({
            level: "INFO",
            source: "AUTH",
            category: "AUTH_LOGIN_SUCCESS",
            message: `Connexion réussie de '${username}' (${sessionResult.response.userRole})`,
            actorUserId: userId,
            actorUsername: username,
            details: {
                ipAddress: clientIp,
                sessionId: sessionResult.response.sessionId,
                ...(twoFactorSetupRequired ? { twoFactorSetupRequired: true } : {}),
            },
        });
        return sessionResult;
    }

    async verifyTwoFactorLogin(
        dto: VerifyTwoFactorInput,
        meta?: RequestSessionMetadata
    ): Promise<AuthLoginSuccessResult> {
        return (await this.verifyTwoFactorLoginWithRefresh(dto, meta)).response;
    }

    async verifyTwoFactorLoginWithRefresh(
        dto: VerifyTwoFactorInput,
        meta?: RequestSessionMetadata
    ): Promise<AuthLoginSuccessWithRefresh> {
        const { userModel } = this.requireDatabaseModels();
        const now = Date.now();
        const clientIp = meta?.ipAddress?.trim() || "unknown";
        const ipBucketKey = `2fa-ip:${clientIp}`;
        this.assertNotRateLimited(ipBucketKey, now);

        const keyPair = await this.ensureKeyPairLoaded();
        const challenge = await verifyTwoFactorChallengeJwt(dto.challengeToken.trim(), keyPair);
        if (!challenge) {
            this.recordFailedAttempt(ipBucketKey, now, TWO_FACTOR_MAX_FAILURES);
            throw new UnauthorizedException("Jeton de vérification 2FA invalide ou expiré");
        }

        const userBucketKey = `2fa-user:${challenge.sub}`;
        this.assertNotRateLimited(userBucketKey, now);

        const user = (await userModel.findById(challenge.sub).lean().exec()) as Record<
            string,
            unknown
        > | null;
        if (!user || user.isActive === false || user.twoFactorEnabled !== true) {
            throw new UnauthorizedException("Vérification 2FA impossible pour ce compte");
        }

        const lockedUntilMs =
            user.lockedUntil instanceof Date
                ? user.lockedUntil.getTime()
                : typeof user.lockedUntil === "number"
                  ? user.lockedUntil
                  : null;
        if (lockedUntilMs !== null && lockedUntilMs > now) {
            throw new HttpException(
                "Compte temporairement verrouillé suite à trop de tentatives échouées.",
                HttpStatus.TOO_MANY_REQUESTS
            );
        }

        const verification = await this.verifyAndConsumeTwoFactorCode(user, dto.code);
        if (!verification.ok) {
            this.recordFailedAttempt(ipBucketKey, now, TWO_FACTOR_MAX_FAILURES);
            this.recordFailedAttempt(userBucketKey, now, TWO_FACTOR_MAX_FAILURES);
            await this.recordAccountFailure(user, now);
            await this.safeRecordLog({
                level: "WARN",
                source: "AUTH",
                category: "AUTH_2FA_FAILED",
                message: `Échec de vérification 2FA pour '${challenge.username}'`,
                actorUserId: challenge.sub,
                actorUsername: challenge.username,
                details: { ipAddress: clientIp },
            });
            throw new UnauthorizedException("Code 2FA invalide ou déjà utilisé");
        }

        this.loginAttempts.delete(ipBucketKey);
        this.loginAttempts.delete(userBucketKey);

        const result = await this.createSessionAndSignJwt(user, meta);
        await this.safeRecordLog({
            level: verification.usedBackupCode ? "WARN" : "INFO",
            source: "AUTH",
            category: verification.usedBackupCode ? "AUTH_2FA_BACKUP_USED" : "AUTH_2FA_SUCCESS",
            message: verification.usedBackupCode
                ? `Connexion 2FA via code de secours pour '${result.response.user.username}'`
                : `Connexion 2FA TOTP réussie pour '${result.response.user.username}'`,
            actorUserId: result.response.user.id,
            actorUsername: result.response.user.username,
            details: {
                ipAddress: clientIp,
                sessionId: result.response.sessionId,
            },
        });
        return result;
    }

    private async revokeSessionByIdUnsetRefresh(
        sessionId: string,
        userId: string,
        nowDate: Date
    ): Promise<void> {
        if (this.sessionModel) {
            await this.sessionModel
                .updateOne(
                    { sessionId },
                    {
                        $set: { revokedAt: nowDate },
                        $unset: {
                            refreshTokenHash: "",
                            previousRefreshTokenHash: "",
                            previousRefreshTokenGraceUntil: "",
                        },
                    }
                )
                .exec();
        }
        this.markSessionRevokedInCache(sessionId, userId);
    }

    private async issueRefreshedAccessJwt(
        userDoc: Record<string, unknown>,
        sessionId: string,
        refreshExpiresAtMs: number,
        nowSec: number
    ): Promise<{
        accessToken: string;
        response: RefreshSessionResponseBody;
    }> {
        const user = mapUserToProfile(userDoc);
        const keyPair = await this.ensureKeyPairLoaded();
        const { token: accessToken, expiresAt } = await signDashboardJwt(
            keyPair,
            this.config.jwtTtlSeconds,
            {
                sub: user.id,
                username: user.username,
                userRole: user.role,
                sid: sessionId,
                jti: crypto.randomUUID(),
            },
            nowSec
        );
        const twoFactorSetupRequired =
            user.role === "ADMIN" && user.twoFactorEnabled !== true
                ? await this.isAdminTwoFactorRequired()
                : false;

        return {
            accessToken,
            response: {
                authenticated: true,
                setupRequired: false,
                role: "dashboard",
                userRole: user.role,
                sessionId,
                user,
                expiresAt,
                refreshExpiresAt: refreshExpiresAtMs,
                twoFactorSetupRequired,
            },
        };
    }

    private async handlePreviousRefreshToken(
        sessionDoc: Record<string, unknown>,
        userDoc: Record<string, unknown>,
        nowMs: number,
        meta?: RequestSessionMetadata
    ): Promise<RefreshSessionResult> {
        const { sessionModel } = this.requireDatabaseModels();
        const sessionId = String(sessionDoc.sessionId ?? "");
        const userId = String(sessionDoc.userId ?? "");
        const nowDate = new Date(nowMs);
        const graceUntilMs = sessionDoc.previousRefreshTokenGraceUntil
            ? toMs(sessionDoc.previousRefreshTokenGraceUntil, 0)
            : 0;

        if (graceUntilMs >= nowMs) {
            await sessionModel
                .updateOne({ sessionId, revokedAt: null }, { $set: { lastSeenAt: nowDate } })
                .exec();
            const sessionExpiresAtMs = toMs(sessionDoc.expiresAt, nowMs);
            const refreshExpiresAtMs = sessionDoc.refreshExpiresAt
                ? toMs(sessionDoc.refreshExpiresAt, sessionExpiresAtMs)
                : sessionExpiresAtMs;
            const issued = await this.issueRefreshedAccessJwt(
                userDoc,
                sessionId,
                refreshExpiresAtMs,
                Math.floor(nowMs / 1000)
            );
            return {
                accessToken: issued.accessToken,
                refreshToken: null,
                rotated: false,
                response: issued.response,
            };
        }

        // Fenêtre de grâce dépassée : réutilisation suspectée -> révocation immédiate de la session
        await this.revokeSessionByIdUnsetRefresh(sessionId, userId, nowDate);
        await this.safeRecordLog({
            level: "WARN",
            source: "AUTH",
            category: "AUTH_REFRESH_TOKEN_REUSE",
            message: "Session révoquée suite à la réutilisation d'un refresh token expiré",
            actorUserId: userId,
            actorUsername: String(userDoc.username ?? ""),
            details: {
                sessionId,
                ipAddress: meta?.ipAddress ?? undefined,
            },
        });
        throw new UnauthorizedException(
            "Session révoquée (réutilisation de refresh token détectée)"
        );
    }

    async refreshSession(
        rawRefreshToken?: string | null,
        meta?: RequestSessionMetadata
    ): Promise<RefreshSessionResult> {
        const { userModel, sessionModel } = this.requireDatabaseModels();
        const trimmed = rawRefreshToken?.trim() ?? "";
        if (!trimmed) {
            throw new UnauthorizedException("Refresh token manquant");
        }

        const tokenHash = hashRefreshToken(trimmed);
        const nowMs = Date.now();
        const nowSec = Math.floor(nowMs / 1000);
        const nowDate = new Date(nowMs);

        const session = (await sessionModel
            .findOne({
                $or: [{ refreshTokenHash: tokenHash }, { previousRefreshTokenHash: tokenHash }],
            })
            .lean()
            .exec()) as Record<string, unknown> | null;

        if (!session || session.revokedAt) {
            throw new UnauthorizedException("Session invalide ou expirée");
        }

        const sessionExpiresAtMs = toMs(session.expiresAt, 0);
        const refreshExpiresAtMs = session.refreshExpiresAt
            ? toMs(session.refreshExpiresAt, sessionExpiresAtMs)
            : sessionExpiresAtMs;
        if (sessionExpiresAtMs <= nowMs || refreshExpiresAtMs <= nowMs) {
            throw new UnauthorizedException("Session invalide ou expirée");
        }

        const sessionId = String(session.sessionId ?? "");
        const userId = String(session.userId ?? "");
        const userDoc = (await userModel.findById(userId).lean().exec()) as Record<
            string,
            unknown
        > | null;
        if (!userDoc || userDoc.isActive === false) {
            await this.revokeSessionByIdUnsetRefresh(sessionId, userId, nowDate);
            throw new UnauthorizedException("Compte utilisateur invalide ou désactivé");
        }

        // Cas A : jeton courant -> rotation atomique avec fenêtre de grâce de 30s et expiration glissante
        if (session.refreshTokenHash === tokenHash) {
            const newRefreshToken = generateOpaqueRefreshToken();
            const newRefreshTokenHash = hashRefreshToken(newRefreshToken);
            const sessionTtlSeconds = this.getSessionTtlSeconds();
            const nextRefreshExpiresAtMs = (nowSec + sessionTtlSeconds) * 1000;
            const nextRefreshExpiresAtDate = new Date(nextRefreshExpiresAtMs);
            const graceUntilDate = new Date(nowMs + REFRESH_TOKEN_GRACE_MS);

            const updated = (await sessionModel
                .findOneAndUpdate(
                    {
                        sessionId,
                        refreshTokenHash: tokenHash,
                        revokedAt: null,
                        expiresAt: { $gt: nowDate },
                    },
                    {
                        $set: {
                            previousRefreshTokenHash: tokenHash,
                            previousRefreshTokenGraceUntil: graceUntilDate,
                            refreshTokenHash: newRefreshTokenHash,
                            lastSeenAt: nowDate,
                            expiresAt: nextRefreshExpiresAtDate,
                            refreshExpiresAt: nextRefreshExpiresAtDate,
                        },
                    },
                    { returnDocument: "after" }
                )
                .lean()
                .exec()) as Record<string, unknown> | null;

            if (!updated) {
                // Course concurrente au moment exact de la rotation : relire une fois la session
                const latestSession = (await sessionModel
                    .findOne({ sessionId })
                    .lean()
                    .exec()) as Record<string, unknown> | null;
                if (
                    !latestSession ||
                    latestSession.revokedAt ||
                    toMs(latestSession.expiresAt, 0) <= nowMs
                ) {
                    throw new UnauthorizedException("Session invalide ou expirée");
                }
                if (latestSession.previousRefreshTokenHash === tokenHash) {
                    return await this.handlePreviousRefreshToken(
                        latestSession,
                        userDoc,
                        nowMs,
                        meta
                    );
                }
                throw new UnauthorizedException("Session invalide ou expirée");
            }

            // Invalide le cache pour que le prochain isSessionActive lise l'état fraîchement étendu
            this.sessionCache.delete(sessionId);

            const issued = await this.issueRefreshedAccessJwt(
                userDoc,
                sessionId,
                nextRefreshExpiresAtMs,
                nowSec
            );
            return {
                accessToken: issued.accessToken,
                refreshToken: newRefreshToken,
                rotated: true,
                response: issued.response,
            };
        }

        // Cas B : jeton précédent (onglet concurrent dans les 30s, sinon réutilisation suspectée)
        if (session.previousRefreshTokenHash === tokenHash) {
            return await this.handlePreviousRefreshToken(session, userDoc, nowMs, meta);
        }

        throw new UnauthorizedException("Session invalide ou expirée");
    }

    async isSessionActive(sessionId: string): Promise<boolean> {
        const cleanSid = sessionId.trim();
        if (!cleanSid) return false;

        const now = Date.now();
        const cached = this.sessionCache.get(cleanSid);
        if (cached && now < cached.cachedAtMs + SESSION_CACHE_TTL_MS) {
            // Rafraîchit l'ordre LRU
            this.sessionCache.delete(cleanSid);
            if (!cached.active || cached.expiresAtMs <= now) {
                if (cached.expiresAtMs <= now && cached.active) {
                    return false;
                }
                this.sessionCache.set(cleanSid, cached);
                return false;
            }
            this.sessionCache.set(cleanSid, cached);
            return true;
        }

        if (!this.sessionModel || !this.userModel) {
            return false;
        }

        const sessionDoc = (await this.sessionModel
            .findOne({ sessionId: cleanSid })
            .lean()
            .exec()) as Record<string, unknown> | null;
        if (!sessionDoc) {
            this.markSessionRevokedInCache(cleanSid);
            return false;
        }

        const userId = String(sessionDoc.userId ?? "");
        const expiresAtMs = toMs(sessionDoc.expiresAt, 0);
        const refreshExpiresAtMs = sessionDoc.refreshExpiresAt
            ? toMs(sessionDoc.refreshExpiresAt, expiresAtMs)
            : expiresAtMs;
        if (sessionDoc.revokedAt || expiresAtMs <= now) {
            this.markSessionRevokedInCache(cleanSid, userId);
            return false;
        }

        const userDoc = (await this.userModel.findById(userId).lean().exec()) as Record<
            string,
            unknown
        > | null;
        if (!userDoc || userDoc.isActive === false) {
            this.markSessionRevokedInCache(cleanSid, userId);
            return false;
        }

        const lastSeenMs = toMs(sessionDoc.lastSeenAt, 0);
        let nextLastSeenUpdateMs = cached?.lastSeenUpdateMs ?? lastSeenMs;
        if (now - lastSeenMs >= LAST_SEEN_UPDATE_INTERVAL_MS) {
            nextLastSeenUpdateMs = now;
            if (typeof this.sessionModel.updateOne === "function") {
                void Promise.resolve(
                    this.sessionModel
                        .updateOne({ sessionId: cleanSid }, { $set: { lastSeenAt: new Date(now) } })
                        .exec()
                ).catch(() => undefined);
            }
        }

        this.setCachedSession(cleanSid, {
            active: true,
            userId,
            expiresAtMs,
            refreshExpiresAtMs,
            cachedAtMs: now,
            lastSeenUpdateMs: nextLastSeenUpdateMs,
        });
        return true;
    }

    async listUserSessions(userId: string, currentSessionId?: string): Promise<UserSessionInfo[]> {
        const { sessionModel } = this.requireDatabaseModels();
        const nowDate = new Date();
        const rawDocs = await sessionModel
            .find({
                userId,
                revokedAt: null,
                expiresAt: { $gt: nowDate },
            })
            .sort({ lastSeenAt: -1 })
            .lean()
            .exec();
        const docs = rawDocs.map((doc) => toPlainRecord(doc));

        const nowMs = nowDate.getTime();
        return docs.map((doc) => {
            const createdAt = toMs(doc.createdAt, nowMs);
            const lastSeenAt = toMs(doc.lastSeenAt, createdAt);
            const expiresAt = toMs(doc.expiresAt, nowMs);
            const sessionId = String(doc.sessionId ?? "");
            return {
                sessionId,
                ipAddress: typeof doc.ipAddress === "string" ? doc.ipAddress : null,
                userAgent: typeof doc.userAgent === "string" ? doc.userAgent : null,
                isCurrent: Boolean(currentSessionId && sessionId === currentSessionId),
                createdAt,
                lastSeenAt,
                expiresAt,
                revokedAt: doc.revokedAt ? toMs(doc.revokedAt, nowMs) : null,
            };
        });
    }

    async revokeSession(
        userId: string,
        sessionId: string
    ): Promise<{ revoked: true; sessionId: string }> {
        const { sessionModel } = this.requireDatabaseModels();
        const cleanSid = sessionId.trim();
        if (!cleanSid) {
            throw new BadRequestException("Identifiant de session invalide");
        }

        const existing = (await sessionModel
            .findOne({ sessionId: cleanSid, userId })
            .lean()
            .exec()) as Record<string, unknown> | null;
        if (!existing) {
            throw new NotFoundException("Session introuvable");
        }

        if (!existing.revokedAt) {
            await sessionModel
                .updateOne(
                    { sessionId: cleanSid, userId },
                    {
                        $set: { revokedAt: new Date() },
                        $unset: {
                            refreshTokenHash: "",
                            previousRefreshTokenHash: "",
                            previousRefreshTokenGraceUntil: "",
                        },
                    }
                )
                .exec();
        }
        this.markSessionRevokedInCache(cleanSid, userId);

        await this.safeRecordLog({
            level: "INFO",
            source: "AUTH",
            category: "AUTH_SESSION_REVOKED",
            message: "Session utilisateur révoquée",
            actorUserId: userId,
            details: { sessionId: cleanSid },
        });

        return { revoked: true, sessionId: cleanSid };
    }

    async revokeOtherSessions(
        userId: string,
        currentSessionId?: string
    ): Promise<{ revokedCount: number }> {
        const { sessionModel } = this.requireDatabaseModels();
        const filter: Record<string, unknown> = {
            userId,
            revokedAt: null,
        };
        if (currentSessionId?.trim()) {
            filter.sessionId = { $ne: currentSessionId.trim() };
        }

        const res = await sessionModel
            .updateMany(filter, {
                $set: { revokedAt: new Date() },
                $unset: {
                    refreshTokenHash: "",
                    previousRefreshTokenHash: "",
                    previousRefreshTokenGraceUntil: "",
                },
            })
            .exec();

        for (const [sid, entry] of Array.from(this.sessionCache.entries())) {
            if (entry.userId === userId && sid !== currentSessionId?.trim()) {
                this.markSessionRevokedInCache(sid, userId);
            }
        }

        const revokedCount = res.modifiedCount ?? 0;
        await this.safeRecordLog({
            level: "INFO",
            source: "AUTH",
            category: "AUTH_SESSIONS_REVOKED_OTHER",
            message: `${revokedCount} autre(s) session(s) révoquée(s)`,
            actorUserId: userId,
            details: { revokedCount, keptSessionId: currentSessionId ?? null },
        });

        return { revokedCount };
    }

    async revokeAllUserSessions(
        userId: string,
        reason = "USER_SESSIONS_INVALIDATED"
    ): Promise<{ revokedCount: number }> {
        if (!this.sessionModel) {
            for (const [sid, entry] of Array.from(this.sessionCache.entries())) {
                if (entry.userId === userId) {
                    this.markSessionRevokedInCache(sid, userId);
                }
            }
            return { revokedCount: 0 };
        }

        const res = await this.sessionModel
            .updateMany(
                { userId, revokedAt: null },
                {
                    $set: { revokedAt: new Date() },
                    $unset: {
                        refreshTokenHash: "",
                        previousRefreshTokenHash: "",
                        previousRefreshTokenGraceUntil: "",
                    },
                }
            )
            .exec();

        for (const [sid, entry] of Array.from(this.sessionCache.entries())) {
            if (entry.userId === userId) {
                this.markSessionRevokedInCache(sid, userId);
            }
        }

        const revokedCount = res.modifiedCount ?? 0;
        await this.safeRecordLog({
            level: "INFO",
            source: "AUTH",
            category: "AUTH_SESSIONS_REVOKED_ALL",
            message: `Toutes les sessions de l'utilisateur ont été révoquées (${reason})`,
            actorUserId: userId,
            details: { reason, revokedCount },
        });

        return { revokedCount };
    }

    async logout(
        authorizationHeader?: string,
        cookieHeader?: string,
        meta?: RequestSessionMetadata
    ): Promise<{ authenticated: false }> {
        const accessToken =
            extractBearerToken(authorizationHeader) ??
            extractCookieValue(cookieHeader, AUTH_COOKIE_NAME);
        const rawRefreshToken = extractCookieValue(cookieHeader, REFRESH_COOKIE_NAME);
        const nowDate = new Date();

        if (accessToken) {
            const payload = await this.verifyDashboardToken(accessToken);
            if (payload) {
                if (this.sessionModel) {
                    await this.sessionModel
                        .updateOne(
                            { sessionId: payload.sid, userId: payload.sub, revokedAt: null },
                            {
                                $set: { revokedAt: nowDate },
                                $unset: {
                                    refreshTokenHash: "",
                                    previousRefreshTokenHash: "",
                                    previousRefreshTokenGraceUntil: "",
                                },
                            }
                        )
                        .exec();
                }
                this.markSessionRevokedInCache(payload.sid, payload.sub);
                await this.safeRecordLog({
                    level: "INFO",
                    source: "AUTH",
                    category: "AUTH_LOGOUT",
                    message: `Déconnexion de '${payload.username}'`,
                    actorUserId: payload.sub,
                    actorUsername: payload.username,
                    details: {
                        sessionId: payload.sid,
                        ipAddress: meta?.ipAddress ?? undefined,
                    },
                });
                return { authenticated: false };
            }
        }

        if (rawRefreshToken?.trim() && this.sessionModel) {
            const tokenHash = hashRefreshToken(rawRefreshToken.trim());
            const revokedSession = (await this.sessionModel
                .findOneAndUpdate(
                    {
                        $or: [
                            { refreshTokenHash: tokenHash },
                            { previousRefreshTokenHash: tokenHash },
                        ],
                        revokedAt: null,
                    },
                    {
                        $set: { revokedAt: nowDate },
                        $unset: {
                            refreshTokenHash: "",
                            previousRefreshTokenHash: "",
                            previousRefreshTokenGraceUntil: "",
                        },
                    },
                    { returnDocument: "before" }
                )
                .lean()
                .exec()) as Record<string, unknown> | null;

            if (revokedSession) {
                const revokedSid = String(revokedSession.sessionId ?? "");
                const revokedUserId = String(revokedSession.userId ?? "");
                if (revokedSid) {
                    this.markSessionRevokedInCache(revokedSid, revokedUserId);
                }
                await this.safeRecordLog({
                    level: "INFO",
                    source: "AUTH",
                    category: "AUTH_LOGOUT",
                    message: "Déconnexion via refresh token",
                    actorUserId: revokedUserId,
                    details: {
                        sessionId: revokedSid,
                        ipAddress: meta?.ipAddress ?? undefined,
                    },
                });
            }
        }

        return { authenticated: false };
    }

    async beginTwoFactorSetup(userId: string): Promise<{ secret: string; otpauthUri: string }> {
        const { userModel } = this.requireDatabaseModels();
        const user = (await userModel.findById(userId).lean().exec()) as Record<
            string,
            unknown
        > | null;
        if (!user) {
            throw new NotFoundException("Utilisateur introuvable");
        }
        if (user.twoFactorEnabled === true) {
            throw new BadRequestException("La double authentification est déjà activée");
        }

        const secret = generateTotpSecret();
        const keyBytes = await this.ensureEncryptionKey();
        const encryptedSecret = encryptSecret(secret, keyBytes);
        const otpauthUri = buildOtpAuthUri({
            secret,
            accountName: String(user.username ?? userId),
            issuer: "Lotso Trading",
        });

        await userModel
            .updateOne({ _id: userId }, { $set: { twoFactorSecretEncrypted: encryptedSecret } })
            .exec();

        return { secret, otpauthUri };
    }

    async confirmTwoFactorSetup(
        userId: string,
        code: string
    ): Promise<{ twoFactorEnabled: true; backupCodes: string[] }> {
        const { userModel } = this.requireDatabaseModels();
        const user = (await userModel.findById(userId).lean().exec()) as Record<
            string,
            unknown
        > | null;
        if (!user) {
            throw new NotFoundException("Utilisateur introuvable");
        }
        if (user.twoFactorEnabled === true) {
            throw new BadRequestException("La double authentification est déjà activée");
        }

        const encryptedSecret =
            typeof user.twoFactorSecretEncrypted === "string" ? user.twoFactorSecretEncrypted : "";
        if (!encryptedSecret) {
            throw new BadRequestException(
                "Aucune configuration 2FA en attente. Initialisez d'abord le setup 2FA."
            );
        }

        const keyBytes = await this.ensureEncryptionKey();
        let secret: string;
        try {
            secret = decryptSecret(encryptedSecret, keyBytes);
        } catch {
            throw new BadRequestException(
                "Secret 2FA temporaire illisible, veuillez relancer la configuration 2FA"
            );
        }
        const verification = await verifyTotpCode(secret, code.trim());
        if (!verification.valid || verification.matchedStep === null) {
            throw new UnauthorizedException("Code TOTP de confirmation invalide");
        }

        const backupCodes = generateBackupCodes(8);
        const backupHashes = await Promise.all(
            backupCodes.map((bc) => hashPassword(normalizeBackupCode(bc)))
        );

        const activated = await userModel
            .findOneAndUpdate(
                { _id: userId, twoFactorEnabled: false },
                {
                    $set: {
                        twoFactorEnabled: true,
                        twoFactorBackupCodesHash: backupHashes,
                        lastUsedTotpStep: verification.matchedStep,
                    },
                },
                { returnDocument: "after" }
            )
            .lean()
            .exec();
        if (!activated) {
            throw new BadRequestException("La double authentification est déjà activée");
        }

        await this.safeRecordLog({
            level: "INFO",
            source: "AUTH",
            category: "AUTH_2FA_ENABLED",
            message: `Double authentification TOTP activée pour '${String(user.username ?? userId)}'`,
            actorUserId: userId,
            actorUsername: String(user.username ?? ""),
        });

        return {
            twoFactorEnabled: true,
            backupCodes,
        };
    }

    async disableTwoFactor(
        userId: string,
        password: string,
        code: string
    ): Promise<{ twoFactorEnabled: false }> {
        const { userModel } = this.requireDatabaseModels();
        const user = (await userModel.findById(userId).lean().exec()) as Record<
            string,
            unknown
        > | null;
        if (!user) {
            throw new NotFoundException("Utilisateur introuvable");
        }
        if (user.twoFactorEnabled !== true) {
            throw new BadRequestException("La double authentification n'est pas activée");
        }

        if (user.role === "ADMIN" && (await this.isAdminTwoFactorRequired())) {
            throw new ForbiddenException(
                "La double authentification est obligatoire pour les administrateurs"
            );
        }

        const storedHash = typeof user.passwordHash === "string" ? user.passwordHash : "";
        if (!(await verifyPassword(password, storedHash))) {
            throw new UnauthorizedException("Mot de passe invalide");
        }

        const codeCheck = await this.verifyAndConsumeTwoFactorCode(user, code);
        if (!codeCheck.ok) {
            throw new UnauthorizedException("Code 2FA invalide");
        }

        await userModel
            .updateOne(
                { _id: userId },
                {
                    $set: {
                        twoFactorEnabled: false,
                        twoFactorSecretEncrypted: null,
                        twoFactorBackupCodesHash: [],
                        lastUsedTotpStep: null,
                    },
                }
            )
            .exec();

        await this.safeRecordLog({
            level: "WARN",
            source: "AUTH",
            category: "AUTH_2FA_DISABLED",
            message: `Double authentification désactivée pour '${String(user.username ?? userId)}'`,
            actorUserId: userId,
            actorUsername: String(user.username ?? ""),
        });

        return { twoFactorEnabled: false };
    }

    async verifyBotKey(candidateKey?: string): Promise<boolean> {
        if (!candidateKey) return false;
        return await constantTimeEquals(candidateKey.trim(), this.config.botInternalApiKey);
    }

    private async recordBotAuthFailure(
        input: BotRequestVerificationInput,
        reason: string,
        message: string,
        method: string,
        path: string
    ): Promise<void> {
        if (input.skipAuditLog) return;
        await this.safeRecordLog({
            level: "WARN",
            source: "AUTH",
            category: "BOT_AUTH_FAILED",
            message,
            details: {
                reason,
                method,
                path,
                ...(input.ipAddress ? { ipAddress: input.ipAddress } : {}),
            },
        });
    }

    async verifyBotRequest(input: BotRequestVerificationInput): Promise<boolean> {
        const method = (input.method?.trim() || "GET").toUpperCase();
        const path = extractCanonicalBotPath(input.url);
        const candidateKey = input.apiKey?.trim() ?? "";

        const validKey = await constantTimeEquals(candidateKey, this.config.botInternalApiKey);
        if (!validKey) {
            await this.recordBotAuthFailure(
                input,
                "INVALID_API_KEY",
                "Échec d'authentification bot : clé API interne invalide ou absente",
                method,
                path
            );
            return false;
        }

        const hasTimestampHeader = input.timestamp !== undefined;
        const hasSignatureHeader = input.signature !== undefined;
        if (hasTimestampHeader || hasSignatureHeader) {
            const rawTimestamp = input.timestamp?.trim() ?? "";
            const rawSignature = input.signature?.trim().toLowerCase() ?? "";

            if (!rawTimestamp || !rawSignature) {
                await this.recordBotAuthFailure(
                    input,
                    "MISSING_HMAC_HEADER",
                    "Échec d'authentification bot : en-tête HMAC incomplet",
                    method,
                    path
                );
                return false;
            }

            if (!/^\d{1,16}$/.test(rawTimestamp)) {
                await this.recordBotAuthFailure(
                    input,
                    "INVALID_HMAC_TIMESTAMP",
                    "Échec d'authentification bot : horodatage HMAC invalide",
                    method,
                    path
                );
                return false;
            }

            const timestampMs = Number(rawTimestamp);
            const nowMs = input.nowMs ?? Date.now();
            if (
                !Number.isFinite(timestampMs) ||
                Math.abs(nowMs - timestampMs) > BOT_HMAC_REPLAY_WINDOW_MS
            ) {
                await this.recordBotAuthFailure(
                    input,
                    "EXPIRED_HMAC_TIMESTAMP",
                    "Échec d'authentification bot : fenêtre anti-rejeu HMAC dépassée",
                    method,
                    path
                );
                return false;
            }

            if (!/^[0-9a-f]{64}$/.test(rawSignature)) {
                await this.recordBotAuthFailure(
                    input,
                    "MALFORMED_HMAC_SIGNATURE",
                    "Échec d'authentification bot : format de signature HMAC invalide",
                    method,
                    path
                );
                return false;
            }

            const canonical = `${rawTimestamp}:${method}:${path}`;
            const expectedSignature = createHmac("sha256", this.config.botInternalApiKey)
                .update(canonical)
                .digest("hex");

            const sigValid = await constantTimeEquals(rawSignature, expectedSignature);
            if (!sigValid) {
                await this.recordBotAuthFailure(
                    input,
                    "HMAC_SIGNATURE_MISMATCH",
                    "Échec d'authentification bot : signature HMAC-SHA256 invalide",
                    method,
                    path
                );
                return false;
            }
        }

        return true;
    }

    async verifyDashboardToken(token?: string | null): Promise<DashboardJwtPayload | null> {
        if (!token) return null;
        const keyPair = await this.ensureKeyPairLoaded();
        return await verifyDashboardJwt(token.trim(), keyPair);
    }

    async verifyRequestSession(
        authorizationHeader?: string,
        cookieHeader?: string
    ): Promise<AuthSessionStatusWithRefresh> {
        const setupRequired =
            this.userModel && this.sessionModel
                ? (await this.getSetupStatus()).setupRequired
                : false;

        const token =
            extractBearerToken(authorizationHeader) ??
            extractCookieValue(cookieHeader, AUTH_COOKIE_NAME);
        if (!token) {
            return { authenticated: false, setupRequired };
        }

        const payload = await this.verifyDashboardToken(token);
        if (!payload) {
            return { authenticated: false, setupRequired };
        }

        if (!(await this.isSessionActive(payload.sid))) {
            return { authenticated: false, setupRequired };
        }

        if (!this.userModel) {
            return { authenticated: false, setupRequired };
        }

        const userDoc = (await this.userModel.findById(payload.sub).lean().exec()) as Record<
            string,
            unknown
        > | null;
        if (!userDoc || userDoc.isActive === false) {
            return { authenticated: false, setupRequired };
        }

        const user = mapUserToProfile(userDoc);
        const twoFactorSetupRequired =
            user.role === "ADMIN" && user.twoFactorEnabled !== true
                ? await this.isAdminTwoFactorRequired()
                : false;
        const cachedSession = this.sessionCache.get(payload.sid);
        const refreshExpiresAt = cachedSession?.refreshExpiresAtMs;
        return {
            authenticated: true,
            setupRequired: false,
            twoFactorSetupRequired,
            role: payload.role,
            userRole: user.role,
            sessionId: payload.sid,
            user,
            expiresAt: payload.exp * 1000,
            ...(refreshExpiresAt !== undefined ? { refreshExpiresAt } : {}),
        };
    }
}
