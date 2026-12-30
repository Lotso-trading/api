import {
    type AddTargetInput,
    AddTargetInputSchema,
    EthereumAddressSchema,
    type TargetTrader,
    type UpdateTargetInput,
    UpdateTargetInputSchema,
} from "@lotso-trading/shared";
import { Body, Controller, Delete, Get, Optional, Param, Patch, Post, Query } from "@nestjs/common";
import { z } from "zod";
import { AllowedRoles, Public } from "../../common/decorators/auth.decorator.ts";
import { ParseObjectIdPipe } from "../../common/pipes/parse-object-id.pipe.ts";
import { ZodValidationPipe } from "../../common/pipes/zod-validation.pipe.ts";
import {
    type TargetsPeriodStatsQuery,
    TargetsPeriodStatsQuerySchema,
    type TargetsPeriodStatsResponse,
} from "../../common/utils/targets-period-stats.util.ts";
import { TargetsService } from "./targets.service.ts";
import { WhaleScoringService } from "./whale-scoring.service.ts";

const CircuitBreakerFailureInputSchema = z.object({
    isDryRun: z.boolean(),
    reason: z.string().trim().min(1).max(500),
    maxConsecutiveFailures: z.number().int().min(1).max(50),
    cooldownMinutes: z.number().int().min(1).max(10080),
});
type CircuitBreakerFailureInput = z.infer<typeof CircuitBreakerFailureInputSchema>;

const CircuitBreakerSuccessInputSchema = z.object({
    isDryRun: z.boolean(),
});
type CircuitBreakerSuccessInput = z.infer<typeof CircuitBreakerSuccessInputSchema>;

@Controller("targets")
export class TargetsController {
    constructor(
        private readonly targetsService: TargetsService,
        @Optional()
        private readonly whaleScoringService?: WhaleScoringService
    ) {}

    @Public()
    @Get()
    async findAll(): Promise<TargetTrader[]> {
        return await this.targetsService.findAll();
    }

    @AllowedRoles("OPERATOR", "ADMIN")
    @Post("evaluate-scores")
    async evaluateAllScores(): Promise<TargetTrader[]> {
        if (!this.whaleScoringService) {
            return await this.targetsService.findAll();
        }
        return await this.whaleScoringService.evaluateAllTargets();
    }

    @AllowedRoles("OPERATOR", "ADMIN")
    @Post(":id/evaluate-score")
    async evaluateTargetScore(@Param("id", ParseObjectIdPipe) id: string): Promise<TargetTrader> {
        if (!this.whaleScoringService) {
            return await this.targetsService.findById(id);
        }
        return await this.whaleScoringService.evaluateTarget(id);
    }

    @AllowedRoles("bot")
    @Post("bot/:address/circuit-breaker/failure")
    async recordCircuitBreakerFailure(
        @Param("address", new ZodValidationPipe(EthereumAddressSchema)) address: string,
        @Body(new ZodValidationPipe(CircuitBreakerFailureInputSchema))
        dto: CircuitBreakerFailureInput
    ): Promise<TargetTrader> {
        return await this.targetsService.recordCircuitBreakerFailure(address, dto);
    }

    @AllowedRoles("bot")
    @Post("bot/:address/circuit-breaker/success")
    async recordCircuitBreakerSuccess(
        @Param("address", new ZodValidationPipe(EthereumAddressSchema)) address: string,
        @Body(new ZodValidationPipe(CircuitBreakerSuccessInputSchema))
        dto: CircuitBreakerSuccessInput
    ): Promise<TargetTrader | null> {
        return await this.targetsService.recordCircuitBreakerSuccess(address, dto);
    }

    @AllowedRoles("OPERATOR", "ADMIN")
    @Post(":id/reset-circuit-breaker")
    async resetCircuitBreaker(@Param("id", ParseObjectIdPipe) id: string): Promise<TargetTrader> {
        return await this.targetsService.resetCircuitBreaker(id);
    }

    @Public()
    @Get("period-stats")
    async getPeriodStats(
        @Query(new ZodValidationPipe(TargetsPeriodStatsQuerySchema))
        query: TargetsPeriodStatsQuery
    ): Promise<TargetsPeriodStatsResponse> {
        return await this.targetsService.getPeriodStats(query);
    }

    @Public()
    @Get(":id")
    async findById(@Param("id", ParseObjectIdPipe) id: string): Promise<TargetTrader> {
        return await this.targetsService.findById(id);
    }

    @AllowedRoles("OPERATOR", "ADMIN", "bot")
    @Post()
    async create(
        @Body(new ZodValidationPipe(AddTargetInputSchema)) dto: AddTargetInput
    ): Promise<TargetTrader> {
        return await this.targetsService.create(dto);
    }

    @AllowedRoles("OPERATOR", "ADMIN")
    @Patch(":id")
    async update(
        @Param("id", ParseObjectIdPipe) id: string,
        @Body(new ZodValidationPipe(UpdateTargetInputSchema)) dto: UpdateTargetInput
    ): Promise<TargetTrader> {
        return await this.targetsService.update(id, dto);
    }

    @AllowedRoles("OPERATOR", "ADMIN")
    @Delete(":id")
    async delete(@Param("id", ParseObjectIdPipe) id: string): Promise<{ deleted: boolean }> {
        const deleted = await this.targetsService.delete(id);
        return { deleted };
    }
}
