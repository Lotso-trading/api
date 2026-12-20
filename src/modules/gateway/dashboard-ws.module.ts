import { Module } from "@nestjs/common";
import { ConfigModule } from "../config/config.module.ts";
import { MetricsModule } from "../metrics/metrics.module.ts";
import { PositionsModule } from "../positions/positions.module.ts";
import { SystemModule } from "../system/system.module.ts";
import { TargetsModule } from "../targets/targets.module.ts";
import { TradesModule } from "../trades/trades.module.ts";
import { WhaleTradesModule } from "../whale-trades/whale-trades.module.ts";
import { DashboardWsService } from "./dashboard-ws.service.ts";

@Module({
    imports: [
        SystemModule,
        MetricsModule,
        TargetsModule,
        PositionsModule,
        TradesModule,
        ConfigModule,
        WhaleTradesModule,
    ],
    providers: [DashboardWsService],
})
export class DashboardWsModule {}
