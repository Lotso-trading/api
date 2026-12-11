import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import type { HydratedDocument } from "mongoose";

export type UserSessionDocument = HydratedDocument<UserSessionModel>;

@Schema({ timestamps: true, collection: "user_sessions" })
export class UserSessionModel {
    @Prop({ type: String, required: true, trim: true })
    sessionId!: string;

    @Prop({ type: String, required: true, trim: true })
    userId!: string;

    @Prop({ type: String, required: true, trim: true })
    jti!: string;

    @Prop({ type: String, required: false, trim: true, default: null })
    ipAddress?: string | null;

    @Prop({ type: String, required: false, trim: true, default: null })
    userAgent?: string | null;

    @Prop({ type: Date, required: true, default: () => new Date() })
    lastSeenAt!: Date;

    @Prop({ type: Date, required: true })
    expiresAt!: Date;

    @Prop({ type: Date, required: false, default: null })
    revokedAt?: Date | null;

    createdAt?: Date;
    updatedAt?: Date;
}

export const UserSessionSchema = SchemaFactory.createForClass(UserSessionModel);

UserSessionSchema.index({ sessionId: 1 }, { unique: true });
UserSessionSchema.index({ jti: 1 }, { unique: true });
UserSessionSchema.index({ userId: 1, revokedAt: 1 });
UserSessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
