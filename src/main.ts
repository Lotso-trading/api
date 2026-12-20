import "reflect-metadata";
import { ShutdownSignal } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { AppModule } from "./app.module.ts";
import { TransformInterceptor } from "./common/interceptors/transform.interceptor.ts";
import { validateStartupSecurityConfig } from "./config/env.config.ts";
import { SystemService } from "./modules/system/system.service.ts";

interface FastifyReplyHeaderTarget {
    header(name: string, value: string): void;
}

interface FastifyHookInstance {
    addHook?(
        hook: "onSend",
        fn: (
            req: unknown,
            reply: FastifyReplyHeaderTarget,
            payload: unknown,
            done: (err: Error | null, payload?: unknown) => void
        ) => void
    ): void;
}

export async function bootstrap(): Promise<void> {
    const startupConfig = await validateStartupSecurityConfig();

    const adapter = new FastifyAdapter({
        trustProxy: ["127.0.0.1", "::1", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"],
        bodyLimit: 1024 * 1024,
    });

    const app = await NestFactory.create<NestFastifyApplication>(AppModule, adapter, {
        logger: ["error", "warn", "log"],
    });

    const fastifyInstance = app.getHttpAdapter().getInstance() as FastifyHookInstance;
    fastifyInstance.addHook?.("onSend", (_req, reply, payload, done) => {
        reply.header("X-Content-Type-Options", "nosniff");
        reply.header("X-Frame-Options", "DENY");
        reply.header("Referrer-Policy", "no-referrer");
        reply.header("Cross-Origin-Resource-Policy", "same-site");
        reply.header("Permissions-Policy", "geolocation=(), microphone=(), camera=()");
        done(null, payload);
    });

    app.enableCors({
        origin: (
            origin: string | undefined,
            callback: (err: Error | null, allow: boolean) => void
        ) => {
            if (!origin) {
                callback(null, true);
                return;
            }
            callback(null, startupConfig.corsOrigins.has(origin));
        },
        methods: ["GET", "HEAD", "PUT", "PATCH", "POST", "DELETE", "OPTIONS"],
        allowedHeaders: [
            "Content-Type",
            "Authorization",
            "X-Bot-Api-Key",
            "X-Bot-Timestamp",
            "X-Bot-Signature",
            "X-Request-Id",
        ],
        credentials: true,
    });

    app.setGlobalPrefix("api");
    app.useGlobalInterceptors(new TransformInterceptor());
    app.enableShutdownHooks([ShutdownSignal.SIGTERM, ShutdownSignal.SIGINT]);

    const port = Number(Deno.env.get("API_PORT")) || 3000;
    const host = Deno.env.get("API_HOST") || "0.0.0.0";
    const versions = app.get(SystemService).getVersions();

    await app.listen(port, host);
    console.log("=================================================");
    console.log("🚀 Démarrage de Lotso Copy-Trading API (Fastify)");
    console.log(`Version : v${versions.api} | Shared : v${versions.shared}`);
    console.log(`[Polymarket API] NestJS/Fastify server running on http://${host}:${port}/api`);
    console.log("=================================================");
}

if (import.meta.main) {
    bootstrap().catch((err: unknown) => {
        console.error("[Polymarket API] Fatal error during startup:", err);
        Deno.exit(1);
    });
}
