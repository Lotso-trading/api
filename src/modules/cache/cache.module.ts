import { Global, Module } from "@nestjs/common";
import { RedisCacheService } from "./redis-cache.service.ts";

@Global()
@Module({
    providers: [RedisCacheService],
    exports: [RedisCacheService],
})
export class CacheModule {}
