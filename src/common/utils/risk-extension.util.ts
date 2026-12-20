import {
    type AddTargetInput,
    AddTargetInputSchema,
    type RiskConfig,
    type TargetTrader,
    type UpdateRiskConfigInput,
    UpdateRiskConfigInputSchema,
    type UpdateTargetInput,
    UpdateTargetInputSchema,
} from "@lotso-trading/shared";
import { z } from "zod";

export const maxResolutionDaysValidator = z
    .number()
    .int("L'horizon maximal avant résolution doit être un nombre entier de jours")
    .min(0, "L'horizon maximal ne peut pas être négatif")
    .max(3650, "L'horizon maximal ne peut pas dépasser 3650 jours");

export const maxNegativeSlippagePercentValidator = z
    .number()
    .min(0, "Le slippage négatif maximal ne peut pas être négatif")
    .max(100, "Le slippage négatif maximal ne peut pas dépasser 100%");

export type RiskConfigWithHorizon = RiskConfig & {
    maxResolutionDays?: number;
    maxNegativeSlippagePercent?: number;
};
export type UpdateRiskConfigWithHorizon = UpdateRiskConfigInput & {
    maxResolutionDays?: number;
    maxNegativeSlippagePercent?: number;
};
export type AddTargetWithHorizon = AddTargetInput & {
    maxResolutionDays?: number;
    maxNegativeSlippagePercent?: number;
};
export type UpdateTargetWithHorizon = UpdateTargetInput & {
    maxResolutionDays?: number | null;
    maxNegativeSlippagePercent?: number | null;
};
export type TargetTraderWithHorizon = TargetTrader & {
    maxResolutionDays?: number;
    maxNegativeSlippagePercent?: number;
};

export const ExtendedUpdateRiskConfigInputSchema = UpdateRiskConfigInputSchema.extend({
    maxResolutionDays: maxResolutionDaysValidator.optional(),
    maxNegativeSlippagePercent: maxNegativeSlippagePercentValidator.optional(),
});

export const ExtendedAddTargetInputSchema = AddTargetInputSchema.and(
    z.object({
        maxResolutionDays: maxResolutionDaysValidator.optional(),
        maxNegativeSlippagePercent: maxNegativeSlippagePercentValidator.optional(),
    })
);

export const ExtendedUpdateTargetInputSchema = UpdateTargetInputSchema.and(
    z.object({
        maxResolutionDays: maxResolutionDaysValidator.nullable().optional(),
        maxNegativeSlippagePercent: maxNegativeSlippagePercentValidator.nullable().optional(),
    })
);
