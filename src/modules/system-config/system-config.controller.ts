import {
    type BotRuntimeSecretsConfig,
    type PublicSystemConfigView,
    type SystemConfigUpdateInput,
    SystemConfigUpdateInputSchema,
    type TargetTrader,
} from "@lotso-trading/shared";
import {
    Body,
    Controller,
    Get,
    Inject,
    Optional,
    Put,
    Req,
    ServiceUnavailableException,
} from "@nestjs/common";
import { ModuleRef } from "@nestjs/core";
import { AllowedRoles } from "../../common/decorators/auth.decorator.ts";
import type { RequestWithAuth } from "../../common/guards/auth.guard.ts";
import { ZodValidationPipe } from "../../common/pipes/zod-validation.pipe.ts";
import { TARGETS_SERVICE_TOKEN } from "../../common/tokens/service.tokens.ts";
import type { TargetsService } from "../targets/targets.service.ts";
import { type SystemConfigActor, SystemConfigService } from "./system-config.service.ts";

interface AuthPrincipalLike {
    readonly role?: string;
    readonly userRole?: string;
    readonly sub?: string;
    readonly username?: string;
}

function extractActorFromAuth(auth?: AuthPrincipalLike): SystemConfigActor | undefined {
    if (!auth) return undefined;
    const userId = auth.sub?.trim() || undefined;
    const username = auth.username?.trim() || undefined;
    const role = auth.userRole?.trim() || auth.role?.trim() || undefined;
    if (!userId && !username && !role) {
        return undefined;
    }
    return {
        ...(userId ? { userId } : {}),
        ...(username ? { username } : {}),
        ...(role ? { role } : {}),
    };
}

@Controller()
export class SystemConfigController {
    private targetsServiceResolved: Pick<TargetsService, "findAllForBot"> | undefined;

    constructor(
        @Inject(SystemConfigService)
        private readonly systemConfigService: SystemConfigService,
        @Optional()
        @Inject(TARGETS_SERVICE_TOKEN)
        targetsService?: Pick<TargetsService, "findAllForBot">,
        @Optional()
        @Inject(ModuleRef)
        private readonly moduleRef?: ModuleRef
    ) {
        this.targetsServiceResolved = targetsService;
    }

    private resolveTargetsService(): Pick<TargetsService, "findAllForBot"> | undefined {
        if (!this.targetsServiceResolved && this.moduleRef) {
            try {
                this.targetsServiceResolved = this.moduleRef.get<
                    Pick<TargetsService, "findAllForBot">
                >(TARGETS_SERVICE_TOKEN, { strict: false });
            } catch {
                // TargetsModule non monté dans ce contexte
            }
        }
        return this.targetsServiceResolved;
    }

    @AllowedRoles("ADMIN")
    @Get("system-config")
    async getPublicConfig(): Promise<PublicSystemConfigView> {
        return await this.systemConfigService.getPublicConfig();
    }

    @AllowedRoles("ADMIN")
    @Put("system-config")
    async updateSystemConfig(
        @Body(new ZodValidationPipe(SystemConfigUpdateInputSchema)) dto: SystemConfigUpdateInput,
        @Req() req?: RequestWithAuth
    ): Promise<PublicSystemConfigView> {
        return await this.systemConfigService.updateSystemConfig(
            dto,
            extractActorFromAuth(req?.auth)
        );
    }

    @AllowedRoles("bot")
    @Get("bot-runtime/config")
    async getBotRuntimeConfig(): Promise<BotRuntimeSecretsConfig> {
        return await this.systemConfigService.getBotRuntimeConfig();
    }

    @AllowedRoles("bot")
    @Get("bot-runtime/targets")
    async getBotRuntimeTargets(): Promise<TargetTrader[]> {
        const targetsService = this.resolveTargetsService();
        if (!targetsService) {
            throw new ServiceUnavailableException("TargetsService indisponible dans ce contexte.");
        }
        return await targetsService.findAllForBot();
    }
}
