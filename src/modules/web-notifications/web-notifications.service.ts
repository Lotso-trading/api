import {
    type ClosedPositionsTotals,
    DEFAULT_TARGET_NOTIFICATION_CONFIG,
    type ExecutedTrade,
    type NotificationPreferences,
    type OpenPosition,
    type TargetNotificationConfig,
    type TargetTrader,
    type WebNotification,
    type WebNotificationCategory,
    type WebNotificationSeverity,
    type WebNotificationsListResponse,
    type WebNotificationsQuery,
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
import { InjectModel } from "@nestjs/mongoose";
import type { Model } from "mongoose";
import { TARGETS_SERVICE_TOKEN } from "../../common/tokens/service.tokens.ts";
import { resolveEffectiveDryRun } from "../../common/utils/execution-mode.util.ts";
import { sanitizeLogPayload } from "../../common/utils/log-sanitizer.util.ts";
import { buildPaginatedResponse, normalizePagination } from "../../common/utils/pagination.util.ts";
import {
    isMongoDuplicateKeyError,
    normalizeNotificationPreferences,
} from "../../common/utils/user-profile.util.ts";
import { type UserDocument, UserModel } from "../../database/schemas/user.schema.ts";
import {
    type WebNotificationDocument,
    WebNotificationModel,
} from "../../database/schemas/web-notification.schema.ts";
import { EventsGateway } from "../gateway/events.gateway.ts";
import { MetricsService } from "../metrics/metrics.service.ts";
import { PositionsService } from "../positions/positions.service.ts";
import { TargetsService } from "../targets/targets.service.ts";

const DAILY_SCHEDULER_INTERVAL_MS = 60_000;
const MAX_TITLE_LENGTH = 200;
const MAX_BODY_LENGTH = 2000;
const MAX_DEDUP_KEY_LENGTH = 200;
const MAX_ALIAS_LENGTH = 100;

export interface TargetNotificationContext {
    readonly alias?: string;
    readonly notifications?: Partial<TargetNotificationConfig>;
}

export interface CreateWebNotificationInput {
    readonly category: WebNotificationCategory;
    readonly severity: WebNotificationSeverity;
    readonly title: string;
    readonly body: string;
    readonly targetAddress?: string;
    readonly targetAlias?: string;
    readonly conditionId?: string;
    readonly isDryRun?: boolean;
    readonly dedupKey?: string;
    readonly metadata?: Record<string, unknown>;
    readonly targetNotifications?: Partial<TargetNotificationConfig>;
    readonly createdAt?: number;
}

export interface EvaluateDailyOptions {
    readonly dailySummaryEnabled?: boolean;
    readonly dailySummaryHourUtc?: number;
    readonly dailySummaryMinuteUtc?: number;
    readonly dailyGainAlertUsdc?: number;
    readonly dailyLossAlertUsdc?: number;
    readonly isDryRun?: boolean;
}

interface ResolvedDailyScheduleConfig {
    readonly dailySummaryEnabled: boolean;
    readonly dailySummaryHourUtc: number;
    readonly dailySummaryMinuteUtc: number;
    readonly dailyGainAlertUsdc: number;
    readonly dailyLossAlertUsdc: number;
}

function sanitizeBoundedText(value: string, maxLength: number): string {
    const sanitized = String(sanitizeLogPayload(value) ?? "").trim();
    if (sanitized.length <= maxLength) {
        return sanitized;
    }
    return sanitized.slice(0, maxLength);
}

function sanitizeMetadata(
    metadata: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
    if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
        return undefined;
    }
    const sanitized = sanitizeLogPayload(metadata);
    if (sanitized && typeof sanitized === "object" && !Array.isArray(sanitized)) {
        return sanitized as Record<string, unknown>;
    }
    return undefined;
}

function extractPlainObject(doc: unknown): Record<string, unknown> {
    if (doc && typeof doc === "object" && "toObject" in doc) {
        const candidate = doc as { toObject?: () => unknown };
        if (typeof candidate.toObject === "function") {
            return candidate.toObject() as Record<string, unknown>;
        }
    }
    return (doc ?? {}) as Record<string, unknown>;
}

