import type { IncomingMessage } from "node:http";
import {
    Inject,
    Injectable,
    type OnModuleDestroy,
    type OnModuleInit,
    Optional,
} from "@nestjs/common";
import { WebSocket, WebSocketServer } from "ws";
import type { AuthRole } from "../../common/decorators/auth.decorator.ts";
import { extractBearerToken, extractCookieValue } from "../../common/utils/jwt.util.ts";
import { AUTH_COOKIE_NAME, parseCorsAllowedOrigins } from "../../config/env.config.ts";
import { AuthService } from "../auth/auth.service.ts";

const WS_MAX_PAYLOAD_BYTES = 64 * 1024;
const WS_HEARTBEAT_INTERVAL_MS = 30_000;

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
    private readonly botPresenceListeners = new Set<(isOnline: boolean) => void>();
    private readonly botVersionListeners = new Set<(version: string | null) => void>();
    private readonly botDryRunListeners = new Set<(dryRun: boolean | null) => void>();
    private readonly broadcastListeners = new Set<(event: string) => void>();
    private readonly verifiedRequestRoles = new WeakMap<IncomingMessage, AuthRole>();
    private readonly socketRoles = new WeakMap<WebSocket, AuthRole>();
    private readonly aliveSockets = new WeakMap<WebSocket, boolean>();
    private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    private listeningPromise: Promise<number> | null = null;
    private botVersion: string | null = null;
    private botDryRun: boolean | null = null;

    constructor(
        @Optional()
        @Inject(AuthService)
        private readonly authService?: AuthService
    ) {}

    onBroadcast(listener: (event: string) => void): void {
        this.broadcastListeners.add(listener);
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

    private async authenticateUpgradeRequest(
        req: IncomingMessage,
        originHeader: string | undefined,
        isTlsSocket: boolean,
        allowedOrigins: Set<string>
    ): Promise<
        { allowed: true; role: AuthRole } | { allowed: false; code: number; reason: string }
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

        return { allowed: true, role: "dashboard" };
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
                this.aliveSockets.set(socket, true);
                socket.on("pong", () => {
                    this.aliveSockets.set(socket, true);
                });

                socket.send(JSON.stringify({ event: "connected", timestamp: Date.now() }));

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
                        }
                    } catch (_err: unknown) {
                        // Ignoré
                    }
                });

                socket.on("close", () => {
                    this.unregisterBotSocket(socket);
                });

                socket.on("error", () => {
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
            listener(event);
        }
        if (!this.wss) return;
        const message = JSON.stringify({ event, data: payload, timestamp: Date.now() });
        for (const client of this.wss.clients) {
            if (client.readyState === WebSocket.OPEN) {
                client.send(message);
            }
        }
    }
}
