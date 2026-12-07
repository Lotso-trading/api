import {
    type LoginInput,
    LoginInputSchema,
    type SetupAdminInput,
    SetupAdminInputSchema,
    type VerifyTwoFactorInput,
    VerifyTwoFactorInputSchema,
} from "@lotso-trading/shared";
import { Body, Controller, Get, Headers, HttpCode, Inject, Post, Req, Res } from "@nestjs/common";
import { Public } from "../../common/decorators/auth.decorator.ts";
import { ZodValidationPipe } from "../../common/pipes/zod-validation.pipe.ts";
import {
    type AuthLoginResult,
    type AuthLoginSuccessResult,
    AuthService,
    type PublicKeyMetadata,
    type RequestSessionMetadata,
    type SessionStatus,
} from "./auth.service.ts";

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

function extractRequestMeta(req?: HttpRequestInfo): RequestSessionMetadata {
    const rawUa = req?.headers?.["user-agent"];
    const userAgent = Array.isArray(rawUa) ? rawUa[0] : rawUa;
    return {
        ipAddress: resolveClientKey(req),
        userAgent: typeof userAgent === "string" ? userAgent : null,
    };
}

@Controller("auth")
export class AuthController {
    constructor(@Inject(AuthService) private readonly authService: AuthService) {}

    private setSessionCookie(
        res: HttpResponseCookieWriter,
        req: HttpRequestInfo,
        token: string
    ): void {
        const cookieHeader = this.authService.buildAuthCookieHeader(
            token,
            this.authService.getCookieTtlSeconds(),
            isHttpsRequest(req)
        );
        writeCookieHeader(res, cookieHeader);
    }

    @Public()
    @Get("public-key")
    async getPublicKey(): Promise<PublicKeyMetadata> {
        return await this.authService.getPublicKeyInfo();
    }

    @Public()
    @Get("setup/status")
    async getSetupStatus(): Promise<{ setupRequired: boolean }> {
        return await this.authService.getSetupStatus();
    }

    @Public()
    @Post("setup")
    async setupInitialAdmin(
        @Body(new ZodValidationPipe(SetupAdminInputSchema)) dto: SetupAdminInput,
        @Req() req: HttpRequestInfo,
        @Res({ passthrough: true }) res: HttpResponseCookieWriter
    ): Promise<AuthLoginSuccessResult> {
        const result = await this.authService.setupInitialAdmin(dto, extractRequestMeta(req));
        this.setSessionCookie(res, req, result.accessToken);
        return result;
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
        @Body(new ZodValidationPipe(LoginInputSchema)) dto: LoginInput,
        @Req() req: HttpRequestInfo,
        @Res({ passthrough: true }) res: HttpResponseCookieWriter
    ): Promise<AuthLoginResult> {
        const result = await this.authService.login(dto, extractRequestMeta(req));
        if (result.authenticated) {
            this.setSessionCookie(res, req, result.accessToken);
        }
        return result;
    }

    @Public()
    @Post("2fa/verify")
    @HttpCode(200)
    async verifyTwoFactor(
        @Body(new ZodValidationPipe(VerifyTwoFactorInputSchema)) dto: VerifyTwoFactorInput,
        @Req() req: HttpRequestInfo,
        @Res({ passthrough: true }) res: HttpResponseCookieWriter
    ): Promise<AuthLoginSuccessResult> {
        const result = await this.authService.verifyTwoFactorLogin(dto, extractRequestMeta(req));
        this.setSessionCookie(res, req, result.accessToken);
        return result;
    }

    @Public()
    @Post("logout")
    @HttpCode(200)
    async logout(
        @Headers("authorization") authorization: string | undefined,
        @Headers("cookie") cookie: string | undefined,
        @Req() req: HttpRequestInfo,
        @Res({ passthrough: true }) res: HttpResponseCookieWriter
    ): Promise<{ authenticated: false }> {
        const result = await this.authService.logout(
            authorization,
            cookie,
            extractRequestMeta(req)
        );
        const clearHeader = this.authService.buildAuthCookieHeader("", 0, isHttpsRequest(req));
        writeCookieHeader(res, clearHeader);
        return result;
    }
}
