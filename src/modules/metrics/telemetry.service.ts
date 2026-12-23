import { Inject, Injectable, Optional } from "@nestjs/common";
import { z } from "zod";
import { RedisCacheService } from "../cache/redis-cache.service.ts";

export const TELEMETRY_LATEST_KEY = "bot:telemetry:latest";
export const TELEMETRY_HISTORY_KEY = "bot:telemetry:history";
export const TELEMETRY_LATEST_TTL_SECONDS = 120;
export const TELEMETRY_HISTORY_TTL_SECONDS = 3_600;
export const TELEMETRY_HISTORY_MAX_ITEMS = 60;

const MAX_LATENCY_MS = 86_400_000;
const MAX_SAMPLE_COUNT = 1_000_000;
const MAX_COUNTER_VALUE = 1_000_000_000;
const MAX_TIMESTAMP_MS = 4_102_444_800_000;
const MAX_UPTIME_MS = 31_536_000_000_000;

const nonNegativeLatencyMs = z.number().finite().min(0).max(MAX_LATENCY_MS);
const nonNegativeCounter = z.number().int().min(0).max(MAX_COUNTER_VALUE);

export const LatencySeriesStatsSchema = z
    .object({
        count: z.number().int().min(0).max(MAX_SAMPLE_COUNT),
        min: nonNegativeLatencyMs,
        p50: nonNegativeLatencyMs,
        p95: nonNegativeLatencyMs,
        p99: nonNegativeLatencyMs,
        max: nonNegativeLatencyMs,
        avg: nonNegativeLatencyMs,
    })
    .strict();

export type LatencySeriesStats = z.infer<typeof LatencySeriesStatsSchema>;

const emptySeries = (): LatencySeriesStats => ({
    count: 0,
    min: 0,
    p50: 0,
    p95: 0,
    p99: 0,
    max: 0,
    avg: 0,
});

export const TelemetryMetricsSchema = z
    .object({
        httpRttClob: LatencySeriesStatsSchema.default(emptySeries),
        httpRttDataApi: LatencySeriesStatsSchema.default(emptySeries),
        httpRttGamma: LatencySeriesStatsSchema.default(emptySeries),
        httpRttInternalApi: LatencySeriesStatsSchema.default(emptySeries),
        detectionLagMs: LatencySeriesStatsSchema.default(emptySeries),
        pollDurationMs: LatencySeriesStatsSchema.default(emptySeries),
        pipelinePreOrderMs: LatencySeriesStatsSchema.default(emptySeries),
        clobOrderRttMs: LatencySeriesStatsSchema.default(emptySeries),
        copyE2eMs: LatencySeriesStatsSchema.default(emptySeries),
        eventLoopLagMs: LatencySeriesStatsSchema.default(emptySeries),
    })
    .strict();

export const TelemetryCountersSchema = z
    .object({
        http429Count: nonNegativeCounter.default(0),
        orderbookWsHits: nonNegativeCounter.default(0),
        orderbookRestFallbacks: nonNegativeCounter.default(0),
        apiCacheHits: nonNegativeCounter.default(0),
        apiCacheMisses: nonNegativeCounter.default(0),
        rpcWins: nonNegativeCounter.default(0),
        apiWins: nonNegativeCounter.default(0),
        wsReconnects: nonNegativeCounter.default(0),
    })
    .strict();

export const TelemetrySnapshotSchema = z
    .object({
        capturedAt: z.number().int().min(0).max(MAX_TIMESTAMP_MS),
        uptimeMs: z.number().int().min(0).max(MAX_UPTIME_MS),
        metrics: TelemetryMetricsSchema,
        counters: TelemetryCountersSchema,
    })
    .strict();

export type LatencyMetricName = keyof z.infer<typeof TelemetryMetricsSchema>;
export type TelemetryCounterName = keyof z.infer<typeof TelemetryCountersSchema>;
export type TelemetrySnapshot = z.infer<typeof TelemetrySnapshotSchema>;

export interface TelemetryResponse {
    readonly latest: TelemetrySnapshot | null;
    readonly history: TelemetrySnapshot[];
}

@Injectable()
export class TelemetryService {
    private memoryLatest: TelemetrySnapshot | null = null;
    private memoryHistory: TelemetrySnapshot[] = [];

    constructor(@Optional() @Inject(RedisCacheService) private readonly cache?: RedisCacheService) {}

    private pushMemorySnapshot(snapshot: TelemetrySnapshot): void {
        this.memoryLatest = snapshot;
        this.memoryHistory = [...this.memoryHistory, snapshot].slice(-TELEMETRY_HISTORY_MAX_ITEMS);
    }

    async recordSnapshot(snapshot: TelemetrySnapshot): Promise<void> {
        if (!this.cache) {
            this.pushMemorySnapshot(snapshot);
            return;
        }

        try {
            const existingHistory = await this.cache.getJson<TelemetrySnapshot[]>(
                TELEMETRY_HISTORY_KEY
            );
            const baseHistory = Array.isArray(existingHistory) ? existingHistory : [];
            const nextHistory = [...baseHistory, snapshot].slice(-TELEMETRY_HISTORY_MAX_ITEMS);

            await Promise.all([
                this.cache.setJson(TELEMETRY_LATEST_KEY, snapshot, TELEMETRY_LATEST_TTL_SECONDS),
                this.cache.setJson(
                    TELEMETRY_HISTORY_KEY,
                    nextHistory,
                    TELEMETRY_HISTORY_TTL_SECONDS
                ),
            ]);
            this.memoryLatest = snapshot;
            this.memoryHistory = nextHistory;
        } catch (_err: unknown) {
            this.pushMemorySnapshot(snapshot);
        }
    }

    async getTelemetry(): Promise<TelemetryResponse> {
        if (!this.cache) {
            return {
                latest: this.memoryLatest,
                history: [...this.memoryHistory],
            };
        }

        try {
            const [latest, history] = await Promise.all([
                this.cache.getJson<TelemetrySnapshot>(TELEMETRY_LATEST_KEY),
                this.cache.getJson<TelemetrySnapshot[]>(TELEMETRY_HISTORY_KEY),
            ]);
            const safeHistory = Array.isArray(history) ? history : [];
            return {
                latest: latest ?? null,
                history: safeHistory,
            };
        } catch (_err: unknown) {
            return {
                latest: this.memoryLatest,
                history: [...this.memoryHistory],
            };
        }
    }
}
