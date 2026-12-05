import {
    type PerformanceDashboardQueryParsed,
    PerformanceDashboardQuerySchema,
    type PerformanceDashboardResponse,
    type PeriodSummaryQueryParsed,
    PeriodSummaryQuerySchema,
    type PeriodSummaryResponse,
} from "@lotso-trading/shared";
import { Controller, Get, Query } from "@nestjs/common";
import { z } from "zod";
import { AllowedRoles } from "../../common/decorators/auth.decorator.ts";
import { ZodValidationPipe } from "../../common/pipes/zod-validation.pipe.ts";
import type { GlobalMetrics, PerformancePoint } from "./metrics.service.ts";
import { MetricsService } from "./metrics.service.ts";

export const PerformanceHistoryQuerySchema = z.object({
    raw: z.enum(["true", "false"]).optional(),
    limit: z.coerce.number().int().min(20).max(1000).default(300),
});
export type PerformanceHistoryQuery = z.infer<typeof PerformanceHistoryQuerySchema>;

@Controller("metrics")
export class MetricsController {
    constructor(private readonly metricsService: MetricsService) {}

    @AllowedRoles("dashboard", "bot")
    @Get()
    async getMetrics(): Promise<GlobalMetrics> {
        return await this.metricsService.getMetrics();
    }

    @AllowedRoles("dashboard", "bot")
    @Get("performance-history")
    async getPerformanceHistory(
        @Query(new ZodValidationPipe(PerformanceHistoryQuerySchema)) query: PerformanceHistoryQuery
    ): Promise<PerformancePoint[]> {
        if (query.raw === "true") {
            return await this.metricsService.getPerformanceHistory();
        }
        return await this.metricsService.getPerformanceHistoryDownsampled(query.limit);
    }

    @AllowedRoles("dashboard", "bot")
    @Get("performance-dashboard")
    async getPerformanceDashboard(
        @Query(new ZodValidationPipe(PerformanceDashboardQuerySchema))
        query: PerformanceDashboardQueryParsed
    ): Promise<PerformanceDashboardResponse> {
        return await this.metricsService.getPerformanceDashboard(query);
    }

    @AllowedRoles("dashboard", "bot")
    @Get("period-summary")
    async getPeriodSummary(
        @Query(new ZodValidationPipe(PeriodSummaryQuerySchema)) query: PeriodSummaryQueryParsed
    ): Promise<PeriodSummaryResponse> {
        return await this.metricsService.getPeriodSummary(query);
    }
}
