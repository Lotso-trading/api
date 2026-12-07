import type { ApiErrorResponse } from "@lotso-trading/shared";
import {
    type ArgumentsHost,
    Catch,
    type ExceptionFilter,
    HttpException,
    HttpStatus,
    Inject,
    Optional,
} from "@nestjs/common";
import { HttpAdapterHost } from "@nestjs/core";
import { ZodError } from "zod";
import { LogsService } from "../../modules/logs/logs.service.ts";

interface LegacyResponseWriter {
    status?(code: number): {
        json?(body: ApiErrorResponse): void;
        send?(body: ApiErrorResponse): void;
    };
    code?(code: number): {
        send(body: ApiErrorResponse): void;
    };
}

interface HttpRequestLike {
    method?: string;
    url?: string;
    originalUrl?: string;
    ip?: string;
    headers?: Record<string, string | string[] | undefined>;
    auth?: {
        role?: string;
        userRole?: string;
        sub?: string;
        username?: string;
    };
}

function readSingleHeader(
    headers: Record<string, string | string[] | undefined> | undefined,
    name: string
): string | undefined {
    if (!headers) return undefined;
    const raw = headers[name.toLowerCase()];
    if (Array.isArray(raw)) return raw[0];
    return typeof raw === "string" ? raw : undefined;
}

function resolveClientIp(req?: HttpRequestLike): string | undefined {
    const forwarded = readSingleHeader(req?.headers, "x-forwarded-for");
    if (forwarded?.trim()) {
        return forwarded.split(",")[0]?.trim() || undefined;
    }
    return req?.ip?.trim() || undefined;
}

function isMongoDuplicateKeyError(exception: unknown): boolean {
    if (typeof exception !== "object" || exception === null) return false;
    const record = exception as { code?: unknown; name?: unknown };
    return (
        record.code === 11000 &&
        (record.name === "MongoServerError" || record.name === "MongoError")
    );
}

function isMongooseCastError(exception: unknown): boolean {
    if (typeof exception !== "object" || exception === null) return false;
    const record = exception as { name?: unknown };
    return record.name === "CastError";
}

function isMongooseValidationError(exception: unknown): boolean {
    if (typeof exception !== "object" || exception === null) return false;
    const record = exception as { name?: unknown };
    return record.name === "ValidationError";
}

