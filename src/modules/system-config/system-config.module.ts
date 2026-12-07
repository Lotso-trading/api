import { Module } from "@nestjs/common";
import { MongooseModule } from "@nestjs/mongoose";
import { SYSTEM_CONFIG_SERVICE_TOKEN } from "../../common/tokens/service.tokens.ts";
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
    providers: [
        SystemConfigService,
        { provide: SYSTEM_CONFIG_SERVICE_TOKEN, useExisting: SystemConfigService },
    ],
    exports: [SystemConfigService, SYSTEM_CONFIG_SERVICE_TOKEN],
})
export class SystemConfigModule {}
