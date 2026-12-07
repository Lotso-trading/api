import {
    type BotRuntimeSecretsConfig,
    type PublicSystemConfigView,
    type SystemConfigUpdateInput,
    SystemConfigUpdateInputSchema,
} from "@lotso-trading/shared";
import { Body, Controller, Get, Inject, Put, Req } from "@nestjs/common";
import { AllowedRoles } from "../../common/decorators/auth.decorator.ts";
import type { RequestWithAuth } from "../../common/guards/auth.guard.ts";
import { ZodValidationPipe } from "../../common/pipes/zod-validation.pipe.ts";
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
    constructor(
        @Inject(SystemConfigService)
        private readonly systemConfigService: SystemConfigService
    ) {}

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
}
