import type { IncomingMessage } from "node:http";
import type { UserRole } from "@lotso-trading/shared";
import {
    HttpException,
    Inject,
    Injectable,
    type OnModuleDestroy,
    type OnModuleInit,
    Optional,
} from "@nestjs/common";
import { WebSocket, WebSocketServer } from "ws";
import { ZodError } from "zod";
import type { AuthRole } from "../../common/decorators/auth.decorator.ts";
import { extractBearerToken, extractCookieValue } from "../../common/utils/jwt.util.ts";
import { AUTH_COOKIE_NAME, parseCorsAllowedOrigins } from "../../config/env.config.ts";
import { AuthService } from "../auth/auth.service.ts";

const WS_MAX_PAYLOAD_BYTES = 64 * 1024;
const WS_HEARTBEAT_INTERVAL_MS = 30_000;
const BOT_RELEVANT_EVENTS = new Set([
    "target:created",
    "target:updated",
    "target:deleted",
    "config:updated",
    "position:closed",
    "bot:check-resolutions",
]);

export type WsRpcHandler = (data: unknown, socket: WebSocket) => Promise<unknown> | unknown;

export interface WsUserMetadata {
    readonly userId: string;
    readonly username: string;
    readonly userRole: UserRole;
    readonly sid: string;
}

function formatWsRpcError(err: unknown): { code: string; message: string } {
    if (err instanceof ZodError) {
        const message = err.issues.map((i) => i.message).join(" | ") || "Requête invalide";
        return { code: "VALIDATION_ERROR", message };
    }
    if (err instanceof HttpException) {
        const response = err.getResponse();
        let message = err.message;
        if (typeof response === "string") {
            message = response;
        } else if (response && typeof response === "object" && "message" in response) {
            const raw = (response as { message?: unknown }).message;
            if (Array.isArray(raw)) message = raw.join(", ");
            else if (typeof raw === "string") message = raw;
        }
        return { code: err.name || "HTTP_EXCEPTION", message };
    }
    console.error("[EventsGateway] Erreur RPC WebSocket interne:", err);
    return { code: "INTERNAL_SERVER_ERROR", message: "Une erreur interne est survenue" };
}

function readHeaderValue(
    headers: Record<string, string | string[] | undefined>,
    name: string
): string | undefined {
    const val = headers[name.toLowerCase()];
    if (Array.isArray(val)) return val[0];
    return typeof val === "string" ? val : undefined;
}

function resolveRequestOrigin(
    hostHeader: string | undefined,
    forwardedProtoHeader: string | undefined,
    isTlsSocket: boolean
): string | null {
    if (!hostHeader) return null;
    const trimmedHost = hostHeader.trim().toLowerCase();
    if (!trimmedHost) return null;
    const rawProto = forwardedProtoHeader?.split(",")[0]?.trim().toLowerCase();
    const scheme =
        rawProto === "https" || rawProto === "http" ? rawProto : isTlsSocket ? "https" : "http";
    try {
        return new URL(`${scheme}://${trimmedHost}`).origin;
    } catch {
        return null;
    }
}

function isAllowedWsOrigin(
    originHeader: string | undefined,
    hostHeader: string | undefined,
    forwardedProtoHeader: string | undefined,
    isTlsSocket: boolean,
    configuredOrigins: Set<string>
): boolean {
    if (!originHeader) return true;
    let parsedOrigin: URL;
    try {
        parsedOrigin = new URL(originHeader);
    } catch {
        return false;
    }
    if (configuredOrigins.has(parsedOrigin.origin)) {
        return true;
    }
    const requestOrigin = resolveRequestOrigin(hostHeader, forwardedProtoHeader, isTlsSocket);
    if (requestOrigin && parsedOrigin.origin === requestOrigin) {
        return true;
    }
    if (configuredOrigins.size === 0 && hostHeader) {
        const hostWithoutPort = hostHeader.split(":")[0]?.toLowerCase();
        return Boolean(hostWithoutPort && parsedOrigin.hostname.toLowerCase() === hostWithoutPort);
    }
    return false;
}

