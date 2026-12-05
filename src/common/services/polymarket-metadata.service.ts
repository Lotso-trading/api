import { Injectable } from "@nestjs/common";
import type { Model } from "mongoose";
import type { PositionDocument } from "../../database/schemas/position.schema.ts";

const CORRUPTED_EVENT_SLUG = "xi-jinping-out-before-2027";
const CORRUPTED_END_DATE = "2027-01-01T04:59:00Z";
const IGNORED_MARKET_SLUGS = new Set(["market", "polymarket-market", "polygon-onchain"]);

const MAX_CACHE_ENTRIES = 2000;
const POSITIVE_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const NEGATIVE_CACHE_TTL_MS = 5 * 60 * 1000;
const BACKGROUND_CONCURRENCY = 3;

interface CachedMarketMetadata {
    date: string;
    eventSlug?: string;
    timestamp: number;
}

export interface PositionMetadataFields {
    _id?: unknown;
    conditionId?: string;
    marketSlug?: string;
    assetAddress?: string;
    endDate?: string;
    eventSlug?: string;
    status?: string;
}

@Injectable()
export class PolymarketMetadataService {
    private readonly cache = new Map<string, CachedMarketMetadata>();
    private readonly inFlightLookups = new Map<
        string,
        Promise<{ endDate?: string; eventSlug?: string }>
    >();
    private readonly pendingBackgroundKeys = new Set<string>();
    private readonly backgroundQueue: Array<{
        doc: PositionMetadataFields;
        positionModel: Model<PositionDocument>;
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
        const ttl = cached.date || cached.eventSlug ? POSITIVE_CACHE_TTL_MS : NEGATIVE_CACHE_TTL_MS;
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
        }
    }

    /**
     * Planifie en arrière-plan (non bloquant pour HTTP GET) la résolution Polymarket des documents incomplets.
     */
    scheduleBackgroundEnrichment<T extends PositionMetadataFields>(
        docs: T[],
        positionModel: Model<PositionDocument>
    ): void {
        if (typeof positionModel?.updateOne !== "function") {
            return;
        }
        for (const doc of docs) {
            if (!doc.conditionId || doc.conditionId === "0x") continue;
            const isCorruptedSlug = this.isCorruptedEventSlug(doc.eventSlug, doc.marketSlug);
            const needsEndDate = this.shouldRefreshEndDate(doc);
            if (!needsEndDate && doc.eventSlug && !isCorruptedSlug) continue;

            // Évite de relancer un appel externe si un résultat négatif récent est encore en cache
            const cached = this.getValidCachedEntry(doc.conditionId);
            if (cached && !cached.date && !cached.eventSlug) continue;

            const dedupKey = `${doc._id ? String(doc._id) : doc.conditionId}:${doc.conditionId}`;
            if (this.pendingBackgroundKeys.has(dedupKey)) continue;

            this.pendingBackgroundKeys.add(dedupKey);
            this.backgroundQueue.push({
                doc: { ...doc },
                positionModel,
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
            void this.enrichSinglePosition(job.doc, job.positionModel)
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
        positionModel: Model<PositionDocument>
    ): Promise<void> {
        let cursor = 0;
        const worker = async (): Promise<void> => {
            while (cursor < docs.length) {
                const idx = cursor++;
                const doc = docs[idx];
                if (!doc) continue;
                await this.enrichSinglePosition(doc, positionModel);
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
        positionModel: Model<PositionDocument>
    ): Promise<boolean> {
        const isCorruptedSlug = this.isCorruptedEventSlug(doc.eventSlug, doc.marketSlug);
        const needsEndDate = this.shouldRefreshEndDate(doc);
        if (
            (needsEndDate || !doc.eventSlug || isCorruptedSlug) &&
            doc.conditionId &&
            doc.conditionId !== "0x"
        ) {
            const resolved = await this.resolveMarketMetadata(
                doc.conditionId,
                doc.marketSlug,
                doc.assetAddress
            );
            const updateFields: Record<string, string> = {};
            if (resolved.endDate && needsEndDate && resolved.endDate !== doc.endDate) {
                doc.endDate = resolved.endDate;
                updateFields.endDate = resolved.endDate;
            }
            if (resolved.eventSlug && (!doc.eventSlug || isCorruptedSlug)) {
                doc.eventSlug = resolved.eventSlug;
                updateFields.eventSlug = resolved.eventSlug;
            }
            if (Object.keys(updateFields).length > 0 && doc._id !== undefined) {
                await positionModel.updateOne({ _id: doc._id }, { $set: updateFields });
                return true;
            }
        }
        return false;
    }

    async resolveMarketMetadata(
        conditionId: string,
        marketSlug?: string,
        assetAddress?: string
    ): Promise<{ endDate?: string; eventSlug?: string }> {
        if (!conditionId || conditionId === "0x") return {};

        const cached = this.getValidCachedEntry(conditionId);
        if (cached) {
            if (cached.date || cached.eventSlug) {
                return { endDate: cached.date || undefined, eventSlug: cached.eventSlug };
            }
            return {};
        }

        const inFlight = this.inFlightLookups.get(conditionId);
        if (inFlight) {
            return await inFlight;
        }

        const lookupPromise = this.fetchMarketMetadataRemote(
            conditionId,
            marketSlug,
            assetAddress
        ).finally(() => {
            this.inFlightLookups.delete(conditionId);
        });
        this.inFlightLookups.set(conditionId, lookupPromise);
        return await lookupPromise;
    }

    private async fetchMarketMetadataRemote(
        conditionId: string,
        marketSlug?: string,
        assetAddress?: string
    ): Promise<{ endDate?: string; eventSlug?: string }> {
        let clobFallbackDate: string | undefined;
        let resolvedDate: string | undefined;
        let resolvedEventSlug: string | undefined;

        const isHexConditionId = conditionId.startsWith("0x") && conditionId.length >= 64;
        const isTokenIdDecimal = !isHexConditionId && /^\d+$/.test(conditionId);

        // 1. Appel CLOB API (conservé en fallback car end_date_iso est souvent tronqué à T00:00:00Z)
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
                };
                clobFallbackDate = data?.endDate || data?.end_date_iso || data?.game_start_time;
            }
        } catch (_err: unknown) {
            // Poursuite vers Gamma
        }

        // 2. Appel Gamma API par condition_ids (prioritaire pour endDate exacte + eventSlug)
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
                            events?: Array<{ slug?: string }>;
                        }>;
                        const matched = Array.isArray(list)
                            ? list.find(
                                  (m) => m?.conditionId?.toLowerCase() === conditionId.toLowerCase()
                              )
                            : undefined;
                        if (matched) {
                            resolvedDate ??=
                                matched.endDate || matched.endDateIso || matched.game_start_time;
                            resolvedEventSlug ??= matched.events?.[0]?.slug;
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
                        endDate?: string;
                        endDateIso?: string;
                        game_start_time?: string;
                        events?: Array<{ slug?: string }>;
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
                                  const ids =
                                      typeof m.clobTokenIds === "string"
                                          ? JSON.parse(m.clobTokenIds)
                                          : m.clobTokenIds;
                                  return Array.isArray(ids) && ids.includes(effectiveTokenId);
                              }
                              return true;
                          })
                        : undefined;
                    if (matched) {
                        resolvedDate ??=
                            matched.endDate || matched.endDateIso || matched.game_start_time;
                        resolvedEventSlug ??= matched.events?.[0]?.slug;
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
                        endDate?: string;
                        endDateIso?: string;
                        markets?: Array<{ endDate?: string; endDateIso?: string }>;
                    }>;
                    const ev = eventList[0];
                    resolvedDate ??=
                        ev?.endDate ||
                        ev?.endDateIso ||
                        ev?.markets?.[0]?.endDate ||
                        ev?.markets?.[0]?.endDateIso;
                    resolvedEventSlug ??= ev?.slug || marketSlug;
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
                            events?: Array<{ slug?: string }>;
                        }>;
                        resolvedDate ??= marketList[0]?.endDate || marketList[0]?.endDateIso;
                        resolvedEventSlug ??= marketList[0]?.events?.[0]?.slug;
                    }
                } catch (_err: unknown) {
                    // Ignoré
                }
            }
        }

        // Fallback final sur CLOB si Gamma n'a renvoyé aucune date
        resolvedDate ??= clobFallbackDate;

        if (resolvedDate || resolvedEventSlug) {
            this.setCachedEntry(conditionId, {
                date: resolvedDate || "",
                eventSlug: resolvedEventSlug,
                timestamp: Date.now(),
            });
            return { endDate: resolvedDate, eventSlug: resolvedEventSlug };
        }

        this.setCachedEntry(conditionId, { date: "", timestamp: Date.now() });
        return {};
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
