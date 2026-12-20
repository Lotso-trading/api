import {
    type BatchWhaleTradeResolutionsInput,
    BatchWhaleTradeResolutionsInputSchema,
    type UnresolvedWhaleTradeMarket,
    type WhaleTradeRecord,
    WhaleTradeSchema,
} from "@lotso-trading/shared";
import { Body, Controller, Get, Post, Query } from "@nestjs/common";
import { z } from "zod";
import { AllowedRoles, Public } from "../../common/decorators/auth.decorator.ts";
import { ZodValidationPipe } from "../../common/pipes/zod-validation.pipe.ts";
import {
    type BatchWhaleSnapshotsInput,
    BatchWhaleSnapshotsInputSchema,
    type OfficialWhalePnlQuery,
    OfficialWhalePnlQuerySchema,
    type OfficialWhalePnlResponse,
} from "../../common/utils/whale-snapshots.util.ts";
import { WhaleTradesService } from "./whale-trades.service.ts";

const ExtendedWhaleTradeSchema = WhaleTradeSchema.extend({
    groupItemTitle: z.string().trim().optional(),
    eventTitle: z.string().trim().optional(),
    outcomeOptions: z.array(z.string()).optional(),
});

export const UnresolvedMarketsQuerySchema = z.object({
    limit: z.coerce.number().int().min(1).max(100).default(30),
});
export type UnresolvedMarketsQuery = z.infer<typeof UnresolvedMarketsQuerySchema>;

@Controller("whale-trades")
export class WhaleTradesController {
    constructor(private readonly whaleTradesService: WhaleTradesService) {}

    @AllowedRoles("bot")
    @Post()
    async recordWhaleTrade(
        @Body(new ZodValidationPipe(ExtendedWhaleTradeSchema)) dto: WhaleTradeRecord
    ): Promise<WhaleTradeRecord> {
        return await this.whaleTradesService.recordWhaleTrade(dto);
    }

    @AllowedRoles("OPERATOR", "ADMIN", "bot")
    @Get("unresolved-markets")
    async getUnresolvedMarkets(
        @Query(new ZodValidationPipe(UnresolvedMarketsQuerySchema)) query: UnresolvedMarketsQuery
    ): Promise<UnresolvedWhaleTradeMarket[]> {
        return await this.whaleTradesService.findUnresolvedMarkets(query.limit);
    }

    @AllowedRoles("bot")
    @Post("resolutions")
    async syncResolutions(
        @Body(new ZodValidationPipe(BatchWhaleTradeResolutionsInputSchema))
        body: BatchWhaleTradeResolutionsInput
    ): Promise<{ updatedCount: number }> {
        return await this.whaleTradesService.syncResolutions(body);
    }

    @AllowedRoles("bot")
    @Post("snapshots")
    async recordSnapshots(
        @Body(new ZodValidationPipe(BatchWhaleSnapshotsInputSchema))
        body: BatchWhaleSnapshotsInput
    ): Promise<{ upsertedCount: number; modifiedCount: number }> {
        return await this.whaleTradesService.recordSnapshots(body);
    }

    @Public()
    @Get("official-pnl")
    async getOfficialWhalePnl(
        @Query(new ZodValidationPipe(OfficialWhalePnlQuerySchema))
        query: OfficialWhalePnlQuery
    ): Promise<OfficialWhalePnlResponse> {
        return await this.whaleTradesService.getOfficialWhalePnl(query);
    }
}
