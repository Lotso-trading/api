import type { NotificationPreferences, UserRole } from "@lotso-trading/shared";
import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import type { HydratedDocument } from "mongoose";

export type UserDocument = HydratedDocument<UserModel>;

@Schema({ _id: false })
export class NotificationPreferencesModel implements NotificationPreferences {
    @Prop({ type: Boolean, required: true, default: false })
    browserPushEnabled!: boolean;

    @Prop({ type: Boolean, required: true, default: true })
    onlyWhenTabHidden!: boolean;

    @Prop({ type: Boolean, required: true, default: false })
    soundEnabled!: boolean;

    @Prop({ type: Boolean, required: true, default: true })
    notifyOnBuy!: boolean;

    @Prop({ type: Boolean, required: true, default: true })
    notifyOnSell!: boolean;

    @Prop({ type: Boolean, required: true, default: false })
    notifyOnReject!: boolean;

    @Prop({ type: Boolean, required: true, default: true })
    notifyOnClose!: boolean;

    @Prop({ type: Boolean, required: true, default: true })
    notifyOnError!: boolean;

    @Prop({ type: Boolean, required: true, default: true })
    dailySummaryEnabled!: boolean;

    @Prop({ type: Number, required: true, default: 21, min: 0, max: 23 })
    dailySummaryHourUtc!: number;

    @Prop({ type: Number, required: true, default: 0, min: 0, max: 59 })
    dailySummaryMinuteUtc!: number;

    @Prop({ type: Number, required: true, default: 0, min: 0 })
    dailyGainAlertUsdc!: number;

    @Prop({ type: Number, required: true, default: 0, min: 0 })
    dailyLossAlertUsdc!: number;
}

const NotificationPreferencesSchema = SchemaFactory.createForClass(NotificationPreferencesModel);

@Schema({ timestamps: true, collection: "users" })
export class UserModel {
    @Prop({
        type: String,
        required: true,
        lowercase: true,
        trim: true,
        minlength: 3,
        maxlength: 32,
    })
    username!: string;

    @Prop({
        type: String,
        required: false,
        lowercase: true,
        trim: true,
        maxlength: 160,
    })
    email?: string;

    @Prop({ type: String, required: false, trim: true, maxlength: 64, default: null })
    displayName?: string | null;

    @Prop({ type: String, required: true })
    passwordHash!: string;

    @Prop({
        type: String,
        required: true,
        enum: ["ADMIN", "OPERATOR", "VIEWER"],
        default: "VIEWER",
    })
    role!: UserRole;

    @Prop({ type: Boolean, required: true, default: true, index: true })
    isActive!: boolean;

    @Prop({ type: Boolean, required: true, default: false })
    twoFactorEnabled!: boolean;

    @Prop({ type: String, required: false, default: null })
    twoFactorSecretEncrypted?: string | null;

    @Prop({ type: [String], required: true, default: [] })
    twoFactorBackupCodesHash!: string[];

    @Prop({ type: Number, required: false, default: null })
    lastUsedTotpStep?: number | null;

    @Prop({
        type: NotificationPreferencesSchema,
        required: true,
        default: () => ({}),
    })
    notificationPreferences!: NotificationPreferencesModel;

    @Prop({ type: Date, required: false, default: null })
    lastLoginAt?: Date | null;

    @Prop({ type: Number, required: true, default: 0, min: 0 })
    failedLoginAttempts!: number;

    @Prop({ type: Date, required: false, default: null })
    lockedUntil?: Date | null;

    createdAt?: Date;
    updatedAt?: Date;
}

export const UserSchema = SchemaFactory.createForClass(UserModel);

UserSchema.index({ username: 1 }, { unique: true });
UserSchema.index({ email: 1 }, { unique: true, sparse: true });
