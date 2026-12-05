import { Injectable } from "@nestjs/common";
import type { Model } from "mongoose";
import type { PositionDocument } from "../../database/schemas/position.schema.ts";

const CORRUPTED_EVENT_SLUG = "xi-jinping-out-before-2027";
const CORRUPTED_END_DATE = "2027-01-01T04:59:00Z";
const IGNORED_MARKET_SLUGS = new Set(["market", "polymarket-market", "polygon-onchain"]);
const PLACEHOLDER_QUESTIONS = new Set([
    "",
    "polymarket question",
    "question inconnue",
    "unknown question",
]);

const MAX_CACHE_ENTRIES = 2000;
const POSITIVE_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const NEGATIVE_CACHE_TTL_MS = 5 * 60 * 1000;
const BACKGROUND_CONCURRENCY = 3;

interface CachedMarketMetadata {
    date: string;
    eventSlug?: string;
    eventTitle?: string;
    groupItemTitle?: string;
    question?: string;
    outcomeOptions?: string[];
    tokenOutcomes?: Record<string, string>;
    timestamp: number;
}

export interface ResolvedMarketMetadata {
    endDate?: string;
    eventSlug?: string;
    eventTitle?: string;
    groupItemTitle?: string;
    marketQuestion?: string;
    outcomeOptions?: string[];
    outcomeLabel?: string;
}

export interface PositionMetadataFields {
    _id?: unknown;
    conditionId?: string;
    marketSlug?: string;
    assetAddress?: string;
    endDate?: string;
    eventSlug?: string;
    eventTitle?: string;
    groupItemTitle?: string;
    marketQuestion?: string;
    outcomeLabel?: string;
    outcomeOptions?: string[];
    status?: string;
}

export interface UpdatableMetadataModel {
    updateOne(filter: Record<string, unknown>, update: Record<string, unknown>): unknown;
}

