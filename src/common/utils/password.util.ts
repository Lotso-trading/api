import { Buffer } from "node:buffer";
import { randomBytes, type ScryptOptions, scrypt, timingSafeEqual } from "node:crypto";

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SCRYPT_SALT_BYTES = 16;

const MAX_SCRYPT_N = 65536;
const MAX_SCRYPT_R = 64;
const MAX_SCRYPT_P = 16;
const MAX_SCRYPT_MEM = 64 * 1024 * 1024;
const MIN_SALT_BYTES = 16;
const MAX_SALT_BYTES = 64;

function deriveScryptKey(
    password: string,
    salt: Buffer,
    keylen: number,
    options: ScryptOptions
): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        scrypt(password, salt, keylen, options, (err, derivedKey) => {
            if (err) {
                reject(err);
                return;
            }
            resolve(derivedKey);
        });
    });
}

function decodeStrictBase64Buffer(input: string): Buffer | null {
    if (!input || !/^[A-Za-z0-9+/]+={0,2}$/.test(input) || input.length % 4 !== 0) {
        return null;
    }
    try {
        const binary = atob(input);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) {
            bytes[i] = binary.charCodeAt(i);
        }
        return Buffer.from(bytes);
    } catch {
        return null;
    }
}

function parsePositiveInt(raw: string): number | null {
    if (!/^\d+$/.test(raw)) {
        return null;
    }
    const parsed = Number.parseInt(raw, 10);
    return Number.isSafeInteger(parsed) ? parsed : null;
}

/**
 * Hashe un mot de passe avec `scrypt` (`N=16384, r=8, p=1`, sel 16 octets, clé 64 octets).
 * Format retourné : `scrypt:<N>$<r>$<p>:<salt_b64>:<hash_b64>`.
 */
export async function hashPassword(password: string): Promise<string> {
    if (typeof password !== "string" || password.length === 0) {
        throw new Error("[Password] Le mot de passe ne peut pas être vide.");
    }

    const salt = randomBytes(SCRYPT_SALT_BYTES);
    const derived = await deriveScryptKey(password, salt, SCRYPT_KEYLEN, {
        N: SCRYPT_N,
        r: SCRYPT_R,
        p: SCRYPT_P,
        maxmem: MAX_SCRYPT_MEM,
    });

    return `scrypt:${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}:${salt.toString("base64")}:${derived.toString("base64")}`;
}

/**
 * Vérifie un mot de passe contre une empreinte `scrypt` en temps constant.
 * Retourne `false` sans lever d'exception si l'empreinte stockée est malformée.
 */
export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
    if (
        typeof password !== "string" ||
        password.length === 0 ||
        typeof storedHash !== "string" ||
        storedHash.length === 0
    ) {
        return false;
    }

    const parts = storedHash.split(":");
    if (parts.length !== 4 || parts[0] !== "scrypt") {
        return false;
    }

    const [, paramsStr, saltB64, hashB64] = parts;
    const paramParts = (paramsStr ?? "").split("$");
    if (paramParts.length !== 3) {
        return false;
    }

    const n = parsePositiveInt(paramParts[0] ?? "");
    const r = parsePositiveInt(paramParts[1] ?? "");
    const p = parsePositiveInt(paramParts[2] ?? "");

    if (
        n === null ||
        r === null ||
        p === null ||
        n < 2 ||
        n > MAX_SCRYPT_N ||
        (n & (n - 1)) !== 0 ||
        r < 1 ||
        r > MAX_SCRYPT_R ||
        p < 1 ||
        p > MAX_SCRYPT_P ||
        128 * n * r > MAX_SCRYPT_MEM
    ) {
        return false;
    }

    const salt = decodeStrictBase64Buffer(saltB64 ?? "");
    const expectedHash = decodeStrictBase64Buffer(hashB64 ?? "");
    if (
        !salt ||
        !expectedHash ||
        salt.length < MIN_SALT_BYTES ||
        salt.length > MAX_SALT_BYTES ||
        expectedHash.length !== SCRYPT_KEYLEN
    ) {
        return false;
    }

    try {
        const derived = await deriveScryptKey(password, salt, SCRYPT_KEYLEN, {
            N: n,
            r,
            p,
            maxmem: MAX_SCRYPT_MEM,
        });
        if (derived.length !== expectedHash.length) {
            return false;
        }
        return timingSafeEqual(derived, expectedHash);
    } catch {
        return false;
    }
}

/**
 * Indique si le mot de passe contient l'identifiant utilisateur (insensible à la casse).
 */
export function hasUsernameInPassword(password: string, username?: string | null): boolean {
    const normalizedUsername = username?.trim().toLowerCase();
    if (!normalizedUsername || normalizedUsername.length < 3) {
        return false;
    }
    return password.toLowerCase().includes(normalizedUsername);
}
