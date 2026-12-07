import type {
    CreateBotLogInput,
    SystemLogEntry,
    SystemLogLevel,
    SystemLogSource,
    SystemLogStats24h,
    SystemLogsQuery,
} from "@lotso-trading/shared";
import { BadRequestException, Inject, Injectable, Optional } from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import type { Model } from "mongoose";
import { sanitizeLogPayload } from "../../common/utils/log-sanitizer.util.ts";
import {
    buildPaginatedResponse,
    escapeRegex,
    normalizePagination,
    type PaginatedResult,
} from "../../common/utils/pagination.util.ts";
import {
    type SystemLogDocument,
    SystemLogModel,
} from "../../database/schemas/system-log.schema.ts";
import { EventsGateway } from "../gateway/events.gateway.ts";

const MAX_LOG_TEXT_LENGTH = 4000;
const TRUNCATED_SUFFIX = "...[TRUNCATED]";

export interface CreateSystemLogInput {
    level: SystemLogLevel;
    source: SystemLogSource;
    category: string;
    message: string;
    details?: Record<string, unknown>;
    stack?: string;
    actorUserId?: string;
    actorUsername?: string;
    targetAddress?: string;
    conditionId?: string;
    requestId?: string;
    createdAt?: number;
}

export interface LogsQueryOptions {
    excludeSources?: SystemLogSource[];
}

const URL_CREDENTIALS_REGEX = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^:@\s/]+:[^@\s/]+@)/g;

function sanitizeBoundedText(value: string, maxLength: number): string {
    const sanitized = String(sanitizeLogPayload(value) ?? "").replace(
        URL_CREDENTIALS_REGEX,
        "$1[REDACTED]@"
    );
    if (sanitized.length <= maxLength) {
        return sanitized;
    }
    if (maxLength <= TRUNCATED_SUFFIX.length) {
        return sanitized.slice(0, maxLength);
    }
    return `${sanitized.slice(0, maxLength - TRUNCATED_SUFFIX.length)}${TRUNCATED_SUFFIX}`;
}

function sanitizeDetails(
    details: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
    if (!details) return undefined;
    const sanitized = sanitizeLogPayload(details);
    if (sanitized && typeof sanitized === "object" && !Array.isArray(sanitized)) {
        return sanitized as Record<string, unknown>;
    }
    return undefined;
}

function extractPlainObject(doc: unknown): Record<string, unknown> {
    if (doc && typeof doc === "object" && "toObject" in doc) {
        const candidate = doc as { toObject?: () => unknown };
        if (typeof candidate.toObject === "function") {
            return candidate.toObject() as Record<string, unknown>;
        }
    }
    return (doc ?? {}) as Record<string, unknown>;
}

@Injectable()
export class LogsService {
    constructor(
        @InjectModel(SystemLogModel.name)
        private readonly systemLogModel: Model<SystemLogDocument>,
        @Optional()
        @Inject(EventsGateway)
        private readonly eventsGateway?: EventsGateway
    ) {}

    private emitLogCreated(entry: SystemLogEntry): void {
        this.eventsGateway?.sendToUsers?.("log:created", entry, (principal) => {
            if (principal.userRole === "ADMIN") return true;
            if (principal.userRole === "OPERATOR") return entry.source !== "AUTH";
            return false;
        });
    }

    async record(input: CreateSystemLogInput): Promise<SystemLogEntry> {
        const docPayload = this.prepareLogDocument(input);
        const saved = await this.systemLogModel.create(docPayload);
        const entry = this.mapToSystemLogEntry(extractPlainObject(saved));
        this.emitLogCreated(entry);
        return entry;
    }

