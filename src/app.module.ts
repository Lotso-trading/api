import { Module } from "@nestjs/common";
import { APP_FILTER, APP_GUARD } from "@nestjs/core";
import { HttpExceptionFilter } from "./common/filters/http-exception.filter.ts";
import { AuthGuard } from "./common/guards/auth.guard.ts";
import { DatabaseModule } from "./database/database.module.ts";
import { AuthModule } from "./modules/auth/auth.module.ts";
import { CacheModule } from "./modules/cache/cache.module.ts";
import { ConfigModule } from "./modules/config/config.module.ts";
import { DashboardWsModule } from "./modules/gateway/dashboard-ws.module.ts";
import { EventsModule } from "./modules/gateway/events.module.ts";
import { LogsModule } from "./modules/logs/logs.module.ts";
import { MetricsModule } from "./modules/metrics/metrics.module.ts";
import { NotificationsModule } from "./modules/notifications/notifications.module.ts";
import { PositionsModule } from "./modules/positions/positions.module.ts";
import { SystemModule } from "./modules/system/system.module.ts";
import { SystemConfigModule } from "./modules/system-config/system-config.module.ts";
import { TargetsModule } from "./modules/targets/targets.module.ts";
import { TradesModule } from "./modules/trades/trades.module.ts";
import { UsersModule } from "./modules/users/users.module.ts";
import { WebNotificationsModule } from "./modules/web-notifications/web-notifications.module.ts";
import { WhaleTradesModule } from "./modules/whale-trades/whale-trades.module.ts";

@Module({
    imports: [
        DatabaseModule,
        CacheModule,
        LogsModule,
        EventsModule,
        SystemConfigModule,
        AuthModule,
        UsersModule,
        NotificationsModule,
        SystemModule,
        TargetsModule,
        TradesModule,
        WhaleTradesModule,
        PositionsModule,
        ConfigModule,
        MetricsModule,
        DashboardWsModule,
        WebNotificationsModule,
    ],
    providers: [
        {
            provide: APP_FILTER,
            useClass: HttpExceptionFilter,
        },
        {
            provide: APP_GUARD,
            useClass: AuthGuard,
        },
    ],
})
export class AppModule {}
