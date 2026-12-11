import { Global, Module } from "@nestjs/common";
import { MongooseModule } from "@nestjs/mongoose";
import { AuthGuard } from "../../common/guards/auth.guard.ts";
import { UserModel, UserSchema } from "../../database/schemas/user.schema.ts";
import { UserSessionModel, UserSessionSchema } from "../../database/schemas/user-session.schema.ts";
import { SystemConfigModule } from "../system-config/system-config.module.ts";
import { AuthController } from "./auth.controller.ts";
import { AuthService } from "./auth.service.ts";

@Global()
@Module({
    imports: [
        MongooseModule.forFeature([
            { name: UserModel.name, schema: UserSchema },
            { name: UserSessionModel.name, schema: UserSessionSchema },
        ]),
        SystemConfigModule,
    ],
    controllers: [AuthController],
    providers: [AuthService, AuthGuard],
    exports: [AuthService, AuthGuard],
})
export class AuthModule {}
