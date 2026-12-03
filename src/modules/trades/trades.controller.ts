import {
    type ExecutedTrade,
    ExecutedTradeSchema,
    type TradesQuery,
    TradesQuerySchema,
} from "@lotso-trading/shared";
import { Body, Controller, Get, Post, Query, UsePipes } from "@nestjs/common";
import { ZodValidationPipe } from "../../common/pipes/zod-validation.pipe.ts";
import { TradesService } from "./trades.service.ts";

@Controller("trades")
export class TradesController {
    constructor(private readonly tradesService: TradesService) {}

    @Get("exists")
    async hasExecutedTrade(
        @Query("detectedTradeId") detectedTradeId?: string,
        @Query("transactionHash") transactionHash?: string,
        @Query("isDryRun") isDryRunParam?: string
    ): Promise<{ exists: boolean }> {
        const isDryRunFilter =
            isDryRunParam === "false" ? false : isDryRunParam === "true" ? true : undefined;
        return await this.tradesService.hasExecutedTrade(
            detectedTradeId,
            transactionHash,
            isDryRunFilter
        );
    }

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

    @Post()
    @UsePipes(new ZodValidationPipe(ExecutedTradeSchema))
    async recordTrade(@Body() trade: ExecutedTrade): Promise<ExecutedTrade> {
        return await this.tradesService.recordTrade(trade);
    }

    @Post("reset-simulation")
    async resetSimulation(): Promise<{ success: boolean; deletedTradesCount: number }> {
        return await this.tradesService.resetSimulation();
    }
}