function formatShortAddress(address?: string): string {
    const trimmed = address?.trim() ?? "";
    if (trimmed.length >= 10) {
        return `${trimmed.slice(0, 6)}...${trimmed.slice(-4)}`;
    }
    return trimmed || "Baleine";
}

function normalizeTargetNotifications(
    raw?: Partial<TargetNotificationConfig>
): TargetNotificationConfig {
    return {
        ...DEFAULT_TARGET_NOTIFICATION_CONFIG,
        ...(raw ?? {}),
    };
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

function pickEarliestSchedule(prefsList: readonly NotificationPreferences[]): {
    hourUtc: number;
    minuteUtc: number;
} {
    let bestHour = 21;
    let bestMinute = 0;
    let bestTotal = Number.POSITIVE_INFINITY;

    for (const prefs of prefsList) {
        if (!prefs.dailySummaryEnabled) continue;
        const total = prefs.dailySummaryHourUtc * 60 + prefs.dailySummaryMinuteUtc;
        if (total < bestTotal) {
            bestTotal = total;
            bestHour = prefs.dailySummaryHourUtc;
            bestMinute = prefs.dailySummaryMinuteUtc;
        }
    }

    if (!Number.isFinite(bestTotal) && prefsList[0]) {
        return {
            hourUtc: prefsList[0].dailySummaryHourUtc,
            minuteUtc: prefsList[0].dailySummaryMinuteUtc,
        };
    }

    return { hourUtc: bestHour, minuteUtc: bestMinute };
}

function pickMinPositiveThreshold(values: readonly number[]): number {
    let minVal = Number.POSITIVE_INFINITY;
    for (const val of values) {
        if (typeof val === "number" && Number.isFinite(val) && val > 0 && val < minVal) {
            minVal = val;
        }
    }
    return Number.isFinite(minVal) ? minVal : 0;
}

@Injectable()
export class WebNotificationsService implements OnModuleInit, OnModuleDestroy {
    private moduleRefResolved = false;
    private schedulerTimer: ReturnType<typeof setInterval> | null = null;
    private isEvaluatingDaily = false;
    private reEvaluateRequested = false;
    private pendingReEvaluationArgs: {
        nowMs: number;
        overrides?: EvaluateDailyOptions;
    } | null = null;

    constructor(
        @InjectModel(WebNotificationModel.name)
        private readonly notificationModel: Model<WebNotificationDocument>,
        @Optional()
        @InjectModel(UserModel.name)
        private readonly userModel?: Model<UserDocument>,
        @Optional()
        @Inject(EventsGateway)
        private readonly eventsGateway?: EventsGateway,
        @Optional()
        @Inject("WEB_NOTIFICATIONS_POSITIONS_OVERRIDE")
        private positionsService?: Pick<PositionsService, "getClosedSummary">,
        @Optional()
        @Inject("WEB_NOTIFICATIONS_METRICS_OVERRIDE")
        private metricsService?: Pick<MetricsService, "getMetrics">,
        @Optional()
        @Inject("WEB_NOTIFICATIONS_TARGETS_OVERRIDE")
        private targetsService?: Pick<TargetsService, "findByAddress">,
        @Optional()
        @Inject(ModuleRef)
        private readonly moduleRef?: ModuleRef
    ) {}

    private resolveModuleDependencies(): void {
        if (this.moduleRefResolved || !this.moduleRef) return;
        this.moduleRefResolved = true;

        if (!this.positionsService) {
            try {
                this.positionsService = this.moduleRef.get(PositionsService, { strict: false });
            } catch {
                // PositionsModule non monté dans ce contexte
            }
        }

        if (!this.metricsService) {
            try {
                this.metricsService = this.moduleRef.get(MetricsService, { strict: false });
            } catch {
                // MetricsModule non monté dans ce contexte
            }
        }

        if (!this.targetsService) {
            try {
                this.targetsService = this.moduleRef.get<Pick<TargetsService, "findByAddress">>(
                    TARGETS_SERVICE_TOKEN,
                    { strict: false }
                );
            } catch {
                try {
                    this.targetsService = this.moduleRef.get(TargetsService, { strict: false });
                } catch {
                    // TargetsModule non monté dans ce contexte
                }
            }
        }
    }

    onModuleInit(): void {
        this.resolveModuleDependencies();
        if (this.schedulerTimer === null) {
            this.schedulerTimer = setInterval(() => {
                void this.evaluateDailySummaryAndThresholds().catch((err: unknown) => {
                    console.warn(
                        "[WebNotificationsService] Échec du scheduler journalier:",
                        err instanceof Error ? err.message : String(err)
                    );
                });
            }, DAILY_SCHEDULER_INTERVAL_MS);
            unrefIntervalTimer(this.schedulerTimer);
        }
    }

    onModuleDestroy(): void {
        if (this.schedulerTimer !== null) {
            clearInterval(this.schedulerTimer);
            this.schedulerTimer = null;
        }
    }

    private async resolveTargetContext(
        targetAddress: string,
        provided?: TargetNotificationContext | TargetTrader | null
    ): Promise<TargetNotificationContext | undefined> {
        if (provided) {
            return provided;
        }
        this.resolveModuleDependencies();
        if (!this.targetsService || typeof this.targetsService.findByAddress !== "function") {
            return undefined;
        }
        try {
            const found = await this.targetsService.findByAddress(targetAddress);
            return found ?? undefined;
        } catch {
            return undefined;
        }
    }

    async createAndBroadcast(input: CreateWebNotificationInput): Promise<WebNotification | null> {
        if (input.targetNotifications && input.targetNotifications.webEnabled === false) {
            return null;
        }

        const dedupKey = input.dedupKey?.trim()
            ? input.dedupKey.trim().slice(0, MAX_DEDUP_KEY_LENGTH)
            : undefined;

        if (dedupKey && typeof this.notificationModel.findOne === "function") {
            const existing = await this.notificationModel.findOne({ dedupKey }).lean().exec();
            if (existing) {
                return null;
            }
        }

        const title = sanitizeBoundedText(input.title, MAX_TITLE_LENGTH) || "Notification";
        const body = sanitizeBoundedText(input.body, MAX_BODY_LENGTH) || title;
        const targetAddress = input.targetAddress?.trim()
            ? input.targetAddress.trim().toLowerCase()
            : undefined;
        const targetAlias = input.targetAlias?.trim()
            ? input.targetAlias.trim().slice(0, MAX_ALIAS_LENGTH)
            : undefined;
        const conditionId = input.conditionId?.trim() || undefined;
        const metadata = sanitizeMetadata(input.metadata);

        const createdAt =
            typeof input.createdAt === "number" &&
            Number.isFinite(input.createdAt) &&
            input.createdAt >= 0
                ? Math.floor(input.createdAt)
                : Date.now();
        const createdAtDate = new Date(createdAt);

        const payload: Record<string, unknown> = {
            category: input.category,
            severity: input.severity,
            title,
            body,
            ...(targetAddress !== undefined ? { targetAddress } : {}),
            ...(targetAlias !== undefined ? { targetAlias } : {}),
            ...(conditionId !== undefined ? { conditionId } : {}),
            ...(typeof input.isDryRun === "boolean" ? { isDryRun: input.isDryRun } : {}),
            ...(dedupKey !== undefined ? { dedupKey } : {}),
            ...(metadata !== undefined ? { metadata } : {}),
            readByUserIds: [],
            createdAt,
            createdAtDate,
        };

        let saved: unknown;
        try {
            saved = await this.notificationModel.create(payload);
        } catch (err: unknown) {
            if (dedupKey && isMongoDuplicateKeyError(err)) {
                return null;
            }
            throw err;
        }

        const notification = this.mapToWebNotification(extractPlainObject(saved));
        this.eventsGateway?.sendToUsers?.("notification:created", notification);
        return notification;
    }

    async notifyTradeEvent(
        trade: ExecutedTrade,
        target?: TargetNotificationContext | TargetTrader | null
    ): Promise<WebNotification | null> {
        const resolvedTarget = await this.resolveTargetContext(trade.targetAddress, target);
        const notifConfig = normalizeTargetNotifications(resolvedTarget?.notifications);
        if (!notifConfig.webEnabled) {
            return null;
        }

        const whaleLabel = resolvedTarget?.alias?.trim() || formatShortAddress(trade.targetAddress);
        const marketLabel =
            trade.marketQuestion?.trim() || trade.marketSlug?.trim() || trade.conditionId;
        const modeSuffix = trade.isDryRun ? " [SIMU]" : "";
        const outcome = trade.outcomeLabel?.trim() || "Issue";

        const baseMetadata: Record<string, unknown> = {
            tradeId: trade.id,
            detectedTradeId: trade.detectedTradeId,
            side: trade.side,
            status: trade.status,
            costUsdc: trade.costUsdc,
            shares: trade.shares,
            executedPrice: trade.executedPrice,
            ...(trade.rejectionCategory ? { rejectionCategory: trade.rejectionCategory } : {}),
        };

        if (trade.status === "FILLED") {
            if (trade.side === "BUY" && !notifConfig.notifyOnBuy) {
                return null;
            }
            if (trade.side === "SELL" && !notifConfig.notifyOnSell) {
                return null;
            }

            const actionLabel = trade.side === "BUY" ? "Achat copié" : "Vente copiée";
            return await this.createAndBroadcast({
                category: "TRADE",
                severity: "success",
                title: `${actionLabel} (${whaleLabel}) — ${trade.costUsdc.toFixed(2)} USDC`,
                body: `${trade.shares.toFixed(2)} parts "${outcome}" à ${trade.executedPrice.toFixed(3)} USDC sur ${marketLabel}${modeSuffix}`,
                targetAddress: trade.targetAddress,
                targetAlias: resolvedTarget?.alias,
                conditionId: trade.conditionId,
                isDryRun: trade.isDryRun,
                metadata: baseMetadata,
                targetNotifications: notifConfig,
            });
        }

        if (trade.status === "REJECTED") {
            if (!notifConfig.notifyOnReject) {
                return null;
            }

            const reason =
                trade.rejectionReason?.trim() || trade.rejectionCategory || "Règle de risque";
            return await this.createAndBroadcast({
                category: "TRADE",
                severity: "warning",
                title: `Trade rejeté (${whaleLabel}) — ${trade.side}`,
                body: `${marketLabel} (${reason})${modeSuffix}`,
                targetAddress: trade.targetAddress,
                targetAlias: resolvedTarget?.alias,
                conditionId: trade.conditionId,
                isDryRun: trade.isDryRun,
                metadata: {
                    ...baseMetadata,
                    ...(trade.rejectionReason ? { rejectionReason: trade.rejectionReason } : {}),
                },
                targetNotifications: notifConfig,
            });
        }

        if (trade.status === "FAILED") {
            const reason = trade.rejectionReason?.trim() || "Erreur d'exécution";
            return await this.createAndBroadcast({
                category: "ERROR",
                severity: "error",
                title: `Échec d'exécution (${whaleLabel}) — ${trade.side}`,
                body: `${marketLabel} (${reason})${modeSuffix}`,
                targetAddress: trade.targetAddress,
                targetAlias: resolvedTarget?.alias,
                conditionId: trade.conditionId,
                isDryRun: trade.isDryRun,
                metadata: baseMetadata,
                targetNotifications: notifConfig,
            });
        }

        return null;
    }

    async notifyPositionClosed(
        position: OpenPosition,
        target?: TargetNotificationContext | TargetTrader | null
    ): Promise<WebNotification | null> {
        const resolvedTarget = await this.resolveTargetContext(position.targetAddress, target);
        const notifConfig = normalizeTargetNotifications(resolvedTarget?.notifications);
        if (!notifConfig.webEnabled || !notifConfig.notifyOnClose) {
            return null;
        }

        const payout = position.settledPayoutUsdc ?? 0;
        const pnl =
            position.realizedPnlUsdc ?? Number((payout - position.totalInvestedUsdc).toFixed(2));
        const pnlSign = pnl >= 0 ? "+" : "";
        const whaleLabel =
            resolvedTarget?.alias?.trim() || formatShortAddress(position.targetAddress);
        const modeSuffix = position.isDryRun ? " [SIMU]" : "";

        let titlePrefix = "Position clôturée";
        let severity: WebNotificationSeverity = pnl > 0 ? "success" : pnl < 0 ? "warning" : "info";
        if (position.closeReason === "RESOLVED_WIN") {
            titlePrefix = "Position gagnante";
            severity = "success";
        } else if (position.closeReason === "RESOLVED_LOSS") {
            titlePrefix = "Position perdante";
            severity = "warning";
        } else if (position.closeReason === "RESOLVED_CANCELLED") {
            titlePrefix = "Position annulée 50/50";
            severity = "info";
        }

        return await this.createAndBroadcast({
            category: "POSITION",
            severity,
            title: `${titlePrefix} (${whaleLabel}) : ${pnlSign}${pnl.toFixed(2)} USDC`,
            body: `${position.marketQuestion} (${position.outcomeLabel}) • Mise ${position.totalInvestedUsdc.toFixed(2)} USDC → Payout ${payout.toFixed(2)} USDC${modeSuffix}`,
            targetAddress: position.targetAddress,
            targetAlias: resolvedTarget?.alias,
            conditionId: position.conditionId,
            isDryRun: position.isDryRun,
            metadata: {
                positionId: position.id,
                closeReason: position.closeReason,
                totalInvestedUsdc: position.totalInvestedUsdc,
                settledPayoutUsdc: payout,
                realizedPnlUsdc: pnl,
            },
            targetNotifications: notifConfig,
        });
    }

    async notifyPositionRedeemed(
        position: OpenPosition,
        txHash: string,
        target?: TargetNotificationContext | TargetTrader | null
    ): Promise<WebNotification | null> {
        const resolvedTarget = await this.resolveTargetContext(position.targetAddress, target);
        const notifConfig = normalizeTargetNotifications(resolvedTarget?.notifications);
        if (!notifConfig.webEnabled || !notifConfig.notifyOnClose) {
            return null;
        }

        const payout = position.settledPayoutUsdc ?? Number(position.totalShares.toFixed(2));
        const whaleLabel =
            resolvedTarget?.alias?.trim() || formatShortAddress(position.targetAddress);
        const modeSuffix = position.isDryRun ? " [SIMU]" : "";
        const isCancelled = position.closeReason === "RESOLVED_CANCELLED";

        return await this.createAndBroadcast({
            category: "POSITION",
            severity: "success",
            title: isCancelled
                ? `Remboursement 50/50 réclamé (${whaleLabel}) — +${payout.toFixed(2)} USDC`
                : `Gains réclamés (${whaleLabel}) — +${payout.toFixed(2)} USDC`,
            body: `${position.marketQuestion} (${position.outcomeLabel}) • Tx ${txHash}${modeSuffix}`,
            targetAddress: position.targetAddress,
            targetAlias: resolvedTarget?.alias,
            conditionId: position.conditionId,
            isDryRun: position.isDryRun,
            metadata: {
                positionId: position.id,
                txHash,
                settledPayoutUsdc: payout,
                closeReason: position.closeReason,
            },
            targetNotifications: notifConfig,
        });
    }

    private async loadDailyScheduleConfig(): Promise<ResolvedDailyScheduleConfig> {
        const fallback: ResolvedDailyScheduleConfig = {
            dailySummaryEnabled: true,
            dailySummaryHourUtc: 21,
            dailySummaryMinuteUtc: 0,
            dailyGainAlertUsdc: 0,
            dailyLossAlertUsdc: 0,
        };

        if (!this.userModel || typeof this.userModel.find !== "function") {
            return fallback;
        }

        try {
            const docs = await this.userModel
                .find({
                    isActive: true,
                    role: { $in: ["ADMIN", "OPERATOR"] },
                })
                .lean()
                .exec();

            if (!Array.isArray(docs) || docs.length === 0) {
                return fallback;
            }

            const adminPrefs: NotificationPreferences[] = [];
            const operatorPrefs: NotificationPreferences[] = [];

            for (const doc of docs) {
                if (doc.isActive === false) continue;
                const prefs = normalizeNotificationPreferences(doc.notificationPreferences);
                if (doc.role === "ADMIN") {
                    adminPrefs.push(prefs);
                } else if (doc.role === "OPERATOR") {
                    operatorPrefs.push(prefs);
                }
            }

            const scheduleSource = adminPrefs.length > 0 ? adminPrefs : operatorPrefs;
            if (scheduleSource.length === 0) {
                return fallback;
            }

            const dailySummaryEnabled = scheduleSource.some((p) => p.dailySummaryEnabled);
            const { hourUtc, minuteUtc } = pickEarliestSchedule(scheduleSource);

            const allPrefs = [...adminPrefs, ...operatorPrefs];
            const adminGain = pickMinPositiveThreshold(adminPrefs.map((p) => p.dailyGainAlertUsdc));
            const dailyGainAlertUsdc =
                adminGain > 0
                    ? adminGain
                    : pickMinPositiveThreshold(allPrefs.map((p) => p.dailyGainAlertUsdc));

            const adminLoss = pickMinPositiveThreshold(adminPrefs.map((p) => p.dailyLossAlertUsdc));
            const dailyLossAlertUsdc =
                adminLoss > 0
                    ? adminLoss
                    : pickMinPositiveThreshold(allPrefs.map((p) => p.dailyLossAlertUsdc));

            return {
                dailySummaryEnabled,
                dailySummaryHourUtc: hourUtc,
                dailySummaryMinuteUtc: minuteUtc,
                dailyGainAlertUsdc,
                dailyLossAlertUsdc,
            };
        } catch (err: unknown) {
            console.warn(
                "[WebNotificationsService] Lecture préférences utilisateur échouée:",
                err instanceof Error ? err.message : String(err)
            );
            return fallback;
        }
    }

    private async fetchDailyClosedSummary(
        startOfUtcDayMs: number
    ): Promise<ClosedPositionsTotals | null> {
        this.resolveModuleDependencies();
        if (this.positionsService && typeof this.positionsService.getClosedSummary === "function") {
            return await this.positionsService.getClosedSummary(startOfUtcDayMs);
        }

        if (this.metricsService && typeof this.metricsService.getMetrics === "function") {
            const metrics = await this.metricsService.getMetrics();
            const netPnl = Number(metrics.dailyRealizedPnlUsdc ?? 0);
            return {
                count: 0,
                totalInvested: 0,
                totalPayout: 0,
                totalGains: Math.max(netPnl, 0),
                totalLosses: netPnl < 0 ? Math.abs(netPnl) : 0,
                netPnl,
                totalShares: 0,
                avgEntryPrice: 0,
                winCount: 0,
                lossCount: 0,
                cancelledCount: 0,
                winRate: 0,
                roiPercent: 0,
            };
        }

        return null;
    }

    async evaluateDailySummaryAndThresholds(
        nowMs = Date.now(),
        overrides?: EvaluateDailyOptions
    ): Promise<WebNotification[]> {
        if (this.isEvaluatingDaily) {
            this.reEvaluateRequested = true;
            this.pendingReEvaluationArgs = { nowMs, overrides };
            return [];
        }
        this.isEvaluatingDaily = true;
        try {
            const now = new Date(nowMs);
            const year = now.getUTCFullYear();
            const month = String(now.getUTCMonth() + 1).padStart(2, "0");
            const day = String(now.getUTCDate()).padStart(2, "0");
            const dateKey = `${year}-${month}-${day}`;
            const startOfUtcDayMs = Date.UTC(year, now.getUTCMonth(), now.getUTCDate(), 0, 0, 0, 0);
            const currentMinuteOfDayUtc = now.getUTCHours() * 60 + now.getUTCMinutes();

            const [summary, prefs] = await Promise.all([
                this.fetchDailyClosedSummary(startOfUtcDayMs),
                this.loadDailyScheduleConfig(),
            ]);

            if (!summary) {
                return [];
            }

            const dailySummaryEnabled = overrides?.dailySummaryEnabled ?? prefs.dailySummaryEnabled;
            const dailySummaryHourUtc = overrides?.dailySummaryHourUtc ?? prefs.dailySummaryHourUtc;
            const dailySummaryMinuteUtc =
                overrides?.dailySummaryMinuteUtc ?? prefs.dailySummaryMinuteUtc;
            const dailyGainAlertUsdc = overrides?.dailyGainAlertUsdc ?? prefs.dailyGainAlertUsdc;
            const dailyLossAlertUsdc = overrides?.dailyLossAlertUsdc ?? prefs.dailyLossAlertUsdc;
            const isDryRun =
                overrides?.isDryRun ??
                (this.eventsGateway ? resolveEffectiveDryRun(this.eventsGateway) : undefined);

            const created: WebNotification[] = [];
            const modeSuffix = isDryRun ? " [SIMU]" : "";

            if (dailyGainAlertUsdc > 0 && summary.netPnl >= dailyGainAlertUsdc) {
                const gainNotif = await this.createAndBroadcast({
                    category: "DAILY_THRESHOLD",
                    severity: "success",
                    title: `Seuil de gain journalier atteint (+${summary.netPnl.toFixed(2)} USDC)`,
                    body: `Le PnL net du jour (${dateKey}) a atteint +${summary.netPnl.toFixed(2)} USDC (seuil configuré : +${dailyGainAlertUsdc.toFixed(2)} USDC).${modeSuffix}`,
                    dedupKey: `daily_gain_${dateKey}`,
                    isDryRun,
                    metadata: {
                        dateKey,
                        direction: "GAIN",
                        dailyPnlUsdc: summary.netPnl,
                        thresholdUsdc: dailyGainAlertUsdc,
                        count: summary.count,
                    },
                    createdAt: nowMs,
                });
                if (gainNotif) created.push(gainNotif);
            }

            if (dailyLossAlertUsdc > 0 && summary.netPnl <= -dailyLossAlertUsdc) {
                const lossNotif = await this.createAndBroadcast({
                    category: "DAILY_THRESHOLD",
                    severity: "error",
                    title: `Seuil de perte journalier atteint (${summary.netPnl.toFixed(2)} USDC)`,
                    body: `Le PnL net du jour (${dateKey}) a atteint ${summary.netPnl.toFixed(2)} USDC (seuil configuré : -${dailyLossAlertUsdc.toFixed(2)} USDC).${modeSuffix}`,
                    dedupKey: `daily_loss_${dateKey}`,
                    isDryRun,
                    metadata: {
                        dateKey,
                        direction: "LOSS",
                        dailyPnlUsdc: summary.netPnl,
                        thresholdUsdc: dailyLossAlertUsdc,
                        count: summary.count,
                    },
                    createdAt: nowMs,
                });
                if (lossNotif) created.push(lossNotif);
            }

            const scheduledMinuteOfDayUtc = dailySummaryHourUtc * 60 + dailySummaryMinuteUtc;
            if (dailySummaryEnabled && currentMinuteOfDayUtc >= scheduledMinuteOfDayUtc) {
                const pnlSign = summary.netPnl >= 0 ? "+" : "";
                const summarySeverity: WebNotificationSeverity =
                    summary.netPnl > 0 ? "success" : summary.netPnl < 0 ? "warning" : "info";
                const summaryNotif = await this.createAndBroadcast({
                    category: "DAILY_SUMMARY",
                    severity: summarySeverity,
                    title: `Bilan journalier (${dateKey}) : ${pnlSign}${summary.netPnl.toFixed(2)} USDC`,
                    body: `${summary.count} position(s) clôturée(s) aujourd'hui (${summary.winCount} gain(s), ${summary.lossCount} perte(s)) • Gains +${summary.totalGains.toFixed(2)} USDC / Pertes -${summary.totalLosses.toFixed(2)} USDC • Net ${pnlSign}${summary.netPnl.toFixed(2)} USDC${modeSuffix}`,
                    dedupKey: `daily_summary_${dateKey}`,
                    isDryRun,
                    metadata: {
                        dateKey,
                        dailyPnlUsdc: summary.netPnl,
                        count: summary.count,
                        winCount: summary.winCount,
                        lossCount: summary.lossCount,
                        cancelledCount: summary.cancelledCount ?? 0,
                        totalGainsUsdc: summary.totalGains,
                        totalLossesUsdc: summary.totalLosses,
                        totalInvestedUsdc: summary.totalInvested,
                        totalPayoutUsdc: summary.totalPayout,
                        winRatePercent: summary.winRate,
                    },
                    createdAt: nowMs,
                });
                if (summaryNotif) created.push(summaryNotif);
            }

            return created;
        } finally {
            this.isEvaluatingDaily = false;
            if (this.reEvaluateRequested) {
                const pending = this.pendingReEvaluationArgs;
                this.reEvaluateRequested = false;
                this.pendingReEvaluationArgs = null;
                void this.evaluateDailySummaryAndThresholds(
                    pending?.nowMs ?? Date.now(),
                    pending?.overrides
                ).catch((err: unknown) => {
                    console.warn(
                        "[WebNotificationsService] Ré-évaluation journalière différée ignorée:",
                        err instanceof Error ? err.message : String(err)
                    );
                });
            }
        }
    }

    async listForUser(
        userId: string,
        query: WebNotificationsQuery
    ): Promise<WebNotificationsListResponse> {
        const { page, limit, skip } = normalizePagination(query.page, query.limit, 20, 100);
        const filter: Record<string, unknown> = {};
        if (query.category) filter.category = query.category;
        if (query.severity) filter.severity = query.severity;
        if (query.unreadOnly === true) {
            filter.readByUserIds = { $ne: userId };
        }

        const [docs, total, unreadCount] = await Promise.all([
            this.notificationModel
                .find(filter)
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(limit)
                .lean()
                .exec(),
            this.notificationModel.countDocuments(filter).exec(),
            this.notificationModel.countDocuments({ readByUserIds: { $ne: userId } }).exec(),
        ]);

        return buildPaginatedResponse(
            docs.map((doc) => this.mapToWebNotification(doc, userId)),
            total,
            page,
            limit,
            { unreadCount }
        );
    }

    async markAsRead(userId: string, id: string): Promise<WebNotification> {
        const updated = await this.notificationModel
            .findByIdAndUpdate(
                id,
                { $addToSet: { readByUserIds: userId } },
                { returnDocument: "after" }
            )
            .lean()
            .exec();

        if (!updated) {
            throw new NotFoundException(`Notification introuvable avec l'ID ${id}`);
        }

        return this.mapToWebNotification(updated, userId);
    }

    async markAllAsRead(userId: string): Promise<{ updatedCount: number }> {
        const res = await this.notificationModel
            .updateMany(
                { readByUserIds: { $ne: userId } },
                { $addToSet: { readByUserIds: userId } }
            )
            .exec();

        return {
            updatedCount: res?.modifiedCount ?? 0,
        };
    }

    private mapToWebNotification(rawDoc: unknown, userId?: string): WebNotification {
        const doc = (rawDoc ?? {}) as Record<string, unknown>;
        const readByUserIds = Array.isArray(doc.readByUserIds) ? doc.readByUserIds.map(String) : [];
        const isRead = userId ? readByUserIds.includes(userId) : false;

        return {
            id: String(doc._id ?? doc.id ?? ""),
            category: doc.category as WebNotificationCategory,
            severity: doc.severity as WebNotificationSeverity,
            title: String(doc.title ?? ""),
            body: String(doc.body ?? ""),
            ...(typeof doc.targetAddress === "string" && doc.targetAddress.length > 0
                ? { targetAddress: doc.targetAddress }
                : {}),
            ...(typeof doc.targetAlias === "string" && doc.targetAlias.length > 0
                ? { targetAlias: doc.targetAlias }
                : {}),
            ...(typeof doc.conditionId === "string" && doc.conditionId.length > 0
                ? { conditionId: doc.conditionId }
                : {}),
            ...(typeof doc.isDryRun === "boolean" ? { isDryRun: doc.isDryRun } : {}),
            ...(typeof doc.dedupKey === "string" && doc.dedupKey.length > 0
                ? { dedupKey: doc.dedupKey }
                : {}),
            ...(doc.metadata && typeof doc.metadata === "object" && !Array.isArray(doc.metadata)
                ? { metadata: doc.metadata as Record<string, unknown> }
                : {}),
            isRead,
            createdAt: Number(doc.createdAt ?? Date.now()),
        };
    }
}
