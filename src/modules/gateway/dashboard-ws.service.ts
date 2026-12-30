import {
    AddTargetInputSchema,
    type PerformanceDashboardQueryParsed,
    PerformanceDashboardQuerySchema,
    type PerformanceDashboardResponse,
    PeriodSummaryQuerySchema,
    TradesQuerySchema,
    UpdateRiskConfigInputSchema,
    UpdateTargetInputSchema,
    WalletDepositInputSchema,
    WalletWithdrawInputSchema,
} from "@lotso-trading/shared";
import {
    ForbiddenException,
    Injectable,
    type OnModuleDestroy,
    type OnModuleInit,
    Optional,
} from "@nestjs/common";
import { z } from "zod";
import { ParseObjectIdPipe } from "../../common/pipes/parse-object-id.pipe.ts";
import { TargetsPeriodStatsQuerySchema } from "../../common/utils/targets-period-stats.util.ts";
import { OfficialWhalePnlQuerySchema } from "../../common/utils/whale-snapshots.util.ts";
import { BotConfigService } from "../config/config.service.ts";
import { PerformanceHistoryQuerySchema } from "../metrics/metrics.controller.ts";
import { type GlobalMetrics, MetricsService } from "../metrics/metrics.service.ts";
import {
    ClosedPositionsOptionalQuerySchema,
    ClosedSummaryQuerySchema,
} from "../positions/dto/positions-query.schema.ts";
import { PositionsService } from "../positions/positions.service.ts";
import { SystemService } from "../system/system.service.ts";
import { TargetsService } from "../targets/targets.service.ts";
import { TradesService } from "../trades/trades.service.ts";
import { WhaleTradesService } from "../whale-trades/whale-trades.service.ts";
import { EventsGateway } from "./events.gateway.ts";

const TargetIdPayloadSchema = z.object({
    id: z.string().trim().min(1),
});

const TargetUpdatePayloadSchema = UpdateTargetInputSchema.and(
    z.object({
        id: z.string().trim().min(1),
    })
);

const DashboardSubscribeSchema = z
    .object({
        overviewActive: z.boolean().optional(),
        performanceDashboard: PerformanceDashboardQuerySchema.optional(),
        since24h: z.coerce.number().int().min(1).optional(),
        sinceToday: z.coerce.number().int().min(1).optional(),
    })
    .default({});

type DashboardSubscribeParsed = z.infer<typeof DashboardSubscribeSchema>;

const METRICS_TRIGGER_EVENTS = new Set([
    "trade:created",
    "position:updated",
    "position:closed",
    "positions:cleared",
    "simulation:reset",
    "target:created",
    "target:deleted",
    "config:updated",
    "metrics:updated",
]);

const DASHBOARD_GRAPH_TRIGGER_EVENTS = new Set([
    "trade:created",
    "position:updated",
    "position:closed",
    "positions:cleared",
    "simulation:reset",
    "target:created",
    "target:deleted",
    "config:updated",
]);

const CLOSED_SUMMARY_TRIGGER_EVENTS = new Set([
    "position:closed",
    "position:redeemed",
    "simulation:reset",
]);

const TARGET_STATS_TRIGGER_EVENTS = new Set(["position:closed", "simulation:reset"]);

@Injectable()
export class DashboardWsService implements OnModuleInit, OnModuleDestroy {
    private readonly objectIdPipe = new ParseObjectIdPipe();
    private flushTimer: ReturnType<typeof setTimeout> | null = null;
    private isFlushing = false;
    private needsMetricsPush = false;
    private needsDashboardPush = false;
    private needsClosedSummariesPush = false;
    private needsClosedPositionsPush = false;
    private needsTargetsPush = false;
    private unsubscribeDashboardRefresh: (() => void) | null = null;

    constructor(
        private readonly eventsGateway: EventsGateway,
        private readonly systemService: SystemService,
        private readonly metricsService: MetricsService,
        private readonly targetsService: TargetsService,
        private readonly positionsService: PositionsService,
        private readonly tradesService: TradesService,
        private readonly configService: BotConfigService,
        @Optional()
        private readonly whaleTradesService?: WhaleTradesService
    ) {}

