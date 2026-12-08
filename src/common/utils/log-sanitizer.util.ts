const REDACTED_VALUE = "[REDACTED]";
const CIRCULAR_VALUE = "[CIRCULAR]";
const TRUNCATED_DEPTH_VALUE = "[TRUNCATED]";
const BINARY_VALUE = "[BINARY]";

const MAX_SANITIZE_DEPTH = 6;
const MAX_STRING_LENGTH = 4000;
const TRUNCATED_STRING_SUFFIX = "...[TRUNCATED]";

const SENSITIVE_KEY_REGEX =
    /(password|passphrase|secret|private[_-]?key|api[_-]?key|token|webhook|authorization|cookie|totp)/i;
const DISCORD_WEBHOOK_URL_REGEX = /https:\/\/discord(?:app)?\.com\/api\/webhooks\/[^\s"']+/gi;
const URL_CREDENTIALS_REGEX = /(https?:\/\/)([^:@\s]+):([^@\s]+)@/gi;
const BEARER_TOKEN_REGEX = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const PEM_PRIVATE_KEY_REGEX =
    /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g;

function sanitizeString(value: string): string {
    const redacted = value
        .replace(DISCORD_WEBHOOK_URL_REGEX, "https://discord.com/api/webhooks/[REDACTED]")
        .replace(URL_CREDENTIALS_REGEX, "$1[REDACTED]:[REDACTED]@")
        .replace(BEARER_TOKEN_REGEX, "$1 [REDACTED]")
        .replace(PEM_PRIVATE_KEY_REGEX, "[REDACTED_PRIVATE_KEY]");

    if (redacted.length <= MAX_STRING_LENGTH) {
        return redacted;
    }

    const prefixLength = MAX_STRING_LENGTH - TRUNCATED_STRING_SUFFIX.length;
    return `${redacted.slice(0, prefixLength)}${TRUNCATED_STRING_SUFFIX}`;
}

function assignSanitizedEntries(
    source: object,
    target: Record<string, unknown>,
    depth: number,
    ancestors: WeakSet<object>
): Record<string, unknown> {
    for (const [key, entryValue] of Object.entries(source)) {
        const sanitizedValue = SENSITIVE_KEY_REGEX.test(key)
            ? REDACTED_VALUE
            : sanitizeInternal(entryValue, depth + 1, ancestors);
        Object.defineProperty(target, key, {
            value: sanitizedValue,
            enumerable: true,
            writable: true,
            configurable: true,
        });
    }
    return target;
}

function sanitizeError(
    error: Error,
    depth: number,
    ancestors: WeakSet<object>
): Record<string, unknown> {
    const sanitized: Record<string, unknown> = {
        name: sanitizeString(error.name),
        message: sanitizeString(error.message),
    };
    if (error.stack) {
        sanitized.stack = sanitizeString(error.stack);
    }
    if ("cause" in error && error.cause !== undefined) {
        sanitized.cause = sanitizeInternal(error.cause, depth + 1, ancestors);
    }

    return assignSanitizedEntries(error, sanitized, depth, ancestors);
}

function sanitizeInternal(value: unknown, depth: number, ancestors: WeakSet<object>): unknown {
    if (
        value === null ||
        value === undefined ||
        typeof value === "boolean" ||
        typeof value === "number"
    ) {
        return value;
    }

    if (typeof value === "string") {
        return sanitizeString(value);
    }

    if (typeof value === "bigint") {
        return value.toString();
    }

    if (typeof value === "symbol" || typeof value === "function") {
        return `[${typeof value}]`;
    }

    if (value instanceof Date) {
        return Number.isNaN(value.getTime()) ? null : value.toISOString();
    }

    if (value instanceof RegExp) {
        return sanitizeString(value.toString());
    }

    if (value instanceof Uint8Array || value instanceof ArrayBuffer) {
        return BINARY_VALUE;
    }

    if (typeof value === "object") {
        if (depth >= MAX_SANITIZE_DEPTH) {
            return TRUNCATED_DEPTH_VALUE;
        }

        if (ancestors.has(value)) {
            return CIRCULAR_VALUE;
        }

        ancestors.add(value);
        try {
            if (value instanceof Error) {
                return sanitizeError(value, depth, ancestors);
            }

            if (Array.isArray(value)) {
                return value.map((item) => sanitizeInternal(item, depth + 1, ancestors));
            }

            return assignSanitizedEntries(value, {}, depth, ancestors);
        } finally {
            ancestors.delete(value);
        }
    }

    return String(value);
}

/**
 * Masque récursivement les clés sensibles et tronque les chaînes (> 4000 caractères)
 * et objets trop profonds (profondeur >= 6) pour les logs applicatifs.
 */
export function sanitizeLogPayload(value: unknown, depth = 0): unknown {
    const safeDepth = Number.isInteger(depth) && depth >= 0 ? depth : 0;
    return sanitizeInternal(value, safeDepth, new WeakSet<object>());
}
