import type {
    MinTradeBehavior,
    RiskConfig,
    SellExitStrategy,
    SizingMode,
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