    onModuleInit(): void {
        this.registerAllHandlers();

        if (typeof this.metricsService?.onDashboardCacheRefreshed === "function") {
            this.unsubscribeDashboardRefresh = this.metricsService.onDashboardCacheRefreshed(() => {
                if (!this.eventsGateway.hasConnectedDashboards()) return;
                this.needsMetricsPush = true;
                this.needsDashboardPush = true;
                this.scheduleFlush();
            });
        }

        this.eventsGateway.onBroadcast((event: string, payload: unknown) => {
            if (!this.eventsGateway.hasConnectedDashboards()) return;

            let scheduled = false;
            if (METRICS_TRIGGER_EVENTS.has(event)) {
                const candidate = payload as Partial<GlobalMetrics> | undefined;
                const alreadyCompleteMetrics =
                    event === "metrics:updated" &&
                    typeof candidate?.totalPortfolioValueUsdc === "number";
                if (!alreadyCompleteMetrics) {
                    this.needsMetricsPush = true;
                    scheduled = true;
                }
            }

            if (DASHBOARD_GRAPH_TRIGGER_EVENTS.has(event)) {
                this.needsDashboardPush = true;
                scheduled = true;
            }

            if (CLOSED_SUMMARY_TRIGGER_EVENTS.has(event)) {
                this.needsClosedSummariesPush = true;
                this.needsClosedPositionsPush = true;
                scheduled = true;
            }

            if (TARGET_STATS_TRIGGER_EVENTS.has(event)) {
                this.needsTargetsPush = true;
                scheduled = true;
            }

            if (scheduled) {
                this.scheduleFlush();
            }
        });
    }

    onModuleDestroy(): void {
        if (this.unsubscribeDashboardRefresh) {
            this.unsubscribeDashboardRefresh();
            this.unsubscribeDashboardRefresh = null;
        }
        if (this.flushTimer !== null) {
            clearTimeout(this.flushTimer);
            this.flushTimer = null;
        }
    }

    private registerAllHandlers(): void {
        // --- Système & Versions ---
        this.eventsGateway.registerRpcHandler("system:versions", () =>
            this.systemService.getVersions()
        );

        // --- Métriques & Graphiques ---
        this.eventsGateway.registerRpcHandler("metrics:get", () =>
            this.metricsService.getMetrics()
        );

        this.eventsGateway.registerRpcHandler("metrics:performance-history", async (raw) => {
            const query = PerformanceHistoryQuerySchema.parse(raw ?? {});
            if (query.raw === "true") {
                return await this.metricsService.getPerformanceHistory();
            }
            return await this.metricsService.getPerformanceHistoryDownsampled(query.limit);
        });

        this.eventsGateway.registerRpcHandler("metrics:performance-dashboard", async (raw) => {
            const query = PerformanceDashboardQuerySchema.parse(raw ?? {});
            return await this.metricsService.getPerformanceDashboard(query);
        });

        this.eventsGateway.registerRpcHandler("metrics:period-summary", async (raw) => {
            const query = PeriodSummaryQuerySchema.parse(raw ?? {});
            return await this.metricsService.getPeriodSummary(query);
        });

        // --- Snapshots Officiels Baleines ---
        this.eventsGateway.registerRpcHandler("whale-snapshots:official-pnl", async (raw) => {
            const query = OfficialWhalePnlQuerySchema.parse(raw ?? {});
            if (!this.whaleTradesService) {
                return {
                    period: query.period,
                    targetAddress: query.targetAddress,
                    timeRange: { min: Date.now() - 3_600_000, max: Date.now() },
                    totalWhalesWithData: 0,
                    lastSyncedAt: null,
                    series: [],
                    whales: [],
                };
            }
            return await this.whaleTradesService.getOfficialWhalePnl(query);
        });

        // --- Cibles (Targets / Baleines) ---
        this.eventsGateway.registerRpcHandler("targets:list", () => this.targetsService.findAll());

        this.eventsGateway.registerRpcHandler("targets:period-stats", async (raw) => {
            const query = TargetsPeriodStatsQuerySchema.parse(raw ?? {});
            return await this.targetsService.getPeriodStats(query);
        });

        this.eventsGateway.registerRpcHandler(
            "targets:create",
            async (raw) => {
                const dto = AddTargetInputSchema.parse(raw);
                return await this.targetsService.create(dto);
            },
            { allowedRoles: ["ADMIN", "OPERATOR"] }
        );

        this.eventsGateway.registerRpcHandler(
            "targets:update",
            async (raw) => {
                const parsed = TargetUpdatePayloadSchema.parse(raw);
                const id = this.objectIdPipe.transform(parsed.id);
                const { id: _ignored, ...rest } = parsed;
                const dto = UpdateTargetInputSchema.parse(rest);
                return await this.targetsService.update(id, dto);
            },
            { allowedRoles: ["ADMIN", "OPERATOR"] }
        );

        this.eventsGateway.registerRpcHandler(
            "targets:delete",
            async (raw) => {
                const { id: rawId } = TargetIdPayloadSchema.parse(raw);
                const id = this.objectIdPipe.transform(rawId);
                const deleted = await this.targetsService.delete(id);
                return { deleted };
            },
            { allowedRoles: ["ADMIN", "OPERATOR"] }
        );

        // --- Positions Ouvertes & Clôturées ---
        this.eventsGateway.registerRpcHandler("positions:list", () =>
            this.positionsService.findAll()
        );

        this.eventsGateway.registerRpcHandler("positions:closed", () =>
            this.positionsService.findClosed()
        );

        this.eventsGateway.registerRpcHandler("positions:closed-summary", async (raw) => {
            const query = ClosedSummaryQuerySchema.parse(raw ?? {});
            return await this.positionsService.getClosedSummary(query.since);
        });

        this.eventsGateway.registerRpcHandler("positions:closed-paginated", async (raw) => {
            const query = ClosedPositionsOptionalQuerySchema.parse(raw ?? {});
            return await this.positionsService.findClosedPaginated({
                page: query.page ?? 1,
                limit: query.limit ?? 20,
                status: query.status ?? "ALL",
                since: query.since,
            });
        });

        this.eventsGateway.registerRpcHandler(
            "positions:sync-request",
            () => this.positionsService.requestPositionSync(),
            { allowedRoles: ["ADMIN", "OPERATOR"] }
        );

        // --- Trades ---
        this.eventsGateway.registerRpcHandler("trades:list", async (raw) => {
            const query = TradesQuerySchema.parse(raw ?? {});
            return await this.tradesService.findAll(query);
        });

        this.eventsGateway.registerRpcHandler(
            "trades:reset-simulation",
            () => this.tradesService.resetSimulation(),
            { allowedRoles: ["ADMIN", "OPERATOR"] }
        );

        // --- Configuration & Portefeuille Virtuel ---
        this.eventsGateway.registerRpcHandler("config:get", () => this.configService.getConfig());

        this.eventsGateway.registerRpcHandler(
            "config:update",
            async (raw, _socket, principal) => {
                if (
                    principal.role !== "user" ||
                    (principal.userRole !== "ADMIN" && principal.userRole !== "OPERATOR")
                ) {
                    throw new ForbiddenException(
                        "Privilèges insuffisants pour modifier la configuration."
                    );
                }
                const dto = UpdateRiskConfigInputSchema.parse(raw);
                if (dto.dryRun !== undefined) {
                    const current = await this.configService.getConfig();
                    if (dto.dryRun !== current.dryRun && principal.userRole !== "ADMIN") {
                        throw new ForbiddenException(
                            "Seul un administrateur peut basculer le mode global LIVE / Simulation."
                        );
                    }
                }
                return await this.configService.updateConfig(dto);
            },
            { allowedRoles: ["ADMIN", "OPERATOR"] }
        );

        this.eventsGateway.registerRpcHandler(
            "config:wallet-deposit",
            async (raw) => {
                const dto = WalletDepositInputSchema.parse(raw);
                return await this.configService.adjustVirtualWallet("DEPOSIT", dto.amountUsdc);
            },
            { allowedRoles: ["ADMIN", "OPERATOR"] }
        );

        this.eventsGateway.registerRpcHandler(
            "config:wallet-withdraw",
            async (raw) => {
                const dto = WalletWithdrawInputSchema.parse(raw);
                return await this.configService.adjustVirtualWallet("WITHDRAW", dto.amountUsdc);
            },
            { allowedRoles: ["ADMIN", "OPERATOR"] }
        );
    }

