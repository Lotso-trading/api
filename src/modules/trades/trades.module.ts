import { Module } from "@nestjs/common";
import { MongooseModule } from "@nestjs/mongoose";
import { ConfigModel, ConfigSchema } from "../../database/schemas/config.schema.ts";
import { TargetModel, TargetSchema } from "../../database/schemas/target.schema.ts";
import { TradeModel, TradeSchema } from "../../database/schemas/trade.schema.ts";
import { WhaleTradeModel, WhaleTradeSchema } from "../../database/schemas/whale-trade.schema.ts";
import { PositionsModule } from "../positions/positions.module.ts";
import { TradesController } from "./trades.controller.ts";
import { TradesService } from "./trades.service.ts";

@Module({
    imports: [
        MongooseModule.forFeature([
            { name: TradeModel.name, schema: TradeSchema },
            { name: TargetModel.name, schema: TargetSchema },
            { name: ConfigModel.name, schema: ConfigSchema },
            { name: WhaleTradeModel.name, schema: WhaleTradeSchema },
        ]),
        PositionsModule,
    ],
    controllers: [TradesController],
    providers: [TradesService],
    exports: [TradesService],
})
export class TradesModule {}
