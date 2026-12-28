import {
    DEFAULT_WHALE_SCORING_CONFIG,
    type TargetScoringSnapshot,
    type TargetTrader,
    type WhaleScoringConfig,
    WhaleScoringConfigSchema,
    type WhaleScoringVerdict,
} from "@lotso-trading/shared";
import {
    Inject,
    Injectable,
    NotFoundException,
    type OnModuleDestroy,
    type OnModuleInit,
    Optional,
} from "@nestjs/common";
import { ModuleRef } from "@nestjs/core";
import { getModelToken, InjectModel } from "@nestjs/mongoose";
import type { Model } from "mongoose";
import {
    LOGS_SERVICE_TOKEN,
    WEB_NOTIFICATIONS_SERVICE_TOKEN,
} from "../../common/tokens/service.tokens.ts";
import { type ConfigDocument, ConfigModel } from "../../database/schemas/config.schema.ts";
import { type TargetDocument, TargetModel } from "../../database/schemas/target.schema.ts";
import {
    type WhaleTradeDocument,
    WhaleTradeModel,
} from "../../database/schemas/whale-trade.schema.ts";
import { EventsGateway } from "../gateway/events.gateway.ts";
import type { LogsService } from "../logs/logs.service.ts";
import type { WebNotificationsService } from "../web-notifications/web-notifications.service.ts";
import { TargetsService } from "./targets.service.ts";

const POLYMARKET_DATA_API_V2_URL = "https://data-api.polymarket.com/v2";
const CLOSED_POSITIONS_PAGE_LIMIT = 50;
const REDEEMABLE_PAGE_LIMIT = 100;
const MAX_CLOSED_POSITIONS_TO_FETCH = 500;
const MAX_REDEEMABLE_SCAN_TO_FETCH = 2_000;
const SCHEDULER_CHECK_INTERVAL_MS = 60_000;

interface KeyedClosedTradeSample extends ClosedTradeSample {
    readonly tokenId?: string;
}

function parseFiniteNumber(raw: unknown): number | null {
    if (raw === null || raw === undefined || raw === "") return null;
    const num = Number(raw);
    return Number.isFinite(num) ? num : null;
}

function parseUnixTimestampMs(raw: unknown): number {
    const num = parseFiniteNumber(raw);
    if (num === null || num <= 0) return 0;
    return num < 10_000_000_000 ? num * 1000 : num;
}

export interface ClosedTradeSample {
    readonly realizedPnlUsdc: number;
    readonly costUsdc?: number;
    readonly closedAt: number;
}

function clamp(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, value));
}

function roundTo(value: number, decimals: number): number {
    const factor = 10 ** decimals;
    return Math.round(value * factor) / factor;
}

function unrefIntervalTimer(timer: ReturnType<typeof setInterval>): void {
    if (typeof timer === "number" && typeof Deno?.unrefTimer === "function") {
        Deno.unrefTimer(timer);
        return;
    }
    if (timer && typeof (timer as { unref?: () => void }).unref === "function") {
        (timer as { unref: () => void }).unref();
    }
}

/**
 * Calcule le score de qualité (0-100) et le verdict d'une baleine sur une fenêtre de positions clôturées.
 */
