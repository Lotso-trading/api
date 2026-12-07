import {
    type WebNotification,
    type WebNotificationsListResponse,
    type WebNotificationsQuery,
    WebNotificationsQuerySchema,
} from "@lotso-trading/shared";
import {
    Controller,
    Get,
    HttpCode,
    Inject,
    Param,
    Patch,
    Post,
    Query,
    Req,
    UnauthorizedException,
} from "@nestjs/common";
import { AllowedRoles } from "../../common/decorators/auth.decorator.ts";
import type { RequestWithAuth } from "../../common/guards/auth.guard.ts";
import { ParseObjectIdPipe } from "../../common/pipes/parse-object-id.pipe.ts";
import { ZodValidationPipe } from "../../common/pipes/zod-validation.pipe.ts";
import { WebNotificationsService } from "./web-notifications.service.ts";

function requireAuthenticatedUserId(req?: RequestWithAuth): string {
    const userId = req?.auth?.sub?.trim();
    if (!userId) {
        throw new UnauthorizedException("Authentification requise");
    }
    return userId;
}

@Controller("notifications")
@AllowedRoles("ADMIN", "OPERATOR", "VIEWER")
export class WebNotificationsController {
    constructor(
        @Inject(WebNotificationsService)
        private readonly webNotificationsService: WebNotificationsService
    ) {}

    @Get()
    async listNotifications(
        @Query(new ZodValidationPipe(WebNotificationsQuerySchema)) query: WebNotificationsQuery,
        @Req() req?: RequestWithAuth
    ): Promise<WebNotificationsListResponse> {
        const userId = requireAuthenticatedUserId(req);
        return await this.webNotificationsService.listForUser(userId, query);
    }

    @Patch(":id/read")
    async markAsRead(
        @Param("id", ParseObjectIdPipe) id: string,
        @Req() req?: RequestWithAuth
    ): Promise<WebNotification> {
        const userId = requireAuthenticatedUserId(req);
        return await this.webNotificationsService.markAsRead(userId, id);
    }

    @Post("read-all")
    @HttpCode(200)
    async markAllAsRead(@Req() req?: RequestWithAuth): Promise<{ updatedCount: number }> {
        const userId = requireAuthenticatedUserId(req);
        return await this.webNotificationsService.markAllAsRead(userId);
    }
}
