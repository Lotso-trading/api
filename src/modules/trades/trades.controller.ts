import {
    type ExecutedTrade,
    ExecutedTradeSchema,
    type TradesQuery,
    TradesQuerySchema,
} from "@lotso-trading/shared";
import { Body, Controller, Get, Post, Query } from "@nestjs/common";
import { z } from "zod";
import { AllowedRoles, Public } from "../../common/decorators/auth.decorator.ts";
import { ZodValidationPipe } from "../../common/pipes/zod-validation.pipe.ts";
import { TradesService } from "./trades.service.ts";

const ExtendedExecutedTradeSchema = ExecutedTradeSchema.extend({
    groupItemTitle: z.string().trim().optional(),
    eventTitle: z.string().trim().optional(),
    outcomeOptions: z.array(z.string()).optional(),
});

export const TradeExistsQuerySchema = z.object({
    detectedTradeId: z.string().trim().min(1).max(200).optional(),
    transactionHash: z.string().trim().min(1).max(128).optional(),
    targetAddress: z.string().trim().min(1).max(128).optional(),
    assetAddress: z.string().trim().min(1).max(128).optional(),
    isDryRun: z.enum(["true", "false"]).optional(),
});
export type TradeExistsQuery = z.infer<typeof TradeExistsQuerySchema>;

@Controller("trades")
export class TradesController {
    constructor(private readonly tradesService: TradesService) {}

    @Public()
    @Get("exists")
    async hasExecutedTrade(
        @Query(new ZodValidationPipe(TradeExistsQuerySchema)) query: TradeExistsQuery
    ): Promise<{ exists: boolean }> {
        const isDryRunFilter =
            query.isDryRun === "false" ? false : query.isDryRun === "true" ? true : undefined;
        return await this.tradesService.hasExecutedTrade(
            query.detectedTradeId,
            query.transactionHash,
            isDryRunFilter,
            query.targetAddress,
            query.assetAddress
        );
    }

    @Public()
    @Get()
    async findAll(@Query(new ZodValidationPipe(TradesQuerySchema)) query: TradesQuery): Promise<{
        items: ExecutedTrade[];
        total: number;
        page: number;
        limit: number;
        totalPages: number;
    }> {
        return await this.tradesService.findAll(query);
    }

    @AllowedRoles("bot")
    @Post()
    async recordTrade(
        @Body(new ZodValidationPipe(ExtendedExecutedTradeSchema)) trade: ExecutedTrade
    ): Promise<ExecutedTrade> {
        return await this.tradesService.recordTrade(trade);
    }

    @AllowedRoles("OPERATOR", "ADMIN")
    @Post("reset-simulation")
    async resetSimulation(): Promise<{ success: boolean; deletedTradesCount: number }> {
        return await this.tradesService.resetSimulation();
    }
}
