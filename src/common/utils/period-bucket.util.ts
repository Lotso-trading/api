import type { PeriodGranularity } from "@lotso-trading/shared";

export const GRANULARITY_DATE_FORMAT: Record<PeriodGranularity, string> = {
    day: "%Y-%m-%d",
    week: "%G-W%V",
    month: "%Y-%m",
    year: "%Y",
};

const PERIOD_KEY_PATTERNS: Record<PeriodGranularity, RegExp> = {
    day: /^\d{4}-\d{2}-\d{2}$/,
    week: /^\d{4}-W(?:0[1-9]|[1-4]\d|5[0-3])$/,
    month: /^\d{4}-(?:0[1-9]|1[0-2])$/,
    year: /^\d{4}$/,
};

export function resolveSafeTimeZone(rawTz?: string): string {
    const candidate = rawTz?.trim() || "UTC";
    try {
        new Intl.DateTimeFormat("fr-FR", { timeZone: candidate });
        return candidate;
    } catch {
        return "UTC";
    }
}

export function isValidPeriodKeyForGranularity(
    periodKey: string | undefined,
    granularity: PeriodGranularity
): periodKey is string {
    if (!periodKey) return false;
    return PERIOD_KEY_PATTERNS[granularity].test(periodKey);
}

export function getIsoWeekDateRange(isoYear: number, isoWeek: number): { start: Date; end: Date } {
    const jan4 = new Date(Date.UTC(isoYear, 0, 4));
    const jan4Day = jan4.getUTCDay() || 7;
    const week1Monday = new Date(jan4.getTime() - (jan4Day - 1) * 86_400_000);
    const start = new Date(week1Monday.getTime() + (isoWeek - 1) * 7 * 86_400_000);
    const end = new Date(start.getTime() + 6 * 86_400_000 + 86_399_999);
    return { start, end };
}

/**
 * Calcule la clé de période (`%Y-%m-%d`, `%G-W%V`, `%Y-%m`, `%Y`) pour un instant donné
 * dans le fuseau horaire indiqué, en stricte cohérence avec `$dateToString` de MongoDB.
 */
export function formatDateAsPeriodKey(
    date: Date,
    granularity: PeriodGranularity,
    timezone: string
): string {
    const safeTz = resolveSafeTimeZone(timezone);
    const parts = new Intl.DateTimeFormat("en-US", {
        timeZone: safeTz,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
    }).formatToParts(date);

    const year = Number(parts.find((p) => p.type === "year")?.value ?? date.getUTCFullYear());
    const month = Number(parts.find((p) => p.type === "month")?.value ?? date.getUTCMonth() + 1);
    const day = Number(parts.find((p) => p.type === "day")?.value ?? date.getUTCDate());

    const yyyy = String(year).padStart(4, "0");
    const mm = String(month).padStart(2, "0");
    const dd = String(day).padStart(2, "0");

    if (granularity === "day") {
        return `${yyyy}-${mm}-${dd}`;
    }
    if (granularity === "month") {
        return `${yyyy}-${mm}`;
    }
    if (granularity === "year") {
        return yyyy;
    }

    // Semaine ISO-8601 (%G-W%V) : le jeudi détermine l'année ISO de la semaine.
    const utcDate = new Date(Date.UTC(year, month - 1, day));
    const dayNum = utcDate.getUTCDay() || 7;
    utcDate.setUTCDate(utcDate.getUTCDate() + 4 - dayNum);
    const isoYear = utcDate.getUTCFullYear();
    const yearStart = new Date(Date.UTC(isoYear, 0, 1));
    const isoWeek = Math.ceil(((utcDate.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
    return `${String(isoYear).padStart(4, "0")}-W${String(isoWeek).padStart(2, "0")}`;
}

export function formatPeriodBucket(
    periodKey: string,
    granularity: PeriodGranularity
): { periodLabel: string; startTimestamp: number; endTimestamp: number } {
    if (granularity === "day") {
        const [y, m, d] = periodKey.split("-").map(Number);
        const start = new Date(Date.UTC(y || 1970, (m || 1) - 1, d || 1, 0, 0, 0, 0));
        const end = new Date(Date.UTC(y || 1970, (m || 1) - 1, d || 1, 23, 59, 59, 999));
        const label = start.toLocaleDateString("fr-FR", {
            day: "numeric",
            month: "short",
            year: "numeric",
            timeZone: "UTC",
        });
        return { periodLabel: label, startTimestamp: start.getTime(), endTimestamp: end.getTime() };
    }

    if (granularity === "week") {
        const match = /^(\d{4})-W(\d{2})$/.exec(periodKey);
        if (match) {
            const year = Number(match[1]);
            const week = Number(match[2]);
            const { start, end } = getIsoWeekDateRange(year, week);
            const startStr = start.toLocaleDateString("fr-FR", {
                day: "numeric",
                month: "short",
                timeZone: "UTC",
            });
            const endStr = end.toLocaleDateString("fr-FR", {
                day: "numeric",
                month: "short",
                timeZone: "UTC",
            });
            return {
                periodLabel: `S${String(week).padStart(2, "0")} ${year} (${startStr} – ${endStr})`,
                startTimestamp: start.getTime(),
                endTimestamp: end.getTime(),
            };
        }
    }

    if (granularity === "month") {
        const [y, m] = periodKey.split("-").map(Number);
        const start = new Date(Date.UTC(y || 1970, (m || 1) - 1, 1, 0, 0, 0, 0));
        const end = new Date(Date.UTC(y || 1970, m || 1, 0, 23, 59, 59, 999));
        const rawLabel = start.toLocaleDateString("fr-FR", {
            month: "long",
            year: "numeric",
            timeZone: "UTC",
        });
        const label = rawLabel.charAt(0).toUpperCase() + rawLabel.slice(1);
        return { periodLabel: label, startTimestamp: start.getTime(), endTimestamp: end.getTime() };
    }

    const year = Number(periodKey) || 1970;
    const start = new Date(Date.UTC(year, 0, 1, 0, 0, 0, 0));
    const end = new Date(Date.UTC(year, 11, 31, 23, 59, 59, 999));
    return {
        periodLabel: String(year),
        startTimestamp: start.getTime(),
        endTimestamp: end.getTime(),
    };
}