function cleanText(value: unknown): string | undefined {
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

function isPlaceholderQuestion(question?: string): boolean {
    if (!question) return true;
    return PLACEHOLDER_QUESTIONS.has(question.trim().toLowerCase());
}

function parseStringArray(raw: unknown): string[] | undefined {
    let arr: unknown[] | null = null;
    if (Array.isArray(raw)) {
        arr = raw;
    } else if (typeof raw === "string") {
        const trimmed = raw.trim();
        if (trimmed.startsWith("[")) {
            try {
                const parsed: unknown = JSON.parse(trimmed);
                if (Array.isArray(parsed)) arr = parsed;
            } catch {
                return undefined;
            }
        }
    }
    if (!arr) return undefined;
    const result = arr
        .map((item) => (typeof item === "string" ? item.trim() : String(item ?? "").trim()))
        .filter((item) => item.length > 0);
    return result.length > 0 ? result : undefined;
}

function mergeTokenOutcomes(
    target: Record<string, string>,
    clobTokenIdsRaw: unknown,
    outcomesRaw: unknown
): void {
    const tokenIds = parseStringArray(clobTokenIdsRaw);
    const outcomes = parseStringArray(outcomesRaw);
    if (!tokenIds || !outcomes) return;
    const count = Math.min(tokenIds.length, outcomes.length);
    for (let i = 0; i < count; i++) {
        const tokenId = tokenIds[i]?.trim().toLowerCase();
        const outcome = outcomes[i]?.trim();
        if (tokenId && outcome && !target[tokenId]) {
            target[tokenId] = outcome;
        }
    }
}

function hasResolvedCacheData(entry: CachedMarketMetadata): boolean {
    return Boolean(
        entry.date ||
            entry.eventSlug ||
            entry.eventTitle ||
            entry.groupItemTitle ||
            entry.question ||
            (entry.outcomeOptions && entry.outcomeOptions.length > 0) ||
            (entry.tokenOutcomes && Object.keys(entry.tokenOutcomes).length > 0)
    );
}

@Injectable()
export class PolymarketMetadataService {
    private readonly cache = new Map<string, CachedMarketMetadata>();
    private readonly inFlightLookups = new Map<string, Promise<CachedMarketMetadata>>();
    private readonly pendingBackgroundKeys = new Set<string>();
    private readonly backgroundQueue: Array<{
        doc: PositionMetadataFields;
        model: UpdatableMetadataModel;
        key: string;
    }> = [];
    private activeBackgroundWorkers = 0;
    private backgroundIdleWaiters: Array<() => void> = [];

    async flushBackgroundEnrichment(): Promise<void> {
        if (this.activeBackgroundWorkers === 0 && this.backgroundQueue.length === 0) {
            return;
        }
        await new Promise<void>((resolve) => {
            this.backgroundIdleWaiters.push(resolve);
        });
    }

    private getValidCachedEntry(conditionId: string): CachedMarketMetadata | undefined {
        const cached = this.cache.get(conditionId);
        if (!cached) return undefined;
        const ttl = hasResolvedCacheData(cached) ? POSITIVE_CACHE_TTL_MS : NEGATIVE_CACHE_TTL_MS;
        if (Date.now() - cached.timestamp >= ttl) {
            this.cache.delete(conditionId);
            return undefined;
        }
        // Rafraîchit l'ordre LRU
        this.cache.delete(conditionId);
        this.cache.set(conditionId, cached);
        return cached;
    }

    private setCachedEntry(conditionId: string, entry: CachedMarketMetadata): void {
        if (this.cache.has(conditionId)) {
            this.cache.delete(conditionId);
        } else if (this.cache.size >= MAX_CACHE_ENTRIES) {
            const oldestKey = this.cache.keys().next().value;
            if (oldestKey !== undefined) {
                this.cache.delete(oldestKey);
            }
        }
        this.cache.set(conditionId, entry);
    }

    private toResolvedMetadata(
        entry: CachedMarketMetadata,
        assetAddress?: string
    ): ResolvedMarketMetadata {
        const normalizedAsset = assetAddress?.trim().toLowerCase();
        const tokenOutcome =
            normalizedAsset && entry.tokenOutcomes
                ? entry.tokenOutcomes[normalizedAsset]
                : undefined;

        return {
            ...(entry.date ? { endDate: entry.date } : {}),
            ...(entry.eventSlug ? { eventSlug: entry.eventSlug } : {}),
            ...(entry.eventTitle ? { eventTitle: entry.eventTitle } : {}),
            ...(entry.groupItemTitle ? { groupItemTitle: entry.groupItemTitle } : {}),
            ...(entry.question ? { marketQuestion: entry.question } : {}),
            ...(entry.outcomeOptions && entry.outcomeOptions.length > 0
                ? { outcomeOptions: entry.outcomeOptions }
                : {}),
            ...(tokenOutcome ? { outcomeLabel: tokenOutcome } : {}),
        };
    }

    isCorruptedEventSlug(eventSlug?: string, marketSlug?: string): boolean {
        return eventSlug === CORRUPTED_EVENT_SLUG && marketSlug !== CORRUPTED_EVENT_SLUG;
    }

    isCorruptedEndDate(endDate?: string, marketSlug?: string): boolean {
        return endDate === CORRUPTED_END_DATE && marketSlug !== CORRUPTED_EVENT_SLUG;
    }

    isMidnightTruncatedEndDate(endDate?: string): boolean {
        return typeof endDate === "string" && endDate.endsWith("T00:00:00Z");
    }

    shouldRefreshEndDate(doc: PositionMetadataFields): boolean {
        if (!doc.endDate) return true;
        if (this.isCorruptedEndDate(doc.endDate, doc.marketSlug)) return true;
        if (doc.status === "CLOSED") return false;
        if (this.isMidnightTruncatedEndDate(doc.endDate)) return true;
        const parsed = new Date(doc.endDate).getTime();
        return !Number.isNaN(parsed) && parsed <= Date.now();
    }

    async sanitizeCorruptedEventSlugs(positionModel: Model<PositionDocument>): Promise<number> {
        try {
            const cleanupResult = await positionModel.updateMany(
                {
                    eventSlug: CORRUPTED_EVENT_SLUG,
                    marketSlug: { $ne: CORRUPTED_EVENT_SLUG },
                },
                { $unset: { eventSlug: "" } }
            );
            if (cleanupResult.modifiedCount > 0) {
                console.log(
                    `[PolymarketMetadata] ${cleanupResult.modifiedCount} position(s) avec eventSlug corrompu nettoyée(s).`
                );
            }
            return cleanupResult.modifiedCount;
        } catch (err: unknown) {
            console.warn("[PolymarketMetadata] Erreur nettoyage eventSlug corrompu:", err);
            return 0;
        }
    }

    async sanitizeCorruptedEndDates(positionModel: Model<PositionDocument>): Promise<number> {
        try {
            const cleanupResult = await positionModel.updateMany(
                {
                    endDate: CORRUPTED_END_DATE,
                    marketSlug: { $ne: CORRUPTED_EVENT_SLUG },
                },
                { $unset: { endDate: "" } }
            );
            if (cleanupResult.modifiedCount > 0) {
                console.log(
                    `[PolymarketMetadata] ${cleanupResult.modifiedCount} position(s) avec endDate corrompue (${CORRUPTED_END_DATE}) nettoyée(s).`
                );
            }
            return cleanupResult.modifiedCount;
        } catch (err: unknown) {
            console.warn("[PolymarketMetadata] Erreur nettoyage endDate corrompue:", err);
            return 0;
        }
    }

    async backfillMissingMetadata(positionModel: Model<PositionDocument>): Promise<void> {
        try {
            const positionsToBackfill = await positionModel
                .find({
                    $or: [
                        { endDate: { $exists: false } },
                        { endDate: "" },
                        { endDate: null },
                        { status: { $ne: "CLOSED" }, endDate: /T00:00:00Z$/ },
                        {
                            endDate: CORRUPTED_END_DATE,
                            marketSlug: { $ne: CORRUPTED_EVENT_SLUG },
                        },
                        { eventSlug: { $exists: false } },
                        { eventSlug: "" },
                        { eventSlug: null },
                        {
                            eventSlug: CORRUPTED_EVENT_SLUG,
                            marketSlug: { $ne: CORRUPTED_EVENT_SLUG },
                        },
                        { eventTitle: { $exists: false } },
                        { eventTitle: "" },
                        { eventTitle: null },
                    ],
                    conditionId: { $ne: "0x" },
                })
                .select({
                    _id: 1,
                    conditionId: 1,
                    marketSlug: 1,
                    assetAddress: 1,
                    endDate: 1,
                    eventSlug: 1,
                    eventTitle: 1,
                    groupItemTitle: 1,
                    marketQuestion: 1,
                    outcomeLabel: 1,
                    outcomeOptions: 1,
                    status: 1,
                })
                .limit(200)
                .lean()
                .exec();

            if (positionsToBackfill.length === 0) return;

            console.log(
                `[PolymarketMetadata] Rétro-résolution des métadonnées pour ${positionsToBackfill.length} position(s)...`
            );

            let resolvedCount = 0;
            let cursor = 0;
            const runWorker = async (): Promise<void> => {
                while (cursor < positionsToBackfill.length) {
                    const idx = cursor++;
                    const pos = positionsToBackfill[idx];
                    if (!pos) continue;
                    const updated = await this.enrichSinglePosition(pos, positionModel);
                    if (updated) resolvedCount++;
                }
            };
            await Promise.all(
                Array.from(
                    { length: Math.min(BACKGROUND_CONCURRENCY, positionsToBackfill.length) },
                    () => runWorker()
                )
            );

            console.log(
                `[PolymarketMetadata] Rétro-résolution terminée : ${resolvedCount}/${positionsToBackfill.length} position(s) mise(s) à jour.`
            );
        } catch (err: unknown) {
            console.warn("[PolymarketMetadata] Erreur lors de la rétro-résolution:", err);
        }
    }

    /**
     * Applique de façon synchrone les métadonnées déjà en cache mémoire (0 ms, sans appel réseau).
     */
    applyCachedMetadata<T extends PositionMetadataFields>(docs: T[]): void {
        for (const doc of docs) {
            if (!doc.conditionId || doc.conditionId === "0x") continue;
            const cached = this.getValidCachedEntry(doc.conditionId);
            if (!cached) continue;
            const isCorruptedSlug = this.isCorruptedEventSlug(doc.eventSlug, doc.marketSlug);
            const needsEndDate = this.shouldRefreshEndDate(doc);
            if (cached.date && needsEndDate && cached.date !== doc.endDate) {
                doc.endDate = cached.date;
            }
            if (cached.eventSlug && (!doc.eventSlug || isCorruptedSlug)) {
                doc.eventSlug = cached.eventSlug;
            }
            if (cached.eventTitle && !doc.eventTitle) {
                doc.eventTitle = cached.eventTitle;
            }
            if (cached.groupItemTitle && !doc.groupItemTitle) {
                doc.groupItemTitle = cached.groupItemTitle;
            }
            if (
                cached.outcomeOptions &&
                cached.outcomeOptions.length > 0 &&
                (!doc.outcomeOptions || doc.outcomeOptions.length === 0)
            ) {
                doc.outcomeOptions = cached.outcomeOptions;
            }
            if (cached.question && isPlaceholderQuestion(doc.marketQuestion)) {
                doc.marketQuestion = cached.question;
            }
            const normalizedAsset = doc.assetAddress?.trim().toLowerCase();
            const resolvedTokenOutcome =
                normalizedAsset && cached.tokenOutcomes
                    ? cached.tokenOutcomes[normalizedAsset]
                    : undefined;
            if (
                resolvedTokenOutcome &&
                (!doc.outcomeLabel ||
                    doc.outcomeLabel.trim().toLowerCase() !== resolvedTokenOutcome.toLowerCase())
            ) {
                doc.outcomeLabel = resolvedTokenOutcome;
            }
        }
    }

    /**
     * Planifie en arrière-plan (non bloquant pour HTTP GET) la résolution Polymarket des documents incomplets.
     */
    scheduleBackgroundEnrichment<T extends PositionMetadataFields>(
        docs: T[],
        model: UpdatableMetadataModel
    ): void {
        if (typeof model?.updateOne !== "function") {
            return;
        }
        for (const doc of docs) {
            if (!doc.conditionId || doc.conditionId === "0x") continue;
            const isCorruptedSlug = this.isCorruptedEventSlug(doc.eventSlug, doc.marketSlug);
            const needsEndDate = this.shouldRefreshEndDate(doc);
            const needsOptionContext = !doc.eventTitle || !doc.groupItemTitle || !doc.outcomeLabel;
            if (!needsEndDate && doc.eventSlug && !isCorruptedSlug && !needsOptionContext) continue;

            // Si ce conditionId vient déjà d'être interrogé (cache positif ou négatif), on ne relance pas de fetch
            const cached = this.getValidCachedEntry(doc.conditionId);
            if (cached) continue;

            const dedupKey = `${doc._id ? String(doc._id) : `${doc.conditionId}:${doc.assetAddress ?? ""}`}:${doc.conditionId}`;
            if (this.pendingBackgroundKeys.has(dedupKey)) continue;

            this.pendingBackgroundKeys.add(dedupKey);
            this.backgroundQueue.push({
                doc: { ...doc },
                model,
                key: dedupKey,
            });
        }

        this.drainBackgroundQueue();
    }

    private drainBackgroundQueue(): void {
        while (
            this.activeBackgroundWorkers < BACKGROUND_CONCURRENCY &&
            this.backgroundQueue.length > 0
        ) {
            const job = this.backgroundQueue.shift();
            if (!job) break;
            this.activeBackgroundWorkers++;
            void this.enrichSinglePosition(job.doc, job.model)
                .catch((err: unknown) => {
                    console.warn("[PolymarketMetadata] Échec enrichissement arrière-plan:", err);
                })
                .finally(() => {
                    this.pendingBackgroundKeys.delete(job.key);
                    this.activeBackgroundWorkers--;
                    this.drainBackgroundQueue();
                    if (
                        this.activeBackgroundWorkers === 0 &&
                        this.backgroundQueue.length === 0 &&
                        this.backgroundIdleWaiters.length > 0
                    ) {
                        const waiters = this.backgroundIdleWaiters.splice(0);
                        for (const resolve of waiters) {
                            resolve();
                        }
                    }
                });
        }
    }

    async enrichPositionsMetadata<T extends PositionMetadataFields>(
        docs: T[],
        model: UpdatableMetadataModel
    ): Promise<void> {
        let cursor = 0;
        const worker = async (): Promise<void> => {
            while (cursor < docs.length) {
                const idx = cursor++;
                const doc = docs[idx];
                if (!doc) continue;
                await this.enrichSinglePosition(doc, model);
            }
        };
        await Promise.all(
            Array.from({ length: Math.min(BACKGROUND_CONCURRENCY, Math.max(1, docs.length)) }, () =>
                worker()
            )
        );
    }

    private async enrichSinglePosition<T extends PositionMetadataFields>(
        doc: T,
        model: UpdatableMetadataModel
    ): Promise<boolean> {
        const isCorruptedSlug = this.isCorruptedEventSlug(doc.eventSlug, doc.marketSlug);
        const needsEndDate = this.shouldRefreshEndDate(doc);
        const needsOptionContext = !doc.eventTitle || !doc.groupItemTitle || !doc.outcomeLabel;
        if (
            (needsEndDate || !doc.eventSlug || isCorruptedSlug || needsOptionContext) &&
            doc.conditionId &&
            doc.conditionId !== "0x"
        ) {
            const resolved = await this.resolveMarketMetadata(
                doc.conditionId,
                doc.marketSlug,
                doc.assetAddress
            );
            const updateFields: Record<string, unknown> = {};
            if (resolved.endDate && needsEndDate && resolved.endDate !== doc.endDate) {
                doc.endDate = resolved.endDate;
                updateFields.endDate = resolved.endDate;
            }
            if (resolved.eventSlug && (!doc.eventSlug || isCorruptedSlug)) {
                doc.eventSlug = resolved.eventSlug;
                updateFields.eventSlug = resolved.eventSlug;
            }
            if (resolved.eventTitle && !doc.eventTitle) {
                doc.eventTitle = resolved.eventTitle;
                updateFields.eventTitle = resolved.eventTitle;
            }
            if (resolved.groupItemTitle && !doc.groupItemTitle) {
                doc.groupItemTitle = resolved.groupItemTitle;
                updateFields.groupItemTitle = resolved.groupItemTitle;
            }
            if (
                resolved.outcomeOptions &&
                resolved.outcomeOptions.length > 0 &&
                (!doc.outcomeOptions || doc.outcomeOptions.length === 0)
            ) {
                doc.outcomeOptions = resolved.outcomeOptions;
                updateFields.outcomeOptions = resolved.outcomeOptions;
            }
            if (resolved.marketQuestion && isPlaceholderQuestion(doc.marketQuestion)) {
                doc.marketQuestion = resolved.marketQuestion;
                updateFields.marketQuestion = resolved.marketQuestion;
            }
            if (
                resolved.outcomeLabel &&
                (!doc.outcomeLabel ||
                    doc.outcomeLabel.trim().toLowerCase() !== resolved.outcomeLabel.toLowerCase())
            ) {
                doc.outcomeLabel = resolved.outcomeLabel;
                updateFields.outcomeLabel = resolved.outcomeLabel;
            }

            if (Object.keys(updateFields).length > 0 && doc._id !== undefined) {
                await model.updateOne({ _id: doc._id }, { $set: updateFields });
                return true;
            }
        }
        return false;
    }

    async resolveMarketMetadata(
        conditionId: string,
        marketSlug?: string,
        assetAddress?: string
    ): Promise<ResolvedMarketMetadata> {
        if (!conditionId || conditionId === "0x") return {};

        const cached = this.getValidCachedEntry(conditionId);
        if (cached) {
            return hasResolvedCacheData(cached)
                ? this.toResolvedMetadata(cached, assetAddress)
                : {};
        }

        const inFlight = this.inFlightLookups.get(conditionId);
        if (inFlight) {
            const entry = await inFlight;
            return hasResolvedCacheData(entry) ? this.toResolvedMetadata(entry, assetAddress) : {};
        }

        const lookupPromise = this.fetchMarketMetadataRemote(
            conditionId,
            marketSlug,
            assetAddress
        ).finally(() => {
            this.inFlightLookups.delete(conditionId);
        });
        this.inFlightLookups.set(conditionId, lookupPromise);
        const entry = await lookupPromise;
        return hasResolvedCacheData(entry) ? this.toResolvedMetadata(entry, assetAddress) : {};
    }

    private async fetchMarketMetadataRemote(
        conditionId: string,
        marketSlug?: string,
        assetAddress?: string
    ): Promise<CachedMarketMetadata> {
        let clobFallbackDate: string | undefined;
        let resolvedDate: string | undefined;
        let resolvedEventSlug: string | undefined;
        let resolvedEventTitle: string | undefined;
        let resolvedGroupItemTitle: string | undefined;
        let resolvedQuestion: string | undefined;
        let resolvedOutcomeOptions: string[] | undefined;
        const tokenOutcomes: Record<string, string> = {};

        const isHexConditionId = conditionId.startsWith("0x") && conditionId.length >= 64;
        const isTokenIdDecimal = !isHexConditionId && /^\d+$/.test(conditionId);

        // 1. Appel CLOB API (end_date_iso fallback + tokens -> outcome exact)
        try {
            const clobUrl = isTokenIdDecimal
                ? `https://clob.polymarket.com/markets?token_id=${conditionId}`
                : `https://clob.polymarket.com/markets/${conditionId}`;

            const res = await fetch(clobUrl, { signal: AbortSignal.timeout(5000) });
            if (res.ok) {
                const json = await res.json();
                const data = (Array.isArray(json?.data) ? json.data[0] : json?.data || json) as {
                    end_date_iso?: string;
                    game_start_time?: string;
                    endDate?: string;
                    question?: string;
                    tokens?: Array<{ token_id?: string; outcome?: string }>;
                };
                clobFallbackDate = data?.endDate || data?.end_date_iso || data?.game_start_time;
                resolvedQuestion ??= cleanText(data?.question);
                if (Array.isArray(data?.tokens) && data.tokens.length > 0) {
                    const clobOutcomes: string[] = [];
                    for (const tok of data.tokens) {
                        const out = cleanText(tok?.outcome);
                        const tid = tok?.token_id?.trim().toLowerCase();
                        if (out) clobOutcomes.push(out);
                        if (tid && out && !tokenOutcomes[tid]) {
                            tokenOutcomes[tid] = out;
                        }
                    }
                    if (!resolvedOutcomeOptions && clobOutcomes.length > 0) {
                        resolvedOutcomeOptions = clobOutcomes;
                    }
                }
            }
        } catch (_err: unknown) {
            // Poursuite vers Gamma
        }

        // 2. Appel Gamma API par condition_ids (prioritaire pour endDate, eventSlug, eventTitle, groupItemTitle, outcomes)
        if (isHexConditionId) {
            for (const suffix of ["", "&closed=true"]) {
                try {
                    const res = await fetch(
                        `https://gamma-api.polymarket.com/markets?condition_ids=${conditionId}${suffix}`,
                        { signal: AbortSignal.timeout(5000) }
                    );
                    if (res.ok) {
                        const list = (await res.json()) as Array<{
                            conditionId?: string;
                            endDate?: string;
                            endDateIso?: string;
                            game_start_time?: string;
                            question?: string;
                            groupItemTitle?: string;
                            outcomes?: string[] | string;
                            clobTokenIds?: string[] | string;
                            events?: Array<{ slug?: string; title?: string }>;
                        }>;
                        const matched = Array.isArray(list)
                            ? list.find(
                                  (m) => m?.conditionId?.toLowerCase() === conditionId.toLowerCase()
                              )
                            : undefined;
                        if (matched) {
                            resolvedDate ??=
                                matched.endDate || matched.endDateIso || matched.game_start_time;
                            resolvedEventSlug ??= cleanText(matched.events?.[0]?.slug);
                            resolvedEventTitle ??= cleanText(matched.events?.[0]?.title);
                            resolvedGroupItemTitle ??= cleanText(matched.groupItemTitle);
                            resolvedQuestion ??= cleanText(matched.question);
                            const parsedOutcomes = parseStringArray(matched.outcomes);
                            if (parsedOutcomes) {
                                resolvedOutcomeOptions = parsedOutcomes;
                            }
                            mergeTokenOutcomes(
                                tokenOutcomes,
                                matched.clobTokenIds,
                                matched.outcomes
                            );
                            break;
                        }
                    }
                } catch (_err: unknown) {
                    // Poursuite vers fallback suivant
                }
            }
        }

        // 3. Appel Gamma API par Token ID
        const effectiveTokenId = isTokenIdDecimal
            ? conditionId
            : assetAddress && /^\d+$/.test(assetAddress)
              ? assetAddress
              : null;

        if (effectiveTokenId && (!resolvedDate || !resolvedEventSlug)) {
            try {
                const res = await fetch(
                    `https://gamma-api.polymarket.com/markets?clob_token_ids=${effectiveTokenId}`,
                    { signal: AbortSignal.timeout(5000) }
                );
                if (res.ok) {
                    const list = (await res.json()) as Array<{
                        conditionId?: string;
                        clobTokenIds?: string[] | string;
                        outcomes?: string[] | string;
                        endDate?: string;
                        endDateIso?: string;
                        game_start_time?: string;
                        question?: string;
                        groupItemTitle?: string;
                        events?: Array<{ slug?: string; title?: string }>;
                    }>;
                    const matched = Array.isArray(list)
                        ? list.find((m) => {
                              if (!m) return false;
                              if (
                                  m.conditionId &&
                                  m.conditionId.toLowerCase() === conditionId.toLowerCase()
                              ) {
                                  return true;
                              }
                              if (m.clobTokenIds) {
                                  const ids = parseStringArray(m.clobTokenIds);
                                  return Boolean(ids?.includes(effectiveTokenId));
                              }
                              return true;
                          })
                        : undefined;
                    if (matched) {
                        resolvedDate ??=
                            matched.endDate || matched.endDateIso || matched.game_start_time;
                        resolvedEventSlug ??= cleanText(matched.events?.[0]?.slug);
                        resolvedEventTitle ??= cleanText(matched.events?.[0]?.title);
                        resolvedGroupItemTitle ??= cleanText(matched.groupItemTitle);
                        resolvedQuestion ??= cleanText(matched.question);
                        const parsedOutcomes = parseStringArray(matched.outcomes);
                        if (parsedOutcomes && !resolvedOutcomeOptions) {
                            resolvedOutcomeOptions = parsedOutcomes;
                        }
                        mergeTokenOutcomes(tokenOutcomes, matched.clobTokenIds, matched.outcomes);
                    }
                }
            } catch (_err: unknown) {
                // Poursuite vers Slug
            }
        }

        // 4. Appel Gamma API par slug (Events puis Markets)
        if (
            (!resolvedDate || !resolvedEventSlug) &&
            marketSlug &&
            !IGNORED_MARKET_SLUGS.has(marketSlug)
        ) {
            try {
                const eventRes = await fetch(
                    `https://gamma-api.polymarket.com/events?slug=${encodeURIComponent(marketSlug)}`,
                    { signal: AbortSignal.timeout(5000) }
                );
                if (eventRes.ok) {
                    const eventList = (await eventRes.json()) as Array<{
                        slug?: string;
                        title?: string;
                        endDate?: string;
                        endDateIso?: string;
                        markets?: Array<{
                            conditionId?: string;
                            endDate?: string;
                            endDateIso?: string;
                            question?: string;
                            groupItemTitle?: string;
                            outcomes?: string[] | string;
                            clobTokenIds?: string[] | string;
                        }>;
                    }>;
                    const ev = eventList[0];
                    const matchingSubMarket = ev?.markets?.find((m) => {
                        if (
                            m.conditionId &&
                            m.conditionId.toLowerCase() === conditionId.toLowerCase()
                        ) {
                            return true;
                        }
                        if (effectiveTokenId && m.clobTokenIds) {
                            return Boolean(
                                parseStringArray(m.clobTokenIds)?.includes(effectiveTokenId)
                            );
                        }
                        return false;
                    });
                    resolvedDate ??=
                        matchingSubMarket?.endDate ||
                        matchingSubMarket?.endDateIso ||
                        ev?.endDate ||
                        ev?.endDateIso ||
                        ev?.markets?.[0]?.endDate ||
                        ev?.markets?.[0]?.endDateIso;
                    resolvedEventSlug ??= cleanText(ev?.slug) || marketSlug;
                    resolvedEventTitle ??= cleanText(ev?.title);
                    if (matchingSubMarket) {
                        resolvedGroupItemTitle ??= cleanText(matchingSubMarket.groupItemTitle);
                        resolvedQuestion ??= cleanText(matchingSubMarket.question);
                        const parsedOutcomes = parseStringArray(matchingSubMarket.outcomes);
                        if (parsedOutcomes && !resolvedOutcomeOptions) {
                            resolvedOutcomeOptions = parsedOutcomes;
                        }
                        mergeTokenOutcomes(
                            tokenOutcomes,
                            matchingSubMarket.clobTokenIds,
                            matchingSubMarket.outcomes
                        );
                    }
                }
            } catch (_err: unknown) {
                // Ignoré
            }

            if (!resolvedDate || !resolvedEventSlug) {
                try {
                    const marketRes = await fetch(
                        `https://gamma-api.polymarket.com/markets?slug=${encodeURIComponent(marketSlug)}`,
                        { signal: AbortSignal.timeout(5000) }
                    );
                    if (marketRes.ok) {
                        const marketList = (await marketRes.json()) as Array<{
                            endDate?: string;
                            endDateIso?: string;
                            question?: string;
                            groupItemTitle?: string;
                            outcomes?: string[] | string;
                            clobTokenIds?: string[] | string;
                            events?: Array<{ slug?: string; title?: string }>;
                        }>;
                        const first = marketList[0];
                        resolvedDate ??= first?.endDate || first?.endDateIso;
                        resolvedEventSlug ??= cleanText(first?.events?.[0]?.slug);
                        resolvedEventTitle ??= cleanText(first?.events?.[0]?.title);
                        resolvedGroupItemTitle ??= cleanText(first?.groupItemTitle);
                        resolvedQuestion ??= cleanText(first?.question);
                        const parsedOutcomes = parseStringArray(first?.outcomes);
                        if (parsedOutcomes && !resolvedOutcomeOptions) {
                            resolvedOutcomeOptions = parsedOutcomes;
                        }
                        if (first) {
                            mergeTokenOutcomes(tokenOutcomes, first.clobTokenIds, first.outcomes);
                        }
                    }
                } catch (_err: unknown) {
                    // Ignoré
                }
            }
        }

        // Fallback final sur CLOB si Gamma n'a renvoyé aucune date
        resolvedDate ??= clobFallbackDate;
        resolvedEventTitle ??= resolvedQuestion;

        const entry: CachedMarketMetadata = {
            date: resolvedDate || "",
            ...(resolvedEventSlug ? { eventSlug: resolvedEventSlug } : {}),
            ...(resolvedEventTitle ? { eventTitle: resolvedEventTitle } : {}),
            ...(resolvedGroupItemTitle ? { groupItemTitle: resolvedGroupItemTitle } : {}),
            ...(resolvedQuestion ? { question: resolvedQuestion } : {}),
            ...(resolvedOutcomeOptions ? { outcomeOptions: resolvedOutcomeOptions } : {}),
            ...(Object.keys(tokenOutcomes).length > 0 ? { tokenOutcomes } : {}),
            timestamp: Date.now(),
        };

        this.setCachedEntry(conditionId, entry);
        return entry;
    }

    async resolveMarketEndDate(
        conditionId: string,
        marketSlug?: string,
        assetAddress?: string
    ): Promise<string | undefined> {
        const meta = await this.resolveMarketMetadata(conditionId, marketSlug, assetAddress);
        return meta.endDate;
    }
}
