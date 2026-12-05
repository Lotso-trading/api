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

interface LegacyResponseWriter {
    status?(code: number): {
        json?(body: ApiErrorResponse): void;
        send?(body: ApiErrorResponse): void;
    };
    code?(code: number): {
        send(body: ApiErrorResponse): void;
    };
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
        private readonly httpAdapterHost?: HttpAdapterHost
    ) {}

    catch(exception: unknown, host: ArgumentsHost): void {
        const ctx = host.switchToHttp();
        const rawResponse = ctx.getResponse<LegacyResponseWriter>();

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
}
