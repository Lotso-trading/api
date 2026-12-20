import { deriveEncryptionKey } from "../common/utils/crypto-secrets.util.ts";
import { importJwtKeyPair, normalizePemString } from "../common/utils/jwt.util.ts";

export const AUTH_COOKIE_NAME = "lotso_access_token";
export const REFRESH_COOKIE_NAME = "lotso_refresh_token";
export const DEFAULT_JWT_TTL_SECONDS = 86_400; // 24h
export const DEFAULT_REFRESH_TOKEN_TTL_SECONDS = 2_592_000; // 30j (renouvellement glissant)
export const DEFAULT_METRICS_REFRESH_INTERVAL_MS = 60_000; // 60s
export const DEFAULT_METRICS_CACHE_TTL_SECONDS = 300; // 5 min

export type CookieSecureMode = true | false | "auto";

export interface ApiAuthConfig {
    readonly jwtPrivateKey: string;
    readonly jwtPublicKey: string;
    readonly jwtKeyId?: string;
    readonly botInternalApiKey: string;
    readonly configEncryptionKey?: string;
    readonly jwtTtlSeconds: number;
    readonly refreshTokenTtlSeconds: number;
    readonly cookieSecure: CookieSecureMode;
}

export interface CacheAndMetricsConfig {
    readonly redisUrl?: string;
    readonly metricsRefreshIntervalMs: number;
    readonly metricsCacheTtlSeconds: number;
    readonly metricsRefreshEnabled: boolean;
}

export function getRequiredEnv(name: string): string {
    const value = Deno.env.get(name)?.trim();
    if (!value) {
        throw new Error(
            `[Config] Variable d'environnement obligatoire manquante ou vide : ${name}`
        );
    }
    return value;
}

export function getMongoUri(): string {
    return getRequiredEnv("MONGODB_URI");
}

export function getAuthConfig(): ApiAuthConfig {
    const jwtPrivateKey = normalizePemString(getRequiredEnv("JWT_PRIVATE_KEY"));
    const jwtPublicKey = normalizePemString(getRequiredEnv("JWT_PUBLIC_KEY"));
    const jwtKeyId = Deno.env.get("JWT_KEY_ID")?.trim() || undefined;
    const botInternalApiKey = getRequiredEnv("BOT_INTERNAL_API_KEY");
    const configEncryptionKey = Deno.env.get("CONFIG_ENCRYPTION_KEY")?.trim() || undefined;

    const rawTtl = Deno.env.get("JWT_TTL_SECONDS")?.trim();
    let jwtTtlSeconds = DEFAULT_JWT_TTL_SECONDS;
    if (rawTtl) {
        const parsed = Number(rawTtl);
        if (!Number.isInteger(parsed) || parsed < 60 || parsed > 2_592_000) {
            throw new Error(
                `[Config] JWT_TTL_SECONDS invalide (${rawTtl}). Attendu : entier entre 60 et 2592000.`
            );
        }
        jwtTtlSeconds = parsed;
    }

    const rawRefreshTtl = Deno.env.get("REFRESH_TOKEN_TTL_SECONDS")?.trim();
    let refreshTokenTtlSeconds = DEFAULT_REFRESH_TOKEN_TTL_SECONDS;
    if (rawRefreshTtl) {
        const parsed = Number(rawRefreshTtl);
        if (!Number.isInteger(parsed) || parsed < 300 || parsed > 31_536_000) {
            throw new Error(
                `[Config] REFRESH_TOKEN_TTL_SECONDS invalide (${rawRefreshTtl}). Attendu : entier entre 300 et 31536000.`
            );
        }
        refreshTokenTtlSeconds = parsed;
    }

    const rawCookieSecure = Deno.env.get("COOKIE_SECURE")?.trim().toLowerCase();
    const cookieSecure: CookieSecureMode =
        rawCookieSecure === "true" ? true : rawCookieSecure === "false" ? false : "auto";

    return {
        jwtPrivateKey,
        jwtPublicKey,
        jwtKeyId,
        botInternalApiKey,
        configEncryptionKey,
        jwtTtlSeconds,
        refreshTokenTtlSeconds,
        cookieSecure,
    };
}

