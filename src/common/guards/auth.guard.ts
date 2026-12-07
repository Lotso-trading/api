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

    async canActivate(context: ExecutionContext): Promise<boolean> {
        const handler = context.getHandler();
        const targetClass = context.getClass();

        const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
            handler,
            targetClass,
        ]);
        if (isPublic) {
            return true;
        }

        const request = context.switchToHttp().getRequest<RequestWithAuth>();
        const botKeyHeader = readSingleHeader(request.headers ?? {}, "x-bot-api-key")?.trim();

        let principal: AuthenticatedPrincipal | null = null;

        if (botKeyHeader !== undefined && botKeyHeader.length > 0) {
            const isValidBotKey = await this.authService.verifyBotKey(botKeyHeader);
            if (!isValidBotKey) {
                throw new UnauthorizedException("Clé API interne bot invalide");
            }
            principal = { role: "bot" };
        } else {
            const authHeader = readSingleHeader(request.headers ?? {}, "authorization");
            const cookieHeader = readSingleHeader(request.headers ?? {}, "cookie");
            const token =
                extractBearerToken(authHeader) ??
                extractCookieValue(cookieHeader, AUTH_COOKIE_NAME);

            if (!token) {
                throw new UnauthorizedException("Authentification requise");
            }

            const payload = await this.authService.verifyDashboardToken(token);
            if (!payload) {
                throw new UnauthorizedException("Session expirée ou jeton JWT invalide");
            }
            const active = await this.authService.isSessionActive(payload.sid);
            if (!active) {
                throw new UnauthorizedException("Session révoquée ou expirée");
            }
            principal = {
                role: "dashboard",
                userRole: payload.userRole,
                sub: payload.sub,
                username: payload.username,
                sid: payload.sid,
                jti: payload.jti,
            };
        }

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
