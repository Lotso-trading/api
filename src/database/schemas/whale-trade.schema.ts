import type {
    RejectionCategory,
    TradeSide,
    WhaleTradeBotAction,
    WhaleTradeResolutionStatus,
} from "@lotso-trading/shared";
import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import type { HydratedDocument } from "mongoose";

export type WhaleTradeDocument = HydratedDocument<WhaleTradeModel>;

@Schema({ timestamps: true, collection: "whale_trades" })
export class WhaleTradeModel {
    @Prop({ required: true, unique: true, index: true })
    detectedTradeId!: string;

    @Prop({ required: true, lowercase: true, trim: true, index: true })
    targetAddress!: string;

    @Prop({ required: true, index: true })
    conditionId!: string;

    @Prop({ required: false, lowercase: true, trim: true })
    assetAddress?: string;

    @Prop({ required: false })
    marketSlug?: string;

    @Prop({ required: false, trim: true })
    eventSlug?: string;

    @Prop({ required: false })
    marketQuestion?: string;

    @Prop({ required: false })
    outcomeLabel?: string;

    @Prop({ required: false, trim: true })
    groupItemTitle?: string;

    @Prop({ required: false, trim: true })
    eventTitle?: string;

    @Prop({ required: false, type: [String] })
    outcomeOptions?: string[];

    @Prop({ required: false })
    endDate?: string;

    @Prop({ required: true, type: String, enum: ["BUY", "SELL"] })
    side!: TradeSide;

    @Prop({ required: true })
    price!: number;

    @Prop({ required: true })
    sizeShares!: number;

    @Prop({ required: true })
    sizeUsdc!: number;

    @Prop({ required: false, sparse: true, index: true })
    transactionHash?: string;

    @Prop({ required: true, index: true })
    detectedAt!: number;

    @Prop({
        required: true,
        type: String,
        enum: ["POLYMARKET_API", "POLYGON_RPC"],
        default: "POLYMARKET_API",
    })
    source!: "POLYMARKET_API" | "POLYGON_RPC";

    @Prop({ required: true, default: true, index: true })
    isDryRun!: boolean;

    @Prop({
        required: true,
        type: String,
        enum: ["REPLICATED", "REJECTED", "PAUSED", "SKIPPED_SELL"],
        index: true,
    })
    botAction!: WhaleTradeBotAction;

    @Prop({ required: false })
    botTradeId?: string;

    @Prop({ required: true, default: 0 })
    botCostUsdc!: number;

    @Prop({ required: true, default: 0 })
    botShares!: number;

    @Prop({ required: false })
    botExecutedPrice?: number;

    @Prop({ required: false })
    rejectionReason?: string;

    @Prop({
        required: false,
        type: String,
        enum: ["CAPITAL_BALANCE", "SLIPPAGE", "RISK_LIMITS", "COOLDOWN_PRICE", "OTHER"],
    })
    rejectionCategory?: RejectionCategory;

    @Prop({ required: true, default: 0 })
    intendedOrderUsdc!: number;

    @Prop({ required: true, default: 0 })
    intendedShares!: number;

    @Prop({ required: false })
    intendedPrice?: number;

    @Prop({
        required: true,
        type: String,
        enum: ["OPEN", "RESOLVED_WIN", "RESOLVED_LOSS", "RESOLVED_CANCELLED"],
        default: "OPEN",
        index: true,
    })
    resolutionStatus!: WhaleTradeResolutionStatus;

    @Prop({ required: false })
    resolvedOutcome?: string;

    @Prop({ required: false })
    payoutPricePerShare?: number;

    @Prop({ required: false })
    currentMarketPrice?: number;

    @Prop({ required: false })
    resolvedAt?: number;
}

export const WhaleTradeSchema = SchemaFactory.createForClass(WhaleTradeModel);

WhaleTradeSchema.index({ targetAddress: 1, detectedAt: -1 });
WhaleTradeSchema.index({ resolutionStatus: 1, conditionId: 1 });
WhaleTradeSchema.index({ isDryRun: 1, detectedAt: 1 });
WhaleTradeSchema.index({ resolutionStatus: 1, isDryRun: 1, detectedAt: -1 });