@Injectable()
export class EventsGateway implements OnModuleInit, OnModuleDestroy {
    private wss: WebSocketServer | null = null;
    private readonly port =
        Deno.env.get("WS_PORT") !== undefined ? Number(Deno.env.get("WS_PORT")) : 3001;
    private readonly host = Deno.env.get("WS_HOST")?.trim() || "0.0.0.0";
    private readonly botSockets = new Set<WebSocket>();
    private readonly dashboardSockets = new Set<WebSocket>();
    private readonly botPresenceListeners = new Set<(isOnline: boolean) => void>();
    private readonly botVersionListeners = new Set<(version: string | null) => void>();
    private readonly botDryRunListeners = new Set<(dryRun: boolean | null) => void>();
    private readonly broadcastListeners = new Set<(event: string, payload: unknown) => void>();
    private readonly dashboardConnectListeners = new Set<(socket: WebSocket) => void>();
    private readonly dashboardSubscribeListeners = new Set<
        (socket: WebSocket, subscription: Record<string, unknown>) => void
    >();
    private readonly rpcHandlers = new Map<string, WsRpcHandler>();
    private readonly dashboardSubscriptions = new WeakMap<WebSocket, Record<string, unknown>>();
    private readonly verifiedRequestRoles = new WeakMap<IncomingMessage, AuthRole>();
    private readonly verifiedRequestUserMeta = new WeakMap<IncomingMessage, WsUserMetadata>();
    private readonly socketRoles = new WeakMap<WebSocket, AuthRole>();
    private readonly socketUserMeta = new WeakMap<WebSocket, WsUserMetadata>();
    private readonly aliveSockets = new WeakMap<WebSocket, boolean>();
    private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    private listeningPromise: Promise<number> | null = null;
    private botVersion: string | null = null;
    private botDryRun: boolean | null = null;
    private configuredDryRun: boolean | null = null;

    constructor(
        @Optional()
        @Inject(AuthService)
        private readonly authService?: AuthService
    ) {}

    onBroadcast(listener: (event: string, payload: unknown) => void): void {
        this.broadcastListeners.add(listener);
    }

    onDashboardConnect(listener: (socket: WebSocket) => void): void {
        this.dashboardConnectListeners.add(listener);
    }

    onDashboardSubscribe(
        listener: (socket: WebSocket, subscription: Record<string, unknown>) => void
    ): void {
        this.dashboardSubscribeListeners.add(listener);
    }

    registerRpcHandler(action: string, handler: WsRpcHandler): void {
        this.rpcHandlers.set(action, handler);
    }

    hasConnectedDashboards(): boolean {
        return this.dashboardSockets.size > 0;
    }

    getDashboardClients(): Array<{ socket: WebSocket; subscription: Record<string, unknown> }> {
        const list: Array<{ socket: WebSocket; subscription: Record<string, unknown> }> = [];
        for (const socket of this.dashboardSockets) {
            if (socket.readyState === WebSocket.OPEN) {
                list.push({
                    socket,
                    subscription: this.dashboardSubscriptions.get(socket) ?? {},
                });
            }
        }
        return list;
    }

    sendToSocket(socket: WebSocket, event: string, payload: unknown): boolean {
        if (socket.readyState !== WebSocket.OPEN) return false;
        socket.send(JSON.stringify({ event, data: payload, timestamp: Date.now() }));
        return true;
    }

    sendToDashboards(event: string, payload: unknown): void {
        if (this.dashboardSockets.size === 0) return;
        const message = JSON.stringify({ event, data: payload, timestamp: Date.now() });
        for (const client of this.dashboardSockets) {
            if (client.readyState === WebSocket.OPEN) {
                client.send(message);
            }
        }
    }

    onBotPresenceChange(listener: (isOnline: boolean) => void): void {
        this.botPresenceListeners.add(listener);
    }

    onBotVersionChange(listener: (version: string | null) => void): void {
        this.botVersionListeners.add(listener);
    }

    onBotDryRunChange(listener: (dryRun: boolean | null) => void): void {
        this.botDryRunListeners.add(listener);
    }

    isBotConnected(): boolean {
        return this.botSockets.size > 0;
    }

    getBotVersion(): string | null {
        return this.botVersion;
    }

    getBotDryRun(): boolean | null {
        return this.botDryRun;
    }

    getConfiguredDryRun(): boolean | null {
        return this.configuredDryRun;
    }

    getBoundPort(): number {
        const addr = this.wss?.address();
        if (addr && typeof addr === "object" && typeof addr.port === "number") {
            return addr.port;
        }
        return this.port;
    }

    async whenReady(): Promise<number> {
        if (this.listeningPromise) {
            return await this.listeningPromise;
        }
        return this.getBoundPort();
    }

