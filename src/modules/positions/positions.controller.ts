import {
    type ClosedPositionsTotals,
    type ClosePositionInput,
    ClosePositionInputSchema,
    type OpenPosition,
    type SyncRequestResponse,
} from "@lotso-trading/shared";
import { Body, Controller, Get, Param, Post, Query } from "@nestjs/common";
import { AllowedRoles } from "../../common/decorators/auth.decorator.ts";
import { ParseObjectIdPipe } from "../../common/pipes/parse-object-id.pipe.ts";
import { ZodValidationPipe } from "../../common/pipes/zod-validation.pipe.ts";
import {
    type ClosedPositionsOptionalQuery,
    ClosedPositionsOptionalQuerySchema,
    type ClosedSummaryQuery,
    ClosedSummaryQuerySchema,
    ConditionIdParamSchema,
    type RedeemPositionBody,
    RedeemPositionBodySchema,
} from "./dto/positions-query.schema.ts";
import { PositionsService } from "./positions.service.ts";

@Controller("positions")
export class PositionsController {
    constructor(private readonly positionsService: PositionsService) {}

    @AllowedRoles("dashboard", "bot")
    @Get()
    async findAll(): Promise<OpenPosition[]> {
        return await this.positionsService.findAll();
    }

    @AllowedRoles("dashboard", "bot")
    @Get("closed-summary")
    async getClosedSummary(
        @Query(new ZodValidationPipe(ClosedSummaryQuerySchema)) query: ClosedSummaryQuery
    ): Promise<ClosedPositionsTotals> {
        return await this.positionsService.getClosedSummary(query.since);
    }

    @AllowedRoles("dashboard", "bot")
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

    @AllowedRoles("dashboard", "bot")
    @Get("unredeemed")
    async findUnredeemed(): Promise<OpenPosition[]> {
        return await this.positionsService.findUnredeemedWinningPositions();
    }

    @AllowedRoles("dashboard")
    @Post("sync-request")
    requestSync(): SyncRequestResponse {
        return this.positionsService.requestPositionSync();
    }

    @AllowedRoles("dashboard")
    @Post("settle")
    settle(): SyncRequestResponse {
        return this.positionsService.requestPositionSync();
    }

    @AllowedRoles("bot")
    @Post(":conditionId/close")
    async closePosition(
        @Param("conditionId", new ZodValidationPipe(ConditionIdParamSchema)) conditionId: string,
        @Body(new ZodValidationPipe(ClosePositionInputSchema)) dto: ClosePositionInput
    ): Promise<OpenPosition | null> {
        return await this.positionsService.closePosition(conditionId, dto);
    }

    @AllowedRoles("bot")
    @Post(":conditionId/redeem")
    async recordRedeem(
        @Param("conditionId", new ZodValidationPipe(ConditionIdParamSchema)) conditionId: string,
        @Body(new ZodValidationPipe(RedeemPositionBodySchema)) body: RedeemPositionBody
    ): Promise<OpenPosition> {
        return await this.positionsService.recordPositionRedeemed(conditionId, body.txHash);
    }

    @AllowedRoles("dashboard", "bot")
    @Get(":id")
    async findById(@Param("id", ParseObjectIdPipe) id: string): Promise<OpenPosition> {
        return await this.positionsService.findById(id);
    }
}
