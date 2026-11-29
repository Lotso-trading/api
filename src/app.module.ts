import { Module } from "@nestjs/common";
import { DatabaseModule } from "./database/database.module.ts";
import { ConfigModule } from "./modules/config/config.module.ts";
import { EventsModule } from "./modules/gateway/events.module.ts";
import { MetricsModule } from "./modules/metrics/metrics.module.ts";
import { NotificationsModule } from "./modules/notifications/notifications.module.ts";
import { PositionsModule } from "./modules/positions/positions.module.ts";
import { SystemModule } from "./modules/system/system.module.ts";
import { TargetsModule } from "./modules/targets/targets.module.ts";
import { TradesModule } from "./modules/trades/trades.module.ts";
import { WhaleTradesModule } from "./modules/whale-trades/whale-trades.module.ts";

@Module({
    imports: [
        DatabaseModule,
        NotificationsModule,
        EventsModule,
        SystemModule,
        TargetsModule,
        TradesModule,
        WhaleTradesModule,
        PositionsModule,
        ConfigModule,
        MetricsModule,
    ],
})
export class AppModule {}