export function computeWhaleScoringMetrics(
    closedTrades: readonly ClosedTradeSample[],
    rawConfig?: Partial<WhaleScoringConfig> | null,
    nowMs = Date.now()
): TargetScoringSnapshot {
    const parsedConfig = WhaleScoringConfigSchema.safeParse({
        ...DEFAULT_WHALE_SCORING_CONFIG,
        ...(rawConfig ?? {}),
    });
    const config = parsedConfig.success ? parsedConfig.data : DEFAULT_WHALE_SCORING_CONFIG;
    const cutoffMs = nowMs - config.lookbackDays * 86_400_000;

    const windowTrades = closedTrades
        .filter(
            (t) =>
                Number.isFinite(t.realizedPnlUsdc) &&
                Number.isFinite(t.closedAt) &&
                t.closedAt >= cutoffMs
        )
        .sort((a, b) => a.closedAt - b.closedAt);

    const evaluatedTrades = windowTrades.length;
    const wins = windowTrades.filter((t) => t.realizedPnlUsdc > 0);
    const winRatePercent =
        evaluatedTrades > 0 ? roundTo((wins.length / evaluatedTrades) * 100, 1) : 0;
    const realizedPnlUsdc = roundTo(
        windowTrades.reduce((sum, t) => sum + t.realizedPnlUsdc, 0),
        2
    );

    const grossProfit = windowTrades
        .filter((t) => t.realizedPnlUsdc > 0)
        .reduce((sum, t) => sum + t.realizedPnlUsdc, 0);
    const grossLoss = windowTrades
        .filter((t) => t.realizedPnlUsdc < 0)
        .reduce((sum, t) => sum + Math.abs(t.realizedPnlUsdc), 0);
    const rawProfitFactor = grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? 10 : 0;
    const profitFactor = roundTo(rawProfitFactor, 2);

    const positiveCosts = windowTrades
        .map((t) => t.costUsdc ?? 0)
        .filter((c) => Number.isFinite(c) && c > 0);
    const avgCost =
        positiveCosts.length > 0
            ? positiveCosts.reduce((s, c) => s + c, 0) / positiveCosts.length
            : 100;

    let cumPnl = 0;
    let peakPnl = 0;
    let maxDrawdownPercent = 0;
    for (const trade of windowTrades) {
        cumPnl += trade.realizedPnlUsdc;
        if (cumPnl > peakPnl) {
            peakPnl = cumPnl;
        }
        const drawdownAbs = Math.max(0, peakPnl - cumPnl);
        const peakEquityScale = Math.max(avgCost, peakPnl + avgCost, 1);
        const ddPct = clamp((drawdownAbs / peakEquityScale) * 100, 0, 100);
        if (ddPct > maxDrawdownPercent) {
            maxDrawdownPercent = ddPct;
        }
    }
    maxDrawdownPercent = roundTo(maxDrawdownPercent, 1);

    const returns = windowTrades.map((t) =>
        t.costUsdc && t.costUsdc > 0 ? t.realizedPnlUsdc / t.costUsdc : t.realizedPnlUsdc / 100
    );
    const meanReturn = returns.length > 0 ? returns.reduce((s, r) => s + r, 0) / returns.length : 0;
    const variance =
        returns.length > 1
            ? returns.reduce((s, r) => s + (r - meanReturn) ** 2, 0) / (returns.length - 1)
            : 0;
    const stdDev = Math.sqrt(variance);
    const tradesPerYearFactor = Math.sqrt(
        Math.max(1, (evaluatedTrades / Math.max(1, config.lookbackDays)) * 365)
    );
    const rawSharpe =
        stdDev > 1e-9
            ? (meanReturn / stdDev) * tradesPerYearFactor
            : meanReturn > 0
              ? 3
              : meanReturn < 0
                ? -3
                : 0;
    const sharpeRatio = roundTo(clamp(rawSharpe, -10, 10), 2);

    const recentSlice = windowTrades.slice(
        -Math.min(evaluatedTrades, config.consistencyWindowTrades)
    );
    const recentWins = recentSlice.filter((t) => t.realizedPnlUsdc > 0).length;
    const consistencyPercent =
        recentSlice.length > 0 ? roundTo((recentWins / recentSlice.length) * 100, 1) : 0;

    const totalAbsPnl = windowTrades.reduce((sum, t) => sum + Math.abs(t.realizedPnlUsdc), 0);
    const maxSingleAbsPnl = windowTrades.reduce(
        (maxVal, t) => Math.max(maxVal, Math.abs(t.realizedPnlUsdc)),
        0
    );
    const maxSingleTradeSharePercent =
        totalAbsPnl > 0 ? roundTo((maxSingleAbsPnl / totalAbsPnl) * 100, 1) : 0;

    const winRateScore = clamp(((winRatePercent - 30) / 40) * 100, 0, 100);
    const profitFactorScore = clamp(((profitFactor - 0.5) / 2.0) * 100, 0, 100);
    const mddScore = clamp(100 - maxDrawdownPercent * 2, 0, 100);
    const sharpeScore = clamp(((sharpeRatio + 0.5) / 3.0) * 100, 0, 100);
    const consistencyScore = clamp(consistencyPercent, 0, 100);

    const score = roundTo(
        clamp(
            0.25 * winRateScore +
                0.25 * profitFactorScore +
                0.2 * mddScore +
                0.15 * sharpeScore +
                0.15 * consistencyScore,
            0,
            100
        ),
        1
    );

    const failureReasons: string[] = [];
    let verdict: WhaleScoringVerdict = "ELIGIBLE";

    if (evaluatedTrades < config.minTrades) {
        verdict = "INSUFFICIENT_DATA";
        failureReasons.push(
            `Échantillon insuffisant (${evaluatedTrades} < ${config.minTrades} trades min)`
        );
    } else {
        if (winRatePercent < config.minWinRatePercent) {
            failureReasons.push(
                `Win rate ${winRatePercent.toFixed(1)}% < min ${config.minWinRatePercent.toFixed(1)}%`
            );
        }
        if (profitFactor < config.minProfitFactor) {
            failureReasons.push(
                `Profit Factor ${profitFactor.toFixed(2)} < min ${config.minProfitFactor.toFixed(2)}`
            );
        }
        if (maxDrawdownPercent > config.maxDrawdownPercent) {
            failureReasons.push(
                `Drawdown max ${maxDrawdownPercent.toFixed(1)}% > max ${config.maxDrawdownPercent.toFixed(1)}%`
            );
        }
        if (maxSingleTradeSharePercent > config.maxSingleTradeSharePercent) {
            failureReasons.push(
                `Concentration 1 trade ${maxSingleTradeSharePercent.toFixed(1)}% > max ${config.maxSingleTradeSharePercent.toFixed(1)}%`
            );
        }

        if (failureReasons.length > 0) {
            verdict = "UNDERPERFORMING";
        } else {
            if (consistencyPercent < config.minConsistencyPercent) {
                failureReasons.push(
                    `Régularité récente ${consistencyPercent.toFixed(1)}% < ${config.minConsistencyPercent.toFixed(1)}%`
                );
            }
            if (score < 60) {
                failureReasons.push(`Score global modéré (${score.toFixed(1)} < 60)`);
            }
            verdict = failureReasons.length > 0 ? "WATCH" : "ELIGIBLE";
        }
    }

    return {
        score,
        verdict,
        evaluatedTrades,
        winRatePercent,
        realizedPnlUsdc,
        profitFactor,
        maxDrawdownPercent,
        sharpeRatio,
        consistencyPercent,
        maxSingleTradeSharePercent,
        failureReasons,
        evaluatedAt: nowMs,
    };
}

