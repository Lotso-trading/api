import {
    type PerformanceDashboardQueryParsed,
    PerformanceDashboardQuerySchema,
    type PerformanceDashboardResponse,
    type PeriodSummaryQueryParsed,
    PeriodSummaryQuerySchema,
    type PeriodSummaryResponse,
} from "@lotso-trading/shared";
import { Controller, Get, Query, Req, Res } from "@nestjs/common";
import { z } from "zod";
import { Public } from "../../common/decorators/auth.decorator.ts";
import type { RequestWithAuth } from "../../common/guards/auth.guard.ts";
import { ZodValidationPipe } from "../../common/pipes/zod-validation.pipe.ts";
import { OptionalIsDryRunQuerySchema } from "../positions/dto/positions-query.schema.ts";
import type { GlobalMetrics, PerformancePoint } from "./metrics.service.ts";
import { MetricsService } from "./metrics.service.ts";

export const PerformanceHistoryQuerySchema = z.object({
    raw: z.enum(["true", "false"]).optional(),
    limit: z.coerce.number().int().min(20).max(1000).default(300),
});
export type PerformanceHistoryQuery = z.infer<typeof PerformanceHistoryQuerySchema>;

interface HeaderTarget {
    header?(name: string, value: string): void;
}

function setCacheHeaders(
    reply: HeaderTarget | undefined,
    status: string,
    updatedAt?: string
): void {
    if (typeof reply?.header !== "function") return;
    reply.header("X-Metrics-Cache-Status", status);
    if (updatedAt) {
        reply.header("X-Metrics-Updated-At", updatedAt);
    }
}

@Controller("metrics")
export class MetricsController {
    constructor(private readonly metricsService: MetricsService) {}

    @Public()
    @Get()
    async getMetrics(
        @Query("isDryRun", new ZodValidationPipe(OptionalIsDryRunQuerySchema))
        isDryRun?: boolean,
        @Req() req?: RequestWithAuth,
        @Res({ passthrough: true }) reply?: HeaderTarget
    ): Promise<GlobalMetrics> {
        const canOverride = req?.auth?.role === "bot" || req?.auth?.userRole === "ADMIN";
        const effectiveOverride = canOverride ? isDryRun : undefined;
        if (typeof this.metricsService.getMetricsWithMeta === "function") {
            const result = await this.metricsService.getMetricsWithMeta(effectiveOverride);
            setCacheHeaders(reply, result.cacheStatus, result.updatedAt);
            return result.data;
        }
        return await this.metricsService.getMetrics(effectiveOverride);
    }

    @Public()
    @Get("performance-history")
    async getPerformanceHistory(
        @Query(new ZodValidationPipe(PerformanceHistoryQuerySchema)) query: PerformanceHistoryQuery
    ): Promise<PerformancePoint[]> {
        if (query.raw === "true") {
            return await this.metricsService.getPerformanceHistory();
        }
        return await this.metricsService.getPerformanceHistoryDownsampled(query.limit);
    }

    @Public()
    @Get("performance-dashboard")
    async getPerformanceDashboard(
        @Query(new ZodValidationPipe(PerformanceDashboardQuerySchema))
        query: PerformanceDashboardQueryParsed,
        @Res({ passthrough: true }) reply?: HeaderTarget
    ): Promise<PerformanceDashboardResponse> {
        if (typeof this.metricsService.getPerformanceDashboardWithMeta === "function") {
            const result = await this.metricsService.getPerformanceDashboardWithMeta(query);
            setCacheHeaders(reply, result.cacheStatus, result.updatedAt);
            return result.data;
        }
        return await this.metricsService.getPerformanceDashboard(query);
    }

    @Public()
    @Get("period-summary")
    async getPeriodSummary(
        @Query(new ZodValidationPipe(PeriodSummaryQuerySchema)) query: PeriodSummaryQueryParsed
    ): Promise<PeriodSummaryResponse> {
        return await this.metricsService.getPeriodSummary(query);
    }
}
