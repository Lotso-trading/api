import { Module } from "@nestjs/common";
import { MongooseModule } from "@nestjs/mongoose";
import { TargetModel, TargetSchema } from "../../database/schemas/target.schema.ts";
import {
    WhaleSnapshotModel,
    WhaleSnapshotSchema,
} from "../../database/schemas/whale-snapshot.schema.ts";
import { WhaleTradeModel, WhaleTradeSchema } from "../../database/schemas/whale-trade.schema.ts";
import { PositionsModule } from "../positions/positions.module.ts";
import { WhaleTradesController } from "./whale-trades.controller.ts";
import { WhaleTradesService } from "./whale-trades.service.ts";

@Module({
    imports: [
        MongooseModule.forFeature([
            { name: WhaleTradeModel.name, schema: WhaleTradeSchema },
            { name: WhaleSnapshotModel.name, schema: WhaleSnapshotSchema },
            { name: TargetModel.name, schema: TargetSchema },
        ]),
        PositionsModule,
    ],
    controllers: [WhaleTradesController],
    providers: [WhaleTradesService],
    exports: [WhaleTradesService],
})
export class WhaleTradesModule {}
