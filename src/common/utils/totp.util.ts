import { Buffer } from "node:buffer";
import { randomBytes, timingSafeEqual } from "node:crypto";

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const TOTP_SECRET_BYTES = 20;
const TOTP_DIGITS = 6;
const TOTP_PERIOD_SECONDS = 30;
const MAX_TOTP_WINDOW = 10;
const BACKUP_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const BACKUP_CODE_CHARS = 8;
const DEFAULT_BACKUP_CODES_COUNT = 8;

const BASE32_LOOKUP = new Map<string, number>(
    Array.from(BASE32_ALPHABET).map((char, index) => [char, index])
);

export interface BuildOtpAuthUriParams {
    secret: string;
    accountName: string;
    issuer?: string;
    digits?: number;
    period?: number;
}

export interface TotpVerificationResult {
    valid: boolean;
    matchedStep: number | null;
}

/**
 * Encode un tableau d'octets en Base32 RFC 4648 (sans padding `=`).
 */
export function encodeBase32(bytes: Uint8Array): string {
    let output = "";
    let buffer = 0;
    let bitsLeft = 0;

    for (let i = 0; i < bytes.length; i++) {
        buffer = (buffer << 8) | (bytes[i] ?? 0);
        bitsLeft += 8;
        while (bitsLeft >= 5) {
            bitsLeft -= 5;
            const index = (buffer >> bitsLeft) & 0x1f;
            output += BASE32_ALPHABET[index] ?? "";
        }
    }

    if (bitsLeft > 0) {
        const index = (buffer << (5 - bitsLeft)) & 0x1f;
        output += BASE32_ALPHABET[index] ?? "";
    }

    return output;
}

/**
 * Décode une chaîne Base32 RFC 4648 en octets et rejette tout format invalide.
 */
export function decodeBase32(secretBase32: string): Uint8Array {
    if (typeof secretBase32 !== "string") {
        throw new Error("[TOTP] Secret Base32 invalide.");
    }

    const stripped = secretBase32
        .trim()
        .replace(/[\s-]+/g, "")
        .toUpperCase();
    const unpadded = stripped.replace(/=+$/g, "");
    if (!unpadded || unpadded.includes("=")) {
        throw new Error("[TOTP] Secret Base32 vide ou padding invalide.");
    }

    const remainder = unpadded.length % 8;
    if (remainder === 1 || remainder === 3 || remainder === 6) {
        throw new Error("[TOTP] Longueur Base32 RFC 4648 invalide.");
    }

    const bytes: number[] = [];
    let buffer = 0;
    let bitsLeft = 0;

    for (let i = 0; i < unpadded.length; i++) {
        const char = unpadded[i] ?? "";
        const value = BASE32_LOOKUP.get(char);
        if (value === undefined) {
            throw new Error(`[TOTP] Caractère Base32 invalide : '${char}'.`);
        }

        buffer = (buffer << 5) | value;
        bitsLeft += 5;

        if (bitsLeft >= 8) {
            bitsLeft -= 8;
            bytes.push((buffer >> bitsLeft) & 0xff);
        }
    }

    if (bytes.length === 0) {
        throw new Error("[TOTP] Secret Base32 décodé vide.");
    }

    return new Uint8Array(bytes);
}

/**
 * Génère un secret TOTP aléatoire de 20 octets encodé en Base32 (32 caractères).
 */
export function generateTotpSecret(): string {
    return encodeBase32(randomBytes(TOTP_SECRET_BYTES));
}

/**
 * Construit l'URI `otpauth://totp/...` pour génération locale de QR code 2FA.
 */
export function buildOtpAuthUri(params: BuildOtpAuthUriParams): string {
    const normalizedSecret = params.secret
        .trim()
        .replace(/[\s-]+/g, "")
        .toUpperCase();
    decodeBase32(normalizedSecret);

    const accountName = params.accountName.trim();
    if (!accountName) {
        throw new Error("[TOTP] Le nom de compte est requis pour construire l'URI otpauth.");
    }

    const issuer = params.issuer?.trim() || "Lotso Trading";
    const digits = params.digits ?? TOTP_DIGITS;
    const period = params.period ?? TOTP_PERIOD_SECONDS;

    const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(accountName)}`;
    const query = [
        `secret=${encodeURIComponent(normalizedSecret)}`,
        `issuer=${encodeURIComponent(issuer)}`,
        "algorithm=SHA1",
        `digits=${encodeURIComponent(String(digits))}`,
        `period=${encodeURIComponent(String(period))}`,
    ].join("&");

    return `otpauth://totp/${label}?${query}`;
}

