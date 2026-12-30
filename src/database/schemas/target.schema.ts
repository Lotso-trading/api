import type {
    MinTradeBehavior,
    OrderExecutionType,
    SellExitStrategy,
    SizeMultiplierTier,
    SizingMode,
    TargetCircuitBreakerState,
    TargetScoringSnapshot,
    TargetTraderStats,
} from "@lotso-trading/shared";
import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import type { HydratedDocument } from "mongoose";

export type TargetDocument = HydratedDocument<TargetModel>;

@Schema({ _id: false })
export class TargetStatsModel implements TargetTraderStats {
    @Prop({ required: true, default: 0 })
    totalCopiedTrades!: number;

    @Prop({ required: true, default: 0 })
    totalCopiedVolumeUsdc!: number;

    @Prop({ required: true, default: 0 })
    realizedPnlUsdc!: number;

    @Prop({ required: true, default: 0 })
    winRatePercent!: number;

    @Prop({ required: false, default: 0 })
    wonTrades?: number;

    @Prop({ required: false, default: 0 })
    lostTrades?: number;
}

const TargetStatsSchema = SchemaFactory.createForClass(TargetStatsModel);

@Schema({ _id: false })
export class TargetNotificationsModel {
    @Prop({ required: true, default: true })
    webEnabled!: boolean;

    @Prop({ required: true, default: true })
    discordEnabled!: boolean;

    @Prop({ required: true, default: true })
    notifyOnBuy!: boolean;

    @Prop({ required: true, default: true })
    notifyOnSell!: boolean;

    @Prop({ required: true, default: false })
    notifyOnReject!: boolean;

    @Prop({ required: true, default: true })
    notifyOnClose!: boolean;

    @Prop({ type: String, required: false })
    discordWebhookUrlEncrypted?: string;
}

export const TargetNotificationsSchema = SchemaFactory.createForClass(TargetNotificationsModel);

@Schema({ timestamps: true, collection: "targets" })
export class TargetModel {
    @Prop({ required: true, unique: true, index: true, lowercase: true, trim: true })
    address!: string;

    @Prop({ required: false, lowercase: true, trim: true })
    proxyAddress?: string;

    @Prop({ required: false, trim: true })
    username?: string;

    @Prop({ required: true, trim: true })
    alias!: string;

    @Prop({ required: true, default: true, index: true })
    enabled!: boolean;

    @Prop({ required: false })
    maxUsdcPerTrade?: number;

    @Prop({ required: true, default: 1.0 })
    weightMultiplier!: number;

    @Prop({ type: String, required: false })
    sizingModeOverride?: SizingMode;

    @Prop({ required: false })
    balancePercentPerTrade?: number;

    @Prop({ required: false })
    fixedAmountUsdc?: number;

    @Prop({ required: false })
    whaleProportionPercent?: number;

    @Prop({ required: false })
    maxSlippagePercent?: number;

    @Prop({ required: false })
    maxNegativeSlippagePercent?: number;

    @Prop({ required: false })
    rejectWhenOrderbookUnavailable?: boolean;

    @Prop({ required: false })
    maxExposureUsdc?: number;

    @Prop({ required: false })
    minTradeSizeUsdc?: number;

    @Prop({ type: String, required: false })
    minTradeBehavior?: MinTradeBehavior;

    @Prop({ required: false })
    minWhaleTradeUsdc?: number;

    @Prop({ required: false })
    buyCooldownSeconds?: number;

    @Prop({ required: false })
    allowMarketAccumulation?: boolean;

    @Prop({ required: false })
    copySellOrders?: boolean;

    @Prop({ type: String, required: false })
    sellExitStrategy?: SellExitStrategy;

    @Prop({ required: false })
    sellExitPercent?: number;

    @Prop({ required: false })
    autoRedeemEnabled?: boolean;

    @Prop({ required: false })
    minPrice?: number;

    @Prop({ required: false })
    maxPrice?: number;

    @Prop({ required: false })
    maxResolutionDays?: number;

    @Prop({ required: false })
    maxSignalAgeSeconds?: number;

    @Prop({ required: false })
    maxSpreadPoints?: number;

    @Prop({ required: false })
    minOrderbookLiquidityPercent?: number;

    @Prop({ required: false })
    maxConsecutiveTargetFailures?: number;

    @Prop({ required: false })
    targetFailureCooldownMinutes?: number;

    @Prop({ required: false })
    adaptiveMinPercent?: number;

    @Prop({ required: false })
    adaptiveMaxPercent?: number;

    @Prop({ required: false })
    adaptiveThresholdUsdc?: number;

    @Prop({ type: [Object], required: false })
    sizeTiers?: SizeMultiplierTier[];

    @Prop({ type: String, required: false })
    orderExecutionType?: OrderExecutionType;

    @Prop({ required: false })
    makerPostOnly?: boolean;

    @Prop({ required: false })
    makerPriceOffsetTicks?: number;

    @Prop({ required: false })
    makerRestTimeoutSeconds?: number;

    @Prop({ required: false })
    takeProfitPercent?: number;

    @Prop({ required: false })
    stopLossPercent?: number;

    @Prop({ required: false })
    trailingStopPercent?: number;

    @Prop({ required: false })
    maxHoldHours?: number;

    @Prop({ required: false, default: false })
    autoScoringExcluded?: boolean;

    @Prop({ required: false, default: false })
    simulationMode?: boolean;

    @Prop({ type: TargetNotificationsSchema, required: false })
    notifications?: TargetNotificationsModel;

    @Prop({ type: Object, required: false })
    circuitBreaker?: TargetCircuitBreakerState;

    @Prop({ type: Object, required: false })
    scoring?: TargetScoringSnapshot;

    @Prop({ type: TargetStatsSchema, default: () => ({}) })
    stats!: TargetStatsModel;
}

export const TargetSchema = SchemaFactory.createForClass(TargetModel);
