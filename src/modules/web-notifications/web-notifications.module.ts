import { Module } from "@nestjs/common";
import { MongooseModule } from "@nestjs/mongoose";
import { WEB_NOTIFICATIONS_SERVICE_TOKEN } from "../../common/tokens/service.tokens.ts";
import { UserModel, UserSchema } from "../../database/schemas/user.schema.ts";
import {
    WebNotificationModel,
    WebNotificationSchema,
} from "../../database/schemas/web-notification.schema.ts";
import { WebNotificationsController } from "./web-notifications.controller.ts";
import { WebNotificationsService } from "./web-notifications.service.ts";

@Module({
    imports: [
        MongooseModule.forFeature([
            { name: WebNotificationModel.name, schema: WebNotificationSchema },
            { name: UserModel.name, schema: UserSchema },
        ]),
    ],
    controllers: [WebNotificationsController],
    providers: [
        WebNotificationsService,
        { provide: WEB_NOTIFICATIONS_SERVICE_TOKEN, useExisting: WebNotificationsService },
    ],
    exports: [WebNotificationsService, WEB_NOTIFICATIONS_SERVICE_TOKEN],
})
export class WebNotificationsModule {}
