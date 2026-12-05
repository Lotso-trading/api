import { Module } from "@nestjs/common";
import { MongooseModule } from "@nestjs/mongoose";
import { getMongoUri } from "../config/env.config.ts";

@Module({
    imports: [
        MongooseModule.forRootAsync({
            useFactory: () => ({
                uri: getMongoUri(),
                maxPoolSize: 10,
                minPoolSize: 1,
                serverSelectionTimeoutMS: 5000,
            }),
        }),
    ],
    exports: [MongooseModule],
})
export class DatabaseModule {}
