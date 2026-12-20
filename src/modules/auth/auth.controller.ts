import {
    type LoginInput,
    LoginInputSchema,
    type SetupAdminInput,
    SetupAdminInputSchema,
    type VerifyTwoFactorInput,
    VerifyTwoFactorInputSchema,
} from "@lotso-trading/shared";
import {
    Body,
    Controller,
    Get,
    Headers,
    HttpCode,
    Inject,
    Post,
    Req,
    Res,
    UnauthorizedException,
} from "@nestjs/common";
import { Public } from "../../common/decorators/auth.decorator.ts";
import { ZodValidationPipe } from "../../common/pipes/zod-validation.pipe.ts";
import { extractCookieValue } from "../../common/utils/jwt.util.ts";
import { REFRESH_COOKIE_NAME } from "../../config/env.config.ts";
import {
    type AuthLoginResult,
    type AuthLoginSuccessResult,
    AuthService,
    type PublicKeyMetadata,
    type RefreshSessionResponseBody,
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
    header?(name: string, value: string | string[]): unknown;
    setHeader?(name: string, value: string | string[]): unknown;
}

function writeCookieHeaders(res: HttpResponseCookieWriter, cookies: string | string[]): void {
    const values = Array.isArray(cookies) ? cookies : [cookies];
    if (values.length === 0) return;
    const payload = values.length === 1 ? (values[0] as string) : values;
    if (typeof res.header === "function") {
        res.header("Set-Cookie", payload);
        return;
    }
    res.setHeader?.("Set-Cookie", payload);
}

function isHttpsRequest(req?: HttpRequestInfo): boolean {
    if (!req) return false;
    return Boolean(req.secure || req.protocol?.trim().toLowerCase() === "https");
}

function resolveClientKey(req?: HttpRequestInfo): string {
    const validatedIp = req?.ip?.trim();
    return validatedIp || "unknown";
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

    private setSessionCookies(
        res: HttpResponseCookieWriter,
        req: HttpRequestInfo,
        accessToken: string,
        refreshToken: string | null
    ): void {
        const https = isHttpsRequest(req);
        const cookies = [
            this.authService.buildAuthCookieHeader(
                accessToken,
                this.authService.getCookieTtlSeconds(),
                https
            ),
        ];
        if (refreshToken) {
            cookies.push(
                this.authService.buildRefreshCookieHeader(
                    refreshToken,
                    this.authService.getRefreshCookieTtlSeconds(),
                    https
                )
            );
        }
        writeCookieHeaders(res, cookies);
    }

    private clearSessionCookies(res: HttpResponseCookieWriter, req: HttpRequestInfo): void {
        const https = isHttpsRequest(req);
        writeCookieHeaders(res, [
            this.authService.buildAuthCookieHeader("", 0, https),
            this.authService.buildRefreshCookieHeader("", 0, https),
        ]);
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
        const created = await this.authService.setupInitialAdminWithRefresh(
            dto,
            extractRequestMeta(req)
        );
        this.setSessionCookies(res, req, created.response.accessToken, created.refreshToken);
        return created.response;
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
        const result = await this.authService.loginWithRefresh(dto, extractRequestMeta(req));
        if ("response" in result) {
            this.setSessionCookies(res, req, result.response.accessToken, result.refreshToken);
            return result.response;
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
        const verified = await this.authService.verifyTwoFactorLoginWithRefresh(
            dto,
            extractRequestMeta(req)
        );
        this.setSessionCookies(res, req, verified.response.accessToken, verified.refreshToken);
        return verified.response;
    }

    @Public()
    @Post("refresh")
    @HttpCode(200)
    async refresh(
        @Headers("cookie") cookie: string | undefined,
        @Req() req: HttpRequestInfo,
        @Res({ passthrough: true }) res: HttpResponseCookieWriter
    ): Promise<RefreshSessionResponseBody> {
        const rawRefreshToken = extractCookieValue(cookie, REFRESH_COOKIE_NAME);
        try {
            const refreshed = await this.authService.refreshSession(
                rawRefreshToken,
                extractRequestMeta(req)
            );
            this.setSessionCookies(
                res,
                req,
                refreshed.accessToken,
                refreshed.rotated ? refreshed.refreshToken : null
            );
            return refreshed.response;
        } catch (err: unknown) {
            if (err instanceof UnauthorizedException) {
                this.clearSessionCookies(res, req);
            }
            throw err;
        }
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
        this.clearSessionCookies(res, req);
        return result;
    }
}
