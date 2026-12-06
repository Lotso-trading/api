import { Module } from "@nestjs/common";
import { MongooseModule } from "@nestjs/mongoose";
import { WhaleTradeModel, WhaleTradeSchema } from "../../database/schemas/whale-trade.schema.ts";
import { PositionsModule } from "../positions/positions.module.ts";
import { WhaleTradesController } from "./whale-trades.controller.ts";
import { WhaleTradesService } from "./whale-trades.service.ts";

@Module({
    imports: [
        MongooseModule.forFeature([{ name: WhaleTradeModel.name, schema: WhaleTradeSchema }]),
        PositionsModule,
    ],
    controllers: [WhaleTradesController],
    providers: [WhaleTradesService],
    exports: [WhaleTradesService],
})
export class WhaleTradesModule {}
