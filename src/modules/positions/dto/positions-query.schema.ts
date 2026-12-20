import {
    AssetIdentifierSchema,
    NonNegativeNumberSchema,
    UnixTimestampSchema,
} from "@lotso-trading/shared";
import { z } from "zod";

export const ConditionIdParamSchema = z
    .string()
    .trim()
    .min(1, "L'identifiant conditionId est requis")
    .max(128, "L'identifiant conditionId est trop long")
    .regex(/^[a-zA-Z0-9_-]+$/, "Format de conditionId invalide");

export const ClosedSummaryQuerySchema = z.object({
    since: z.coerce.number().int().min(1).optional(),
});
export type ClosedSummaryQuery = z.infer<typeof ClosedSummaryQuerySchema>;

export const ClosedPositionsOptionalQuerySchema = z.object({
    page: z.coerce.number().int().min(1, "La page doit être >= 1").optional(),
    limit: z.coerce.number().int().min(1).max(100, "La limite maximale est de 100").optional(),
    status: z.enum(["ALL", "WIN", "LOSS", "CANCELLED"]).optional(),
    since: z.coerce.number().int().min(0).optional(),
});
export type ClosedPositionsOptionalQuery = z.infer<typeof ClosedPositionsOptionalQuerySchema>;

export const RedeemPositionBodySchema = z.object({
    txHash: z
        .string()
        .trim()
        .min(1, "Le hash de transaction est requis")
        .max(128, "Le hash de transaction est trop long")
        .regex(/^[a-zA-Z0-9_-]+$/, "Format de hash de transaction invalide"),
});
export type RedeemPositionBody = z.infer<typeof RedeemPositionBodySchema>;

export const OptionalIsDryRunQuerySchema = z
    .union([
        z.literal("true").transform(() => true),
        z.literal("false").transform(() => false),
        z.boolean(),
    ])
    .optional();

export const MarkPriceItemSchema = z.object({
    conditionId: z.string().min(1),
    assetAddress: AssetIdentifierSchema,
    isDryRun: z.boolean(),
    currentMarketPrice: NonNegativeNumberSchema.max(1),
    peakMarketPrice: NonNegativeNumberSchema.max(1),
    peakMarketPriceAt: UnixTimestampSchema,
});
export type MarkPriceItem = z.infer<typeof MarkPriceItemSchema>;

export const MarkPricesInputSchema = z.object({
    items: z.array(MarkPriceItemSchema).min(1).max(200),
});
export type MarkPricesInput = z.infer<typeof MarkPricesInputSchema>;