export interface WhaleScoringDeps {
    readonly configModel?: Model<ConfigDocument>;
    readonly whaleTradeModel?: Model<WhaleTradeDocument>;
    readonly logsService?: Pick<LogsService, "record">;
    readonly webNotificationsService?: Pick<WebNotificationsService, "createAndBroadcast">;
    readonly fetchFn?: typeof fetch;
}

export const WHALE_SCORING_DEPS_TOKEN = "WHALE_SCORING_DEPS_TOKEN";

@Injectable()
export class WhaleScoringService implements OnModuleInit, OnModuleDestroy {
    private schedulerTimer: ReturnType<typeof setInterval> | null = null;
    private lastRunAtMs = 0;
    private inFlightAll: Promise<TargetTrader[]> | null = null;
    private resolvedOptionalModels = false;
    private configModel?: Model<ConfigDocument>;
    private whaleTradeModel?: Model<WhaleTradeDocument>;
    private logsService?: Pick<LogsService, "record">;
    private webNotificationsService?: Pick<WebNotificationsService, "createAndBroadcast">;
    private readonly fetchFn: typeof fetch;

    constructor(
        @InjectModel(TargetModel.name)
        private readonly targetModel: Model<TargetDocument>,
        private readonly targetsService: TargetsService,
        private readonly eventsGateway: EventsGateway,
        @Optional()
        @Inject(ModuleRef)
        private readonly moduleRef?: ModuleRef,
        @Optional()
        @Inject(WHALE_SCORING_DEPS_TOKEN)
        deps?: WhaleScoringDeps
    ) {
        this.configModel = deps?.configModel;
        this.whaleTradeModel = deps?.whaleTradeModel;
        this.logsService = deps?.logsService;
        this.webNotificationsService = deps?.webNotificationsService;
        this.fetchFn = deps?.fetchFn ?? globalThis.fetch;
    }

