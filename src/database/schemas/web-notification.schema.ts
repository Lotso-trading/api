import type { WebNotificationCategory, WebNotificationSeverity } from "@lotso-trading/shared";
import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import { type HydratedDocument, Schema as MongooseSchema } from "mongoose";

export type WebNotificationDocument = HydratedDocument<WebNotificationModel>;

@Schema({ collection: "web_notifications" })
export class WebNotificationModel {
    @Prop({
        type: String,
        required: true,
        enum: ["DAILY_SUMMARY", "DAILY_THRESHOLD", "TRADE", "POSITION", "ERROR", "SECURITY"],
    })
    category!: WebNotificationCategory;

    @Prop({
        type: String,
        required: true,
        enum: ["info", "success", "warning", "error"],
    })
    severity!: WebNotificationSeverity;

    @Prop({ type: String, required: true, trim: true, maxlength: 200 })
    title!: string;

    @Prop({ type: String, required: true, trim: true, maxlength: 2000 })
    body!: string;

    @Prop({ type: String, required: false, lowercase: true, trim: true })
    targetAddress?: string;

    @Prop({ type: String, required: false, trim: true, maxlength: 100 })
    targetAlias?: string;

    @Prop({ type: String, required: false, trim: true })
    conditionId?: string;

    @Prop({ type: Boolean, required: false })
    isDryRun?: boolean;

    @Prop({ type: String, required: false, trim: true, maxlength: 200 })
    dedupKey?: string;

    @Prop({ type: MongooseSchema.Types.Mixed, required: false })
    metadata?: Record<string, unknown>;

    @Prop({ type: [String], required: true, default: [] })
    readByUserIds!: string[];

    @Prop({ type: Number, required: true, default: () => Date.now() })
    createdAt!: number;

    @Prop({ type: Date, required: true, default: () => new Date() })
    createdAtDate!: Date;
}

export const WebNotificationSchema = SchemaFactory.createForClass(WebNotificationModel);

WebNotificationSchema.index({ createdAt: -1 });
WebNotificationSchema.index({ category: 1, createdAt: -1 });
WebNotificationSchema.index({ dedupKey: 1 }, { unique: true, sparse: true });
WebNotificationSchema.index({ createdAtDate: 1 }, { expireAfterSeconds: 30 * 86400 });