    async recordBatch(entries: CreateBotLogInput[]): Promise<{ insertedCount: number }> {
        if (entries.length === 0) {
            return { insertedCount: 0 };
        }

        if (typeof this.systemLogModel.insertMany === "function") {
            const payloads = entries.map((entry) => this.prepareLogDocument(entry));
            const savedDocs = await this.systemLogModel.insertMany(payloads);
            for (const doc of savedDocs) {
                const entry = this.mapToSystemLogEntry(extractPlainObject(doc));
                this.emitLogCreated(entry);
            }
            return { insertedCount: savedDocs.length };
        }

        for (const entry of entries) {
            await this.record(entry);
        }
        return { insertedCount: entries.length };
    }

    async findAll(
        query: SystemLogsQuery,
        options?: LogsQueryOptions
    ): Promise<PaginatedResult<SystemLogEntry>> {
        const { page, limit, skip } = normalizePagination(query.page, query.limit, 20, 100);
        const excludeSources = options?.excludeSources ?? [];

        if (query.source && excludeSources.includes(query.source)) {
            return buildPaginatedResponse([], 0, page, limit);
        }

        const filter: Record<string, unknown> = {};
        if (query.level) filter.level = query.level;
        if (query.source) {
            filter.source = query.source;
        } else if (excludeSources.length > 0) {
            filter.source = { $nin: excludeSources };
        }

        if (query.category && query.category.trim().length > 0) {
            filter.category = query.category.trim();
        }
        if (query.targetAddress && query.targetAddress.trim().length > 0) {
            filter.targetAddress = query.targetAddress.trim().toLowerCase();
        }
        if (query.since !== undefined || query.until !== undefined) {
            const createdAtFilter: Record<string, number> = {};
            if (query.since !== undefined) createdAtFilter.$gte = query.since;
            if (query.until !== undefined) createdAtFilter.$lte = query.until;
            filter.createdAt = createdAtFilter;
        }
        if (query.search && query.search.trim().length > 0) {
            const regex = new RegExp(escapeRegex(query.search.trim()), "i");
            filter.$or = [
                { message: regex },
                { category: regex },
                { actorUsername: regex },
                { targetAddress: regex },
                { conditionId: regex },
                { requestId: regex },
            ];
        }

        const [docs, total] = await Promise.all([
            this.systemLogModel
                .find(filter)
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(limit)
                .lean()
                .exec(),
            this.systemLogModel.countDocuments(filter).exec(),
        ]);

        return buildPaginatedResponse(
            docs.map((doc) => this.mapToSystemLogEntry(doc)),
            total,
            page,
            limit
        );
    }

    async getStats24h(options?: LogsQueryOptions): Promise<SystemLogStats24h> {
        const sinceMs = Date.now() - 24 * 60 * 60 * 1000;
        const matchFilter: Record<string, unknown> = {
            createdAt: { $gte: sinceMs },
        };
        if (options?.excludeSources && options.excludeSources.length > 0) {
            matchFilter.source = { $nin: options.excludeSources };
        }

        const rows = (await this.systemLogModel.aggregate([
            { $match: matchFilter },
            {
                $group: {
                    _id: "$level",
                    count: { $sum: 1 },
                },
            },
        ])) as Array<{ _id?: unknown; count?: unknown }>;

        const stats: SystemLogStats24h = {
            total: 0,
            debugCount: 0,
            infoCount: 0,
            warnCount: 0,
            errorCount: 0,
            criticalCount: 0,
        };

        for (const row of rows) {
            const count = Math.max(0, Math.floor(Number(row.count ?? 0)));
            stats.total += count;
            switch (row._id) {
                case "DEBUG":
                    stats.debugCount += count;
                    break;
                case "INFO":
                    stats.infoCount += count;
                    break;
                case "WARN":
                    stats.warnCount += count;
                    break;
                case "ERROR":
                    stats.errorCount += count;
                    break;
                case "CRITICAL":
                    stats.criticalCount += count;
                    break;
            }
        }

        return stats;
    }