    onModuleInit(): void {
        if (this.schedulerTimer) return;
        this.schedulerTimer = setInterval(() => {
            void this.runScheduledCheck();
        }, SCHEDULER_CHECK_INTERVAL_MS);
        unrefIntervalTimer(this.schedulerTimer);
    }

    onModuleDestroy(): void {
        if (this.schedulerTimer) {
            clearInterval(this.schedulerTimer);
            this.schedulerTimer = null;
        }
    }

    private resolveOptionalDependencies(): void {
        if (this.resolvedOptionalModels || !this.moduleRef) return;
        this.resolvedOptionalModels = true;

        if (!this.configModel) {
            try {
                this.configModel = this.moduleRef.get<Model<ConfigDocument>>(
                    getModelToken(ConfigModel.name),
                    { strict: false }
                );
            } catch {
                // ConfigModule absent du contexte de test
            }
        }
        if (!this.whaleTradeModel) {
            try {
                this.whaleTradeModel = this.moduleRef.get<Model<WhaleTradeDocument>>(
                    getModelToken(WhaleTradeModel.name),
                    { strict: false }
                );
            } catch {
                // WhaleTradesModule absent du contexte de test
            }
        }
        if (!this.logsService) {
            try {
                this.logsService = this.moduleRef.get<Pick<LogsService, "record">>(
                    LOGS_SERVICE_TOKEN,
                    { strict: false }
                );
            } catch {
                // LogsModule absent
            }
        }
        if (!this.webNotificationsService) {
            try {
                this.webNotificationsService = this.moduleRef.get<
                    Pick<WebNotificationsService, "createAndBroadcast">
                >(WEB_NOTIFICATIONS_SERVICE_TOKEN, { strict: false });
            } catch {
                // WebNotificationsModule absent
            }
        }
    }

    private async loadScoringConfig(): Promise<WhaleScoringConfig> {
        this.resolveOptionalDependencies();
        if (!this.configModel) {
            return DEFAULT_WHALE_SCORING_CONFIG;
        }
        const doc = await this.configModel.findOne({ key: "singleton" }).lean().exec();
        const raw = (doc as Record<string, unknown> | null)?.whaleScoringConfig;
        const parsed = WhaleScoringConfigSchema.safeParse({
            ...DEFAULT_WHALE_SCORING_CONFIG,
            ...(raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {}),
        });
        return parsed.success ? parsed.data : DEFAULT_WHALE_SCORING_CONFIG;
    }

    private async runScheduledCheck(): Promise<void> {
        try {
            const scoringCfg = await this.loadScoringConfig();
            if (!scoringCfg.enabled) return;
            const intervalMs = Math.max(5, scoringCfg.evaluationIntervalMinutes) * 60_000;
            if (Date.now() - this.lastRunAtMs < intervalMs) return;
            await this.evaluateAllTargets();
        } catch (err: unknown) {
            console.warn(
                "[WhaleScoring] Erreur cycle planifié:",
                err instanceof Error ? err.message : String(err)
            );
        }
    }

    async evaluateAllTargets(): Promise<TargetTrader[]> {
        if (this.inFlightAll) {
            return await this.inFlightAll;
        }
        const task = (async () => {
            this.lastRunAtMs = Date.now();
            const scoringCfg = await this.loadScoringConfig();
            const docs = await this.targetModel.find().lean().exec();
            const results: TargetTrader[] = [];
            for (const doc of docs) {
                const evaluated = await this.evaluateTargetDoc(
                    doc as unknown as Record<string, unknown>,
                    scoringCfg
                );
                results.push(evaluated);
            }
            return results;
        })().finally(() => {
            this.inFlightAll = null;
        });

        this.inFlightAll = task;
        return await task;
    }

    async evaluateTarget(id: string): Promise<TargetTrader> {
        this.resolveOptionalDependencies();
        const doc = await this.targetModel.findById(id).lean().exec();
        if (!doc) {
            throw new NotFoundException(`Baleine cible introuvable avec l'ID ${id}`);
        }
        const scoringCfg = await this.loadScoringConfig();
        return await this.evaluateTargetDoc(doc as unknown as Record<string, unknown>, scoringCfg);
    }