    setBotVersion(version: string | null): void {
        const normalized = version?.trim() || null;
        if (this.botVersion !== normalized) {
            this.botVersion = normalized;
            for (const listener of this.botVersionListeners) {
                listener(this.botVersion);
            }
        }
    }

    setBotDryRun(dryRun: boolean | null): void {
        if (this.botDryRun !== dryRun) {
            this.botDryRun = dryRun;
            for (const listener of this.botDryRunListeners) {
                listener(this.botDryRun);
            }
        }
    }

    setConfiguredDryRun(dryRun: boolean | null): void {
        this.configuredDryRun = dryRun;
    }

    getSocketUserMetadata(socket: WebSocket): WsUserMetadata | undefined {
        return this.socketUserMeta.get(socket);
    }

    private async authenticateUpgradeRequest(
        req: IncomingMessage,
        originHeader: string | undefined,
        isTlsSocket: boolean,
        allowedOrigins: Set<string>
    ): Promise<
        | { allowed: true; role: AuthRole; userMeta?: WsUserMetadata }
        | { allowed: false; code: number; reason: string }
    > {
        if (!this.authService) {
            return { allowed: false, code: 503, reason: "AuthService unavailable" };
        }

        const headers = req.headers as Record<string, string | string[] | undefined>;
        const botKeyHeader = readHeaderValue(headers, "x-bot-api-key")?.trim();

        if (botKeyHeader !== undefined && botKeyHeader.length > 0) {
            const isValidBotKey = await this.authService.verifyBotKey(botKeyHeader);
            if (!isValidBotKey) {
                return { allowed: false, code: 401, reason: "Unauthorized" };
            }
            return { allowed: true, role: "bot" };
        }

        const hostHeader = readHeaderValue(headers, "host");
        const forwardedProtoHeader = readHeaderValue(headers, "x-forwarded-proto");
        if (
            !isAllowedWsOrigin(
                originHeader,
                hostHeader,
                forwardedProtoHeader,
                isTlsSocket,
                allowedOrigins
            )
        ) {
            console.warn(
                `[EventsGateway] Upgrade WebSocket refusé (403 Origin) : origin=${originHeader} host=${hostHeader ?? "none"}`
            );
            return { allowed: false, code: 403, reason: "Forbidden Origin" };
        }

        const authHeader = readHeaderValue(headers, "authorization");
        const cookieHeader = readHeaderValue(headers, "cookie");
        const token =
            extractBearerToken(authHeader) ?? extractCookieValue(cookieHeader, AUTH_COOKIE_NAME);
        if (!token) {
            return { allowed: false, code: 401, reason: "Unauthorized" };
        }

        const payload = await this.authService.verifyDashboardToken(token);
        if (!payload) {
            return { allowed: false, code: 401, reason: "Unauthorized" };
        }
        const sessionActive = await this.authService.isSessionActive(payload.sid);
        if (!sessionActive) {
            return { allowed: false, code: 401, reason: "Unauthorized" };
        }

        return {
            allowed: true,
            role: "dashboard",
            userMeta: {
                userId: payload.sub,
                username: payload.username,
                userRole: payload.userRole,
                sid: payload.sid,
            },
        };
    }

