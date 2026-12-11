import { Module } from "@nestjs/common";
import { MongooseModule } from "@nestjs/mongoose";
import { UserModel, UserSchema } from "../../database/schemas/user.schema.ts";
import { AccountController, UsersController } from "./users.controller.ts";
import { UsersService } from "./users.service.ts";

@Module({
    imports: [MongooseModule.forFeature([{ name: UserModel.name, schema: UserSchema }])],
    controllers: [UsersController, AccountController],
    providers: [UsersService],
    exports: [UsersService],
})
export class UsersModule {}
