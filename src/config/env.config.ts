import { deriveEncryptionKey } from "../common/utils/crypto-secrets.util.ts";
import { importJwtKeyPair, normalizePemString } from "../common/utils/jwt.util.ts";

export const AUTH_COOKIE_NAME = "lotso_access_token";
export const DEFAULT_JWT_TTL_SECONDS = 86_400; // 24h

export type CookieSecureMode = true | false | "auto";

export interface ApiAuthConfig {
    readonly jwtPrivateKey: string;
    readonly jwtPublicKey: string;
    readonly jwtKeyId?: string;
    readonly botInternalApiKey: string;
    readonly dashboardPassword?: string;
    readonly configEncryptionKey?: string;
    readonly jwtTtlSeconds: number;
    readonly cookieSecure: CookieSecureMode;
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
    const dashboardPassword = Deno.env.get("DASHBOARD_PASSWORD")?.trim() || undefined;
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

    const rawCookieSecure = Deno.env.get("COOKIE_SECURE")?.trim().toLowerCase();
    const cookieSecure: CookieSecureMode =
        rawCookieSecure === "true" ? true : rawCookieSecure === "false" ? false : "auto";

    return {
        jwtPrivateKey,
        jwtPublicKey,
        jwtKeyId,
        botInternalApiKey,
        dashboardPassword,
        configEncryptionKey,
        jwtTtlSeconds,
        cookieSecure,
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
