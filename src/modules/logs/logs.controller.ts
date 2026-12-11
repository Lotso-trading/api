import {
    type CreateBotLogsBatchInput,
    CreateBotLogsBatchInputSchema,
    type SystemLogEntry,
    type SystemLogSource,
    type SystemLogStats24h,
    type SystemLogsQuery,
    SystemLogsQuerySchema,
} from "@lotso-trading/shared";
import { Body, Controller, Delete, Get, Inject, Post, Query, Req } from "@nestjs/common";
import { z } from "zod";
import { AllowedRoles } from "../../common/decorators/auth.decorator.ts";
import type { RequestWithAuth } from "../../common/guards/auth.guard.ts";
import { ZodValidationPipe } from "../../common/pipes/zod-validation.pipe.ts";
import type { PaginatedResult } from "../../common/utils/pagination.util.ts";
import { LogsService } from "./logs.service.ts";

export const PruneLogsQuerySchema = z
    .object({
        days: z.coerce
            .number()
            .int("Le nombre de jours doit être un entier")
            .min(1, "La rétention minimum est de 1 jour")
            .max(365, "La rétention maximum est de 365 jours")
            .default(30),
    })
    .default({ days: 30 });
export type PruneLogsQuery = z.infer<typeof PruneLogsQuerySchema>;

function resolveExcludedSources(req?: RequestWithAuth): SystemLogSource[] | undefined {
    const effectiveRole = req?.auth?.userRole ?? req?.auth?.role;
    return effectiveRole === "OPERATOR" ? ["AUTH"] : undefined;
}

@Controller("logs")
export class LogsController {
    constructor(@Inject(LogsService) private readonly logsService: LogsService) {}

    @AllowedRoles("OPERATOR", "ADMIN")
    @Get()
    async findAll(
        @Query(new ZodValidationPipe(SystemLogsQuerySchema)) query: SystemLogsQuery,
        @Req() req?: RequestWithAuth
    ): Promise<PaginatedResult<SystemLogEntry>> {
        return await this.logsService.findAll(query, {
            excludeSources: resolveExcludedSources(req),
        });
    }

    @AllowedRoles("OPERATOR", "ADMIN")
    @Get("stats")
    async getStats24h(@Req() req?: RequestWithAuth): Promise<SystemLogStats24h> {
        return await this.logsService.getStats24h({
            excludeSources: resolveExcludedSources(req),
        });
    }

    @AllowedRoles("bot")
    @Post("bot")
    async recordBotLogs(
        @Body(new ZodValidationPipe(CreateBotLogsBatchInputSchema)) body: CreateBotLogsBatchInput
    ): Promise<{ insertedCount: number }> {
        return await this.logsService.recordBatch(body.entries);
    }

    @AllowedRoles("ADMIN")
    @Delete("prune")
    async prune(
        @Query(new ZodValidationPipe(PruneLogsQuerySchema)) query: PruneLogsQuery
    ): Promise<{ deletedCount: number }> {
        return await this.logsService.pruneOlderThan(query.days);
    }
}
