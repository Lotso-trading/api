import { Body, Controller, Delete, Get, Param, Patch, Post } from "@nestjs/common";
import { AllowedRoles, Public } from "../../common/decorators/auth.decorator.ts";
import { ParseObjectIdPipe } from "../../common/pipes/parse-object-id.pipe.ts";
import { ZodValidationPipe } from "../../common/pipes/zod-validation.pipe.ts";
import {
    type AddTargetWithHorizon,
    ExtendedAddTargetInputSchema,
    ExtendedUpdateTargetInputSchema,
    type TargetTraderWithHorizon,
    type UpdateTargetWithHorizon,
} from "../../common/utils/risk-extension.util.ts";
import { TargetsService } from "./targets.service.ts";

@Controller("targets")
export class TargetsController {
    constructor(private readonly targetsService: TargetsService) {}

    @Public()
    @Get()
    async findAll(): Promise<TargetTraderWithHorizon[]> {
        return await this.targetsService.findAll();
    }

    @Public()
    @Get(":id")
    async findById(@Param("id", ParseObjectIdPipe) id: string): Promise<TargetTraderWithHorizon> {
        return await this.targetsService.findById(id);
    }

    @AllowedRoles("OPERATOR", "ADMIN", "bot")
    @Post()
    async create(
        @Body(new ZodValidationPipe(ExtendedAddTargetInputSchema)) dto: AddTargetWithHorizon
    ): Promise<TargetTraderWithHorizon> {
        return await this.targetsService.create(dto);
    }

    @AllowedRoles("OPERATOR", "ADMIN")
    @Patch(":id")
    async update(
        @Param("id", ParseObjectIdPipe) id: string,
        @Body(new ZodValidationPipe(ExtendedUpdateTargetInputSchema)) dto: UpdateTargetWithHorizon
    ): Promise<TargetTraderWithHorizon> {
        return await this.targetsService.update(id, dto);
    }

    @AllowedRoles("OPERATOR", "ADMIN")
    @Delete(":id")
    async delete(@Param("id", ParseObjectIdPipe) id: string): Promise<{ deleted: boolean }> {
        const deleted = await this.targetsService.delete(id);
        return { deleted };
    }
}
