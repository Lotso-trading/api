import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import type { HydratedDocument } from "mongoose";

export type WhaleSnapshotDocument = HydratedDocument<WhaleSnapshotModel>;
export type WhaleSnapshotSource = "USER_PNL_SERIES" | "LIVE_SNAPSHOT";

@Schema({ timestamps: true, collection: "whale_snapshots" })
export class WhaleSnapshotModel {
    @Prop({ required: true, lowercase: true, trim: true, index: true })
    targetAddress!: string;

    @Prop({ required: true, lowercase: true, trim: true })
    walletAddress!: string;

    @Prop({ required: true, index: true })
    timestamp!: number;

    @Prop({ required: true, default: 0 })
    realizedPnlUsdc!: number;

    @Prop({ type: Number, required: false, default: null })
    unrealizedPnlUsdc?: number | null;

    @Prop({ required: true, default: 0 })
    totalPnlUsdc!: number;

    @Prop({ required: true, default: 0 })
    volumeUsdc!: number;

    @Prop({ required: true, default: 0 })
    tradeCount!: number;

    @Prop({ type: Number, required: false, default: null })
    positionsValueUsdc?: number | null;

    @Prop({ type: Number, required: false, default: null })
    biggestWinUsdc?: number | null;

    @Prop({
        required: true,
        type: String,
        enum: ["USER_PNL_SERIES", "LIVE_SNAPSHOT"],
        default: "USER_PNL_SERIES",
    })
    source!: WhaleSnapshotSource;
}

export const WhaleSnapshotSchema = SchemaFactory.createForClass(WhaleSnapshotModel);

WhaleSnapshotSchema.index({ targetAddress: 1, timestamp: 1 }, { unique: true });
WhaleSnapshotSchema.index({ targetAddress: 1, timestamp: -1 });
