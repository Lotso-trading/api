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

export type RiskConfigWithHorizon = RiskConfig & { maxResolutionDays?: number };
export type UpdateRiskConfigWithHorizon = UpdateRiskConfigInput & {
    maxResolutionDays?: number;
};
export type AddTargetWithHorizon = AddTargetInput & { maxResolutionDays?: number };
export type UpdateTargetWithHorizon = UpdateTargetInput & {
    maxResolutionDays?: number | null;
};
export type TargetTraderWithHorizon = TargetTrader & { maxResolutionDays?: number };

export const ExtendedUpdateRiskConfigInputSchema = UpdateRiskConfigInputSchema.extend({
    maxResolutionDays: maxResolutionDaysValidator.optional(),
});

export const ExtendedAddTargetInputSchema = AddTargetInputSchema.and(
    z.object({ maxResolutionDays: maxResolutionDaysValidator.optional() })
);

export const ExtendedUpdateTargetInputSchema = UpdateTargetInputSchema.and(
    z.object({ maxResolutionDays: maxResolutionDaysValidator.nullable().optional() })
);