    async pruneOlderThan(days: number): Promise<{ deletedCount: number }> {
        if (!Number.isFinite(days) || days < 1) {
            throw new BadRequestException(
                "Le nombre de jours de rétention doit être supérieur ou égal à 1"
            );
        }

        const safeDays = Math.floor(days);
        const cutoffMs = Date.now() - safeDays * 86_400_000;
        const res = await this.systemLogModel.deleteMany({ createdAt: { $lt: cutoffMs } }).exec();
        return {
            deletedCount: res.deletedCount ?? 0,
        };
    }

    private prepareLogDocument(input: CreateSystemLogInput): Record<string, unknown> {
        const createdAt =
            typeof input.createdAt === "number" &&
            Number.isFinite(input.createdAt) &&
            input.createdAt >= 0
                ? Math.floor(input.createdAt)
                : Date.now();
        const createdAtDate = new Date(createdAt);

        const rawCategory = typeof input.category === "string" ? input.category.trim() : "";
        const category = sanitizeBoundedText(rawCategory || "GENERAL", 100) || "GENERAL";

        const rawMessage = typeof input.message === "string" ? input.message.trim() : "";
        const message =
            sanitizeBoundedText(rawMessage || "[EMPTY_MESSAGE]", MAX_LOG_TEXT_LENGTH) ||
            "[EMPTY_MESSAGE]";

        const details = sanitizeDetails(input.details);
        const rawStack = typeof input.stack === "string" ? input.stack.trim() : "";
        const stack = rawStack ? sanitizeBoundedText(rawStack, MAX_LOG_TEXT_LENGTH) : undefined;

        const actorUserId = input.actorUserId?.trim() || undefined;
        const actorUsername = input.actorUsername?.trim()
            ? input.actorUsername.trim().slice(0, 64)
            : undefined;
        const targetAddress = input.targetAddress?.trim()
            ? input.targetAddress.trim().toLowerCase()
            : undefined;
        const conditionId = input.conditionId?.trim() || undefined;
        const requestId = input.requestId?.trim()
            ? input.requestId.trim().slice(0, 128)
            : undefined;

        return {
            level: input.level,
            source: input.source,
            category,
            message,
            ...(details !== undefined ? { details } : {}),
            ...(stack !== undefined ? { stack } : {}),
            ...(actorUserId !== undefined ? { actorUserId } : {}),
            ...(actorUsername !== undefined ? { actorUsername } : {}),
            ...(targetAddress !== undefined ? { targetAddress } : {}),
            ...(conditionId !== undefined ? { conditionId } : {}),
            ...(requestId !== undefined ? { requestId } : {}),
            createdAt,
            createdAtDate,
        };
    }

    private mapToSystemLogEntry(rawDoc: unknown): SystemLogEntry {
        const doc = (rawDoc ?? {}) as Record<string, unknown>;
        return {
            id: String(doc._id ?? doc.id ?? ""),
            level: doc.level as SystemLogLevel,
            source: doc.source as SystemLogSource,
            category: String(doc.category ?? "GENERAL"),
            message: String(doc.message ?? ""),
            ...(doc.details && typeof doc.details === "object" && !Array.isArray(doc.details)
                ? { details: doc.details as Record<string, unknown> }
                : {}),
            ...(typeof doc.stack === "string" && doc.stack.length > 0 ? { stack: doc.stack } : {}),
            ...(typeof doc.actorUserId === "string" && doc.actorUserId.length > 0
                ? { actorUserId: doc.actorUserId }
                : {}),
            ...(typeof doc.actorUsername === "string" && doc.actorUsername.length > 0
                ? { actorUsername: doc.actorUsername }
                : {}),
            ...(typeof doc.targetAddress === "string" && doc.targetAddress.length > 0
                ? { targetAddress: doc.targetAddress }
                : {}),
            ...(typeof doc.conditionId === "string" && doc.conditionId.length > 0
                ? { conditionId: doc.conditionId }
                : {}),
            ...(typeof doc.requestId === "string" && doc.requestId.length > 0
                ? { requestId: doc.requestId }
                : {}),
            createdAt: Number(doc.createdAt ?? Date.now()),
        };
    }
}
