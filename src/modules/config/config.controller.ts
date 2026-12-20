import type {
    WalletAdjustmentInput,
    WalletDepositInput,
    WalletWithdrawInput,
} from "@lotso-trading/shared";
import {
    WalletAdjustmentInputSchema,
    WalletDepositInputSchema,
    WalletWithdrawInputSchema,
} from "@lotso-trading/shared";
import { Body, Controller, ForbiddenException, Get, Post, Put, Req } from "@nestjs/common";
import { z } from "zod";
import { AllowedRoles, Public } from "../../common/decorators/auth.decorator.ts";
import type { RequestWithAuth } from "../../common/guards/auth.guard.ts";
import { ZodValidationPipe } from "../../common/pipes/zod-validation.pipe.ts";
import {
    ExtendedUpdateRiskConfigInputSchema,
    type RiskConfigWithHorizon,
    type UpdateRiskConfigWithHorizon,
} from "../../common/utils/risk-extension.util.ts";
import { BotConfigService } from "./config.service.ts";

export const HeartbeatInputSchema = z
    .object({
        version: z.string().trim().min(1).max(64).optional(),
        dryRun: z.boolean().optional(),
        liveBalanceUsdc: z.number().finite().min(0).max(1_000_000_000).optional(),
    })
    .default({});
export type HeartbeatInput = z.infer<typeof HeartbeatInputSchema>;

@Controller("config")
export class ConfigController {
    constructor(private readonly configService: BotConfigService) {}

    @Public()
    @Get()
    async getConfig(): Promise<RiskConfigWithHorizon> {
        return await this.configService.getConfig();
    }

    @AllowedRoles("ADMIN", "OPERATOR")
    @Put()
    async updateConfig(
        @Body(new ZodValidationPipe(ExtendedUpdateRiskConfigInputSchema))
        dto: UpdateRiskConfigWithHorizon,
        @Req() req?: RequestWithAuth
    ): Promise<RiskConfigWithHorizon> {
        const userRole = req?.auth?.userRole;
        if (userRole !== "ADMIN" && userRole !== "OPERATOR") {
            throw new ForbiddenException("Privilèges insuffisants pour modifier la configuration.");
        }
        if (dto.dryRun !== undefined) {
            const current = await this.configService.getConfig();
            if (dto.dryRun !== current.dryRun && userRole !== "ADMIN") {
                throw new ForbiddenException(
                    "Seul un administrateur peut basculer le mode global LIVE / Simulation."
                );
            }
        }
        return await this.configService.updateConfig(dto);
    }

    @AllowedRoles("OPERATOR", "ADMIN")
    @Post("wallet/deposit")
    async deposit(
        @Body(new ZodValidationPipe(WalletDepositInputSchema)) dto: WalletDepositInput
    ): Promise<{ success: boolean; simulatedBalanceUsdc: number; availableCashUsdc: number }> {
        return await this.configService.adjustVirtualWallet("DEPOSIT", dto.amountUsdc);
    }

    @AllowedRoles("OPERATOR", "ADMIN")
    @Post("wallet/withdraw")
    async withdraw(
        @Body(new ZodValidationPipe(WalletWithdrawInputSchema)) dto: WalletWithdrawInput
    ): Promise<{ success: boolean; simulatedBalanceUsdc: number; availableCashUsdc: number }> {
        return await this.configService.adjustVirtualWallet("WITHDRAW", dto.amountUsdc);
    }

    @AllowedRoles("OPERATOR", "ADMIN")
    @Post("wallet/adjust")
    async adjust(
        @Body(new ZodValidationPipe(WalletAdjustmentInputSchema)) dto: WalletAdjustmentInput
    ): Promise<{ success: boolean; simulatedBalanceUsdc: number; availableCashUsdc: number }> {
        return await this.configService.adjustVirtualWallet(dto.action, dto.amountUsdc);
    }

    @AllowedRoles("bot")
    @Post("heartbeat")
    async heartbeat(
        @Body(new ZodValidationPipe(HeartbeatInputSchema)) body: HeartbeatInput
    ): Promise<{ success: boolean }> {
        await this.configService.recordHeartbeat(body.version, body.dryRun, body.liveBalanceUsdc);
        return { success: true };
    }

    @AllowedRoles("bot")
    @Post("shutdown")
    async shutdown(): Promise<{ success: boolean }> {
        await this.configService.recordShutdown();
        return { success: true };
    }
}