    private async evaluateTargetDoc(
        doc: Record<string, unknown>,
        scoringCfg: WhaleScoringConfig
    ): Promise<TargetTrader> {
        const targetId = String(doc._id ?? doc.id);
        const targetAddr = String(doc.address).toLowerCase();
        const queryUser =
            typeof doc.proxyAddress === "string" && doc.proxyAddress.trim().length > 0
                ? doc.proxyAddress.trim().toLowerCase()
                : targetAddr;

        const nowMs = Date.now();
        const cutoffMs = nowMs - scoringCfg.lookbackDays * 86_400_000;
        let samples = await this.fetchPolymarketResolvedPositions(queryUser, cutoffMs);
        if (samples === null) {
            samples = await this.loadFallbackWhaleTrades(targetAddr, cutoffMs);
        }

        const snapshot = computeWhaleScoringMetrics(samples, scoringCfg, nowMs);
        const shouldAutoDisable =
            scoringCfg.autoDisableUnderperforming &&
            snapshot.verdict === "UNDERPERFORMING" &&
            !doc.autoScoringExcluded &&
            Boolean(doc.enabled);

        const setPayload: Record<string, unknown> = {
            scoring: snapshot,
            ...(shouldAutoDisable ? { enabled: false } : {}),
        };

        const updatedDoc = await this.targetModel
            .findByIdAndUpdate(targetId, { $set: setPayload }, { returnDocument: "after" })
            .lean()
            .exec();
        const mapped = this.targetsService.mapRawTargetToTrader(
            updatedDoc ?? { ...doc, ...setPayload }
        );
        this.eventsGateway.broadcast("target:updated", mapped);

        if (shouldAutoDisable) {
            this.resolveOptionalDependencies();
            if (this.logsService) {
                await this.logsService
                    .record({
                        level: "WARN",
                        source: "API",
                        category: "WHALE_AUTO_DISABLED",
                        message: `Baleine ${mapped.alias} (${mapped.address}) désactivée automatiquement par le scoring (${snapshot.score.toFixed(1)}/100 — ${snapshot.failureReasons.join(", ")})`,
                    })
                    .catch(() => {});
            }
            if (this.webNotificationsService) {
                await this.webNotificationsService
                    .createAndBroadcast({
                        category: "TRADE",
                        severity: "warning",
                        title: `Baleine désactivée : ${mapped.alias}`,
                        body: `Score ${snapshot.score.toFixed(1)}/100 (${snapshot.verdict}) — ${snapshot.failureReasons.join(" ; ")}`,
                        targetAddress: mapped.address,
                        targetAlias: mapped.alias,
                        dedupKey: `whale_auto_disabled:${mapped.address}:${snapshot.evaluatedAt}`,
                    })
                    .catch(() => {});
            }
        }

        return mapped;
    }

    private async fetchPolymarketPositionsPage(
        userAddress: string,
        status: "CLOSED" | "REDEEMABLE",
        limit: number,
        cursor: string | null
    ): Promise<{ rows: unknown[]; hasMore: boolean; nextCursor: string | null } | null> {
        const params = new URLSearchParams({
            user: userAddress,
            status,
            sort_by: "TIMESTAMP",
            sort_direction: "DESC",
            limit: String(limit),
        });
        if (cursor) {
            params.set("cursor", cursor);
        }
        const url = `${POLYMARKET_DATA_API_V2_URL}/positions?${params.toString()}`;
        const res = await this.fetchFn(url, {
            signal: AbortSignal.timeout(5000),
        });
        if (!res.ok) return null;
        const json = (await res.json()) as unknown;
        const payload =
            json && typeof json === "object" && !Array.isArray(json)
                ? (json as {
                      data?: unknown[];
                      pagination?: {
                          has_more?: boolean;
                          next_cursor?: string | null;
                      };
                  })
                : null;
        const rows = Array.isArray(payload?.data) ? payload.data : [];
        const hasMore = payload?.pagination?.has_more === true;
        const nextCursor =
            typeof payload?.pagination?.next_cursor === "string" &&
            payload.pagination.next_cursor.length > 0
                ? payload.pagination.next_cursor
                : null;
        return { rows, hasMore, nextCursor };
    }

