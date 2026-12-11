import { Buffer } from "node:buffer";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { normalizePemString } from "./jwt.util.ts";

const AES_KEY_BYTES = 32;
const AES_IV_BYTES = 12;
const AES_TAG_BYTES = 16;
const CIPHER_PREFIX = "enc";
const CIPHER_VERSION = "v1";

const textEncoder = new TextEncoder();
const HKDF_SALT = textEncoder.encode("lotso-v2-db-secrets-salt-v1");
const HKDF_INFO = textEncoder.encode("lotso-v2-db-secrets-v1");

function decodeStrictBase64(input: string, allowEmpty = false): Uint8Array | null {
    if (input.length === 0) {
        return allowEmpty ? new Uint8Array(0) : null;
    }
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(input)) {
        return null;
    }
    const padded = input.padEnd(Math.ceil(input.length / 4) * 4, "=");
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

function assertValidAesKey(keyBytes: Uint8Array): void {
    if (!(keyBytes instanceof Uint8Array) || keyBytes.length !== AES_KEY_BYTES) {
        throw new Error("[CryptoSecrets] Clé AES-256 invalide (32 octets requis).");
    }
}

/**
 * Dérive la clé maître AES-256 (32 octets) depuis `CONFIG_ENCRYPTION_KEY` (hex 64 chars ou base64 32 octets),
 * ou par dérivation déterministe HKDF-SHA256 sur `jwtPrivateKeyPem` lorsque `explicitKeyEnv` est absent.
 */
export async function deriveEncryptionKey(
    explicitKeyEnv: string | undefined,
    jwtPrivateKeyPem: string
): Promise<Uint8Array> {
    const trimmedExplicit = explicitKeyEnv?.trim();
    if (trimmedExplicit) {
        if (/^[0-9a-fA-F]{64}$/.test(trimmedExplicit)) {
            return new Uint8Array(Buffer.from(trimmedExplicit, "hex"));
        }

        const base64Bytes = decodeStrictBase64(trimmedExplicit, false);
        if (base64Bytes && base64Bytes.length === AES_KEY_BYTES) {
            return base64Bytes;
        }

        throw new Error(
            "[CryptoSecrets] CONFIG_ENCRYPTION_KEY invalide : clé hexadécimale (64 caractères) ou base64 (32 octets) attendue."
        );
    }

    const normalizedPem = normalizePemString(jwtPrivateKeyPem);
    if (!normalizedPem) {
        throw new Error(
            "[CryptoSecrets] Impossible de dériver la clé de chiffrement : JWT_PRIVATE_KEY manquant."
        );
    }

    const ikm = textEncoder.encode(normalizedPem);
    const baseKey = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
    const derivedBits = await crypto.subtle.deriveBits(
        {
            name: "HKDF",
            hash: "SHA-256",
            salt: HKDF_SALT,
            info: HKDF_INFO,
        },
        baseKey,
        AES_KEY_BYTES * 8
    );

    return new Uint8Array(derivedBits);
}

/**
 * Chiffre une valeur sensible en AES-256-GCM avec IV aléatoire de 12 octets.
 * Format retourné : `enc:v1:<iv_b64>:<tag_b64>:<cipher_b64>`.
 */
export function encryptSecret(plaintext: string, keyBytes: Uint8Array): string {
    assertValidAesKey(keyBytes);
    if (typeof plaintext !== "string") {
        throw new Error("[CryptoSecrets] La valeur à chiffrer doit être une chaîne.");
    }

    const iv = randomBytes(AES_IV_BYTES);
    const cipher = createCipheriv("aes-256-gcm", keyBytes, iv);
    const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const authTag = cipher.getAuthTag();

    return `${CIPHER_PREFIX}:${CIPHER_VERSION}:${iv.toString("base64")}:${authTag.toString("base64")}:${encrypted.toString("base64")}`;
}

/**
 * Déchiffre une charge produite par `encryptSecret()` et rejette toute altération ou format invalide.
 */
export function decryptSecret(ciphertext: string, keyBytes: Uint8Array): string {
    assertValidAesKey(keyBytes);
    if (typeof ciphertext !== "string") {
        throw new Error("[CryptoSecrets] Charge chiffrée invalide.");
    }

    const parts = ciphertext.split(":");
    if (parts.length !== 5 || parts[0] !== CIPHER_PREFIX || parts[1] !== CIPHER_VERSION) {
        throw new Error("[CryptoSecrets] Format de secret chiffré invalide (enc:v1 attendu).");
    }

    const [, , ivB64, tagB64, dataB64] = parts;
    const ivBytes = decodeStrictBase64(ivB64 ?? "", false);
    const tagBytes = decodeStrictBase64(tagB64 ?? "", false);
    const dataBytes = decodeStrictBase64(dataB64 ?? "", true);

    if (
        !ivBytes ||
        ivBytes.length !== AES_IV_BYTES ||
        !tagBytes ||
        tagBytes.length !== AES_TAG_BYTES ||
        !dataBytes
    ) {
        throw new Error("[CryptoSecrets] Composants base64 ou tailles IV/tag invalides.");
    }

    const decipher = createDecipheriv("aes-256-gcm", keyBytes, ivBytes, {
        authTagLength: AES_TAG_BYTES,
    });
    decipher.setAuthTag(tagBytes);

    const decrypted = Buffer.concat([decipher.update(dataBytes), decipher.final()]);
    return decrypted.toString("utf8");
}

/**
 * Masque un secret pour l'affichage UI/API sans jamais révéler les valeurs courtes ou vides.
 */
export function maskSecretValue(value?: string | null): string | undefined {
    const trimmed = value?.trim();
    if (!trimmed) {
        return undefined;
    }
    if (trimmed.length <= 12) {
        return "****";
    }
    if (trimmed.length <= 20) {
        return `${trimmed.slice(0, 3)}...${trimmed.slice(-3)}`;
    }
    return `${trimmed.slice(0, 6)}...${trimmed.slice(-4)}`;
}