    private scheduleFlush(): void {
        if (this.flushTimer !== null) return;
        // Micro-coalescing (80ms) pour regrouper les rafales (trade:created + position:updated + position:closed)
        this.flushTimer = setTimeout(() => {
            this.flushTimer = null;
            void this.flushPendingPushes();
        }, 80);
    }

    private async flushPendingPushes(): Promise<void> {
        if (this.isFlushing || !this.eventsGateway.hasConnectedDashboards()) {
            this.needsMetricsPush = false;
            this.needsDashboardPush = false;
            this.needsClosedSummariesPush = false;
            this.needsClosedPositionsPush = false;
            this.needsTargetsPush = false;
            return;
        }

        this.isFlushing = true;
        try {
            const pushMetrics = this.needsMetricsPush;
            const pushDashboard = this.needsDashboardPush;
            const pushClosedSummaries = this.needsClosedSummariesPush;
            const pushClosedPositions = this.needsClosedPositionsPush;
            const pushTargets = this.needsTargetsPush;

            this.needsMetricsPush = false;
            this.needsDashboardPush = false;
            this.needsClosedSummariesPush = false;
            this.needsClosedPositionsPush = false;
            this.needsTargetsPush = false;

            const clients = this.eventsGateway.getDashboardClients();
            if (clients.length === 0) return;

            const tasks: Promise<void>[] = [];

            if (pushMetrics) {
                tasks.push(
                    this.metricsService
                        .getMetrics()
                        .then((metrics) => {
                            this.eventsGateway.sendToDashboards("metrics:updated", metrics);
                        })
                        .catch((err: unknown) => {
                            console.warn("[DashboardWs] Échec push metrics:updated:", err);
                        })
                );
            }

            if (pushClosedPositions) {
                tasks.push(
                    this.positionsService
                        .findClosed()
                        .then((closed) => {
                            this.eventsGateway.sendToDashboards("positions:closed-updated", closed);
                        })
                        .catch((err: unknown) => {
                            console.warn("[DashboardWs] Échec push positions:closed-updated:", err);
                        })
                );
            }

            if (pushTargets) {
                tasks.push(
                    this.targetsService
                        .findAll()
                        .then((targets) => {
                            this.eventsGateway.sendToDashboards("targets:updated-list", targets);
                        })
                        .catch((err: unknown) => {
                            console.warn("[DashboardWs] Échec push targets:updated-list:", err);
                        })
                );
            }

            const parsedSubscriptions = clients.map((client) => {
                const rawSub = client.subscription;
                const overviewActive = Boolean(rawSub?.overviewActive);
                const parsedDash = PerformanceDashboardQuerySchema.safeParse(
                    rawSub?.performanceDashboard ?? {}
                );
                const parsedSinceToday = z.coerce
                    .number()
                    .int()
                    .min(1)
                    .safeParse(rawSub?.sinceToday);
                return {
                    socket: client.socket,
                    sub: {
                        overviewActive,
                        ...(overviewActive
                            ? {
                                  performanceDashboard: parsedDash.success
                                      ? parsedDash.data
                                      : PerformanceDashboardQuerySchema.parse({}),
                              }
                            : {}),
                        ...(parsedSinceToday.success ? { sinceToday: parsedSinceToday.data } : {}),
                    } satisfies DashboardSubscribeParsed,
                };
            });

            if (pushClosedSummaries) {
                const nowMs = Date.now();
                const dayMs = 24 * 60 * 60 * 1000;
                const d = new Date(nowMs);
                const defaultStartOfDay = Date.UTC(
                    d.getUTCFullYear(),
                    d.getUTCMonth(),
                    d.getUTCDate(),
                    0,
                    0,
                    0,
                    0
                );

                const byTodayKey = new Map<number, Array<(typeof clients)[number]["socket"]>>();
                for (const item of parsedSubscriptions) {
                    const sinceToday = item.sub.sinceToday ?? defaultStartOfDay;
                    const group = byTodayKey.get(sinceToday);
                    if (group) group.push(item.socket);
                    else byTodayKey.set(sinceToday, [item.socket]);
                }

                tasks.push(
                    Promise.all([
                        this.positionsService.getClosedSummary(nowMs - dayMs),
                        this.positionsService.getClosedSummary(),
                    ])
                        .then(async ([totals24h, totalsAll]) => {
                            await Promise.all(
                                Array.from(byTodayKey.entries()).map(
                                    async ([sinceToday, sockets]) => {
                                        const totalsToday =
                                            await this.positionsService.getClosedSummary(
                                                sinceToday
                                            );
                                        for (const socket of sockets) {
                                            this.eventsGateway.sendToSocket(
                                                socket,
                                                "closed-summaries:updated",
                                                {
                                                    totals24h,
                                                    totalsToday,
                                                    totalsAll,
                                                }
                                            );
                                        }
                                    }
                                )
                            );
                        })
                        .catch((err: unknown) => {
                            console.warn("[DashboardWs] Échec push closed-summaries:updated:", err);
                        })
                );
            }

            if (pushDashboard) {
                const byFilterKey = new Map<
                    string,
                    {
                        query: PerformanceDashboardQueryParsed;
                        sockets: Array<(typeof clients)[number]["socket"]>;
                    }
                >();

                for (const { socket, sub } of parsedSubscriptions) {
                    if (!sub.overviewActive || !sub.performanceDashboard) continue;

                    const q = sub.performanceDashboard;
                    const key = JSON.stringify(q);
                    const bucket = byFilterKey.get(key);
                    if (bucket) {
                        bucket.sockets.push(socket);
                    } else {
                        byFilterKey.set(key, { query: q, sockets: [socket] });
                    }
                }

                for (const { query, sockets } of byFilterKey.values()) {
                    tasks.push(
                        this.metricsService
                            .getPerformanceDashboard(query)
                            .then((dash: PerformanceDashboardResponse) => {
                                for (const socket of sockets) {
                                    this.eventsGateway.sendToSocket(
                                        socket,
                                        "performance-dashboard:updated",
                                        dash
                                    );
                                }
                            })
                            .catch((err: unknown) => {
                                console.warn(
                                    "[DashboardWs] Échec push performance-dashboard:updated:",
                                    err
                                );
                            })
                    );
                }
            }

            await Promise.all(tasks);
        } finally {
            this.isFlushing = false;
            if (
                this.needsMetricsPush ||
                this.needsDashboardPush ||
                this.needsClosedSummariesPush ||
                this.needsClosedPositionsPush ||
                this.needsTargetsPush
            ) {
                this.scheduleFlush();
            }
        }
    }
}
