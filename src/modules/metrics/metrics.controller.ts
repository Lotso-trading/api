import {
    type PerformanceDashboardQueryParsed,
    PerformanceDashboardQuerySchema,
    type PerformanceDashboardResponse,
    type PeriodSummaryQueryParsed,
    PeriodSummaryQuerySchema,
    type PeriodSummaryResponse,
} from "@lotso-trading/shared";
import { Controller, Get, Query } from "@nestjs/common";
import { ZodValidationPipe } from "../../common/pipes/zod-validation.pipe.ts";
import type { GlobalMetrics, PerformancePoint } from "./metrics.service.ts";
import { MetricsService } from "./metrics.service.ts";

@Controller("metrics")
export class MetricsController {
    constructor(private readonly metricsService: MetricsService) {}

    @Get()
    async getMetrics(): Promise<GlobalMetrics> {
        return await this.metricsService.getMetrics();
    }

    @Get("performance-history")
    async getPerformanceHistory(
        @Query("raw") raw?: string,
        @Query("limit") rawLimit?: string
    ): Promise<PerformancePoint[]> {
        if (raw === "true") {
            return await this.metricsService.getPerformanceHistory();
        }
        const parsedLimit = rawLimit !== undefined ? Number(rawLimit) : 300;
        const limit =
            Number.isFinite(parsedLimit) && parsedLimit >= 20
                ? Math.min(1000, Math.floor(parsedLimit))
                : 300;
        return await this.metricsService.getPerformanceHistoryDownsampled(limit);
    }

    @Get("performance-dashboard")
    async getPerformanceDashboard(
        @Query(new ZodValidationPipe(PerformanceDashboardQuerySchema))
        query: PerformanceDashboardQueryParsed
    ): Promise<PerformanceDashboardResponse> {
        return await this.metricsService.getPerformanceDashboard(query);
    }

    @Get("period-summary")
    async getPeriodSummary(
        @Query(new ZodValidationPipe(PeriodSummaryQuerySchema)) query: PeriodSummaryQueryParsed
    ): Promise<PeriodSummaryResponse> {
        return await this.metricsService.getPeriodSummary(query);
    }
}
