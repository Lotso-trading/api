import type { PolymarketSignatureType } from "@lotso-trading/shared";
import { Prop, Schema, SchemaFactory } from "@nestjs/mongoose";
import type { HydratedDocument } from "mongoose";

export type SystemConfigDocument = HydratedDocument<SystemConfigModel>;

@Schema({ timestamps: true, collection: "system_configs" })
export class SystemConfigModel {
    @Prop({ type: String, required: true, default: "runtime" })
    key!: string;

    @Prop({ type: String, required: false, default: null })
    polymarketPrivateKeyEncrypted?: string | null;

    @Prop({ type: String, required: false, trim: true, default: null })
    polymarketFunderAddress?: string | null;

    @Prop({ type: Number, required: true, enum: [0, 1, 2], default: 1 })
    polymarketSignatureType!: PolymarketSignatureType;

    @Prop({
        type: String,
        required: true,
        trim: true,
        default: "https://clob.polymarket.com",
    })
    polymarketClobApiUrl!: string;

    @Prop({
        type: String,
        required: true,
        trim: true,
        default: "https://data-api.polymarket.com",
    })
    polymarketDataApiUrl!: string;

    @Prop({
        type: String,
        required: true,
        trim: true,
        default: "https://relayer-v2.polymarket.com",
    })
    polymarketRelayerUrl!: string;

    @Prop({ type: String, required: false, default: null })
    polymarketRelayerApiKeyEncrypted?: string | null;

    @Prop({ type: String, required: false, trim: true, default: null })
    polymarketRelayerApiKeyAddress?: string | null;

    @Prop({ type: String, required: false, default: null })
    polymarketBuilderApiKeyEncrypted?: string | null;

    @Prop({ type: String, required: false, default: null })
    polymarketBuilderSecretEncrypted?: string | null;

    @Prop({ type: String, required: false, default: null })
    polymarketBuilderPassphraseEncrypted?: string | null;

    @Prop({
        type: String,
        required: true,
        trim: true,
        default: "https://polygon-bor-rpc.publicnode.com",
    })
    polygonRpcUrl!: string;

    @Prop({ type: String, required: false, default: null })
    polygonWsRpcUrlEncrypted?: string | null;

    @Prop({
        type: String,
        required: true,
        trim: true,
        default: "0xE111180000d2663C0091e4f400237545B87B996B",
    })
    ctfExchangeAddress!: string;

    @Prop({
        type: String,
        required: true,
        trim: true,
        default: "0xe2222d279d744050d28e00520010520000310F59",
    })
    negRiskExchangeAddress!: string;

    @Prop({ type: Boolean, required: true, default: true })
    autoSetupApprovals!: boolean;

    @Prop({ type: Number, required: true, default: 500, min: 100, max: 60_000 })
    pollingIntervalMs!: number;

    @Prop({ type: Boolean, required: true, default: false })
    enablePolygonRpcTracker!: boolean;

    @Prop({ type: Boolean, required: true, default: false })
    debugPolygonRpc!: boolean;

    @Prop({ type: String, required: false, default: null })
    discordBuyWebhookUrlEncrypted?: string | null;

    @Prop({ type: String, required: false, default: null })
    discordSellWebhookUrlEncrypted?: string | null;

    @Prop({ type: String, required: false, default: null })
    discordClosedPositionsWebhookUrlEncrypted?: string | null;

    @Prop({ type: String, required: false, default: null })
    discordAutoRedeemWebhookUrlEncrypted?: string | null;

    @Prop({ type: String, required: false, default: null })
    discordWebhookUrlEncrypted?: string | null;

    @Prop({ type: Boolean, required: true, default: false })
    requireTwoFactorForAdmins!: boolean;

    @Prop({ type: Number, required: true, default: 30, min: 1, max: 365 })
    logRetentionDays!: number;

    @Prop({ type: String, required: false, default: null })
    updatedBy?: string | null;

    createdAt?: Date;
    updatedAt?: Date;
}

export const SystemConfigSchema = SchemaFactory.createForClass(SystemConfigModel);

SystemConfigSchema.index({ key: 1 }, { unique: true });
