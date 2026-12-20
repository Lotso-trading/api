import {
    DEFAULT_RISK_CONFIG,
    DEFAULT_WHALE_SCORING_CONFIG,
    type MinTradeBehavior,
    type OrderExecutionType,
    type RiskConfig,
    type SellExitStrategy,
    type SizeMultiplierTier,
    type SizingMode,
    type UpdateRiskConfigInput,
    WhaleScoringConfigSchema,
} from "@lotso-trading/shared";
import { BadRequestException, Injectable, type OnModuleInit } from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import type { Model } from "mongoose";
import { type ConfigDocument, ConfigModel } from "../../database/schemas/config.schema.ts";
import { EventsGateway } from "../gateway/events.gateway.ts";
import { MetricsService } from "../metrics/metrics.service.ts";

const EDITABLE_CONFIG_FIELDS = [
    "sizingMode",
    "balancePercentPerTrade",
    "fixedTradeAmountUsdc",
    "whaleProportionPercent",
    "maxSlippagePercent",
    "maxNegativeSlippagePercent",
    "rejectWhenOrderbookUnavailable",
    "maxCapPerTradeUsdc",
    "maxExposurePerMarketUsdc",
    "maxExposurePerTargetUsdc",
    "minCashReserveUsdc",
    "minTradeSizeUsdc",
    "minTradeBehavior",
    "minWhaleTradeUsdc",
    "buyCooldownSeconds",
    "maxOpenPositions",
    "maxDailyLossUsdc",
    "maxResolutionDays",
    "maxSignalAgeSeconds",
    "maxSpreadPoints",
    "minOrderbookLiquidityPercent",
    "maxConsecutiveTargetFailures",
    "targetFailureCooldownMinutes",
    "allowMarketAccumulation",
    "allowExitsWhilePaused",
    "minPrice",
    "maxPrice",
    "copySellOrders",
    "sellExitStrategy",
    "sellExitPercent",
    "autoRedeemEnabled",
    "hybridClobSellEnabled",
    "hybridClobSellMinPrice",
    "expiredPositionReleaseMinutes",
    "adaptiveMinPercent",
    "adaptiveMaxPercent",
    "adaptiveThresholdUsdc",
    "sizeTiers",
    "dynamicSizingEnabled",
    "dynamicMinMultiplier",
    "dynamicMaxMultiplier",
    "lossReductionPercent",
    "lossGraceCount",
    "winBoostPercent",
    "winGraceCount",
    "maxWinBoostSteps",
    "orderExecutionType",
    "makerPostOnly",
    "makerPriceOffsetTicks",
    "makerRestTimeoutSeconds",
    "takeProfitPercent",
    "stopLossPercent",
    "trailingStopPercent",
    "maxHoldHours",
    "dryRun",
    "simulatedBalanceUsdc",
    "maxAllocatedCapitalUsdc",
    "profitReinvestmentPercent",
    "isBotRunning",
] as const;

@Injectable()
export class BotConfigService implements OnModuleInit {
    private isBotOnlineState = false;
    private configuredDryRun: boolean | null = null;
    private botRuntimeDryRun: boolean | null = null;

    constructor(
        @InjectModel(ConfigModel.name)
        private readonly configModel: Model<ConfigDocument>,
        private readonly eventsGateway: EventsGateway,
        private readonly metricsService: MetricsService
    ) {
        this.eventsGateway.onBotPresenceChange?.(async (isOnline: boolean) => {
            const presenceChanged = this.isBotOnlineState !== isOnline;
            this.isBotOnlineState = isOnline;
            if (!isOnline) {
                this.botRuntimeDryRun = null;
            }
            if (!presenceChanged) {
                return;
            }
            const cfg = await this.getConfig();
            this.emitDashboardConfigUpdate(cfg);
        });

        this.eventsGateway.onBotDryRunChange?.(async (dryRun: boolean | null) => {
            const changed = this.botRuntimeDryRun !== dryRun;
            this.botRuntimeDryRun = dryRun;
            if (!changed) {
                return;
            }
            const cfg = await this.getConfig();
            this.emitDashboardConfigUpdate(cfg);
            if (typeof this.metricsService?.broadcastMetrics === "function") {
                await this.metricsService.broadcastMetrics();
            }
        });
    }