    private async fetchPolymarketClosedStatusPositions(
        userAddress: string,
        cutoffMs: number
    ): Promise<KeyedClosedTradeSample[] | null> {
        const samples: KeyedClosedTradeSample[] = [];
        try {
            let fetchedCount = 0;
            let cursor: string | null = null;
            while (fetchedCount < MAX_CLOSED_POSITIONS_TO_FETCH) {
                const pageLimit = Math.min(
                    CLOSED_POSITIONS_PAGE_LIMIT,
                    MAX_CLOSED_POSITIONS_TO_FETCH - fetchedCount
                );
                const page = await this.fetchPolymarketPositionsPage(
                    userAddress,
                    "CLOSED",
                    pageLimit,
                    cursor
                );
                if (!page) {
                    return fetchedCount === 0 ? null : samples;
                }
                if (page.rows.length === 0) break;

                fetchedCount += page.rows.length;
                let reachedCutoff = false;
                for (const row of page.rows) {
                    if (!row || typeof row !== "object") continue;
                    const item = row as Record<string, unknown>;
                    const closedAt = parseUnixTimestampMs(item.last_event_at);
                    if (closedAt <= 0) continue;
                    if (closedAt < cutoffMs) {
                        reachedCutoff = true;
                        continue;
                    }
                    const realizedPnlUsdc = parseFiniteNumber(item.realized_pnl);
                    if (realizedPnlUsdc === null) continue;
                    // Sur /v2/positions?status=CLOSED, total_cost_usdc vaut 0 (ou un reliquat sur les pertes).
                    const totalSize = parseFiniteNumber(item.total_size);
                    const avgPrice = parseFiniteNumber(item.avg_price);
                    const costUsdc =
                        totalSize !== null && totalSize > 0 && avgPrice !== null && avgPrice > 0
                            ? totalSize * avgPrice
                            : undefined;
                    const tokenId =
                        typeof item.token_id === "string" && item.token_id.length > 0
                            ? item.token_id
                            : undefined;
                    samples.push({
                        realizedPnlUsdc,
                        costUsdc,
                        closedAt,
                        tokenId,
                    });
                }

                if (
                    reachedCutoff ||
                    !page.hasMore ||
                    !page.nextCursor ||
                    page.nextCursor === cursor
                ) {
                    break;
                }
                cursor = page.nextCursor;
            }
            return samples;
        } catch {
            return null;
        }
    }

    private async fetchPolymarketRedeemableLossPositions(
        userAddress: string,
        cutoffMs: number
    ): Promise<KeyedClosedTradeSample[] | null> {
        const samples: KeyedClosedTradeSample[] = [];
        try {
            let scannedCount = 0;
            let cursor: string | null = null;
            while (
                scannedCount < MAX_REDEEMABLE_SCAN_TO_FETCH &&
                samples.length < MAX_CLOSED_POSITIONS_TO_FETCH
            ) {
                const pageLimit = Math.min(
                    REDEEMABLE_PAGE_LIMIT,
                    MAX_REDEEMABLE_SCAN_TO_FETCH - scannedCount
                );
                const page = await this.fetchPolymarketPositionsPage(
                    userAddress,
                    "REDEEMABLE",
                    pageLimit,
                    cursor
                );
                if (!page) {
                    return scannedCount === 0 ? null : samples;
                }
                if (page.rows.length === 0) break;

                scannedCount += page.rows.length;
                let reachedCutoff = false;
                for (const row of page.rows) {
                    if (!row || typeof row !== "object") continue;
                    const item = row as Record<string, unknown>;
                    const currentPrice = parseFiniteNumber(item.current_price);
                    // Sur /v2/positions?status=REDEEMABLE&sort_by=TIMESTAMP&sort_direction=DESC,
                    // les positions à current_price > 0 sont placées avant le bloc current_price === 0 :
                    // on ne déclenche donc reachedCutoff qu'une fois dans le bloc perdant (current_price === 0).
                    if (item.redeemable !== true || currentPrice !== 0) continue;

                    const closedAt = parseUnixTimestampMs(item.last_event_at);
                    if (closedAt <= 0) continue;
                    if (closedAt < cutoffMs) {
                        reachedCutoff = true;
                        continue;
                    }
                    const directTotalPnl = parseFiniteNumber(item.total_pnl);
                    const realizedPart = parseFiniteNumber(item.realized_pnl);
                    const unrealizedPart = parseFiniteNumber(item.unrealized_pnl);
                    const resolvedPnlUsdc =
                        directTotalPnl ??
                        (realizedPart !== null && unrealizedPart !== null
                            ? realizedPart + unrealizedPart
                            : null);
                    if (resolvedPnlUsdc === null || resolvedPnlUsdc >= 0) continue;

                    const totalCost = parseFiniteNumber(item.total_cost_usdc);
                    const totalSize = parseFiniteNumber(item.total_size);
                    const avgPrice = parseFiniteNumber(item.avg_price);
                    const costUsdc =
                        totalCost !== null && totalCost > 0
                            ? totalCost
                            : totalSize !== null &&
                                totalSize > 0 &&
                                avgPrice !== null &&
                                avgPrice > 0
                              ? totalSize * avgPrice
                              : undefined;
                    const tokenId =
                        typeof item.token_id === "string" && item.token_id.length > 0
                            ? item.token_id
                            : undefined;
                    samples.push({
                        realizedPnlUsdc: resolvedPnlUsdc,
                        costUsdc,
                        closedAt,
                        tokenId,
                    });
                    if (samples.length >= MAX_CLOSED_POSITIONS_TO_FETCH) break;
                }

                if (
                    reachedCutoff ||
                    !page.hasMore ||
                    !page.nextCursor ||
                    page.nextCursor === cursor
                ) {
                    break;
                }
                cursor = page.nextCursor;
            }
            return samples;
        } catch {
            return null;
        }
    }