    onModuleInit(): void {
        try {
            const allowedOrigins = parseCorsAllowedOrigins();
            this.wss = new WebSocketServer({
                host: this.host,
                port: this.port,
                maxPayload: WS_MAX_PAYLOAD_BYTES,
                verifyClient: (
                    info: { origin?: string; req: IncomingMessage; secure?: boolean },
                    callback: (res: boolean, code?: number, message?: string) => void
                ) => {
                    void this.authenticateUpgradeRequest(
                        info.req,
                        info.origin,
                        Boolean(info.secure),
                        allowedOrigins
                    )
                        .then((result) => {
                            if (!result.allowed) {
                                callback(false, result.code, result.reason);
                                return;
                            }
                            this.verifiedRequestRoles.set(info.req, result.role);
                            if (result.userMeta) {
                                this.verifiedRequestUserMeta.set(info.req, result.userMeta);
                            }
                            callback(true);
                        })
                        .catch(() => {
                            callback(false, 401, "Unauthorized");
                        });
                },
            });

            this.listeningPromise = new Promise<number>((resolve, reject) => {
                this.wss?.once("listening", () => {
                    const boundPort = this.getBoundPort();
                    console.log(
                        `[EventsGateway] WebSocket server listening on ${this.host}:${boundPort}`
                    );
                    resolve(boundPort);
                });
                this.wss?.once("error", (err: unknown) => {
                    reject(err);
                });
            });

            this.heartbeatTimer = setInterval(() => {
                if (!this.wss) return;
                for (const client of this.wss.clients) {
                    if (this.aliveSockets.get(client) === false) {
                        client.terminate();
                        continue;
                    }
                    this.aliveSockets.set(client, false);
                    try {
                        client.ping();
                    } catch {
                        client.terminate();
                    }
                }
            }, WS_HEARTBEAT_INTERVAL_MS);

            this.wss.on("connection", (socket: WebSocket, req: IncomingMessage) => {
                const authenticatedRole = this.verifiedRequestRoles.get(req);
                if (!authenticatedRole) {
                    socket.close(4001, "Unauthorized");
                    return;
                }

                this.socketRoles.set(socket, authenticatedRole);
                const userMeta = this.verifiedRequestUserMeta.get(req);
                if (userMeta) {
                    this.socketUserMeta.set(socket, userMeta);
                }
                this.aliveSockets.set(socket, true);
                socket.on("pong", () => {
                    this.aliveSockets.set(socket, true);
                });

                if (authenticatedRole === "dashboard") {
                    this.dashboardSockets.add(socket);
                }

                socket.send(JSON.stringify({ event: "connected", timestamp: Date.now() }));

                if (authenticatedRole === "dashboard") {
                    for (const listener of this.dashboardConnectListeners) {
                        try {
                            listener(socket);
                        } catch (err: unknown) {
                            console.warn("[EventsGateway] Erreur listener dashboardConnect:", err);
                        }
                    }
                }

                const url = new URL(req.url || "", `http://localhost:${this.getBoundPort()}`);
                const isBotByUrl = url.searchParams.get("role") === "bot";
                const versionFromUrl = url.searchParams.get("version");
                const dryRunFromUrl = url.searchParams.get("dryRun");

                if (authenticatedRole === "bot" && isBotByUrl) {
                    if (versionFromUrl) {
                        this.setBotVersion(versionFromUrl);
                    }
                    if (dryRunFromUrl === "true" || dryRunFromUrl === "false") {
                        this.setBotDryRun(dryRunFromUrl === "true");
                    }
                    this.registerBotSocket(socket);
                }

                socket.on("message", (raw: unknown) => {
                    try {
                        const data = JSON.parse(String(raw)) as {
                            event?: string;
                            role?: string;
                            version?: string;
                            dryRun?: boolean;
                            requestId?: unknown;
                            action?: unknown;
                            data?: unknown;
                        };
                        if (data?.event === "bot:identify" || data?.role === "bot") {
                            if (this.socketRoles.get(socket) !== "bot") {
                                console.warn(
                                    "[EventsGateway] Tentative non autorisée d'identification bot bloquée"
                                );
                                socket.close(1008, "Forbidden bot role escalation");
                                return;
                            }
                            if (typeof data.version === "string" && data.version.trim()) {
                                this.setBotVersion(data.version);
                            }
                            if (typeof data.dryRun === "boolean") {
                                this.setBotDryRun(data.dryRun);
                            }
                            this.registerBotSocket(socket);
                            return;
                        }

                        if (data?.event === "ws:request") {
                            if (this.socketRoles.get(socket) !== "dashboard") {
                                socket.close(1008, "Forbidden");
                                return;
                            }
                            const requestId =
                                typeof data.requestId === "string" ? data.requestId.trim() : "";
                            const action =
                                typeof data.action === "string" ? data.action.trim() : "";
                            if (!requestId || !action) {
                                return;
                            }
                            const handler = this.rpcHandlers.get(action);
                            if (!handler) {
                                socket.send(
                                    JSON.stringify({
                                        event: "ws:response",
                                        requestId,
                                        ok: false,
                                        error: {
                                            code: "NOT_FOUND",
                                            message: `Action WebSocket inconnue: ${action}`,
                                        },
                                    })
                                );
                                return;
                            }
                            const wsMeta = this.socketUserMeta.get(socket);
                            let abortedForRevocation = false;
                            void Promise.resolve()
                                .then(async () => {
                                    if (wsMeta?.sid && this.authService) {
                                        const stillActive = await this.authService.isSessionActive(
                                            wsMeta.sid
                                        );
                                        if (!stillActive) {
                                            abortedForRevocation = true;
                                            socket.close(1008, "Session revoked");
                                            return undefined;
                                        }
                                    }
                                    return await handler(data.data, socket);
                                })
                                .then((result) => {
                                    if (
                                        !abortedForRevocation &&
                                        socket.readyState === WebSocket.OPEN
                                    ) {
                                        socket.send(
                                            JSON.stringify({
                                                event: "ws:response",
                                                requestId,
                                                ok: true,
                                                data: result,
                                            })
                                        );
                                    }
                                })
                                .catch((err: unknown) => {
                                    if (socket.readyState === WebSocket.OPEN) {
                                        socket.send(
                                            JSON.stringify({
                                                event: "ws:response",
                                                requestId,
                                                ok: false,
                                                error: formatWsRpcError(err),
                                            })
                                        );
                                    }
                                });
                            return;
                        }

                        if (data?.event === "ws:subscribe") {
                            if (this.socketRoles.get(socket) !== "dashboard") {
                                socket.close(1008, "Forbidden");
                                return;
                            }
                            const sub =
                                data.data &&
                                typeof data.data === "object" &&
                                !Array.isArray(data.data)
                                    ? (data.data as Record<string, unknown>)
                                    : {};
                            this.dashboardSubscriptions.set(socket, sub);
                            for (const listener of this.dashboardSubscribeListeners) {
                                try {
                                    listener(socket, sub);
                                } catch (err: unknown) {
                                    console.warn(
                                        "[EventsGateway] Erreur listener dashboardSubscribe:",
                                        err
                                    );
                                }
                            }
                        }
                    } catch (_err: unknown) {
                        // Ignoré
                    }
                });

                socket.on("close", () => {
                    this.dashboardSockets.delete(socket);
                    this.unregisterBotSocket(socket);
                });

                socket.on("error", () => {
                    this.dashboardSockets.delete(socket);
                    this.unregisterBotSocket(socket);
                });
            });
        } catch (err: unknown) {
            console.warn(`[EventsGateway] Could not bind WebSocket port ${this.port}:`, err);
        }
    }

