import { Module } from "@nestjs/common";
import { MongooseModule } from "@nestjs/mongoose";
import { ConfigModel, ConfigSchema } from "../../database/schemas/config.schema.ts";
import { PositionModel, PositionSchema } from "../../database/schemas/position.schema.ts";
import { TargetModel, TargetSchema } from "../../database/schemas/target.schema.ts";
import { TradeModel, TradeSchema } from "../../database/schemas/trade.schema.ts";
import { WhaleTradeModel, WhaleTradeSchema } from "../../database/schemas/whale-trade.schema.ts";
import { PositionsModule } from "../positions/positions.module.ts";
import { MetricsController } from "./metrics.controller.ts";
import { MetricsService } from "./metrics.service.ts";
import { TelemetryService } from "./telemetry.service.ts";

@Module({
    imports: [
        MongooseModule.forFeature([
            { name: TradeModel.name, schema: TradeSchema },
            { name: PositionModel.name, schema: PositionSchema },
            { name: TargetModel.name, schema: TargetSchema },
            { name: ConfigModel.name, schema: ConfigSchema },
            { name: WhaleTradeModel.name, schema: WhaleTradeSchema },
        ]),
        PositionsModule,
    ],
    controllers: [MetricsController],
    providers: [MetricsService, TelemetryService],
    exports: [MetricsService, TelemetryService],
})
export class MetricsModule {}
