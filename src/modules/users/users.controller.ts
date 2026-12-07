import {
    type ChangePasswordInput,
    ChangePasswordInputSchema,
    type ConfirmTwoFactorInput,
    ConfirmTwoFactorInputSchema,
    type CreateUserInput,
    CreateUserInputSchema,
    type DisableTwoFactorInput,
    DisableTwoFactorInputSchema,
    type UpdateNotificationPreferencesInput,
    UpdateNotificationPreferencesInputSchema,
    type UpdateProfileInput,
    UpdateProfileInputSchema,
    type UpdateUserInput,
    UpdateUserInputSchema,
    type UserProfile,
    type UserSessionInfo,
} from "@lotso-trading/shared";
import {
    Body,
    Controller,
    Delete,
    Get,
    HttpCode,
    Inject,
    Param,
    Patch,
    Post,
    Req,
    UnauthorizedException,
} from "@nestjs/common";
import { AllowedRoles } from "../../common/decorators/auth.decorator.ts";
import type { RequestWithAuth } from "../../common/guards/auth.guard.ts";
import { ParseObjectIdPipe } from "../../common/pipes/parse-object-id.pipe.ts";
import { ZodValidationPipe } from "../../common/pipes/zod-validation.pipe.ts";
import { AuthService } from "../auth/auth.service.ts";
import { type UserActor, UsersService } from "./users.service.ts";

function extractActor(req?: RequestWithAuth): UserActor | undefined {
    const userId = req?.auth?.sub?.trim() || undefined;
    const username = req?.auth?.username?.trim() || undefined;
    if (!userId && !username) return undefined;
    return {
        ...(userId ? { userId } : {}),
        ...(username ? { username } : {}),
    };
}

function requireAuthenticatedUser(req?: RequestWithAuth): {
    userId: string;
    sessionId?: string;
} {
    const userId = req?.auth?.sub?.trim();
    if (!userId) {
        throw new UnauthorizedException("Authentification requise");
    }
    const sessionId = req?.auth?.sid?.trim() || undefined;
    return { userId, sessionId };
}

@Controller("users")
@AllowedRoles("ADMIN")
export class UsersController {
    constructor(@Inject(UsersService) private readonly usersService: UsersService) {}

    @Get()
    async listUsers(): Promise<UserProfile[]> {
        return await this.usersService.listUsers();
    }

    @Get(":id")
    async getUser(@Param("id", ParseObjectIdPipe) id: string): Promise<UserProfile> {
        return await this.usersService.getUserById(id);
    }

    @Post()
    async createUser(
        @Body(new ZodValidationPipe(CreateUserInputSchema)) dto: CreateUserInput,
        @Req() req?: RequestWithAuth
    ): Promise<UserProfile> {
        return await this.usersService.createUser(dto, extractActor(req));
    }

    @Patch(":id")
    async updateUser(
        @Param("id", ParseObjectIdPipe) id: string,
        @Body(new ZodValidationPipe(UpdateUserInputSchema)) dto: UpdateUserInput,
        @Req() req?: RequestWithAuth
    ): Promise<UserProfile> {
        return await this.usersService.updateUser(id, dto, extractActor(req));
    }

    @Delete(":id")
    async deleteUser(
        @Param("id", ParseObjectIdPipe) id: string,
        @Req() req?: RequestWithAuth
    ): Promise<{ deleted: true; id: string }> {
        return await this.usersService.deleteUser(id, extractActor(req));
    }
}

@Controller("account")
@AllowedRoles("ADMIN", "OPERATOR", "VIEWER")
export class AccountController {
    constructor(
        @Inject(UsersService) private readonly usersService: UsersService,
        @Inject(AuthService) private readonly authService: AuthService
    ) {}

    @Get("me")
    async getMe(@Req() req?: RequestWithAuth): Promise<UserProfile> {
        const { userId } = requireAuthenticatedUser(req);
        return await this.usersService.getUserById(userId);
    }

    @Patch("profile")
    async updateProfile(
        @Body(new ZodValidationPipe(UpdateProfileInputSchema)) dto: UpdateProfileInput,
        @Req() req?: RequestWithAuth
    ): Promise<UserProfile> {
        const { userId } = requireAuthenticatedUser(req);
        return await this.usersService.updateProfile(userId, dto);
    }

    @Patch("notifications")
    async updateNotifications(
        @Body(new ZodValidationPipe(UpdateNotificationPreferencesInputSchema))
        dto: UpdateNotificationPreferencesInput,
        @Req() req?: RequestWithAuth
    ): Promise<UserProfile> {
        const { userId } = requireAuthenticatedUser(req);
        return await this.usersService.updateNotificationPreferences(userId, dto);
    }

    @Post("password")
    @HttpCode(200)
    async changePassword(
        @Body(new ZodValidationPipe(ChangePasswordInputSchema)) dto: ChangePasswordInput,
        @Req() req?: RequestWithAuth
    ): Promise<{ passwordChanged: true; sessionsRevoked: true }> {
        const { userId } = requireAuthenticatedUser(req);
        return await this.usersService.changePassword(userId, dto);
    }

    @Get("sessions")
    async listSessions(@Req() req?: RequestWithAuth): Promise<UserSessionInfo[]> {
        const { userId, sessionId } = requireAuthenticatedUser(req);
        return await this.authService.listUserSessions(userId, sessionId);
    }

    @Delete("sessions/:sessionId")
    async revokeSession(
        @Param("sessionId") targetSessionId: string,
        @Req() req?: RequestWithAuth
    ): Promise<{ revoked: true; sessionId: string }> {
        const { userId } = requireAuthenticatedUser(req);
        return await this.authService.revokeSession(userId, targetSessionId);
    }

    @Delete("sessions")
    async revokeOtherSessions(@Req() req?: RequestWithAuth): Promise<{ revokedCount: number }> {
        const { userId, sessionId } = requireAuthenticatedUser(req);
        return await this.authService.revokeOtherSessions(userId, sessionId);
    }

    @Post("2fa/setup")
    @HttpCode(200)
    async beginTwoFactorSetup(
        @Req() req?: RequestWithAuth
    ): Promise<{ secret: string; otpauthUri: string }> {
        const { userId } = requireAuthenticatedUser(req);
        return await this.authService.beginTwoFactorSetup(userId);
    }

    @Post("2fa/confirm")
    @HttpCode(200)
    async confirmTwoFactorSetup(
        @Body(new ZodValidationPipe(ConfirmTwoFactorInputSchema)) dto: ConfirmTwoFactorInput,
        @Req() req?: RequestWithAuth
    ): Promise<{ twoFactorEnabled: true; backupCodes: string[] }> {
        const { userId } = requireAuthenticatedUser(req);
        return await this.authService.confirmTwoFactorSetup(userId, dto.code);
    }

    @Post("2fa/disable")
    @HttpCode(200)
    async disableTwoFactor(
        @Body(new ZodValidationPipe(DisableTwoFactorInputSchema)) dto: DisableTwoFactorInput,
        @Req() req?: RequestWithAuth
    ): Promise<{ twoFactorEnabled: false }> {
        const { userId } = requireAuthenticatedUser(req);
        return await this.authService.disableTwoFactor(userId, dto.password, dto.code);
    }
}