    private registerBotSocket(socket: WebSocket): void {
        if (this.socketRoles.get(socket) !== "bot") return;
        if (!this.botSockets.has(socket)) {
            const wasEmpty = this.botSockets.size === 0;
            this.botSockets.add(socket);
            console.log(
                `[EventsGateway] Bot connecté via WebSocket (actifs: ${this.botSockets.size})`
            );
            if (wasEmpty) {
                for (const listener of this.botPresenceListeners) {
                    listener(true);
                }
            }
        }
    }

    private unregisterBotSocket(socket: WebSocket): void {
        if (this.botSockets.has(socket)) {
            this.botSockets.delete(socket);
            console.log(
                `[EventsGateway] Bot déconnecté du WebSocket (actifs: ${this.botSockets.size})`
            );
            if (this.botSockets.size === 0) {
                this.setBotDryRun(null);
                for (const listener of this.botPresenceListeners) {
                    listener(false);
                }
            }
        }
    }

    onModuleDestroy(): void {
        if (this.heartbeatTimer) {
            clearInterval(this.heartbeatTimer);
            this.heartbeatTimer = null;
        }
        this.dashboardSockets.clear();
        this.botSockets.clear();
        if (this.wss) {
            this.wss.close();
            this.wss = null;
        }
    }

    sendToBots(event: string, payload: unknown): boolean {
        if (this.botSockets.size === 0) return false;
        const message = JSON.stringify({ event, data: payload, timestamp: Date.now() });
        let sentCount = 0;
        for (const client of this.botSockets) {
            if (client.readyState === WebSocket.OPEN) {
                client.send(message);
                sentCount++;
            }
        }
        return sentCount > 0;
    }

    broadcast(event: string, payload: unknown): void {
        for (const listener of this.broadcastListeners) {
            listener(event, payload);
        }
        if (!this.wss) return;
        const message = JSON.stringify({ event, data: payload, timestamp: Date.now() });
        const sendToBot = BOT_RELEVANT_EVENTS.has(event);
        for (const client of this.wss.clients) {
            if (client.readyState !== WebSocket.OPEN) continue;
            const role = this.socketRoles.get(client);
            if (!sendToBot && role === "bot") continue;
            client.send(message);
        }
    }
}
