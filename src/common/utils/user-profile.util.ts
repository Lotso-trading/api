import {
    type NotificationPreferences,
    NotificationPreferencesSchema,
    type UserProfile,
    UserRoleSchema,
} from "@lotso-trading/shared";

function toTimestampMs(value: unknown, fallbackMs: number): number {
    if (value instanceof Date) {
        const ms = value.getTime();
        return Number.isFinite(ms) && ms >= 0 ? Math.floor(ms) : fallbackMs;
    }
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
        return Math.floor(value);
    }
    return fallbackMs;
}

function toOptionalTimestampMs(value: unknown): number | null {
    if (value === null || value === undefined) return null;
    if (value instanceof Date) {
        const ms = value.getTime();
        return Number.isFinite(ms) && ms >= 0 ? Math.floor(ms) : null;
    }
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
        return Math.floor(value);
    }
    return null;
}

export function normalizeNotificationPreferences(raw: unknown): NotificationPreferences {
    const candidate = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    const parsed = NotificationPreferencesSchema.safeParse(candidate);
    if (parsed.success) {
        return parsed.data;
    }
    return NotificationPreferencesSchema.parse({});
}

/**
 * Convertit un document Mongoose `users` brut en `UserProfile` sûr (sans aucun champ sensible).
 */
export function mapUserToProfile(rawDoc: unknown): UserProfile {
    const doc = (rawDoc ?? {}) as Record<string, unknown>;
    const nowMs = Date.now();
    const createdAt = toTimestampMs(doc.createdAt, nowMs);
    const updatedAt = toTimestampMs(doc.updatedAt, createdAt);
    const parsedRole = UserRoleSchema.safeParse(doc.role);

    const rawEmail = typeof doc.email === "string" ? doc.email.trim().toLowerCase() : "";
    const rawDisplayName = typeof doc.displayName === "string" ? doc.displayName.trim() : "";

    return {
        id: String(doc._id ?? doc.id ?? ""),
        username: String(doc.username ?? ""),
        email: rawEmail.length > 0 ? rawEmail : null,
        displayName: rawDisplayName.length > 0 ? rawDisplayName : null,
        role: parsedRole.success ? parsedRole.data : "VIEWER",
        isActive: typeof doc.isActive === "boolean" ? doc.isActive : true,
        twoFactorEnabled: Boolean(doc.twoFactorEnabled),
        notificationPreferences: normalizeNotificationPreferences(doc.notificationPreferences),
        lastLoginAt: toOptionalTimestampMs(doc.lastLoginAt),
        createdAt,
        updatedAt,
    };
}

export function isMongoDuplicateKeyError(err: unknown): boolean {
    if (typeof err !== "object" || err === null) return false;
    const rec = err as { code?: unknown; name?: unknown };
    return (
        rec.code === 11000 &&
        (rec.name === "MongoServerError" || rec.name === "MongoError" || rec.name === undefined)
    );
}
