import type { UserRole } from "@lotso-trading/shared";
import {
    type CanActivate,
    type ExecutionContext,
    ForbiddenException,
    Inject,
    Injectable,
    UnauthorizedException,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { AUTH_COOKIE_NAME } from "../../config/env.config.ts";
import { AuthService } from "../../modules/auth/auth.service.ts";
import { ALLOWED_ROLES_KEY, type AuthRole, IS_PUBLIC_KEY } from "../decorators/auth.decorator.ts";
import { extractBearerToken, extractCookieValue } from "../utils/jwt.util.ts";

export interface AuthenticatedPrincipal {
    role: AuthRole;
    userRole?: UserRole;
    sub?: string;
    username?: string;
    sid?: string;
    jti?: string;
}

export interface RequestWithAuth {
    method?: string;
    url?: string;
    originalUrl?: string;
    ip?: string;
    headers: Record<string, string | string[] | undefined>;
    auth?: AuthenticatedPrincipal;
}

function readSingleHeader(
    headers: Record<string, string | string[] | undefined>,
    name: string
): string | undefined {
    const val = headers[name.toLowerCase()];
    if (Array.isArray(val)) return val[0];
    return typeof val === "string" ? val : undefined;
}

@Injectable()
export class AuthGuard implements CanActivate {
    constructor(
        @Inject(Reflector) private readonly reflector: Reflector,
        @Inject(AuthService) private readonly authService: AuthService
    ) {}

    private async tryResolvePrincipal(
        request: RequestWithAuth,
        options?: { skipBotAuditLog?: boolean }
    ): Promise<{
        principal: AuthenticatedPrincipal | null;
        failureReason?: string;
    }> {
        const headers = request.headers ?? {};
        const botKeyHeader = readSingleHeader(headers, "x-bot-api-key")?.trim();
        const botTimestampHeader = readSingleHeader(headers, "x-bot-timestamp");
        const botSignatureHeader = readSingleHeader(headers, "x-bot-signature");

        if (
            (botKeyHeader !== undefined && botKeyHeader.length > 0) ||
            botTimestampHeader !== undefined ||
            botSignatureHeader !== undefined
        ) {
            const isValidBot =
                typeof this.authService.verifyBotRequest === "function"
                    ? await this.authService.verifyBotRequest({
                          apiKey: botKeyHeader,
                          timestamp: botTimestampHeader,
                          signature: botSignatureHeader,
                          method: request.method,
                          url: request.originalUrl ?? request.url,
                          ipAddress: request.ip,
                          skipAuditLog: options?.skipBotAuditLog,
                      })
                    : await this.authService.verifyBotKey(botKeyHeader);

            if (!isValidBot) {
                return {
                    principal: null,
                    failureReason: "Clé API interne bot ou signature HMAC invalide",
                };
            }
            return { principal: { role: "bot" } };
        }

        const authHeader = readSingleHeader(headers, "authorization");
        const cookieHeader = readSingleHeader(headers, "cookie");
        const token =
            extractBearerToken(authHeader) ?? extractCookieValue(cookieHeader, AUTH_COOKIE_NAME);

        if (!token) {
            return { principal: null, failureReason: "Authentification requise" };
        }

        const payload = await this.authService.verifyDashboardToken(token);
        if (!payload) {
            return { principal: null, failureReason: "Session expirée ou jeton JWT invalide" };
        }

        const active = await this.authService.isSessionActive(payload.sid);
        if (!active) {
            return { principal: null, failureReason: "Session révoquée ou expirée" };
        }

        return {
            principal: {
                role: payload.userRole,
                userRole: payload.userRole,
                sub: payload.sub,
                username: payload.username,
                sid: payload.sid,
                jti: payload.jti,
            },
        };
    }

    async canActivate(context: ExecutionContext): Promise<boolean> {
        const handler = context.getHandler();
        const targetClass = context.getClass();
        const request = context.switchToHttp().getRequest<RequestWithAuth>();

        const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
            handler,
            targetClass,
        ]);
        if (isPublic) {
            try {
                const resolved = await this.tryResolvePrincipal(request, { skipBotAuditLog: true });
                request.auth = resolved.principal ?? undefined;
            } catch {
                request.auth = undefined;
            }
            return true;
        }

        const resolved = await this.tryResolvePrincipal(request);
        if (!resolved.principal) {
            throw new UnauthorizedException(resolved.failureReason ?? "Authentification requise");
        }

        const principal = resolved.principal;
        request.auth = principal;

        const allowedRoles = this.reflector.getAllAndOverride<AuthRole[] | undefined>(
            ALLOWED_ROLES_KEY,
            [handler, targetClass]
        );
        if (allowedRoles && allowedRoles.length > 0) {
            const matchesRole =
                allowedRoles.includes(principal.role) ||
                (principal.userRole !== undefined && allowedRoles.includes(principal.userRole));
            if (!matchesRole) {
                throw new ForbiddenException("Privilèges insuffisants pour cette ressource");
            }
        }

        return true;
    }
}
