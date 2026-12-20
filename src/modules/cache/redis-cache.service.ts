import {
    Inject,
    Injectable,
    type OnModuleDestroy,
    type OnModuleInit,
    Optional,
} from "@nestjs/common";
import { Redis } from "ioredis";
import { getCacheAndMetricsConfig } from "../../config/env.config.ts";

export const REDIS_CACHE_OPTIONS = Symbol("REDIS_CACHE_OPTIONS");

export interface RedisLikeClient {
    status: string;
    on(event: string, listener: (...args: unknown[]) => void): unknown;
    connect(): Promise<unknown>;
    get(key: string): Promise<string | null>;
    set(key: string, value: string, expiryMode: "EX", ttlSeconds: number): Promise<unknown>;
    del(...keys: string[]): Promise<number>;
    scan(
        cursor: string,
        matchToken: "MATCH",
        pattern: string,
        countToken: "COUNT",
        count: number
    ): Promise<[string, string[]]>;
    quit(): Promise<unknown>;
    disconnect(): void;
}

export interface RedisCacheOptions {
    readonly redisUrl?: string;
    readonly maxMemoryEntries?: number;
    readonly connectTimeoutMs?: number;
    readonly errorLogIntervalMs?: number;
    readonly clientFactory?: (url: string) => RedisLikeClient;
}

interface MemoryCacheEntry {
    readonly value: string;
    readonly expiresAt: number;
}

const DEFAULT_MAX_MEMORY_ENTRIES = 500;
const DEFAULT_CONNECT_TIMEOUT_MS = 2_500;
const DEFAULT_ERROR_LOG_INTERVAL_MS = 30_000;
const DEFAULT_SCAN_COUNT = 100;
const QUIT_TIMEOUT_MS = 1_000;

function escapeRedisGlobPattern(prefix: string): string {
    return prefix.replace(/([\\*?[\]])/g, "\\$1");
}

function redactRedisUrl(rawUrl: string): string {
    try {
        const parsed = new URL(rawUrl);
        const host = parsed.hostname || "unknown";
        const port = parsed.port ? `:${parsed.port}` : "";
        return `${parsed.protocol}//${host}${port}${parsed.pathname}`;
    } catch {
        return "[invalid-redis-url]";
    }
}

@Injectable()
export class RedisCacheService implements OnModuleInit, OnModuleDestroy {
    private readonly redisUrl?: string;
    private readonly maxMemoryEntries: number;
    private readonly connectTimeoutMs: number;
    private readonly errorLogIntervalMs: number;
    private readonly clientFactory?: (url: string) => RedisLikeClient;

    private readonly memoryCache = new Map<string, MemoryCacheEntry>();
    private client: RedisLikeClient | null = null;
    private redisReady = false;
    private connectInitiated = false;
    private destroyed = false;
    private lastErrorLogAt = 0;

    constructor(
        @Optional()
        @Inject(REDIS_CACHE_OPTIONS)
        options?: RedisCacheOptions
    ) {
        const envConfig = options?.redisUrl !== undefined ? undefined : getCacheAndMetricsConfig();
        this.redisUrl = (options?.redisUrl ?? envConfig?.redisUrl)?.trim() || undefined;
        this.maxMemoryEntries = Math.max(
            16,
            Math.floor(options?.maxMemoryEntries ?? DEFAULT_MAX_MEMORY_ENTRIES)
        );
        this.connectTimeoutMs = Math.max(
            250,
            Math.floor(options?.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS)
        );
        this.errorLogIntervalMs = Math.max(
            1_000,
            Math.floor(options?.errorLogIntervalMs ?? DEFAULT_ERROR_LOG_INTERVAL_MS)
        );
        this.clientFactory = options?.clientFactory;
    }

    onModuleInit(): void {
        if (this.redisUrl && !this.destroyed) {
            void this.ensureConnected();
        }
    }

    async onModuleDestroy(): Promise<void> {
        this.destroyed = true;
        this.redisReady = false;
        const client = this.client;
        this.client = null;
        if (!client) {
            this.memoryCache.clear();
            return;
        }

        if (
            client.status === "ready" ||
            client.status === "connect" ||
            client.status === "connecting"
        ) {
            let timeoutId: ReturnType<typeof setTimeout> | null = null;
            try {
                await Promise.race([
                    client.quit(),
                    new Promise<void>((resolve) => {
                        timeoutId = setTimeout(resolve, QUIT_TIMEOUT_MS);
                    }),
                ]);
            } catch {
                // Fallback disconnect below
            } finally {
                if (timeoutId !== null) {
                    clearTimeout(timeoutId);
                }
                try {
                    client.disconnect();
                } catch {
                    // Ignore disconnect errors on shutdown
                }
            }
        } else {
            try {
                client.disconnect();
            } catch {
                // Ignore disconnect errors on shutdown
            }
        }
        this.memoryCache.clear();
    }

    isRedisConnected(): boolean {
        return Boolean(this.client && this.redisReady && this.client.status === "ready");
    }

    getBackendMode(): "redis" | "memory" {
        return this.isRedisConnected() ? "redis" : "memory";
    }