    private emitDashboardConfigUpdate(cfg: RiskConfig): void {
        const gateway = this.eventsGateway as unknown as {
            sendToDashboards?: (event: string, payload: unknown) => void;
            broadcast: (event: string, payload: unknown) => void;
        };
        if (typeof gateway.sendToDashboards === "function") {
            gateway.sendToDashboards("config:updated", cfg);
            return;
        }
        gateway.broadcast("config:updated", cfg);
    }

    async onModuleInit(): Promise<void> {
        if (typeof this.configModel?.findOne !== "function") {
            return;
        }
        await this.getConfig();
    }

    isBotOnline(): boolean {
        return this.isBotOnlineState || this.eventsGateway.isBotConnected();
    }

    setBotOnline(isOnline: boolean): void {
        this.isBotOnlineState = isOnline;
    }

    getEffectiveDryRun(): boolean {
        return (
            this.configuredDryRun ??
            this.eventsGateway.getConfiguredDryRun?.() ??
            this.botRuntimeDryRun ??
            this.eventsGateway.getBotDryRun?.() ??
            true
        );
    }

    async recordHeartbeat(
        version?: string,
        dryRun?: boolean,
        liveBalanceUsdc?: number
    ): Promise<void> {
        const wasBotOnline = this.isBotOnlineState;
        const previousEffectiveDryRun = this.getEffectiveDryRun();
        const previousBotRuntimeDryRun = this.botRuntimeDryRun;
        this.setBotOnline(true);
        if (typeof version === "string" && version.trim()) {
            this.eventsGateway.setBotVersion(version);
        }
        if (typeof dryRun === "boolean") {
            this.botRuntimeDryRun = dryRun;
            this.eventsGateway.setBotDryRun?.(dryRun);
        }

        let liveBalanceUpdated = false;
        if (
            !this.getEffectiveDryRun() &&
            typeof liveBalanceUsdc === "number" &&
            Number.isFinite(liveBalanceUsdc) &&
            liveBalanceUsdc >= 0 &&
            typeof this.configModel?.updateOne === "function"
        ) {
            const roundedLive = Math.round(liveBalanceUsdc * 100) / 100;
            const existingDoc =
                typeof this.configModel?.findOne === "function"
                    ? await this.configModel.findOne({ key: "singleton" }).lean().exec()
                    : null;

            const setPayload: Record<string, number> = {
                liveBalanceUsdc: roundedLive,
            };
            const existingInitial =
                typeof existingDoc?.liveInitialCapitalUsdc === "number"
                    ? existingDoc.liveInitialCapitalUsdc
                    : 0;
            if (existingInitial <= 0 && roundedLive > 0) {
                setPayload.liveInitialCapitalUsdc = roundedLive;
            }

            if (
                existingDoc?.liveBalanceUsdc !== roundedLive ||
                setPayload.liveInitialCapitalUsdc !== undefined
            ) {
                await this.configModel.updateOne({ key: "singleton" }, { $set: setPayload }).exec();
                liveBalanceUpdated = true;
            }
        }

        const presenceChanged = !wasBotOnline;
        const botDryRunChanged = typeof dryRun === "boolean" && previousBotRuntimeDryRun !== dryRun;
        const effectiveDryRunChanged = previousEffectiveDryRun !== this.getEffectiveDryRun();

        if (presenceChanged || botDryRunChanged || effectiveDryRunChanged || liveBalanceUpdated) {
            const cfg = await this.getConfig();
            this.emitDashboardConfigUpdate(cfg);
        }

        if (
            (effectiveDryRunChanged || liveBalanceUpdated) &&
            typeof this.metricsService?.broadcastMetrics === "function"
        ) {
            await this.metricsService.broadcastMetrics();
        }
    }

