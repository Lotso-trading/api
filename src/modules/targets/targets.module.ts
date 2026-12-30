import { Module } from "@nestjs/common";
import { MongooseModule } from "@nestjs/mongoose";
import { TARGETS_SERVICE_TOKEN } from "../../common/tokens/service.tokens.ts";
import { PositionModel, PositionSchema } from "../../database/schemas/position.schema.ts";
import { TargetModel, TargetSchema } from "../../database/schemas/target.schema.ts";
import { TradeModel, TradeSchema } from "../../database/schemas/trade.schema.ts";
import { TargetsController } from "./targets.controller.ts";
import { TargetsService } from "./targets.service.ts";
import { WhaleScoringService } from "./whale-scoring.service.ts";

@Module({
    imports: [
        MongooseModule.forFeature([
            { name: TargetModel.name, schema: TargetSchema },
            { name: PositionModel.name, schema: PositionSchema },
            { name: TradeModel.name, schema: TradeSchema },
        ]),
    ],
    controllers: [TargetsController],
    providers: [
        TargetsService,
        WhaleScoringService,
        { provide: TARGETS_SERVICE_TOKEN, useExisting: TargetsService },
    ],
    exports: [TargetsService, WhaleScoringService, TARGETS_SERVICE_TOKEN],
})
export class TargetsModule {}
