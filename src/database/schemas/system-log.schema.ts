import type { SystemLogLevel, SystemLogSource } from "@lotso-trading/shared";
import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import { type HydratedDocument, Schema as MongooseSchema } from "mongoose";

export type SystemLogDocument = HydratedDocument<SystemLogModel>;

@Schema({ collection: "system_logs" })
export class SystemLogModel {
    @Prop({
        type: String,
        required: true,
        enum: ["DEBUG", "INFO", "WARN", "ERROR", "CRITICAL"],
    })
    level!: SystemLogLevel;

    @Prop({
        type: String,
        required: true,
        enum: ["API", "BOT", "AUTH", "TRADING", "SYSTEM"],
    })
    source!: SystemLogSource;

    @Prop({ type: String, required: true, trim: true, maxlength: 100 })
    category!: string;

    @Prop({ type: String, required: true, maxlength: 4000 })
    message!: string;

    @Prop({ type: MongooseSchema.Types.Mixed, required: false })
    details?: Record<string, unknown>;

    @Prop({ type: String, required: false, maxlength: 4000 })
    stack?: string;

    @Prop({ type: String, required: false, trim: true })
    actorUserId?: string;

    @Prop({ type: String, required: false, trim: true, maxlength: 64 })
    actorUsername?: string;

    @Prop({ type: String, required: false, lowercase: true, trim: true })
    targetAddress?: string;

    @Prop({ type: String, required: false, trim: true })
    conditionId?: string;

    @Prop({ type: String, required: false, trim: true, maxlength: 128 })
    requestId?: string;

    @Prop({ type: Number, required: true, default: () => Date.now() })
    createdAt!: number;

    @Prop({ type: Date, required: true, default: () => new Date() })
    createdAtDate!: Date;
}

export const SystemLogSchema = SchemaFactory.createForClass(SystemLogModel);

SystemLogSchema.index({ createdAt: -1 });
SystemLogSchema.index({ level: 1, createdAt: -1 });
SystemLogSchema.index({ source: 1, createdAt: -1 });
SystemLogSchema.index({ category: 1, createdAt: -1 });
SystemLogSchema.index({ createdAtDate: 1 }, { expireAfterSeconds: 30 * 86400 });