    async recordShutdown(): Promise<void> {
        this.setBotOnline(false);
        this.botRuntimeDryRun = null;
        this.eventsGateway.setBotDryRun?.(null);
        const cfg = await this.getConfig();
        this.emitDashboardConfigUpdate(cfg);
    }

    private mapToRiskConfig(doc: Record<string, unknown> | null | undefined): RiskConfig {
        const parsedScoring = WhaleScoringConfigSchema.safeParse({
            ...DEFAULT_WHALE_SCORING_CONFIG,
            ...(doc?.whaleScoringConfig && typeof doc.whaleScoringConfig === "object"
                ? (doc.whaleScoringConfig as Record<string, unknown>)
                : {}),
        });

        return {
            sizingMode: (doc?.sizingMode as SizingMode) ?? DEFAULT_RISK_CONFIG.sizingMode,
            balancePercentPerTrade: Number(
                doc?.balancePercentPerTrade ?? DEFAULT_RISK_CONFIG.balancePercentPerTrade
            ),
            fixedTradeAmountUsdc: Number(
                doc?.fixedTradeAmountUsdc ?? DEFAULT_RISK_CONFIG.fixedTradeAmountUsdc
            ),
            whaleProportionPercent: Number(
                doc?.whaleProportionPercent ?? DEFAULT_RISK_CONFIG.whaleProportionPercent
            ),
            maxSlippagePercent: Number(
                doc?.maxSlippagePercent ?? DEFAULT_RISK_CONFIG.maxSlippagePercent
            ),
            maxNegativeSlippagePercent: Number(
                doc?.maxNegativeSlippagePercent ?? DEFAULT_RISK_CONFIG.maxNegativeSlippagePercent
            ),
            rejectWhenOrderbookUnavailable: Boolean(
                doc?.rejectWhenOrderbookUnavailable ??
                    DEFAULT_RISK_CONFIG.rejectWhenOrderbookUnavailable
            ),
            maxCapPerTradeUsdc: Number(
                doc?.maxCapPerTradeUsdc ?? DEFAULT_RISK_CONFIG.maxCapPerTradeUsdc
            ),
            maxExposurePerMarketUsdc: Number(
                doc?.maxExposurePerMarketUsdc ?? DEFAULT_RISK_CONFIG.maxExposurePerMarketUsdc
            ),
            maxExposurePerTargetUsdc: Number(
                doc?.maxExposurePerTargetUsdc ?? DEFAULT_RISK_CONFIG.maxExposurePerTargetUsdc
            ),
            minCashReserveUsdc: Number(
                doc?.minCashReserveUsdc ?? DEFAULT_RISK_CONFIG.minCashReserveUsdc
            ),
            minTradeSizeUsdc: Number(doc?.minTradeSizeUsdc ?? DEFAULT_RISK_CONFIG.minTradeSizeUsdc),
            minTradeBehavior:
                (doc?.minTradeBehavior as MinTradeBehavior) ?? DEFAULT_RISK_CONFIG.minTradeBehavior,
            minWhaleTradeUsdc: Number(
                doc?.minWhaleTradeUsdc ?? DEFAULT_RISK_CONFIG.minWhaleTradeUsdc
            ),
            buyCooldownSeconds: Number(
                doc?.buyCooldownSeconds ?? DEFAULT_RISK_CONFIG.buyCooldownSeconds
            ),
            maxOpenPositions: Number(doc?.maxOpenPositions ?? DEFAULT_RISK_CONFIG.maxOpenPositions),
            maxDailyLossUsdc: Number(doc?.maxDailyLossUsdc ?? DEFAULT_RISK_CONFIG.maxDailyLossUsdc),
            maxResolutionDays: Number(
                doc?.maxResolutionDays ?? DEFAULT_RISK_CONFIG.maxResolutionDays
            ),
            maxSignalAgeSeconds: Number(
                doc?.maxSignalAgeSeconds ?? DEFAULT_RISK_CONFIG.maxSignalAgeSeconds
            ),
            maxSpreadPoints: Number(doc?.maxSpreadPoints ?? DEFAULT_RISK_CONFIG.maxSpreadPoints),
            minOrderbookLiquidityPercent: Number(
                doc?.minOrderbookLiquidityPercent ??
                    DEFAULT_RISK_CONFIG.minOrderbookLiquidityPercent
            ),
            maxConsecutiveTargetFailures: Number(
                doc?.maxConsecutiveTargetFailures ??
                    DEFAULT_RISK_CONFIG.maxConsecutiveTargetFailures
            ),
            targetFailureCooldownMinutes: Number(
                doc?.targetFailureCooldownMinutes ??
                    DEFAULT_RISK_CONFIG.targetFailureCooldownMinutes
            ),
            allowMarketAccumulation: Boolean(
                doc?.allowMarketAccumulation ?? DEFAULT_RISK_CONFIG.allowMarketAccumulation
            ),
            allowExitsWhilePaused: Boolean(
                doc?.allowExitsWhilePaused ?? DEFAULT_RISK_CONFIG.allowExitsWhilePaused
            ),
            minPrice: Number(doc?.minPrice ?? DEFAULT_RISK_CONFIG.minPrice),
            maxPrice: Number(doc?.maxPrice ?? DEFAULT_RISK_CONFIG.maxPrice),
            copySellOrders: Boolean(doc?.copySellOrders ?? DEFAULT_RISK_CONFIG.copySellOrders),
            sellExitStrategy:
                (doc?.sellExitStrategy as SellExitStrategy) ?? DEFAULT_RISK_CONFIG.sellExitStrategy,
            sellExitPercent: Number(doc?.sellExitPercent ?? DEFAULT_RISK_CONFIG.sellExitPercent),
            autoRedeemEnabled: Boolean(
                doc?.autoRedeemEnabled ?? DEFAULT_RISK_CONFIG.autoRedeemEnabled
            ),
            hybridClobSellEnabled: Boolean(
                doc?.hybridClobSellEnabled ?? DEFAULT_RISK_CONFIG.hybridClobSellEnabled
            ),
            hybridClobSellMinPrice: Number(
                doc?.hybridClobSellMinPrice ?? DEFAULT_RISK_CONFIG.hybridClobSellMinPrice
            ),
            expiredPositionReleaseMinutes: Number(
                doc?.expiredPositionReleaseMinutes ??
                    DEFAULT_RISK_CONFIG.expiredPositionReleaseMinutes
            ),
            whaleScoringConfig: parsedScoring.success
                ? parsedScoring.data
                : DEFAULT_WHALE_SCORING_CONFIG,
            adaptiveMinPercent: Number(
                doc?.adaptiveMinPercent ?? DEFAULT_RISK_CONFIG.adaptiveMinPercent
            ),
            adaptiveMaxPercent: Number(
                doc?.adaptiveMaxPercent ?? DEFAULT_RISK_CONFIG.adaptiveMaxPercent
            ),
            adaptiveThresholdUsdc: Number(
                doc?.adaptiveThresholdUsdc ?? DEFAULT_RISK_CONFIG.adaptiveThresholdUsdc
            ),
            sizeTiers: Array.isArray(doc?.sizeTiers)
                ? (doc.sizeTiers as SizeMultiplierTier[])
                : DEFAULT_RISK_CONFIG.sizeTiers,
            dynamicSizingEnabled: Boolean(
                doc?.dynamicSizingEnabled ?? DEFAULT_RISK_CONFIG.dynamicSizingEnabled
            ),
            dynamicMinMultiplier: Number(
                doc?.dynamicMinMultiplier ?? DEFAULT_RISK_CONFIG.dynamicMinMultiplier
            ),
            dynamicMaxMultiplier: Number(
                doc?.dynamicMaxMultiplier ?? DEFAULT_RISK_CONFIG.dynamicMaxMultiplier
            ),
            lossReductionPercent: Number(
                doc?.lossReductionPercent ?? DEFAULT_RISK_CONFIG.lossReductionPercent
            ),
            lossGraceCount: Number(doc?.lossGraceCount ?? DEFAULT_RISK_CONFIG.lossGraceCount),
            winBoostPercent: Number(doc?.winBoostPercent ?? DEFAULT_RISK_CONFIG.winBoostPercent),
            winGraceCount: Number(doc?.winGraceCount ?? DEFAULT_RISK_CONFIG.winGraceCount),
            maxWinBoostSteps: Number(doc?.maxWinBoostSteps ?? DEFAULT_RISK_CONFIG.maxWinBoostSteps),
            orderExecutionType:
                (doc?.orderExecutionType as OrderExecutionType) ??
                DEFAULT_RISK_CONFIG.orderExecutionType,
            makerPostOnly: Boolean(doc?.makerPostOnly ?? DEFAULT_RISK_CONFIG.makerPostOnly),
            makerPriceOffsetTicks: Number(
                doc?.makerPriceOffsetTicks ?? DEFAULT_RISK_CONFIG.makerPriceOffsetTicks
            ),
            makerRestTimeoutSeconds: Number(
                doc?.makerRestTimeoutSeconds ?? DEFAULT_RISK_CONFIG.makerRestTimeoutSeconds
            ),
            takeProfitPercent: Number(
                doc?.takeProfitPercent ?? DEFAULT_RISK_CONFIG.takeProfitPercent
            ),
            stopLossPercent: Number(doc?.stopLossPercent ?? DEFAULT_RISK_CONFIG.stopLossPercent),
            trailingStopPercent: Number(
                doc?.trailingStopPercent ?? DEFAULT_RISK_CONFIG.trailingStopPercent
            ),
            maxHoldHours: Number(doc?.maxHoldHours ?? DEFAULT_RISK_CONFIG.maxHoldHours),
            // Mode d'exécution piloté par la configuration persistée en MongoDB (`configs.dryRun`)
            dryRun: this.getEffectiveDryRun(),
            simulatedBalanceUsdc: Number(
                doc?.simulatedBalanceUsdc ?? DEFAULT_RISK_CONFIG.simulatedBalanceUsdc
            ),
            maxAllocatedCapitalUsdc: Number(
                doc?.maxAllocatedCapitalUsdc ?? DEFAULT_RISK_CONFIG.maxAllocatedCapitalUsdc
            ),
            profitReinvestmentPercent: Number(
                doc?.profitReinvestmentPercent ?? DEFAULT_RISK_CONFIG.profitReinvestmentPercent
            ),
            isBotRunning: Boolean(doc?.isBotRunning ?? DEFAULT_RISK_CONFIG.isBotRunning),
            isBotOnline: this.isBotOnline(),
        };
    }

