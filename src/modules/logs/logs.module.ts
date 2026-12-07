import { Global, Module } from "@nestjs/common";
import { MongooseModule } from "@nestjs/mongoose";
import { SystemLogModel, SystemLogSchema } from "../../database/schemas/system-log.schema.ts";
import { LogsController } from "./logs.controller.ts";
import { LogsService } from "./logs.service.ts";

@Global()
@Module({
    imports: [MongooseModule.forFeature([{ name: SystemLogModel.name, schema: SystemLogSchema }])],
    controllers: [LogsController],
    providers: [LogsService],
    exports: [LogsService],
})
export class LogsModule {}
