import { Module } from "@nestjs/common";
import { MongooseModule } from "@nestjs/mongoose";
import { ConfigModel, ConfigSchema } from "../../database/schemas/config.schema.ts";
import {
    SystemConfigModel,
    SystemConfigSchema,
} from "../../database/schemas/system-config.schema.ts";
import { SystemConfigController } from "./system-config.controller.ts";
import { SystemConfigService } from "./system-config.service.ts";

@Module({
    imports: [
        MongooseModule.forFeature([
            { name: SystemConfigModel.name, schema: SystemConfigSchema },
            { name: ConfigModel.name, schema: ConfigSchema },
        ]),
    ],
    controllers: [SystemConfigController],
    providers: [SystemConfigService],
    exports: [SystemConfigService],
})
export class SystemConfigModule {}
