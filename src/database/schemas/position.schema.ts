import type { PositionCloseReason } from "@lotso-trading/shared";
import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import type { HydratedDocument } from "mongoose";

export type PositionDocument = HydratedDocument<PositionModel>;

@Schema({ timestamps: true, collection: "positions" })
export class PositionModel {
    @Prop({ required: true, unique: true, index: true })
    positionId!: string;

    @Prop({ required: true, index: true })
    conditionId!: string;

    @Prop({ required: true, lowercase: true, trim: true, index: true })
    assetAddress!: string;

    @Prop({ required: true })
    marketSlug!: string;

    @Prop({ required: false, trim: true })
    eventSlug?: string;

    @Prop({ required: true })
    marketQuestion!: string;

    @Prop({ required: true })
    outcomeLabel!: string;

    @Prop({ required: false, trim: true })
    groupItemTitle?: string;

    @Prop({ required: false, trim: true })
    eventTitle?: string;

    @Prop({ required: false, type: [String] })
    outcomeOptions?: string[];

    @Prop({ required: false })
    endDate?: string;

    @Prop({ required: true, default: "OPEN", enum: ["OPEN", "CLOSED"], index: true })
    status!: "OPEN" | "CLOSED";

    @Prop({
        required: false,
        type: String,
        enum: [
            "RESOLVED_WIN",
            "RESOLVED_LOSS",
            "RESOLVED_CANCELLED",
            "WHALE_SELL",
            "MANUAL",
            "TAKE_PROFIT",
            "STOP_LOSS",
            "TRAILING_STOP",
            "MAX_HOLD",
        ],
    })
    closeReason?: PositionCloseReason;

    @Prop({ required: false })
    settledPayoutUsdc?: number;

    @Prop({ required: false })
    realizedPnlUsdc?: number;

    @Prop({ required: false })
    settleTxHash?: string;

    @Prop({ required: false, index: true })
    closedAt?: number;

    @Prop({ required: true })
    totalShares!: number;

    @Prop({ required: true })
    avgEntryPrice!: number;

    @Prop({ required: true })
    totalInvestedUsdc!: number;

    @Prop({ required: true })
    currentMarketPrice!: number;

    @Prop({ required: true, default: 0 })
    currentMarketValueUsdc!: number;

    @Prop({ required: true, default: 0 })
    unrealizedPnlUsdc!: number;

    @Prop({ required: true, default: 0 })
    unrealizedPnlPercent!: number;

    @Prop({ required: false })
    peakMarketPrice?: number;

    @Prop({ required: false })
    peakMarketPriceAt?: number;

    @Prop({ required: true, lowercase: true, trim: true, index: true })
    targetAddress!: string;

    @Prop({ required: true })
    openedAt!: number;

    @Prop({ required: true, index: true })
    updatedAt!: number;

    @Prop({ required: false, default: false, index: true })
    isDryRun?: boolean;
}

export const PositionSchema = SchemaFactory.createForClass(PositionModel);

// Index composé unique partiel : garantit une seule position OPEN par (conditionId, assetAddress, isDryRun)
// tout en autorisant une ré-entrée après une clôture (ex: WHALE_SELL) et l'isolation Live vs Dry-Run.
PositionSchema.index(
    { conditionId: 1, assetAddress: 1, isDryRun: 1 },
    { unique: true, partialFilterExpression: { status: "OPEN" } }
);
PositionSchema.index({ targetAddress: 1, updatedAt: -1 });
PositionSchema.index({ status: 1, isDryRun: 1, closedAt: -1, updatedAt: -1 });
PositionSchema.index({ isDryRun: 1, status: 1, totalShares: 1, updatedAt: -1 });
PositionSchema.index({
    status: 1,
    closeReason: 1,
    settleTxHash: 1,
    isDryRun: 1,
    updatedAt: -1,
});
