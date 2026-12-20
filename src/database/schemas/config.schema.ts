import {
    DEFAULT_WHALE_SCORING_CONFIG,
    type MinTradeBehavior,
    type OrderExecutionType,
    type RiskConfig,
    type SellExitStrategy,
    type SizeMultiplierTier,
    type SizingMode,
    type WhaleScoringConfig,
} from "@lotso-trading/shared";
import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import type { HydratedDocument } from "mongoose";

export type ConfigDocument = HydratedDocument<ConfigModel>;

@Schema({ timestamps: true, collection: "configs" })
export class ConfigModel implements Omit<RiskConfig, "isBotOnline"> {
    @Prop({ required: true, default: "singleton", unique: true })
    key!: string;

    @Prop({ type: String, required: true, default: "PERCENT_BALANCE" })
    sizingMode!: SizingMode;

    @Prop({ required: true, default: 0.03 })
    balancePercentPerTrade!: number;

    @Prop({ required: true, default: 10.0 })
    fixedTradeAmountUsdc!: number;

    @Prop({ required: true, default: 10.0 })
    whaleProportionPercent!: number;

    @Prop({ required: true, default: 2.0 })
    maxSlippagePercent!: number;

    @Prop({ required: true, default: 5.0 })
    maxNegativeSlippagePercent!: number;

    @Prop({ required: true, default: false })
    rejectWhenOrderbookUnavailable!: boolean;

    @Prop({ required: true, default: 50.0 })
    maxCapPerTradeUsdc!: number;

    @Prop({ required: true, default: 150.0 })
    maxExposurePerMarketUsdc!: number;

    @Prop({ required: true, default: 300.0 })
    maxExposurePerTargetUsdc!: number;

    @Prop({ required: true, default: 5.0 })
    minCashReserveUsdc!: number;

    @Prop({ required: false, default: 2.0 })
    minTradeSizeUsdc!: number;

    @Prop({ type: String, required: true, default: "CLAMP_TO_MIN" })
    minTradeBehavior!: MinTradeBehavior;

    @Prop({ required: true, default: 0 })
    minWhaleTradeUsdc!: number;

    @Prop({ required: true, default: 60 })
    buyCooldownSeconds!: number;

    @Prop({ required: true, default: 0 })
    maxOpenPositions!: number;

    @Prop({ required: true, default: 0 })
    maxDailyLossUsdc!: number;

    @Prop({ required: true, default: 0 })
    maxResolutionDays!: number;

    @Prop({ required: true, default: true })
    allowMarketAccumulation!: boolean;

    @Prop({ required: true, default: true })
    allowExitsWhilePaused!: boolean;

    @Prop({ required: true, default: 0.05 })
    minPrice!: number;

    @Prop({ required: true, default: 0.9 })
    maxPrice!: number;

    @Prop({ required: true, default: true })
    copySellOrders!: boolean;

    @Prop({ type: String, required: true, default: "FULL_EXIT" })
    sellExitStrategy!: SellExitStrategy;

    @Prop({ required: true, default: 100 })
    sellExitPercent!: number;

    @Prop({ required: true, default: true })
    autoRedeemEnabled!: boolean;

    @Prop({ required: true, default: true })
    hybridClobSellEnabled!: boolean;

    @Prop({ required: true, default: 0.99 })
    hybridClobSellMinPrice!: number;

    @Prop({ required: true, default: 60 })
    expiredPositionReleaseMinutes!: number;

    @Prop({ required: true, default: 0 })
    maxSignalAgeSeconds!: number;

    @Prop({ required: true, default: 0 })
    maxSpreadPoints!: number;

    @Prop({ required: true, default: 0 })
    minOrderbookLiquidityPercent!: number;

    @Prop({ required: true, default: 3 })
    maxConsecutiveTargetFailures!: number;

    @Prop({ required: true, default: 30 })
    targetFailureCooldownMinutes!: number;

    @Prop({ type: Object, required: true, default: () => ({ ...DEFAULT_WHALE_SCORING_CONFIG }) })
    whaleScoringConfig!: WhaleScoringConfig;

    @Prop({ required: true, default: 5.0 })
    adaptiveMinPercent!: number;

    @Prop({ required: true, default: 20.0 })
    adaptiveMaxPercent!: number;

    @Prop({ required: true, default: 250.0 })
    adaptiveThresholdUsdc!: number;

    @Prop({ type: [Object], required: true, default: [] })
    sizeTiers!: SizeMultiplierTier[];

    @Prop({ required: true, default: false })
    dynamicSizingEnabled!: boolean;

    @Prop({ required: true, default: 0.4 })
    dynamicMinMultiplier!: number;

    @Prop({ required: true, default: 1.5 })
    dynamicMaxMultiplier!: number;

    @Prop({ required: true, default: 20 })
    lossReductionPercent!: number;

    @Prop({ required: true, default: 2 })
    lossGraceCount!: number;

    @Prop({ required: true, default: 10 })
    winBoostPercent!: number;

    @Prop({ required: true, default: 3 })
    winGraceCount!: number;

    @Prop({ required: true, default: 5 })
    maxWinBoostSteps!: number;

    @Prop({ type: String, required: true, default: "FAK" })
    orderExecutionType!: OrderExecutionType;

    @Prop({ required: true, default: true })
    makerPostOnly!: boolean;

    @Prop({ required: true, default: 0 })
    makerPriceOffsetTicks!: number;

    @Prop({ required: true, default: 30 })
    makerRestTimeoutSeconds!: number;

    @Prop({ required: true, default: 0 })
    takeProfitPercent!: number;

    @Prop({ required: true, default: 0 })
    stopLossPercent!: number;

    @Prop({ required: true, default: 0 })
    trailingStopPercent!: number;

    @Prop({ required: true, default: 0 })
    maxHoldHours!: number;

    @Prop({ required: true, default: true })
    dryRun!: boolean;

    @Prop({ required: true, default: 1000.0 })
    simulatedBalanceUsdc!: number;

    @Prop({ required: true, default: 0 })
    maxAllocatedCapitalUsdc!: number;

    @Prop({ required: true, default: 50.0 })
    profitReinvestmentPercent!: number;

    @Prop({ required: true, default: true })
    isBotRunning!: boolean;

    @Prop({ required: false })
    discordWebhookUrl?: string;

    @Prop({ required: false })
    peakRealizedPnlUsdc?: number;

    @Prop({ required: false })
    liveBalanceUsdc?: number;

    @Prop({ required: false })
    liveInitialCapitalUsdc?: number;

    @Prop({ required: false })
    livePeakRealizedPnlUsdc?: number;
}

export const ConfigSchema = SchemaFactory.createForClass(ConfigModel);
