import {
    type ClosedPositionsTotals,
    type ClosePositionInput,
    ClosePositionInputSchema,
    type OpenPosition,
    type SyncRequestResponse,
} from "@lotso-trading/shared";
import { Body, Controller, Get, Param, Patch, Post, Query, Req } from "@nestjs/common";
import { AllowedRoles, Public } from "../../common/decorators/auth.decorator.ts";
import type { RequestWithAuth } from "../../common/guards/auth.guard.ts";
import { ParseObjectIdPipe } from "../../common/pipes/parse-object-id.pipe.ts";
import { ZodValidationPipe } from "../../common/pipes/zod-validation.pipe.ts";
import {
    type ClosedPositionsOptionalQuery,
    ClosedPositionsOptionalQuerySchema,
    type ClosedSummaryQuery,
    ClosedSummaryQuerySchema,
    ConditionIdParamSchema,
    type MarkPricesInput,
    MarkPricesInputSchema,
    OptionalIsDryRunQuerySchema,
    type RedeemPositionBody,
    RedeemPositionBodySchema,
} from "./dto/positions-query.schema.ts";
import { PositionsService } from "./positions.service.ts";

@Controller("positions")
export class PositionsController {
    constructor(private readonly positionsService: PositionsService) {}

    @Public()
    @Get()
    async findAll(
        @Query("isDryRun", new ZodValidationPipe(OptionalIsDryRunQuerySchema))
        isDryRun?: boolean,
        @Req() req?: RequestWithAuth
    ): Promise<OpenPosition[]> {
        const canOverride = req?.auth?.role === "bot" || req?.auth?.userRole === "ADMIN";
        return await this.positionsService.findAll(canOverride ? isDryRun : undefined);
    }

    @Public()
    @Get("closed-summary")
    async getClosedSummary(
        @Query(new ZodValidationPipe(ClosedSummaryQuerySchema)) query: ClosedSummaryQuery
    ): Promise<ClosedPositionsTotals> {
        return await this.positionsService.getClosedSummary(query.since);
    }

    @Public()
    @Get("closed")
    async findClosed(
        @Query(new ZodValidationPipe(ClosedPositionsOptionalQuerySchema))
        query: ClosedPositionsOptionalQuery
    ): Promise<
        | OpenPosition[]
        | {
              items: OpenPosition[];
              total: number;
              page: number;
              limit: number;
              totalPages: number;
              totals: ClosedPositionsTotals;
          }
    > {
        if (
            query.page !== undefined ||
            query.limit !== undefined ||
            query.status !== undefined ||
            query.since !== undefined
        ) {
            return await this.positionsService.findClosedPaginated({
                page: query.page ?? 1,
                limit: query.limit ?? 20,
                status: query.status ?? "ALL",
                since: query.since,
            });
        }
        return await this.positionsService.findClosed();
    }

    @AllowedRoles("OPERATOR", "ADMIN", "bot")
    @Get("unredeemed")
    async findUnredeemed(
        @Query("isDryRun", new ZodValidationPipe(OptionalIsDryRunQuerySchema))
        isDryRun?: boolean,
        @Req() _req?: RequestWithAuth
    ): Promise<OpenPosition[]> {
        return await this.positionsService.findUnredeemedWinningPositions(isDryRun);
    }

    @AllowedRoles("OPERATOR", "ADMIN")
    @Post("sync-request")
    requestSync(): SyncRequestResponse {
        return this.positionsService.requestPositionSync();
    }

    @AllowedRoles("OPERATOR", "ADMIN")
    @Post("settle")
    settle(): SyncRequestResponse {
        return this.positionsService.requestPositionSync();
    }

    @AllowedRoles("bot")
    @Patch("mark-prices")
    async markPrices(
        @Body(new ZodValidationPipe(MarkPricesInputSchema)) dto: MarkPricesInput
    ): Promise<{ updatedCount: number }> {
        return await this.positionsService.updateMarkPrices(dto.items);
    }

    @AllowedRoles("bot")
    @Post(":conditionId/close")
    async closePosition(
        @Param("conditionId", new ZodValidationPipe(ConditionIdParamSchema)) conditionId: string,
        @Body(new ZodValidationPipe(ClosePositionInputSchema)) dto: ClosePositionInput,
        @Query("isDryRun", new ZodValidationPipe(OptionalIsDryRunQuerySchema))
        isDryRun?: boolean,
        @Req() _req?: RequestWithAuth
    ): Promise<OpenPosition | null> {
        return await this.positionsService.closePosition(conditionId, dto, isDryRun);
    }

    @AllowedRoles("bot")
    @Post(":conditionId/redeem")
    async recordRedeem(
        @Param("conditionId", new ZodValidationPipe(ConditionIdParamSchema)) conditionId: string,
        @Body(new ZodValidationPipe(RedeemPositionBodySchema)) body: RedeemPositionBody,
        @Query("isDryRun", new ZodValidationPipe(OptionalIsDryRunQuerySchema))
        isDryRun?: boolean,
        @Req() _req?: RequestWithAuth
    ): Promise<OpenPosition> {
        return await this.positionsService.recordPositionRedeemed(
            conditionId,
            body.txHash,
            isDryRun
        );
    }

    @Public()
    @Get(":id")
    async findById(@Param("id", ParseObjectIdPipe) id: string): Promise<OpenPosition> {
        return await this.positionsService.findById(id);
    }
}