export function getCacheAndMetricsConfig(): CacheAndMetricsConfig {
    const redisUrl = Deno.env.get("REDIS_URL")?.trim() || undefined;

    const rawInterval = Deno.env.get("METRICS_REFRESH_INTERVAL_MS")?.trim();
    let metricsRefreshIntervalMs = DEFAULT_METRICS_REFRESH_INTERVAL_MS;
    if (rawInterval) {
        const parsed = Number(rawInterval);
        if (!Number.isInteger(parsed) || parsed < 5_000 || parsed > 3_600_000) {
            throw new Error(
                `[Config] METRICS_REFRESH_INTERVAL_MS invalide (${rawInterval}). Attendu : entier entre 5000 et 3600000.`
            );
        }
        metricsRefreshIntervalMs = parsed;
    }

    const rawCacheTtl = Deno.env.get("METRICS_CACHE_TTL_SECONDS")?.trim();
    let metricsCacheTtlSeconds = DEFAULT_METRICS_CACHE_TTL_SECONDS;
    if (rawCacheTtl) {
        const parsed = Number(rawCacheTtl);
        if (!Number.isInteger(parsed) || parsed < 30 || parsed > 86_400) {
            throw new Error(
                `[Config] METRICS_CACHE_TTL_SECONDS invalide (${rawCacheTtl}). Attendu : entier entre 30 et 86400.`
            );
        }
        metricsCacheTtlSeconds = parsed;
    }

    const rawEnabled = Deno.env.get("METRICS_REFRESH_ENABLED")?.trim().toLowerCase();
    const metricsRefreshEnabled = rawEnabled !== "false" && rawEnabled !== "0";

    return {
        redisUrl,
        metricsRefreshIntervalMs,
        metricsCacheTtlSeconds,
        metricsRefreshEnabled,
    };
}

export function parseCorsAllowedOrigins(rawCorsOrigin?: string): Set<string> {
    const raw = (rawCorsOrigin ?? Deno.env.get("CORS_ORIGIN") ?? "").trim();
    const origins = new Set<string>();
    if (!raw) {
        return origins;
    }

    for (const part of raw.split(",")) {
        const candidate = part.trim();
        if (!candidate) continue;
        if (candidate === "*") {
            throw new Error(
                "[Config] CORS_ORIGIN='*' est interdit avec credentials: true. Spécifiez des origines explicites (ex: http://localhost:5173)."
            );
        }
        try {
            const parsed = new URL(candidate);
            if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
                throw new Error(`Protocole CORS invalide : ${parsed.protocol}`);
            }
            origins.add(parsed.origin);
        } catch (err: unknown) {
            throw new Error(
                `[Config] Origine CORS invalide dans CORS_ORIGIN ('${candidate}'): ${err instanceof Error ? err.message : String(err)}`
            );
        }
    }

    return origins;
}

export function validateRequiredStartupEnv(): {
    mongoUri: string;
    auth: ApiAuthConfig;
    corsOrigins: Set<string>;
} {
    const missing: string[] = [];
    for (const key of [
        "MONGODB_URI",
        "JWT_PRIVATE_KEY",
        "JWT_PUBLIC_KEY",
        "BOT_INTERNAL_API_KEY",
    ] as const) {
        if (!Deno.env.get(key)?.trim()) {
            missing.push(key);
        }
    }

    if (missing.length > 0) {
        throw new Error(
            `[Bootstrap] Démarrage refusé — variable(s) d'environnement obligatoire(s) manquante(s) : ${missing.join(", ")}`
        );
    }

    return {
        mongoUri: getMongoUri(),
        auth: getAuthConfig(),
        corsOrigins: parseCorsAllowedOrigins(),
    };
}

export async function validateStartupSecurityConfig(): Promise<{
    mongoUri: string;
    auth: ApiAuthConfig;
    corsOrigins: Set<string>;
}> {
    const startup = validateRequiredStartupEnv();
    await importJwtKeyPair(
        startup.auth.jwtPrivateKey,
        startup.auth.jwtPublicKey,
        startup.auth.jwtKeyId
    );
    if (!startup.auth.configEncryptionKey) {
        console.warn(
            "[Config] CONFIG_ENCRYPTION_KEY non défini — dérivation HKDF-SHA256 à partir de JWT_PRIVATE_KEY utilisée pour chiffrer les secrets en base de données."
        );
    } else {
        await deriveEncryptionKey(startup.auth.configEncryptionKey, startup.auth.jwtPrivateKey);
    }
    return startup;
}
