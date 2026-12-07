import {
    HttpException,
    HttpStatus,
    Inject,
    Injectable,
    type OnModuleInit,
    Optional,
    UnauthorizedException,
} from "@nestjs/common";
import {
    constantTimeEquals,
    type DashboardJwtPayload,
    extractBearerToken,
    extractCookieValue,
    importJwtKeyPair,
    type JwtAsymmetricAlgorithm,
    type LoadedJwtKeyPair,
    signDashboardJwt,
    verifyDashboardJwt,
} from "../../common/utils/jwt.util.ts";
import { type ApiAuthConfig, AUTH_COOKIE_NAME, getAuthConfig } from "../../config/env.config.ts";

export const AUTH_CONFIG_TOKEN = "AUTH_CONFIG_TOKEN";

export interface LoginResult {
    authenticated: true;
    role: "dashboard";
    tokenType: "Bearer";
    accessToken: string;
    expiresAt: number;
}

export interface SessionStatus {
    authenticated: boolean;
    role?: "dashboard";
    expiresAt?: number;
}

export interface PublicKeyMetadata {
    algorithm: JwtAsymmetricAlgorithm;
    kid: string;
    publicKeyPem: string;
}

interface LoginAttemptBucket {
    failures: number;
    windowStartedAt: number;
    blockedUntil?: number;
}

const LOGIN_WINDOW_MS = 60_000;
const LOGIN_MAX_FAILURES = 10;
const LOGIN_LOCKOUT_MS = 5 * 60_000;
const MAX_ATTEMPT_BUCKETS = 1000;

@Injectable()
export class AuthService implements OnModuleInit {
    private readonly config: ApiAuthConfig;
    private readonly loginAttempts = new Map<string, LoginAttemptBucket>();
    private keyPairPromise: Promise<LoadedJwtKeyPair> | null = null;

    constructor(
        @Optional()
        @Inject(AUTH_CONFIG_TOKEN)
        configOverride?: ApiAuthConfig
    ) {
        this.config = configOverride ?? getAuthConfig();
    }

    async onModuleInit(): Promise<void> {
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

    isCookieSecure(isHttpsRequest: boolean): boolean {
        if (this.config.cookieSecure === "auto") {
            return isHttpsRequest;
        }
        return this.config.cookieSecure;
    }

    buildAuthCookieHeader(token: string, maxAgeSeconds: number, isHttpsRequest: boolean): string {
        const parts = [
            `${AUTH_COOKIE_NAME}=${encodeURIComponent(token)}`,
            "HttpOnly",
            "Path=/",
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

    private recordFailedAttempt(clientKey: string, now: number): void {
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
            blockedUntil: nextFailures >= LOGIN_MAX_FAILURES ? now + LOGIN_LOCKOUT_MS : undefined,
        });
    }

    async login(password: string, clientKey = "unknown"): Promise<LoginResult> {
        const now = Date.now();
        this.assertNotRateLimited(clientKey, now);

        const configuredPassword = this.config.dashboardPassword;
        const isValid = configuredPassword
            ? await constantTimeEquals(password, configuredPassword)
            : false;
        if (!isValid) {
            this.recordFailedAttempt(clientKey, now);
            throw new UnauthorizedException("Mot de passe invalide");
        }

        this.loginAttempts.delete(clientKey);
        const keyPair = await this.ensureKeyPairLoaded();
        const { token, expiresAt } = await signDashboardJwt(keyPair, this.config.jwtTtlSeconds);

        return {
            authenticated: true,
            role: "dashboard",
            tokenType: "Bearer",
            accessToken: token,
            expiresAt,
        };
    }

    async verifyBotKey(candidateKey?: string): Promise<boolean> {
        if (!candidateKey) return false;
        return await constantTimeEquals(candidateKey.trim(), this.config.botInternalApiKey);
    }

    async verifyDashboardToken(token?: string | null): Promise<DashboardJwtPayload | null> {
        if (!token) return null;
        const keyPair = await this.ensureKeyPairLoaded();
        return await verifyDashboardJwt(token.trim(), keyPair);
    }

    async verifyRequestSession(
        authorizationHeader?: string,
        cookieHeader?: string
    ): Promise<SessionStatus> {
        const token =
            extractBearerToken(authorizationHeader) ??
            extractCookieValue(cookieHeader, AUTH_COOKIE_NAME);
        if (!token) {
            return { authenticated: false };
        }
        const payload = await this.verifyDashboardToken(token);
        if (!payload) {
            return { authenticated: false };
        }
        return {
            authenticated: true,
            role: payload.role,
            expiresAt: payload.exp * 1000,
        };
    }
}
