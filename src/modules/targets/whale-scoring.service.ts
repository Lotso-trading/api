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

const POLYMARKET_DATA_API_URL = "https://data-api.polymarket.com";
const CLOSED_POSITIONS_PAGE_LIMIT = 50;
const MAX_CLOSED_POSITIONS_TO_FETCH = 500;
const SCHEDULER_CHECK_INTERVAL_MS = 60_000;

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
        let samples = await this.fetchPolymarketClosedPositions(queryUser, cutoffMs);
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

    private async fetchPolymarketClosedPositions(
        userAddress: string,
        cutoffMs: number
    ): Promise<ClosedTradeSample[] | null> {
        const samples: ClosedTradeSample[] = [];
        try {
            let offset = 0;
            while (offset < MAX_CLOSED_POSITIONS_TO_FETCH) {
                const url = `${POLYMARKET_DATA_API_URL}/closed-positions?user=${encodeURIComponent(
                    userAddress
                )}&sortBy=TIMESTAMP&sortDirection=DESC&limit=${CLOSED_POSITIONS_PAGE_LIMIT}&offset=${offset}`;
                const res = await this.fetchFn(url, {
                    signal: AbortSignal.timeout(5000),
                });
                if (!res.ok) {
                    return offset === 0 ? null : samples;
                }
                const json = (await res.json()) as unknown;
                const rows = Array.isArray(json)
                    ? json
                    : Array.isArray((json as { data?: unknown[] })?.data)
                      ? (json as { data: unknown[] }).data
                      : [];
                if (rows.length === 0) break;

                let reachedCutoff = false;
                for (const row of rows) {
                    if (!row || typeof row !== "object") continue;
                    const item = row as Record<string, unknown>;
                    const rawTs = Number(item.timestamp ?? item.closedAt ?? 0);
                    const closedAt =
                        Number.isFinite(rawTs) && rawTs > 0
                            ? rawTs < 10_000_000_000
                                ? rawTs * 1000
                                : rawTs
                            : 0;
                    if (closedAt <= 0) continue;
                    if (closedAt < cutoffMs) {
                        reachedCutoff = true;
                        continue;
                    }
                    const realizedPnlUsdc = Number(item.realizedPnl ?? item.pnl ?? 0);
                    const costUsdc = Number(item.totalBought ?? item.initialValue ?? 0);
                    if (!Number.isFinite(realizedPnlUsdc)) continue;
                    samples.push({
                        realizedPnlUsdc,
                        costUsdc: Number.isFinite(costUsdc) && costUsdc > 0 ? costUsdc : undefined,
                        closedAt,
                    });
                }

                if (reachedCutoff || rows.length < CLOSED_POSITIONS_PAGE_LIMIT) {
                    break;
                }
                offset += rows.length;
            }
            return samples;
        } catch {
            return null;
        }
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
