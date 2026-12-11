import { type UserRole, UserRoleSchema } from "@lotso-trading/shared";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export const DEFAULT_TWO_FACTOR_CHALLENGE_TTL_SECONDS = 300;

export type JwtAsymmetricAlgorithm = "EdDSA" | "ES256";

export interface DashboardJwtPayload {
    sub: string;
    username: string;
    userRole: UserRole;
    sid: string;
    jti: string;
    role: "dashboard";
    iat: number;
    exp: number;
}

export interface DashboardJwtClaims {
    sub: string;
    username: string;
    userRole: UserRole;
    sid: string;
    jti?: string;
}

export interface TwoFactorChallengePayload {
    sub: string;
    username: string;
    scope: "2fa_challenge";
    iat: number;
    exp: number;
}

export interface LoadedJwtKeyPair {
    readonly algorithm: JwtAsymmetricAlgorithm;
    readonly kid: string;
    readonly publicKeyPem: string;
    readonly privateKey: CryptoKey;
    readonly publicKey: CryptoKey;
}

export interface LoadedJwtVerifier {
    readonly algorithm: JwtAsymmetricAlgorithm;
    readonly kid?: string;
    readonly publicKey: CryptoKey;
}

function toBase64Url(bytes: Uint8Array): string {
    let binary = "";
    for (let i = 0; i < bytes.length; i++) {
        binary += String.fromCharCode(bytes[i] ?? 0);
    }
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(input: string): Uint8Array | null {
    if (!/^[A-Za-z0-9_-]+$/.test(input)) return null;
    const padded = input
        .replace(/-/g, "+")
        .replace(/_/g, "/")
        .padEnd(Math.ceil(input.length / 4) * 4, "=");
    try {
        const binary = atob(padded);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) {
            bytes[i] = binary.charCodeAt(i);
        }
        return bytes;
    } catch {
        return null;
    }
}

export function normalizePemString(raw: string): string {
    const trimmed = raw.trim();
    const unquoted =
        (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
        (trimmed.startsWith("'") && trimmed.endsWith("'"))
            ? trimmed.slice(1, -1)
            : trimmed;
    return unquoted.replace(/\\n/g, "\n").replace(/\r\n/g, "\n").trim();
}

function derFromPem(pem: string, expectedLabel: "PRIVATE KEY" | "PUBLIC KEY"): Uint8Array {
    const normalized = normalizePemString(pem);
    const beginMarker = `-----BEGIN ${expectedLabel}-----`;
    const endMarker = `-----END ${expectedLabel}-----`;

    if (!normalized.includes(beginMarker) || !normalized.includes(endMarker)) {
        throw new Error(
            `[JWT] Format PEM invalide : en-tête '${beginMarker}' attendu (format ${expectedLabel === "PRIVATE KEY" ? "PKCS#8" : "SPKI"}).`
        );
    }

    const base64Body = normalized
        .replace(beginMarker, "")
        .replace(endMarker, "")
        .replace(/\s+/g, "");
    if (!base64Body) {
        throw new Error(`[JWT] Corps PEM vide pour ${expectedLabel}.`);
    }

    try {
        const binary = atob(base64Body);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) {
            bytes[i] = binary.charCodeAt(i);
        }
        return bytes;
    } catch {
        throw new Error(`[JWT] Encodage base64 invalide dans la clé PEM (${expectedLabel}).`);
    }
}