/**
 * Calcule le code TOTP 6 chiffres RFC 6238 (HMAC-SHA1 + troncature dynamique) pour un compteur donné.
 */
export async function computeTotpCode(secretBase32: string, stepCounter: number): Promise<string> {
    if (!Number.isInteger(stepCounter) || stepCounter < 0) {
        throw new Error("[TOTP] Le compteur de pas TOTP doit être un entier positif ou nul.");
    }

    const decodedSecret = decodeBase32(secretBase32);
    const keyCopy = new Uint8Array(decodedSecret.length);
    keyCopy.set(decodedSecret);

    const counterBytes = new Uint8Array(8);
    const view = new DataView(counterBytes.buffer);
    view.setBigUint64(0, BigInt(stepCounter), false);

    const cryptoKey = await crypto.subtle.importKey(
        "raw",
        keyCopy,
        { name: "HMAC", hash: "SHA-1" },
        false,
        ["sign"]
    );
    const hmac = new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, counterBytes));

    const offset = (hmac[hmac.length - 1] ?? 0) & 0x0f;
    const binaryCode =
        (((hmac[offset] ?? 0) & 0x7f) << 24) |
        (((hmac[offset + 1] ?? 0) & 0xff) << 16) |
        (((hmac[offset + 2] ?? 0) & 0xff) << 8) |
        ((hmac[offset + 3] ?? 0) & 0xff);

    const otp = binaryCode % 10 ** TOTP_DIGITS;
    return otp.toString().padStart(TOTP_DIGITS, "0");
}

/**
 * Vérifie un code TOTP à 6 chiffres dans la fenêtre `[step - window, step + window]` (défaut ±1).
 */
export async function verifyTotpCode(
    secretBase32: string,
    code: string,
    nowMs = Date.now(),
    window = 1
): Promise<TotpVerificationResult> {
    // Valide le secret même si le code saisi est invalide pour détecter tout secret corrompu.
    decodeBase32(secretBase32);

    if (!Number.isFinite(nowMs) || nowMs < 0) {
        throw new Error("[TOTP] Horodatage invalide.");
    }
    if (!Number.isInteger(window) || window < 0 || window > MAX_TOTP_WINDOW) {
        throw new Error("[TOTP] Fenêtre de tolérance TOTP invalide.");
    }

    const trimmedCode = typeof code === "string" ? code.trim() : "";
    if (!/^\d{6}$/.test(trimmedCode)) {
        return { valid: false, matchedStep: null };
    }

    const currentStep = Math.floor(nowMs / 1000 / TOTP_PERIOD_SECONDS);
    const codeBuffer = Buffer.from(trimmedCode, "utf8");

    // Priorise le pas exact (delta 0) tout en évaluant toute la fenêtre de façon uniforme.
    const deltas: number[] = [0];
    for (let offset = 1; offset <= window; offset++) {
        deltas.push(-offset, offset);
    }

    let matchedStep: number | null = null;
    for (const delta of deltas) {
        const step = currentStep + delta;
        if (step < 0) continue;

        const candidate = await computeTotpCode(secretBase32, step);
        const candidateBuffer = Buffer.from(candidate, "utf8");
        if (timingSafeEqual(candidateBuffer, codeBuffer) && matchedStep === null) {
            matchedStep = step;
        }
    }

    return matchedStep !== null
        ? { valid: true, matchedStep }
        : { valid: false, matchedStep: null };
}

/**
 * Génère des codes de secours uniques au format `XXXX-XXXX` (compatibles `TwoFactorCodeSchema`).
 */
export function generateBackupCodes(count = DEFAULT_BACKUP_CODES_COUNT): string[] {
    if (!Number.isInteger(count) || count < 1 || count > 32) {
        throw new Error("[TOTP] Le nombre de codes de secours doit être compris entre 1 et 32.");
    }

    const codes = new Set<string>();
    while (codes.size < count) {
        const bytes = randomBytes(BACKUP_CODE_CHARS);
        let raw = "";
        for (let i = 0; i < BACKUP_CODE_CHARS; i++) {
            const idx = (bytes[i] ?? 0) & 0x1f;
            raw += BACKUP_CODE_ALPHABET[idx] ?? "A";
        }
        codes.add(`${raw.slice(0, 4)}-${raw.slice(4)}`);
    }

    return Array.from(codes);
}
