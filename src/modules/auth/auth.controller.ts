import { Body, Controller, Get, Headers, HttpCode, Inject, Post, Req, Res } from "@nestjs/common";
import { z } from "zod";
import { Public } from "../../common/decorators/auth.decorator.ts";
import { ZodValidationPipe } from "../../common/pipes/zod-validation.pipe.ts";
import {
    AuthService,
    type LoginResult,
    type PublicKeyMetadata,
    type SessionStatus,
} from "./auth.service.ts";

export const AuthLoginSchema = z.object({
    password: z.string().min(1, "Le mot de passe est requis").max(256),
});
export type AuthLoginInput = z.infer<typeof AuthLoginSchema>;

interface HttpRequestInfo {
    ip?: string;
    protocol?: string;
    secure?: boolean;
    headers?: Record<string, string | string[] | undefined>;
}

interface HttpResponseCookieWriter {
    header?(name: string, value: string): unknown;
    setHeader?(name: string, value: string): unknown;
}

function writeCookieHeader(res: HttpResponseCookieWriter, value: string): void {
    if (typeof res.header === "function") {
        res.header("Set-Cookie", value);
        return;
    }
    res.setHeader?.("Set-Cookie", value);
}

function isHttpsRequest(req?: HttpRequestInfo): boolean {
    if (!req) return false;
    if (req.secure || req.protocol === "https") return true;
    const forwardedProto = req.headers?.["x-forwarded-proto"];
    const rawProto = Array.isArray(forwardedProto) ? forwardedProto[0] : forwardedProto;
    return typeof rawProto === "string" && rawProto.split(",")[0]?.trim().toLowerCase() === "https";
}

function resolveClientKey(req?: HttpRequestInfo): string {
    const forwarded = req?.headers?.["x-forwarded-for"];
    const firstForwarded = Array.isArray(forwarded) ? forwarded[0] : forwarded;
    if (typeof firstForwarded === "string" && firstForwarded.trim()) {
        return firstForwarded.split(",")[0]?.trim() || "unknown";
    }
    return req?.ip || "unknown";
}

@Controller("auth")
export class AuthController {
    constructor(@Inject(AuthService) private readonly authService: AuthService) {}

    @Public()
    @Get("public-key")
    async getPublicKey(): Promise<PublicKeyMetadata> {
        return await this.authService.getPublicKeyInfo();
    }

    @Public()
    @Get("session")
    async getSession(
        @Headers("authorization") authorization?: string,
        @Headers("cookie") cookie?: string
    ): Promise<SessionStatus> {
        return await this.authService.verifyRequestSession(authorization, cookie);
    }

    @Public()
    @Post("login")
    @HttpCode(200)
    async login(
        @Body(new ZodValidationPipe(AuthLoginSchema)) dto: AuthLoginInput,
        @Req() req: HttpRequestInfo,
        @Res({ passthrough: true }) res: HttpResponseCookieWriter
    ): Promise<LoginResult> {
        const result = await this.authService.login(dto.password, resolveClientKey(req));
        const cookieHeader = this.authService.buildAuthCookieHeader(
            result.accessToken,
            this.authService.getCookieTtlSeconds(),
            isHttpsRequest(req)
        );
        writeCookieHeader(res, cookieHeader);
        return result;
    }

    @Public()
    @Post("logout")
    @HttpCode(200)
    logout(
        @Req() req: HttpRequestInfo,
        @Res({ passthrough: true }) res: HttpResponseCookieWriter
    ): { authenticated: false } {
        const clearHeader = this.authService.buildAuthCookieHeader("", 0, isHttpsRequest(req));
        writeCookieHeader(res, clearHeader);
        return { authenticated: false };
    }
}