function formatDerAsPem(derBytes: Uint8Array, label: "PRIVATE KEY" | "PUBLIC KEY"): string {
    let binary = "";
    for (let i = 0; i < derBytes.length; i++) {
        binary += String.fromCharCode(derBytes[i] ?? 0);
    }
    const b64 = btoa(binary);
    const lines = b64.match(/.{1,64}/g) ?? [];
    return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----`;
}

async function computeKeyFingerprint(spkiDer: Uint8Array): Promise<string> {
    const copy = new Uint8Array(spkiDer.length);
    copy.set(spkiDer);
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", copy));
    return Array.from(hash.slice(0, 8))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
}

function getWebCryptoAlgorithm(alg: JwtAsymmetricAlgorithm): AlgorithmIdentifier | EcdsaParams {
    return alg === "EdDSA" ? { name: "Ed25519" } : { name: "ECDSA", hash: "SHA-256" };
}

function getWebCryptoImportParams(
    alg: JwtAsymmetricAlgorithm
): AlgorithmIdentifier | EcKeyImportParams {
    return alg === "EdDSA" ? { name: "Ed25519" } : { name: "ECDSA", namedCurve: "P-256" };
}

async function tryImportPrivateAndPublic(
    pkcs8Der: Uint8Array,
    spkiDer: Uint8Array,
    alg: JwtAsymmetricAlgorithm
): Promise<{ privateKey: CryptoKey; publicKey: CryptoKey } | null> {
    const importParams = getWebCryptoImportParams(alg);
    const privCopy = new Uint8Array(pkcs8Der.length);
    privCopy.set(pkcs8Der);
    const pubCopy = new Uint8Array(spkiDer.length);
    pubCopy.set(spkiDer);

    try {
        const [privateKey, publicKey] = await Promise.all([
            crypto.subtle.importKey("pkcs8", privCopy, importParams, false, ["sign"]),
            crypto.subtle.importKey("spki", pubCopy, importParams, false, ["verify"]),
        ]);
        return { privateKey, publicKey };
    } catch {
        return null;
    }
}

export async function importJwtKeyPair(
    privateKeyPem: string,
    publicKeyPem: string,
    keyIdOverride?: string
): Promise<LoadedJwtKeyPair> {
    const pkcs8Der = derFromPem(privateKeyPem, "PRIVATE KEY");
    const spkiDer = derFromPem(publicKeyPem, "PUBLIC KEY");

    let resolvedAlg: JwtAsymmetricAlgorithm | null = null;
    let imported: { privateKey: CryptoKey; publicKey: CryptoKey } | null = null;

    for (const candidate of ["EdDSA", "ES256"] as const) {
        const attempt = await tryImportPrivateAndPublic(pkcs8Der, spkiDer, candidate);
        if (attempt) {
            resolvedAlg = candidate;
            imported = attempt;
            break;
        }
    }

    if (!resolvedAlg || !imported) {
        throw new Error(
            "[JWT] Paire de clés asymétrique invalide ou incompatible. Algorithmes supportés : Ed25519 (EdDSA) ou ECDSA P-256 (ES256) aux formats PKCS#8 / SPKI."
        );
    }

    // Auto-test cryptographique au démarrage pour garantir la correspondance privée/publique
    const probe = textEncoder.encode("lotso-jwt-keypair-probe");
    const signParams = getWebCryptoAlgorithm(resolvedAlg);
    const probeSig = new Uint8Array(
        await crypto.subtle.sign(signParams, imported.privateKey, probe)
    );
    const matches = await crypto.subtle.verify(signParams, imported.publicKey, probeSig, probe);
    if (!matches) {
        throw new Error(
            "[JWT] JWT_PRIVATE_KEY et JWT_PUBLIC_KEY ne forment pas une paire de clés valide."
        );
    }

    const kid = keyIdOverride?.trim() || (await computeKeyFingerprint(spkiDer));
    return {
        algorithm: resolvedAlg,
        kid,
        publicKeyPem: formatDerAsPem(spkiDer, "PUBLIC KEY"),
        privateKey: imported.privateKey,
        publicKey: imported.publicKey,
    };
}

export async function importJwtPublicKey(
    publicKeyPem: string,
    expectedAlgorithm?: JwtAsymmetricAlgorithm,
    keyIdOverride?: string
): Promise<LoadedJwtVerifier & { publicKeyPem: string; kid: string }> {
    const spkiDer = derFromPem(publicKeyPem, "PUBLIC KEY");
    const candidates: readonly JwtAsymmetricAlgorithm[] = expectedAlgorithm
        ? [expectedAlgorithm]
        : ["EdDSA", "ES256"];

    for (const alg of candidates) {
        try {
            const copy = new Uint8Array(spkiDer.length);
            copy.set(spkiDer);
            const publicKey = await crypto.subtle.importKey(
                "spki",
                copy,
                getWebCryptoImportParams(alg),
                false,
                ["verify"]
            );
            const kid = keyIdOverride?.trim() || (await computeKeyFingerprint(spkiDer));
            return {
                algorithm: alg,
                kid,
                publicKeyPem: formatDerAsPem(spkiDer, "PUBLIC KEY"),
                publicKey,
            };
        } catch {
            // Essaie l'algorithme suivant
        }
    }

    throw new Error("[JWT] Clé publique SPKI invalide (Ed25519 ou ECDSA P-256 attendu).");
}

export async function generateAsymmetricKeyPairPem(
    algorithm: JwtAsymmetricAlgorithm = "EdDSA"
): Promise<{ privateKeyPem: string; publicKeyPem: string; algorithm: JwtAsymmetricAlgorithm }> {
    const keyGenParams =
        algorithm === "EdDSA" ? { name: "Ed25519" } : { name: "ECDSA", namedCurve: "P-256" };
    const generated = (await crypto.subtle.generateKey(keyGenParams, true, [
        "sign",
        "verify",
    ])) as CryptoKeyPair;

    const [pkcs8, spki] = await Promise.all([
        crypto.subtle.exportKey("pkcs8", generated.privateKey),
        crypto.subtle.exportKey("spki", generated.publicKey),
    ]);

    return {
        algorithm,
        privateKeyPem: formatDerAsPem(new Uint8Array(pkcs8), "PRIVATE KEY"),
        publicKeyPem: formatDerAsPem(new Uint8Array(spki), "PUBLIC KEY"),
    };
}

/**
 * Comparaison en temps constant via hash SHA-256 (évite les fuites de longueur/préfixe).
 */
export async function constantTimeEquals(a: string, b: string): Promise<boolean> {
    if (!a || !b) return false;
    const [digestA, digestB] = await Promise.all([
        crypto.subtle.digest("SHA-256", textEncoder.encode(a)),
        crypto.subtle.digest("SHA-256", textEncoder.encode(b)),
    ]);
    const bytesA = new Uint8Array(digestA);
    const bytesB = new Uint8Array(digestB);
    let diff = 0;
    for (let i = 0; i < bytesA.length; i++) {
        diff |= (bytesA[i] ?? 0) ^ (bytesB[i] ?? 0);
    }
    return diff === 0;
}

async function signJwtPayload(
    keyPair: LoadedJwtKeyPair,
    payloadObj: Record<string, unknown>
): Promise<string> {
    const header = toBase64Url(
        textEncoder.encode(JSON.stringify({ alg: keyPair.algorithm, typ: "JWT", kid: keyPair.kid }))
    );
    const payload = toBase64Url(textEncoder.encode(JSON.stringify(payloadObj)));
    const signingInput = `${header}.${payload}`;
    const sigBuffer = await crypto.subtle.sign(
        getWebCryptoAlgorithm(keyPair.algorithm),
        keyPair.privateKey,
        textEncoder.encode(signingInput)
    );
    const signature = toBase64Url(new Uint8Array(sigBuffer));
    return `${signingInput}.${signature}`;
}

async function verifyJwtEnvelope(
    token: string,
    verifier: LoadedJwtVerifier
): Promise<Record<string, unknown> | null> {
    if (!token) return null;
    const parts = token.split(".");
    if (parts.length !== 3) return null;

    const [encodedHeader, encodedPayload, encodedSig] = parts;
    if (!encodedHeader || !encodedPayload || !encodedSig) return null;

    const headerBytes = fromBase64Url(encodedHeader);
    const payloadBytes = fromBase64Url(encodedPayload);
    const sigBytes = fromBase64Url(encodedSig);
    if (!headerBytes || !payloadBytes || !sigBytes) return null;

    try {
        const header = JSON.parse(textDecoder.decode(headerBytes)) as {
            alg?: unknown;
            kid?: unknown;
        };
        // Algorithme strictement épinglé à la clé serveur (aucune confiance à header.alg)
        if (header.alg !== verifier.algorithm) return null;
        if (verifier.kid && typeof header.kid === "string" && header.kid !== verifier.kid) {
            return null;
        }

        const signingInput = textEncoder.encode(`${encodedHeader}.${encodedPayload}`);
        const sigCopy = new Uint8Array(sigBytes.length);
        sigCopy.set(sigBytes);
        const validSig = await crypto.subtle.verify(
            getWebCryptoAlgorithm(verifier.algorithm),
            verifier.publicKey,
            sigCopy,
            signingInput
        );
        if (!validSig) return null;

        const payload = JSON.parse(textDecoder.decode(payloadBytes));
        if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
            return null;
        }
        return payload as Record<string, unknown>;
    } catch {
        return null;
    }
}

export async function signDashboardJwt(
    keyPair: LoadedJwtKeyPair,
    ttlSeconds: number,
    claims: DashboardJwtClaims,
    nowSec = Math.floor(Date.now() / 1000)
): Promise<{ token: string; expiresAt: number; jti: string }> {
    const sub = claims.sub.trim();
    const username = claims.username.trim();
    const sid = claims.sid.trim();
    const jti = claims.jti?.trim() || crypto.randomUUID();
    if (!sub || !username || !sid || !UserRoleSchema.safeParse(claims.userRole).success) {
        throw new Error("[JWT] Claims utilisateur invalides pour signer le jeton dashboard.");
    }

    const exp = nowSec + ttlSeconds;
    const payloadObj: DashboardJwtPayload = {
        sub,
        username,
        userRole: claims.userRole,
        sid,
        jti,
        role: "dashboard",
        iat: nowSec,
        exp,
    };

    const token = await signJwtPayload(keyPair, payloadObj as unknown as Record<string, unknown>);
    return {
        token,
        expiresAt: exp * 1000,
        jti,
    };
}

export async function verifyDashboardJwt(
    token: string,
    verifier: LoadedJwtVerifier,
    nowSec = Math.floor(Date.now() / 1000)
): Promise<DashboardJwtPayload | null> {
    const payload = await verifyJwtEnvelope(token, verifier);
    if (!payload) return null;

    // Rejette explicitement tout jeton de portée différente (ex: challenge 2FA)
    if (payload.scope !== undefined) {
        return null;
    }

    const roleResult = UserRoleSchema.safeParse(payload.userRole);
    if (
        payload.role !== "dashboard" ||
        !roleResult.success ||
        typeof payload.sub !== "string" ||
        !payload.sub.trim() ||
        typeof payload.username !== "string" ||
        !payload.username.trim() ||
        typeof payload.sid !== "string" ||
        !payload.sid.trim() ||
        typeof payload.jti !== "string" ||
        !payload.jti.trim() ||
        typeof payload.exp !== "number" ||
        !Number.isFinite(payload.exp) ||
        typeof payload.iat !== "number" ||
        !Number.isFinite(payload.iat)
    ) {
        return null;
    }

    if (payload.exp <= nowSec) {
        return null;
    }

    return {
        sub: payload.sub.trim(),
        username: payload.username.trim(),
        userRole: roleResult.data,
        sid: payload.sid.trim(),
        jti: payload.jti.trim(),
        role: "dashboard",
        iat: payload.iat,
        exp: payload.exp,
    };
}

export async function signTwoFactorChallengeJwt(
    keyPair: LoadedJwtKeyPair,
    userId: string,
    username: string,
    ttlSeconds = DEFAULT_TWO_FACTOR_CHALLENGE_TTL_SECONDS,
    nowSec = Math.floor(Date.now() / 1000)
): Promise<{ token: string; expiresAt: number }> {
    const sub = userId.trim();
    const cleanUsername = username.trim();
    if (!sub || !cleanUsername) {
        throw new Error("[JWT] Identifiant et nom d'utilisateur requis pour le challenge 2FA.");
    }

    const exp = nowSec + ttlSeconds;
    const payloadObj: TwoFactorChallengePayload = {
        sub,
        username: cleanUsername,
        scope: "2fa_challenge",
        iat: nowSec,
        exp,
    };
    const token = await signJwtPayload(keyPair, payloadObj as unknown as Record<string, unknown>);
    return {
        token,
        expiresAt: exp * 1000,
    };
}

export async function verifyTwoFactorChallengeJwt(
    token: string,
    verifier: LoadedJwtVerifier,
    nowSec = Math.floor(Date.now() / 1000)
): Promise<TwoFactorChallengePayload | null> {
    const payload = await verifyJwtEnvelope(token, verifier);
    if (!payload) return null;

    if (
        payload.scope !== "2fa_challenge" ||
        payload.role !== undefined ||
        payload.sid !== undefined ||
        payload.userRole !== undefined ||
        typeof payload.sub !== "string" ||
        !payload.sub.trim() ||
        typeof payload.username !== "string" ||
        !payload.username.trim() ||
        typeof payload.exp !== "number" ||
        !Number.isFinite(payload.exp) ||
        typeof payload.iat !== "number" ||
        !Number.isFinite(payload.iat)
    ) {
        return null;
    }

    if (payload.exp <= nowSec) {
        return null;
    }

    return {
        sub: payload.sub.trim(),
        username: payload.username.trim(),
        scope: "2fa_challenge",
        iat: payload.iat,
        exp: payload.exp,
    };
}

export function extractBearerToken(authorizationHeader?: string): string | null {
    if (!authorizationHeader) return null;
    const match = authorizationHeader.trim().match(/^Bearer\s+(.+)$/i);
    return match?.[1]?.trim() || null;
}

export function extractCookieValue(
    cookieHeader: string | undefined,
    cookieName: string
): string | null {
    if (!cookieHeader) return null;
    for (const segment of cookieHeader.split(";")) {
        const eqIdx = segment.indexOf("=");
        if (eqIdx <= 0) continue;
        const name = segment.slice(0, eqIdx).trim();
        if (name !== cookieName) continue;
        const rawValue = segment.slice(eqIdx + 1).trim();
        if (!rawValue) return null;
        try {
            return decodeURIComponent(rawValue);
        } catch {
            return rawValue;
        }
    }
    return null;
}