    private async fetchPolymarketResolvedPositions(
        userAddress: string,
        cutoffMs: number
    ): Promise<ClosedTradeSample[] | null> {
        const [closedSamples, redeemableLosses] = await Promise.all([
            this.fetchPolymarketClosedStatusPositions(userAddress, cutoffMs),
            this.fetchPolymarketRedeemableLossPositions(userAddress, cutoffMs),
        ]);
        // Ne jamais scorer sur un jeu incomplet (pertes seules ou gains seuls) en cas d'erreur API.
        if (closedSamples === null || redeemableLosses === null) {
            return null;
        }

        const seenTokenIds = new Set<string>();
        const merged: ClosedTradeSample[] = [];
        for (const sample of [...closedSamples, ...redeemableLosses]) {
            if (sample.tokenId) {
                if (seenTokenIds.has(sample.tokenId)) continue;
                seenTokenIds.add(sample.tokenId);
            }
            merged.push({
                realizedPnlUsdc: sample.realizedPnlUsdc,
                costUsdc: sample.costUsdc,
                closedAt: sample.closedAt,
            });
        }
        return merged
            .sort((a, b) => b.closedAt - a.closedAt)
            .slice(0, MAX_CLOSED_POSITIONS_TO_FETCH);
    }

    private async loadFallbackWhaleTrades(
        targetAddress: string,
        cutoffMs: number
    ): Promise<ClosedTradeSample[]> {
        this.resolveOptionalDependencies();
        if (!this.whaleTradeModel || typeof this.whaleTradeModel.find !== "function") {
            return [];
        }
        try {
            const docs = await this.whaleTradeModel
                .find({
                    targetAddress,
                    resolutionStatus: { $in: ["RESOLVED_WIN", "RESOLVED_LOSS"] },
                    detectedAt: { $gte: cutoffMs },
                })
                .sort({ detectedAt: -1 })
                .limit(MAX_CLOSED_POSITIONS_TO_FETCH)
                .lean()
                .exec();

            return docs.map((d) => {
                const raw = d as unknown as Record<string, unknown>;
                const sizeUsdc = Number(raw.sizeUsdc ?? 0);
                const sizeShares = Number(raw.sizeShares ?? 0);
                const isWin = raw.resolutionStatus === "RESOLVED_WIN";
                const realizedPnlUsdc = isWin
                    ? Math.max(0, sizeShares - sizeUsdc)
                    : -Math.max(0, sizeUsdc);
                return {
                    realizedPnlUsdc,
                    costUsdc: sizeUsdc > 0 ? sizeUsdc : undefined,
                    closedAt: Number(raw.resolvedAt ?? raw.detectedAt ?? cutoffMs),
                };
            });
        } catch {
            return [];
        }
    }
}