    async getConfig(): Promise<RiskConfig> {
        let doc = await this.configModel.findOne({ key: "singleton" }).lean().exec();
        if (!doc) {
            const created = new this.configModel({
                key: "singleton",
                ...DEFAULT_RISK_CONFIG,
                dryRun: DEFAULT_RISK_CONFIG.dryRun,
            });
            const saved = await created.save();
            doc = saved.toObject();
        }

        if (typeof doc?.dryRun === "boolean") {
            this.configuredDryRun = doc.dryRun;
            this.eventsGateway.setConfiguredDryRun?.(doc.dryRun);
        }

        return this.mapToRiskConfig(doc as unknown as Record<string, unknown>);
    }

    async updateConfig(dto: UpdateRiskConfigInput): Promise<RiskConfig> {
        const current = await this.getConfig();

        const nextMinPrice = dto.minPrice ?? current.minPrice;
        const nextMaxPrice = dto.maxPrice ?? current.maxPrice;
        if (nextMinPrice >= nextMaxPrice) {
            throw new BadRequestException(
                `La cote minimale (${nextMinPrice}) doit être strictement inférieure à la cote maximale (${nextMaxPrice}).`
            );
        }

        const nextAdaptiveMin = dto.adaptiveMinPercent ?? current.adaptiveMinPercent;
        const nextAdaptiveMax = dto.adaptiveMaxPercent ?? current.adaptiveMaxPercent;
        if (nextAdaptiveMin > nextAdaptiveMax) {
            throw new BadRequestException(
                `adaptiveMinPercent (${nextAdaptiveMin}) doit être <= adaptiveMaxPercent (${nextAdaptiveMax}).`
            );
        }

        const setFields: Record<string, unknown> = {};
        for (const key of EDITABLE_CONFIG_FIELDS) {
            const val = dto[key];
            if (val !== undefined) {
                setFields[key] = val;
            }
        }
        if (dto.whaleScoringConfig !== undefined) {
            setFields.whaleScoringConfig = WhaleScoringConfigSchema.parse({
                ...DEFAULT_WHALE_SCORING_CONFIG,
                ...current.whaleScoringConfig,
                ...dto.whaleScoringConfig,
            });
        }

        const updated =
            Object.keys(setFields).length > 0
                ? await this.configModel
                      .findOneAndUpdate(
                          { key: "singleton" },
                          { $set: setFields },
                          { returnDocument: "after" }
                      )
                      .lean()
                      .exec()
                : await this.configModel.findOne({ key: "singleton" }).lean().exec();

        const nextConfiguredDryRun =
            typeof updated?.dryRun === "boolean"
                ? updated.dryRun
                : dto.dryRun !== undefined
                  ? dto.dryRun
                  : undefined;
        if (typeof nextConfiguredDryRun === "boolean") {
            this.configuredDryRun = nextConfiguredDryRun;
            this.eventsGateway.setConfiguredDryRun?.(nextConfiguredDryRun);
        }

        const result = this.mapToRiskConfig(updated as unknown as Record<string, unknown>);
        this.eventsGateway.broadcast("config:updated", result);

        if (
            current.dryRun !== result.dryRun &&
            typeof this.metricsService?.broadcastMetrics === "function"
        ) {
            await this.metricsService.broadcastMetrics();
        }

        return result;
    }