@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
    constructor(
        @Optional()
        @Inject(HttpAdapterHost)
        private readonly httpAdapterHost?: HttpAdapterHost,
        @Optional()
        @Inject(LogsService)
        private readonly logsService?: LogsService
    ) {}

    catch(exception: unknown, host: ArgumentsHost): void {
        const ctx = host.switchToHttp();
        const rawResponse = ctx.getResponse<LegacyResponseWriter>();
        const rawRequest =
            typeof (ctx as { getRequest?: unknown }).getRequest === "function"
                ? ctx.getRequest<HttpRequestLike>()
                : undefined;

        let status = HttpStatus.INTERNAL_SERVER_ERROR;
        let code = "INTERNAL_SERVER_ERROR";
        let message = "Une erreur interne est survenue sur le serveur";
        let details: unknown;

        if (exception instanceof HttpException) {
            status = exception.getStatus();
            code = exception.name;
            const res = exception.getResponse();
            if (typeof res === "string") {
                message = res;
            } else if (typeof res === "object" && res !== null) {
                const obj = res as Record<string, unknown>;
                if (typeof obj.message === "string") {
                    message = obj.message;
                }
                if (obj.details !== undefined) {
                    details = obj.details;
                }
            }
        } else if (exception instanceof ZodError) {
            status = HttpStatus.BAD_REQUEST;
            code = "BadRequestException";
            message = "Erreur de validation des données d'entrée";
            details = exception.issues.map((issue) => ({
                path: issue.path.join("."),
                message: issue.message,
            }));
        } else if (isMongooseCastError(exception) || isMongooseValidationError(exception)) {
            status = HttpStatus.BAD_REQUEST;
            code = "BadRequestException";
            message = "Identifiant ou paramètre de requête invalide";
        } else if (isMongoDuplicateKeyError(exception)) {
            status = HttpStatus.CONFLICT;
            code = "ConflictException";
            message = "Conflit de données : une ressource identique existe déjà";
        } else {
            console.error("[HttpExceptionFilter] Erreur interne non gérée:", exception);
        }

        if (this.logsService) {
            this.recordExceptionLog(exception, status, code, message, rawRequest);
        }

        const payload: ApiErrorResponse = {
            success: false,
            error: {
                code,
                message,
                ...(details !== undefined ? { details } : {}),
            },
        };

        const httpAdapter = this.httpAdapterHost?.httpAdapter;
        if (httpAdapter) {
            httpAdapter.reply(rawResponse, payload, status);
            return;
        }

        if (typeof rawResponse.code === "function") {
            rawResponse.code(status).send(payload);
            return;
        }

        const statusWriter = rawResponse.status?.(status);
        if (statusWriter && typeof statusWriter.send === "function") {
            statusWriter.send(payload);
            return;
        }
        statusWriter?.json?.(payload);
    }

    private recordExceptionLog(
        exception: unknown,
        status: number,
        code: string,
        safeMessage: string,
        rawRequest?: HttpRequestLike
    ): void {
        if (!this.logsService) return;

        const isInternalError = status >= HttpStatus.INTERNAL_SERVER_ERROR;
        const securityCategory =
            status === HttpStatus.UNAUTHORIZED
                ? "HTTP_UNAUTHORIZED"
                : status === HttpStatus.FORBIDDEN
                  ? "HTTP_FORBIDDEN"
                  : status === HttpStatus.TOO_MANY_REQUESTS
                    ? "HTTP_RATE_LIMITED"
                    : null;

        if (!isInternalError && !securityCategory) {
            return;
        }

        const rawPath = rawRequest?.originalUrl ?? rawRequest?.url;
        const path = typeof rawPath === "string" ? rawPath.split("?")[0] : undefined;
        const method = rawRequest?.method?.trim() || undefined;
        const ipAddress = resolveClientIp(rawRequest);
        const requestId =
            readSingleHeader(rawRequest?.headers, "x-request-id")?.trim() || undefined;
        const actorUserId = rawRequest?.auth?.sub?.trim() || undefined;
        const actorUsername = rawRequest?.auth?.username?.trim() || undefined;
        const actorRole =
            rawRequest?.auth?.userRole?.trim() || rawRequest?.auth?.role?.trim() || undefined;

        const internalMessage =
            exception instanceof Error
                ? exception.message.trim() || safeMessage
                : typeof exception === "string" && exception.trim()
                  ? exception.trim()
                  : safeMessage;
        const stack = isInternalError && exception instanceof Error ? exception.stack : undefined;

        try {
            const pending = this.logsService.record({
                level: isInternalError ? "ERROR" : "WARN",
                source: isInternalError ? "API" : "AUTH",
                category: isInternalError
                    ? "HTTP_INTERNAL_ERROR"
                    : (securityCategory ?? "HTTP_SECURITY"),
                message: isInternalError ? internalMessage : safeMessage,
                details: {
                    statusCode: status,
                    errorCode: code,
                    ...(method ? { method } : {}),
                    ...(path ? { path } : {}),
                    ...(ipAddress ? { ipAddress } : {}),
                    ...(actorRole ? { actorRole } : {}),
                    ...(isInternalError && exception instanceof Error
                        ? { exceptionName: exception.name }
                        : {}),
                },
                ...(stack ? { stack } : {}),
                ...(actorUserId ? { actorUserId } : {}),
                ...(actorUsername ? { actorUsername } : {}),
                ...(requestId ? { requestId } : {}),
            });
            void Promise.resolve(pending).catch((logErr: unknown) => {
                console.error("[HttpExceptionFilter] Échec enregistrement system_logs:", logErr);
            });
        } catch (logErr: unknown) {
            console.error("[HttpExceptionFilter] Échec enregistrement system_logs:", logErr);
        }
    }
}
