import {
    type AddTargetInput,
    AddTargetInputSchema,
    type TargetTrader,
    type UpdateTargetInput,
    UpdateTargetInputSchema,
} from "@lotso-trading/shared";
import { Body, Controller, Delete, Get, Param, Patch, Post } from "@nestjs/common";
import { AllowedRoles } from "../../common/decorators/auth.decorator.ts";
import { ParseObjectIdPipe } from "../../common/pipes/parse-object-id.pipe.ts";
import { ZodValidationPipe } from "../../common/pipes/zod-validation.pipe.ts";
import { TargetsService } from "./targets.service.ts";

@Controller("targets")
export class TargetsController {
    constructor(private readonly targetsService: TargetsService) {}

    @AllowedRoles("dashboard", "bot")
    @Get()
    async findAll(): Promise<TargetTrader[]> {
        return await this.targetsService.findAll();
    }

    @AllowedRoles("dashboard", "bot")
    @Get(":id")
    async findById(@Param("id", ParseObjectIdPipe) id: string): Promise<TargetTrader> {
        return await this.targetsService.findById(id);
    }

    @AllowedRoles("dashboard", "bot")
    @Post()
    async create(
        @Body(new ZodValidationPipe(AddTargetInputSchema)) dto: AddTargetInput
    ): Promise<TargetTrader> {
        return await this.targetsService.create(dto);
    }

    @AllowedRoles("dashboard")
    @Patch(":id")
    async update(
        @Param("id", ParseObjectIdPipe) id: string,
        @Body(new ZodValidationPipe(UpdateTargetInputSchema)) dto: UpdateTargetInput
    ): Promise<TargetTrader> {
        return await this.targetsService.update(id, dto);
    }

    @AllowedRoles("dashboard")
    @Delete(":id")
    async delete(@Param("id", ParseObjectIdPipe) id: string): Promise<{ deleted: boolean }> {
        const deleted = await this.targetsService.delete(id);
        return { deleted };
    }
}