    async adjustVirtualWallet(
        action: "DEPOSIT" | "WITHDRAW",
        amountUsdc: number
    ): Promise<{ success: boolean; simulatedBalanceUsdc: number; availableCashUsdc: number }> {
        if (!this.getEffectiveDryRun()) {
            throw new BadRequestException(
                "L'ajustement du portefeuille virtuel est désactivé lorsque le bot fonctionne en mode LIVE réel."
            );
        }
        if (amountUsdc <= 0) {
            throw new BadRequestException("Le montant doit être strictement supérieur à zéro.");
        }

        const currentConfig = await this.getConfig();
        const metrics = await this.metricsService.getMetrics();

        if (action === "WITHDRAW") {
            const maxAllowedWithdrawal = metrics.availableCashUsdc;
            if (amountUsdc > maxAllowedWithdrawal) {
                throw new BadRequestException(
                    `Retrait refusé : solde libre insuffisant (${amountUsdc.toFixed(2)} $ demandé > ${maxAllowedWithdrawal.toFixed(2)} $ disponible). Des fonds sont actuellement engagés dans des marchés.`
                );
            }
        }

        const currentSimulated = currentConfig.simulatedBalanceUsdc ?? 1000.0;
        const newSimulatedBalance =
            action === "DEPOSIT"
                ? Math.round((currentSimulated + amountUsdc) * 100) / 100
                : Math.round(Math.max(0, currentSimulated - amountUsdc) * 100) / 100;

        await this.updateConfig({ simulatedBalanceUsdc: newSimulatedBalance });
        const updatedMetrics = await this.metricsService.broadcastMetrics();

        return {
            success: true,
            simulatedBalanceUsdc: newSimulatedBalance,
            availableCashUsdc: updatedMetrics.availableCashUsdc,
        };
    }
}