    private ensureConnected(): void {
        if (!this.redisUrl || this.destroyed || this.connectInitiated) {
            return;
        }
        this.connectInitiated = true;

        try {
            const client = this.clientFactory
                ? this.clientFactory(this.redisUrl)
                : (new Redis(this.redisUrl, {
                      lazyConnect: true,
                      connectTimeout: this.connectTimeoutMs,
                      maxRetriesPerRequest: 1,
                      enableOfflineQueue: false,
                      retryStrategy: (times: number) => {
                          if (this.destroyed) return null;
                          return Math.min(times * 1_000, 30_000);
                      },
                  }) as unknown as RedisLikeClient);

            this.client = client;

            client.on("ready", () => {
                if (this.destroyed) return;
                this.redisReady = true;
                this.memoryCache.clear();
                console.log(
                    `[RedisCacheService] Connecté à Redis (${redactRedisUrl(this.redisUrl ?? "")})`
                );
            });

            client.on("close", () => {
                this.redisReady = false;
            });

            client.on("end", () => {
                this.redisReady = false;
            });

            client.on("error", (err: unknown) => {
                this.redisReady = false;
                this.logRedisErrorThrottled("Connexion/opération Redis indisponible", err);
            });

            void client.connect().catch((err: unknown) => {
                this.redisReady = false;
                this.logRedisErrorThrottled(
                    "Échec de connexion initiale Redis — repli mémoire locale",
                    err
                );
            });
        } catch (err: unknown) {
            this.client = null;
            this.redisReady = false;
            this.logRedisErrorThrottled(
                "Initialisation client Redis impossible — repli mémoire locale",
                err
            );
        }
    }

    private logRedisErrorThrottled(context: string, err: unknown): void {
        const now = Date.now();
        if (now - this.lastErrorLogAt < this.errorLogIntervalMs) {
            return;
        }
        this.lastErrorLogAt = now;
        const message = err instanceof Error ? err.message : String(err);
        console.warn(`[RedisCacheService] ${context}: ${message}`);
    }

    private pruneAndEnsureMemoryCapacity(now: number): void {
        if (this.memoryCache.size < this.maxMemoryEntries) {
            return;
        }
        for (const [key, entry] of this.memoryCache.entries()) {
            if (entry.expiresAt <= now) {
                this.memoryCache.delete(key);
            }
        }
        while (this.memoryCache.size >= this.maxMemoryEntries) {
            const oldestKey = this.memoryCache.keys().next().value;
            if (oldestKey === undefined) break;
            this.memoryCache.delete(oldestKey);
        }
    }

    private getFromMemory<T>(key: string): T | null {
        const entry = this.memoryCache.get(key);
        if (!entry) return null;
        if (entry.expiresAt <= Date.now()) {
            this.memoryCache.delete(key);
            return null;
        }
        try {
            return JSON.parse(entry.value) as T;
        } catch {
            this.memoryCache.delete(key);
            return null;
        }
    }

    private setInMemory(key: string, serialized: string, ttlSeconds: number): void {
        const now = Date.now();
        this.memoryCache.delete(key);
        this.pruneAndEnsureMemoryCapacity(now);
        this.memoryCache.set(key, {
            value: serialized,
            expiresAt: now + ttlSeconds * 1_000,
        });
    }

    async getJson<T>(key: string): Promise<T | null> {
        if (this.redisUrl && !this.connectInitiated && !this.destroyed) {
            this.ensureConnected();
        }
        if (this.isRedisConnected() && this.client) {
            try {
                const raw = await this.client.get(key);
                if (raw === null) return null;
                try {
                    return JSON.parse(raw) as T;
                } catch {
                    await this.client.del(key).catch(() => undefined);
                    return null;
                }
            } catch (err: unknown) {
                this.logRedisErrorThrottled(`Lecture Redis échouée (${key})`, err);
            }
        }
        return this.getFromMemory<T>(key);
    }

    async setJson<T>(key: string, value: T, ttlSeconds: number): Promise<void> {
        if (this.redisUrl && !this.connectInitiated && !this.destroyed) {
            this.ensureConnected();
        }
        const safeTtl = Math.max(1, Math.floor(ttlSeconds));
        const serialized = JSON.stringify(value);
        if (serialized === undefined) return;

        if (this.isRedisConnected() && this.client) {
            try {
                await this.client.set(key, serialized, "EX", safeTtl);
                return;
            } catch (err: unknown) {
                this.logRedisErrorThrottled(`Écriture Redis échouée (${key})`, err);
            }
        }
        this.setInMemory(key, serialized, safeTtl);
    }

    async del(...keys: string[]): Promise<void> {
        const validKeys = keys.filter((k) => k.length > 0);
        if (validKeys.length === 0) return;

        for (const key of validKeys) {
            this.memoryCache.delete(key);
        }

        if (this.isRedisConnected() && this.client) {
            try {
                await this.client.del(...validKeys);
            } catch (err: unknown) {
                this.logRedisErrorThrottled("Suppression Redis échouée", err);
            }
        }
    }

    async delByPrefix(prefix: string): Promise<number> {
        if (!prefix) return 0;

        let memoryDeleted = 0;
        for (const key of Array.from(this.memoryCache.keys())) {
            if (key.startsWith(prefix)) {
                this.memoryCache.delete(key);
                memoryDeleted++;
            }
        }

        if (this.isRedisConnected() && this.client) {
            try {
                const pattern = `${escapeRedisGlobPattern(prefix)}*`;
                let cursor = "0";
                let redisDeleted = 0;
                do {
                    const [nextCursor, keys] = await this.client.scan(
                        cursor,
                        "MATCH",
                        pattern,
                        "COUNT",
                        DEFAULT_SCAN_COUNT
                    );
                    cursor = nextCursor;
                    if (keys.length > 0) {
                        const deleted = await this.client.del(...keys);
                        redisDeleted += Number(deleted || 0);
                    }
                } while (cursor !== "0");
                return redisDeleted;
            } catch (err: unknown) {
                this.logRedisErrorThrottled(`SCAN/DEL Redis échoué (${prefix})`, err);
            }
        }

        return memoryDeleted;
    }
}
