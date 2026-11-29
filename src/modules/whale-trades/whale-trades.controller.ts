import {
    type BatchWhaleTradeResolutionsInput,
    BatchWhaleTradeResolutionsInputSchema,
    type UnresolvedWhaleTradeMarket,
    type WhaleTradeRecord,
    WhaleTradeSchema,
} from "@lotso-trading/shared";
import { Body, Controller, Get, Post, Query, UsePipes } from "@nestjs/common";
import { ZodValidationPipe } from "../../common/pipes/zod-validation.pipe.ts";
import { WhaleTradesService } from "./whale-trades.service.ts";

@Controller("whale-trades")
export class WhaleTradesController {
    constructor(private readonly whaleTradesService: WhaleTradesService) {}

    @Post()
    @UsePipes(new ZodValidationPipe(WhaleTradeSchema))
    async recordWhaleTrade(@Body() dto: WhaleTradeRecord): Promise<WhaleTradeRecord> {
        return await this.whaleTradesService.recordWhaleTrade(dto);
    }

    @Get("unresolved-markets")
    async getUnresolvedMarkets(
        @Query("limit") rawLimit?: string
    ): Promise<UnresolvedWhaleTradeMarket[]> {
        const parsed = rawLimit !== undefined ? Number(rawLimit) : 30;
        const limit = Number.isFinite(parsed) && parsed > 0 ? Math.min(100, parsed) : 30;
        return await this.whaleTradesService.findUnresolvedMarkets(limit);
    }

    @Post("resolutions")
    @UsePipes(new ZodValidationPipe(BatchWhaleTradeResolutionsInputSchema))
    async syncResolutions(
        @Body() body: BatchWhaleTradeResolutionsInput
    ): Promise<{ updatedCount: number }> {
        return await this.whaleTradesService.syncResolutions(body);
    }
}
