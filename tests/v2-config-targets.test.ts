import "reflect-metadata";
import { assertEquals, assertMatch, assertRejects } from "jsr:@std/assert";
import { type ExecutedTrade, type TargetTrader, TargetTraderSchema } from "@lotso-trading/shared";
import {
    ForbiddenException,
    Global,
    Module,
    RequestMethod,
    UnauthorizedException,
} from "@nestjs/common";
import { METHOD_METADATA, PATH_METADATA } from "@nestjs/common/constants";
import { APP_GUARD, HttpAdapterHost, NestFactory, Reflector } from "@nestjs/core";
import { getConnectionToken } from "@nestjs/mongoose";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import type { Model } from "mongoose";
import { ALLOWED_ROLES_KEY } from "../src/common/decorators/auth.decorator.ts";
import { HttpExceptionFilter } from "../src/common/filters/http-exception.filter.ts";
import { AuthGuard, type RequestWithAuth } from "../src/common/guards/auth.guard.ts";
import { TransformInterceptor } from "../src/common/interceptors/transform.interceptor.ts";
import {
    decryptSecret,
    deriveEncryptionKey,
    encryptSecret,
} from "../src/common/utils/crypto-secrets.util.ts";
import { resolveEffectiveDryRun } from "../src/common/utils/execution-mode.util.ts";
import { generateAsymmetricKeyPairPem } from "../src/common/utils/jwt.util.ts";
import { type ConfigDocument, ConfigModel } from "../src/database/schemas/config.schema.ts";
import { type PositionDocument, PositionModel } from "../src/database/schemas/position.schema.ts";
import {
    type SystemConfigDocument,
    SystemConfigModel,
} from "../src/database/schemas/system-config.schema.ts";
import { SystemLogModel } from "../src/database/schemas/system-log.schema.ts";
import {
    type TargetDocument,
    TargetModel,
    TargetNotificationsSchema,
    TargetSchema,
} from "../src/database/schemas/target.schema.ts";
import type { TradeDocument } from "../src/database/schemas/trade.schema.ts";
import { UserModel } from "../src/database/schemas/user.schema.ts";
import { UserSessionModel } from "../src/database/schemas/user-session.schema.ts";
import { AuthModule } from "../src/modules/auth/auth.module.ts";
import { AuthService } from "../src/modules/auth/auth.service.ts";
import { ConfigController } from "../src/modules/config/config.controller.ts";
import { BotConfigService } from "../src/modules/config/config.service.ts";
import { EventsGateway } from "../src/modules/gateway/events.gateway.ts";
import { EventsModule } from "../src/modules/gateway/events.module.ts";
import { LogsModule } from "../src/modules/logs/logs.module.ts";
import type { CreateSystemLogInput, LogsService } from "../src/modules/logs/logs.service.ts";
import { MetricsService } from "../src/modules/metrics/metrics.service.ts";
import type { DiscordNotifierService } from "../src/modules/notifications/discord-notifier.service.ts";
import { PositionsService } from "../src/modules/positions/positions.service.ts";
import { SystemConfigController } from "../src/modules/system-config/system-config.controller.ts";
import { SystemConfigModule } from "../src/modules/system-config/system-config.module.ts";
import { SystemConfigService } from "../src/modules/system-config/system-config.service.ts";
import { TargetsModule } from "../src/modules/targets/targets.module.ts";
import { TargetsService } from "../src/modules/targets/targets.service.ts";
import { TradesService } from "../src/modules/trades/trades.service.ts";

const SAMPLE_HEX_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const OTHER_HEX_KEY = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";
const WHALE_ADDR_1 = "0x1111111111111111111111111111111111111111";
const WHALE_ADDR_2 = "0x2222222222222222222222222222222222222222";
const WEBHOOK_SECRET_1 = "https://discord.com/api/webhooks/111111/secret-token-whale-one";
const WEBHOOK_SECRET_2 = "https://discord.com/api/webhooks/222222/secret-token-whale-two";

async function withEnvOverrides(
    overrides: Record<string, string | undefined>,
    fn: () => Promise<void> | void
): Promise<void> {
    const prev = new Map<string, string | undefined>();
    for (const [k, v] of Object.entries(overrides)) {
        prev.set(k, Deno.env.get(k));
        if (v === undefined) Deno.env.delete(k);
        else Deno.env.set(k, v);
    }
    try {
        await fn();
    } finally {
        for (const [k, v] of prev.entries()) {
            if (v === undefined) Deno.env.delete(k);
            else Deno.env.set(k, v);
        }
    }
}

Deno.test("BotConfigService & execution-mode.util - dryRun est 100% piloté par la BDD sans lire DRY_RUN", async () => {
    await withEnvOverrides({ DRY_RUN: "false" }, async () => {
        const storedDoc: Record<string, unknown> = {
            key: "singleton",
            dryRun: true,
            sizingMode: "PERCENT_BALANCE",
            balancePercentPerTrade: 0.03,
            maxCapPerTradeUsdc: 50,
            minPrice: 0.05,
            maxPrice: 0.9,
            copySellOrders: true,
            simulatedBalanceUsdc: 1000,
        };

        const mockConfigModel = {
            findOne: () => ({
                lean: () => ({ exec: () => Promise.resolve({ ...storedDoc }) }),
            }),
            findOneAndUpdate: (_q: unknown, op: { $set?: Record<string, unknown> }) => {
                Object.assign(storedDoc, op.$set ?? {});
                return {
                    lean: () => ({ exec: () => Promise.resolve({ ...storedDoc }) }),
                };
            },
        };

        const gateway = new EventsGateway();
        // Même si le bot avait annoncé dryRun=false avant init, la BDD (dryRun: true) fait foi
        gateway.setBotDryRun(false);

        let metricsBroadcastCount = 0;
        const broadcastedEvents: Array<{ event: string; payload: unknown }> = [];
        gateway.onBroadcast((event, payload) => {
            broadcastedEvents.push({ event, payload });
        });

        const mockMetricsService = {
            broadcastMetrics: () => {
                metricsBroadcastCount++;
                return Promise.resolve({ availableCashUsdc: 1000 });
            },
        } as unknown as MetricsService;

        const service = new BotConfigService(
            mockConfigModel as unknown as Model<ConfigDocument>,
            gateway,
            mockMetricsService
        );

        // 1. onModuleInit charge la BDD et synchronise EventsGateway.configuredDryRun = true
        await service.onModuleInit();
        assertEquals(gateway.getConfiguredDryRun(), true);
        assertEquals(service.getEffectiveDryRun(), true);
        assertEquals(resolveEffectiveDryRun(gateway), true);

        // 2. Bascule BDD vers LIVE (dryRun: false) -> met à jour gateway, broadcast config:updated + metrics
        const updatedLive = await service.updateConfig({ dryRun: false });
        assertEquals(storedDoc.dryRun, false);
        assertEquals(updatedLive.dryRun, false);
        assertEquals(service.getEffectiveDryRun(), false);
        assertEquals(gateway.getConfiguredDryRun(), false);
        assertEquals(resolveEffectiveDryRun(gateway), false);
        assertEquals(metricsBroadcastCount, 1);
        assertEquals(
            broadcastedEvents.some(
                (e) =>
                    e.event === "config:updated" &&
                    (e.payload as { dryRun?: boolean }).dryRun === false
            ),
            true
        );

        // 3. Bascule BDD vers Simulation (dryRun: true) même avec DRY_RUN="false" dans l'env
        const updatedSim = await service.updateConfig({ dryRun: true });
        assertEquals(storedDoc.dryRun, true);
        assertEquals(updatedSim.dryRun, true);
        assertEquals(service.getEffectiveDryRun(), true);
        assertEquals(gateway.getConfiguredDryRun(), true);
        assertEquals(resolveEffectiveDryRun(gateway), true);
        assertEquals(metricsBroadcastCount, 2);

        // 4. resolveEffectiveDryRun sans configuredDryRun ni botDryRun retourne true même si DRY_RUN="false"
        const blankGateway = new EventsGateway();
        assertEquals(resolveEffectiveDryRun(blankGateway), true);
        assertEquals(resolveEffectiveDryRun(null), true);
    });
});

Deno.test("MetricsService - utilise DEFAULT_RISK_CONFIG.simulatedBalanceUsdc sans lire SIMULATED_BALANCE_USDC", async () => {
    await withEnvOverrides({ SIMULATED_BALANCE_USDC: "99999", DRY_RUN: "false" }, async () => {
        const gateway = new EventsGateway();
        gateway.setConfiguredDryRun(true);

        const mockTradeModel = {
            aggregate: () => Promise.resolve([]),
            countDocuments: () => ({ exec: () => Promise.resolve(0) }),
            find: () => ({ sort: () => ({ lean: () => ({ exec: () => Promise.resolve([]) }) }) }),
        };
        const mockPositionModel = {
            aggregate: () => Promise.resolve([]),
            find: () => ({ lean: () => ({ exec: () => Promise.resolve([]) }) }),
        };
        const mockTargetModel = {
            countDocuments: () => ({ exec: () => Promise.resolve(0) }),
            find: () => ({ lean: () => ({ exec: () => Promise.resolve([]) }) }),
        };
        // Document sans simulatedBalanceUsdc explicite -> doit retomber sur 1000 (jamais 99999)
        const mockConfigModel = {
            findOne: () => ({
                lean: () => ({ exec: () => Promise.resolve({ key: "singleton", dryRun: true }) }),
            }),
            updateOne: () => ({ exec: () => Promise.resolve({ modifiedCount: 1 }) }),
        };

        const metricsService = new MetricsService(
            mockTradeModel as unknown as Model<TradeDocument>,
            mockPositionModel as unknown as Model<PositionDocument>,
            mockTargetModel as unknown as Model<TargetDocument>,
            mockConfigModel as unknown as Model<ConfigDocument>,
            gateway
        );

        const metrics = await metricsService.getMetrics();
        assertEquals(metrics.initialCapitalUsdc, 1000);
        assertEquals(metrics.availableCashUsdc, 1000);

        const history = await metricsService.getPerformanceHistory();
        assertEquals(history[0]?.portfolioValueUsdc, 1000);
    });
});

Deno.test("ConfigController.updateConfig - bloque VIEWER (403) et exige ADMIN uniquement lorsque dryRun change", async () => {
    let currentDryRun = true;
    const updateCalls: Array<Record<string, unknown>> = [];

    const mockConfigService = {
        getConfig: () => Promise.resolve({ dryRun: currentDryRun, minPrice: 0.05, maxPrice: 0.9 }),
        updateConfig: (dto: Record<string, unknown>) => {
            updateCalls.push(dto);
            if (typeof dto.dryRun === "boolean") currentDryRun = dto.dryRun;
            return Promise.resolve({ dryRun: currentDryRun, ...dto });
        },
    } as unknown as BotConfigService;

    const controller = new ConfigController(mockConfigService);

    // Métadonnées RBAC : seuls ADMIN et OPERATOR sont autorisés sur PUT /api/config
    assertEquals(Reflect.getMetadata(ALLOWED_ROLES_KEY, controller.updateConfig), [
        "ADMIN",
        "OPERATOR",
    ]);

    // Vérification AuthGuard avec jetons VIEWER vs OPERATOR vs ADMIN
    const tokenRoles: Record<string, "VIEWER" | "OPERATOR" | "ADMIN"> = {
        "tok-viewer": "VIEWER",
        "tok-operator": "OPERATOR",
        "tok-admin": "ADMIN",
    };
    const stubAuthService = {
        verifyDashboardToken: (token: string) => {
            const role = tokenRoles[token];
            return Promise.resolve(
                role
                    ? {
                          role: "dashboard",
                          sub: `u_${role.toLowerCase()}`,
                          username: role.toLowerCase(),
                          userRole: role,
                          sid: `sid_${role.toLowerCase()}`,
                          jti: `jti_${role.toLowerCase()}`,
                      }
                    : null
            );
        },
        isSessionActive: () => Promise.resolve(true),
    } as unknown as AuthService;
    const guard = new AuthGuard(new Reflector(), stubAuthService);
    const makeCtx = (token: string) =>
        ({
            getHandler: () => controller.updateConfig,
            getClass: () => ConfigController,
            switchToHttp: () => ({
                getRequest: () => ({ headers: { authorization: `Bearer ${token}` } }),
            }),
        }) as unknown as Parameters<AuthGuard["canActivate"]>[0];

    await assertRejects(() => guard.canActivate(makeCtx("tok-viewer")), ForbiddenException);
    assertEquals(await guard.canActivate(makeCtx("tok-operator")), true);
    assertEquals(await guard.canActivate(makeCtx("tok-admin")), true);

    const viewerReq = {
        headers: {},
        auth: { role: "dashboard", userRole: "VIEWER", sub: "u_view", username: "viewer" },
    } as unknown as RequestWithAuth;

    const operatorReq = {
        headers: {},
        auth: { role: "dashboard", userRole: "OPERATOR", sub: "u_op", username: "op" },
    } as unknown as RequestWithAuth;

    const adminReq = {
        headers: {},
        auth: { role: "dashboard", userRole: "ADMIN", sub: "u_adm", username: "adm" },
    } as unknown as RequestWithAuth;

    // VIEWER ou appel sans rôle suffisant -> ForbiddenException même sans modifier dryRun
    await assertRejects(
        () => controller.updateConfig({ fixedTradeAmountUsdc: 25 }, viewerReq),
        ForbiddenException
    );
    await assertRejects(
        () => controller.updateConfig({ fixedTradeAmountUsdc: 25 }, { headers: {} }),
        ForbiddenException
    );
    assertEquals(updateCalls.length, 0);

    // OPERATOR modifie un paramètre normal (sans changer dryRun) -> autorisé
    await controller.updateConfig({ fixedTradeAmountUsdc: 25 }, operatorReq);
    assertEquals(updateCalls.length, 1);

    // OPERATOR envoie dryRun identique à la valeur actuelle -> autorisé
    await controller.updateConfig({ dryRun: true, fixedTradeAmountUsdc: 30 }, operatorReq);
    assertEquals(updateCalls.length, 2);

    // OPERATOR tente de basculer dryRun true -> false -> ForbiddenException
    await assertRejects(
        () => controller.updateConfig({ dryRun: false }, operatorReq),
        ForbiddenException,
        "Seul un administrateur peut basculer le mode global LIVE / Simulation."
    );
    assertEquals(updateCalls.length, 2);

    // ADMIN bascule dryRun true -> false -> autorisé
    await controller.updateConfig({ dryRun: false }, adminReq);
    assertEquals(updateCalls.length, 3);
    assertEquals(currentDryRun, false);
});

Deno.test("TargetModel & TargetNotificationsSchema - stocke discordWebhookUrlEncrypted sans discordWebhookUrl en clair", () => {
    assertEquals(TargetSchema.path("balancePercentPerTrade") !== undefined, true);
    assertEquals(TargetSchema.path("whaleProportionPercent") !== undefined, true);
    assertEquals(TargetSchema.path("maxSlippagePercent") !== undefined, true);
    assertEquals(TargetSchema.path("rejectWhenOrderbookUnavailable") !== undefined, true);
    assertEquals(TargetSchema.path("minTradeSizeUsdc") !== undefined, true);
    assertEquals(TargetSchema.path("minTradeBehavior") !== undefined, true);
    assertEquals(TargetSchema.path("buyCooldownSeconds") !== undefined, true);
    assertEquals(TargetSchema.path("allowMarketAccumulation") !== undefined, true);
    assertEquals(TargetSchema.path("sellExitStrategy") !== undefined, true);
    assertEquals(TargetSchema.path("sellExitPercent") !== undefined, true);
    assertEquals(TargetSchema.path("autoRedeemEnabled") !== undefined, true);
    assertEquals(TargetSchema.path("simulationMode") !== undefined, true);
    assertEquals(TargetSchema.path("notifications") !== undefined, true);

    assertEquals(TargetNotificationsSchema.path("discordWebhookUrlEncrypted") !== undefined, true);
    assertEquals(TargetNotificationsSchema.path("discordWebhookUrl"), undefined);
});

Deno.test("TargetsService - create, update ($unset / conservation webhook vide / null), masquage public et déchiffrement bot", async () => {
    const docs: Array<Record<string, unknown>> = [];
    let lastUpdateOp: Record<string, unknown> = {};
    const broadcasted: Array<{ evt: string; payload: unknown }> = [];
    const recordedLogs: CreateSystemLogInput[] = [];

    class FakeTargetModel {
        readonly payload: Record<string, unknown>;

        constructor(data: Record<string, unknown>) {
            this.payload = {
                _id: `507f1f77bcf86cd79943901${docs.length + 1}`,
                createdAt: new Date(1_700_000_000_000),
                updatedAt: new Date(1_700_000_000_000),
                ...data,
            };
        }

        save(): Promise<{ toObject: () => Record<string, unknown> }> {
            docs.push(this.payload);
            return Promise.resolve({ toObject: () => structuredClone(this.payload) });
        }

        static find() {
            return {
                lean: () => ({
                    exec: () => Promise.resolve(docs.map((d) => structuredClone(d))),
                }),
            };
        }

        static findById(id: string) {
            return {
                lean: () => ({
                    exec: () => {
                        const found = docs.find((d) => String(d._id) === id);
                        return Promise.resolve(found ? structuredClone(found) : null);
                    },
                }),
            };
        }

        static findOne(filter: Record<string, unknown>) {
            return {
                lean: () => ({
                    exec: () => {
                        const found = docs.find((d) => d.address === filter.address);
                        return Promise.resolve(found ? structuredClone(found) : null);
                    },
                }),
            };
        }

        static findByIdAndUpdate(
            id: string,
            update: { $set?: Record<string, unknown>; $unset?: Record<string, string> }
        ) {
            lastUpdateOp = structuredClone(update);
            return {
                lean: () => ({
                    exec: () => {
                        const found = docs.find((d) => String(d._id) === id);
                        if (!found) return Promise.resolve(null);

                        if (update.$set) {
                            for (const [k, v] of Object.entries(update.$set)) {
                                if (k.startsWith("notifications.")) {
                                    const subKey = k.slice("notifications.".length);
                                    const existingNotif =
                                        (found.notifications as
                                            | Record<string, unknown>
                                            | undefined) ?? {};
                                    existingNotif[subKey] = v;
                                    found.notifications = existingNotif;
                                } else {
                                    found[k] = v;
                                }
                            }
                        }
                        if (update.$unset) {
                            for (const k of Object.keys(update.$unset)) {
                                if (k.startsWith("notifications.")) {
                                    const subKey = k.slice("notifications.".length);
                                    const existingNotif = found.notifications as
                                        | Record<string, unknown>
                                        | undefined;
                                    if (existingNotif) delete existingNotif[subKey];
                                } else {
                                    delete found[k];
                                }
                            }
                        }
                        found.updatedAt = new Date(1_700_000_100_000);
                        return Promise.resolve(structuredClone(found));
                    },
                }),
            };
        }
    }

    const keyBytes = await deriveEncryptionKey(SAMPLE_HEX_KEY, "unused");
    const mockLogs = {
        record: (entry: CreateSystemLogInput) => {
            recordedLogs.push(entry);
            return Promise.resolve({ id: "log_1", ...entry, createdAt: Date.now() });
        },
    } as unknown as LogsService;

    const service = new TargetsService(
        FakeTargetModel as unknown as Model<TargetDocument>,
        { aggregate: () => Promise.resolve([]) } as unknown as Model<PositionDocument>,
        {
            broadcast: (evt: string, payload: unknown) => broadcasted.push({ evt, payload }),
            getConfiguredDryRun: () => true,
        } as unknown as EventsGateway,
        mockLogs,
        { encryptionKeyBytes: keyBytes }
    );

    // 1. Create avec toutes les nouvelles règles + webhook chiffré
    const created = await service.create({
        address: WHALE_ADDR_1,
        alias: "Whale Pro",
        enabled: true,
        weightMultiplier: 1.25,
        sizingModeOverride: "PROPORTIONAL_TO_WHALE",
        balancePercentPerTrade: 0.05,
        whaleProportionPercent: 20,
        maxSlippagePercent: 3.5,
        rejectWhenOrderbookUnavailable: true,
        minTradeSizeUsdc: 5,
        minTradeBehavior: "SKIP",
        buyCooldownSeconds: 120,
        allowMarketAccumulation: false,
        sellExitStrategy: "FIXED_PERCENT",
        sellExitPercent: 50,
        autoRedeemEnabled: false,
        simulationMode: true,
        notifications: {
            webEnabled: true,
            discordEnabled: true,
            notifyOnBuy: true,
            notifyOnSell: false,
            notifyOnReject: true,
            notifyOnClose: true,
            discordWebhookUrl: WEBHOOK_SECRET_1,
        },
    });

    TargetTraderSchema.parse(created);
    assertEquals(created.balancePercentPerTrade, 0.05);
    assertEquals(created.whaleProportionPercent, 20);
    assertEquals(created.maxSlippagePercent, 3.5);
    assertEquals(created.rejectWhenOrderbookUnavailable, true);
    assertEquals(created.minTradeSizeUsdc, 5);
    assertEquals(created.minTradeBehavior, "SKIP");
    assertEquals(created.buyCooldownSeconds, 120);
    assertEquals(created.allowMarketAccumulation, false);
    assertEquals(created.sellExitStrategy, "FIXED_PERCENT");
    assertEquals(created.sellExitPercent, 50);
    assertEquals(created.autoRedeemEnabled, false);
    assertEquals(created.simulationMode, true);
    assertEquals(created.notifications?.hasCustomDiscordWebhook, true);
    assertEquals(created.notifications?.discordWebhookUrl, undefined);

    // Vérifier que le document en BDD ne contient jamais l'URL en clair
    const rawDbSerialized = JSON.stringify(docs[0]);
    assertEquals(rawDbSerialized.includes(WEBHOOK_SECRET_1), false);
    const storedCipher = String(
        (docs[0]?.notifications as Record<string, unknown>)?.discordWebhookUrlEncrypted
    );
    assertMatch(storedCipher, /^enc:v1:/);
    assertEquals(decryptSecret(storedCipher, keyBytes), WEBHOOK_SECRET_1);

    // Vérifier le broadcast sans fuite
    assertEquals(broadcasted[0]?.evt, "target:created");
    assertEquals(JSON.stringify(broadcasted[0]).includes(WEBHOOK_SECRET_1), false);

    // 2. Update avec discordWebhookUrl: "" -> conserve le webhook chiffré existant, et $unset sur nouvelles surcharges nullables
    const updatedKeepWebhook = await service.update(created.id, {
        balancePercentPerTrade: null,
        whaleProportionPercent: null,
        maxSlippagePercent: null,
        rejectWhenOrderbookUnavailable: null,
        minTradeSizeUsdc: null,
        minTradeBehavior: null,
        buyCooldownSeconds: null,
        allowMarketAccumulation: null,
        sellExitStrategy: null,
        sellExitPercent: null,
        autoRedeemEnabled: null,
        simulationMode: false,
        notifications: {
            notifyOnSell: true,
            discordWebhookUrl: "",
        },
    });

    assertEquals((lastUpdateOp.$unset as Record<string, string>)?.balancePercentPerTrade, "");
    assertEquals((lastUpdateOp.$unset as Record<string, string>)?.whaleProportionPercent, "");
    assertEquals((lastUpdateOp.$unset as Record<string, string>)?.maxSlippagePercent, "");
    assertEquals(
        (lastUpdateOp.$unset as Record<string, string>)?.rejectWhenOrderbookUnavailable,
        ""
    );
    assertEquals((lastUpdateOp.$unset as Record<string, string>)?.minTradeSizeUsdc, "");
    assertEquals((lastUpdateOp.$unset as Record<string, string>)?.minTradeBehavior, "");
    assertEquals((lastUpdateOp.$unset as Record<string, string>)?.buyCooldownSeconds, "");
    assertEquals((lastUpdateOp.$unset as Record<string, string>)?.allowMarketAccumulation, "");
    assertEquals((lastUpdateOp.$unset as Record<string, string>)?.sellExitStrategy, "");
    assertEquals((lastUpdateOp.$unset as Record<string, string>)?.sellExitPercent, "");
    assertEquals((lastUpdateOp.$unset as Record<string, string>)?.autoRedeemEnabled, "");
    assertEquals(
        "notifications.discordWebhookUrlEncrypted" in
            ((lastUpdateOp.$set as Record<string, unknown>) ?? {}),
        false
    );
    assertEquals(
        "notifications.discordWebhookUrlEncrypted" in
            ((lastUpdateOp.$unset as Record<string, unknown>) ?? {}),
        false
    );
    assertEquals(updatedKeepWebhook.simulationMode, false);
    assertEquals(updatedKeepWebhook.notifications?.notifyOnSell, true);
    assertEquals(updatedKeepWebhook.notifications?.hasCustomDiscordWebhook, true);
    assertEquals(updatedKeepWebhook.notifications?.discordWebhookUrl, undefined);

    // 3. findAll / findById / findByAddress masquent discordWebhookUrl, tandis que findAllForBot le déchiffre
    const publicList = await service.findAll();
    assertEquals(publicList.length, 1);
    assertEquals(publicList[0]?.notifications?.hasCustomDiscordWebhook, true);
    assertEquals(publicList[0]?.notifications?.discordWebhookUrl, undefined);

    const publicById = await service.findById(created.id);
    assertEquals(publicById.notifications?.hasCustomDiscordWebhook, true);
    assertEquals(publicById.notifications?.discordWebhookUrl, undefined);

    const publicByAddr = await service.findByAddress(WHALE_ADDR_1);
    assertEquals(publicByAddr?.notifications?.hasCustomDiscordWebhook, true);
    assertEquals(publicByAddr?.notifications?.discordWebhookUrl, undefined);

    const botList = await service.findAllForBot();
    assertEquals(botList.length, 1);
    assertEquals(botList[0]?.notifications?.hasCustomDiscordWebhook, true);
    assertEquals(botList[0]?.notifications?.discordWebhookUrl, WEBHOOK_SECRET_1);

    // 4. Ajout d'une seconde baleine dont le chiffré a été produit avec une autre clé -> findAllForBot isole l'erreur
    const otherKey = await deriveEncryptionKey(OTHER_HEX_KEY, "unused");
    const badCipher = encryptSecret(WEBHOOK_SECRET_2, otherKey);
    docs.push({
        _id: "507f1f77bcf86cd799439099",
        address: WHALE_ADDR_2,
        alias: "Broken Cipher Whale",
        enabled: true,
        weightMultiplier: 1.0,
        simulationMode: false,
        notifications: {
            webEnabled: true,
            discordEnabled: true,
            notifyOnBuy: true,
            notifyOnSell: true,
            notifyOnReject: false,
            notifyOnClose: true,
            discordWebhookUrlEncrypted: badCipher,
        },
        stats: {
            totalCopiedTrades: 0,
            totalCopiedVolumeUsdc: 0,
            realizedPnlUsdc: 0,
            winRatePercent: 0,
        },
    });

    const origWarn = console.warn;
    console.warn = () => {};
    try {
        const resilientBotList = await service.findAllForBot();
        assertEquals(resilientBotList.length, 2);
        assertEquals(resilientBotList[0]?.notifications?.discordWebhookUrl, WEBHOOK_SECRET_1);
        assertEquals(resilientBotList[1]?.notifications?.hasCustomDiscordWebhook, true);
        assertEquals(resilientBotList[1]?.notifications?.discordWebhookUrl, undefined);
        assertEquals(
            recordedLogs.some((l) => l.category === "TARGET_WEBHOOK_DECRYPT_FAILED"),
            true
        );
        assertEquals(JSON.stringify(recordedLogs).includes(badCipher), false);
        assertEquals(JSON.stringify(recordedLogs).includes(WEBHOOK_SECRET_2), false);

        // 5. Update avec discordWebhookUrl: null -> $unset notifications.discordWebhookUrlEncrypted
        const clearedWebhook = await service.update(created.id, {
            notifications: { discordWebhookUrl: null },
        });
        assertEquals(
            (lastUpdateOp.$unset as Record<string, string>)?.[
                "notifications.discordWebhookUrlEncrypted"
            ],
            ""
        );
        assertEquals(clearedWebhook.notifications?.hasCustomDiscordWebhook, false);
        assertEquals(clearedWebhook.notifications?.discordWebhookUrl, undefined);

        const botListAfterClear = await service.findAllForBot();
        assertEquals(botListAfterClear[0]?.notifications?.discordWebhookUrl, undefined);
        assertEquals(botListAfterClear[0]?.notifications?.hasCustomDiscordWebhook, false);
    } finally {
        console.warn = origWarn;
    }
});

Deno.test("SystemConfigController - GET /api/bot-runtime/targets (@AllowedRoles('bot')) résout TargetsService sans cycle DI", async () => {
    const edKeys = await generateAsymmetricKeyPairPem("EdDSA");
    const keyBytes = await deriveEncryptionKey(SAMPLE_HEX_KEY, "unused");
    const encryptedWebhook = encryptSecret(WEBHOOK_SECRET_1, keyBytes);

    // Vérification métadonnées contrôleur
    const dummyController = new SystemConfigController({} as unknown as SystemConfigService);
    assertEquals(
        Reflect.getMetadata(PATH_METADATA, dummyController.getBotRuntimeTargets),
        "bot-runtime/targets"
    );
    assertEquals(
        Reflect.getMetadata(METHOD_METADATA, dummyController.getBotRuntimeTargets),
        RequestMethod.GET
    );
    assertEquals(Reflect.getMetadata(ALLOWED_ROLES_KEY, dummyController.getBotRuntimeTargets), [
        "bot",
    ]);

    await withEnvOverrides(
        {
            JWT_PRIVATE_KEY: edKeys.privateKeyPem.replace(/\n/g, "\\n"),
            JWT_PUBLIC_KEY: edKeys.publicKeyPem.replace(/\n/g, "\\n"),
            BOT_INTERNAL_API_KEY: "bot-runtime-targets-key",
            CONFIG_ENCRYPTION_KEY: SAMPLE_HEX_KEY,
        },
        async () => {
            const storedTargetDoc = {
                _id: "507f1f77bcf86cd799439011",
                address: WHALE_ADDR_1,
                alias: "Bot Runtime Whale",
                enabled: true,
                weightMultiplier: 1.0,
                simulationMode: true,
                notifications: {
                    webEnabled: true,
                    discordEnabled: true,
                    notifyOnBuy: true,
                    notifyOnSell: true,
                    notifyOnReject: false,
                    notifyOnClose: true,
                    discordWebhookUrlEncrypted: encryptedWebhook,
                },
                stats: {
                    totalCopiedTrades: 0,
                    totalCopiedVolumeUsdc: 0,
                    realizedPnlUsdc: 0,
                    winRatePercent: 0,
                },
                createdAt: new Date(1_700_000_000_000),
                updatedAt: new Date(1_700_000_000_000),
            };

            const stubTargetsModel = {
                find: () => ({
                    lean: () => ({ exec: () => Promise.resolve([storedTargetDoc]) }),
                }),
            };
            const stubPositionsModel = {
                aggregate: () => Promise.resolve([]),
            };
            const emptyFindOne = () => ({
                lean: () => ({ exec: () => Promise.resolve(null) }),
            });
            const usersList: Array<Record<string, unknown>> = [];
            const sessionsList: Array<Record<string, unknown>> = [];

            const fakeModels: Record<string, unknown> = {
                [TargetModel.name]: stubTargetsModel,
                [PositionModel.name]: stubPositionsModel,
                [SystemConfigModel.name]: {
                    findOne: emptyFindOne,
                    create: (d: Record<string, unknown>) => Promise.resolve(d),
                },
                [ConfigModel.name]: {
                    findOne: emptyFindOne,
                    create: (d: Record<string, unknown>) => Promise.resolve(d),
                },
                [SystemLogModel.name]: {
                    create: (d: Record<string, unknown>) => Promise.resolve(d),
                },
                [UserModel.name]: {
                    countDocuments: () => ({ exec: () => Promise.resolve(usersList.length) }),
                    findById: (id: string) => ({
                        lean: () => ({
                            exec: () =>
                                Promise.resolve(
                                    usersList.find((u) => String(u._id) === id) ?? null
                                ),
                        }),
                    }),
                    findOne: (filter: Record<string, unknown>) => ({
                        lean: () => ({
                            exec: () =>
                                Promise.resolve(
                                    usersList.find((u) => u.username === filter.username) ?? null
                                ),
                        }),
                    }),
                    create: (doc: Record<string, unknown>) => {
                        const saved = { _id: `u_${usersList.length + 1}`, ...doc };
                        usersList.push(saved);
                        return Promise.resolve({ ...saved, toObject: () => saved });
                    },
                    updateOne: (
                        filter: Record<string, unknown>,
                        update: { $set?: Record<string, unknown> }
                    ) => {
                        const target = usersList.find((u) => String(u._id) === String(filter._id));
                        if (target && update.$set) Object.assign(target, update.$set);
                        return { exec: () => Promise.resolve({ modifiedCount: target ? 1 : 0 }) };
                    },
                },
                [UserSessionModel.name]: {
                    findOne: (filter: Record<string, unknown>) => ({
                        lean: () => ({
                            exec: () =>
                                Promise.resolve(
                                    sessionsList.find((s) => s.sessionId === filter.sessionId) ??
                                        null
                                ),
                        }),
                    }),
                    create: (doc: Record<string, unknown>) => {
                        const saved = { _id: `s_${sessionsList.length + 1}`, ...doc };
                        sessionsList.push(saved);
                        return Promise.resolve({ ...saved, toObject: () => saved });
                    },
                    updateOne: (
                        filter: Record<string, unknown>,
                        update: { $set?: Record<string, unknown> }
                    ) => {
                        const target = sessionsList.find((s) => s.sessionId === filter.sessionId);
                        if (target && update.$set) Object.assign(target, update.$set);
                        return { exec: () => Promise.resolve({ modifiedCount: target ? 1 : 0 }) };
                    },
                },
            };

            const fakeConnection = {
                models: fakeModels,
                model: (name: string) => fakeModels[name],
            };

            @Global()
            @Module({
                providers: [{ provide: getConnectionToken(), useValue: fakeConnection }],
                exports: [getConnectionToken()],
            })
            class FakeDbModule {}

            @Module({
                imports: [
                    FakeDbModule,
                    LogsModule,
                    EventsModule,
                    SystemConfigModule,
                    AuthModule,
                    TargetsModule,
                ],
                providers: [{ provide: APP_GUARD, useClass: AuthGuard }],
            })
            class TestBotRuntimeAppModule {}

            const prevWsPort = Deno.env.get("WS_PORT");
            const prevWsHost = Deno.env.get("WS_HOST");
            Deno.env.set("WS_PORT", "0");
            Deno.env.set("WS_HOST", "127.0.0.1");

            const app = await NestFactory.create<NestFastifyApplication>(
                TestBotRuntimeAppModule,
                new FastifyAdapter({ logger: false }),
                { logger: false }
            );
            app.setGlobalPrefix("api");
            app.useGlobalFilters(new HttpExceptionFilter(app.get(HttpAdapterHost)));
            app.useGlobalInterceptors(new TransformInterceptor());

            await app.listen(0, "127.0.0.1");
            const httpServer = app.getHttpServer() as { address(): { port: number } };
            const baseUrl = `http://127.0.0.1:${httpServer.address().port}/api`;

            try {
                // 1. Sans auth -> 401
                const unauthRes = await fetch(`${baseUrl}/bot-runtime/targets`);
                assertEquals(unauthRes.status, 401);
                await unauthRes.text();

                // 2. Avec JWT dashboard ADMIN -> 403 (réservé "bot")
                const authService = app.get(AuthService);
                const { accessToken } = await authService.setupInitialAdmin(
                    { username: "adminbot", password: "Strong$Password2026!" },
                    { ipAddress: "127.0.0.1" }
                );
                const adminForbiddenRes = await fetch(`${baseUrl}/bot-runtime/targets`, {
                    headers: { Authorization: `Bearer ${accessToken}` },
                });
                assertEquals(adminForbiddenRes.status, 403);
                await adminForbiddenRes.text();

                // 3. Avec clé bot -> 200 et webhook déchiffré
                const botRes = await fetch(`${baseUrl}/bot-runtime/targets`, {
                    headers: { "x-bot-api-key": "bot-runtime-targets-key" },
                });
                assertEquals(botRes.status, 200);
                const botJson = (await botRes.json()) as {
                    success: boolean;
                    data: TargetTrader[];
                };
                assertEquals(botJson.success, true);
                assertEquals(botJson.data.length, 1);
                assertEquals(botJson.data[0]?.simulationMode, true);
                assertEquals(botJson.data[0]?.notifications?.hasCustomDiscordWebhook, true);
                assertEquals(botJson.data[0]?.notifications?.discordWebhookUrl, WEBHOOK_SECRET_1);

                // 4. GET /api/targets avec token dashboard -> webhook masqué
                const dashRes = await fetch(`${baseUrl}/targets`, {
                    headers: { Authorization: `Bearer ${accessToken}` },
                });
                assertEquals(dashRes.status, 200);
                const dashJson = (await dashRes.json()) as {
                    success: boolean;
                    data: TargetTrader[];
                };
                assertEquals(dashJson.data.length, 1);
                assertEquals(dashJson.data[0]?.notifications?.hasCustomDiscordWebhook, true);
                assertEquals(dashJson.data[0]?.notifications?.discordWebhookUrl, undefined);

                // Vérification directe AuthGuard metadata
                const guard = new AuthGuard(new Reflector(), authService);
                await assertRejects(
                    () =>
                        guard.canActivate({
                            getHandler: () => dummyController.getBotRuntimeTargets,
                            getClass: () => SystemConfigController,
                            switchToHttp: () => ({ getRequest: () => ({ headers: {} }) }),
                        } as unknown as Parameters<AuthGuard["canActivate"]>[0]),
                    UnauthorizedException
                );
            } finally {
                await app.close();
                if (prevWsPort !== undefined) Deno.env.set("WS_PORT", prevWsPort);
                else Deno.env.delete("WS_PORT");
                if (prevWsHost !== undefined) Deno.env.set("WS_HOST", prevWsHost);
                else Deno.env.delete("WS_HOST");
            }
        }
    );
});

Deno.test("Isolation baleine simulationMode=true sous mode global LIVE - PositionsService, TradesService & MetricsService", async () => {
    const gateway = new EventsGateway();
    gateway.setConfiguredDryRun(false); // Global LIVE!

    const broadcasts: Array<{ evt: string; payload: unknown }> = [];
    const botDirectEvents: Array<{ evt: string; payload: unknown }> = [];
    gateway.onBroadcast((evt, payload) => broadcasts.push({ evt, payload }));
    gateway.sendToBots = (evt: string, payload: unknown) => {
        botDirectEvents.push({ evt, payload });
        return true;
    };

    const capturedQueries: Array<Record<string, unknown>> = [];
    let targetStatsUpdates = 0;

    const simPosDoc = {
        _id: "pos_sim_1",
        positionId: "pos_sim_1",
        conditionId: "0xsim_cond_1",
        assetAddress: "123456",
        marketSlug: "sim-slug",
        marketQuestion: "Sim market?",
        outcomeLabel: "Yes",
        status: "OPEN",
        totalShares: 20,
        avgEntryPrice: 0.5,
        totalInvestedUsdc: 10,
        currentMarketPrice: 0.5,
        currentMarketValueUsdc: 10,
        unrealizedPnlUsdc: 0,
        unrealizedPnlPercent: 0,
        targetAddress: WHALE_ADDR_1,
        isDryRun: true,
        openedAt: 1_765_000_000_000,
        updatedAt: 1_765_000_000_000,
        save: () => Promise.resolve({ toObject: () => ({ ...simPosDoc }) }),
        toObject: () => ({ ...simPosDoc }),
    };

    class MockPositionModel {
        private readonly doc: Record<string, unknown>;
        constructor(data: Record<string, unknown>) {
            this.doc = { _id: "pos_sim_created", ...data };
        }
        save() {
            return Promise.resolve({ toObject: () => ({ ...this.doc }) });
        }
        static find(filter: Record<string, unknown>) {
            capturedQueries.push(filter);
            return {
                sort: () => ({
                    lean: () => ({ exec: () => Promise.resolve([simPosDoc]) }),
                }),
            };
        }
        static findOne(filter: Record<string, unknown>) {
            capturedQueries.push(filter);
            return Promise.resolve(filter.isDryRun === false ? null : simPosDoc);
        }
        static findOneAndUpdate(
            filter: Record<string, unknown>,
            update: { $set: Record<string, unknown> }
        ) {
            capturedQueries.push(filter);
            const merged = { ...simPosDoc, ...update.$set };
            return {
                lean: () => ({ exec: () => Promise.resolve(merged) }),
                toObject: () => merged,
            };
        }
        static aggregate(pipeline: Array<{ $match: Record<string, unknown> }>) {
            capturedQueries.push(pipeline[0]?.$match ?? {});
            return Promise.resolve([]);
        }
    }

    class MockTradeModel {
        private readonly doc: Record<string, unknown>;
        constructor(data: Record<string, unknown>) {
            this.doc = { _id: "trade_sim_1", ...data };
        }
        save() {
            return Promise.resolve({ toObject: () => ({ ...this.doc }) });
        }
        static findOne() {
            return { lean: () => ({ exec: () => Promise.resolve(null) }) };
        }
        static aggregate(pipeline: Array<{ $match: Record<string, unknown> }>) {
            capturedQueries.push(pipeline[0]?.$match ?? {});
            return Promise.resolve([]);
        }
        static countDocuments(filter: Record<string, unknown>) {
            capturedQueries.push(filter);
            return { exec: () => Promise.resolve(0) };
        }
    }

    const mockTargetModel = {
        findOne: () => ({ lean: () => ({ exec: () => Promise.resolve(null) }) }),
        findOneAndUpdate: () => {
            targetStatsUpdates++;
            return Promise.resolve({});
        },
        updateOne: () => {
            targetStatsUpdates++;
            return Promise.resolve({ modifiedCount: 1 });
        },
        countDocuments: () => ({ exec: () => Promise.resolve(1) }),
    };

    const positionsService = new PositionsService(
        MockPositionModel as unknown as Model<PositionDocument>,
        mockTargetModel as unknown as Model<TargetDocument>,
        gateway,
        { sendClosedPositionAlert: () => Promise.resolve() } as unknown as DiscordNotifierService
    );

    const tradesService = new TradesService(
        MockTradeModel as unknown as Model<TradeDocument>,
        mockTargetModel as unknown as Model<TargetDocument>,
        positionsService,
        gateway
    );

    // 1. Enregistrement d'un trade simulé (isDryRun: true) sous mode global LIVE (false)
    const simTrade: ExecutedTrade = {
        id: "tr_sim_under_live",
        detectedTradeId: "det_sim_under_live",
        targetAddress: WHALE_ADDR_1,
        conditionId: "0xsim_cond_1",
        assetAddress: "123456",
        marketSlug: "sim-slug",
        marketQuestion: "Sim market?",
        outcomeLabel: "Yes",
        side: "BUY",
        targetPrice: 0.5,
        executedPrice: 0.5,
        slippagePercent: 0,
        shares: 20,
        costUsdc: 10,
        status: "FILLED",
        isDryRun: true,
        executedAt: 1_765_000_000_000,
    };
    await tradesService.recordTrade(simTrade);
    assertEquals(targetStatsUpdates, 0);
    assertEquals(
        broadcasts.some((b) => b.evt === "trade:created" || b.evt === "position:updated"),
        false
    );

    // 2. Clôture position simulée sous global LIVE -> envoyé uniquement aux bots, stats cible intactes
    const closedSim = await positionsService.closePosition(
        "0xsim_cond_1",
        { closeReason: "RESOLVED_WIN", settledPayoutUsdc: 20 },
        true
    );
    assertEquals(closedSim?.status, "CLOSED");
    assertEquals(targetStatsUpdates, 0);
    assertEquals(
        broadcasts.some((b) => b.evt === "position:closed"),
        false
    );
    assertEquals(
        botDirectEvents.some((e) => e.evt === "position:closed"),
        true
    );

    // 3. Redeem position simulée sous global LIVE -> aucun broadcast dashboard LIVE
    const redeemedSim = await positionsService.recordPositionRedeemed(
        "0xsim_cond_1",
        "sim_tx_isolated_1",
        true
    );
    assertEquals(redeemedSim.settleTxHash, "sim_tx_isolated_1");
    assertEquals(
        broadcasts.some((b) => b.evt === "position:redeemed"),
        false
    );

    // 4. findAll(true) et MetricsService.getMetrics(true) appliquent bien le filtre simulation sous global LIVE
    await positionsService.findAll(true);
    assertEquals(
        capturedQueries.some((q) => JSON.stringify(q.isDryRun) === JSON.stringify({ $ne: false })),
        true
    );

    const metricsService = new MetricsService(
        MockTradeModel as unknown as Model<TradeDocument>,
        MockPositionModel as unknown as Model<PositionDocument>,
        mockTargetModel as unknown as Model<TargetDocument>,
        {
            findOne: () => ({
                lean: () => ({
                    exec: () => Promise.resolve({ dryRun: false, simulatedBalanceUsdc: 777 }),
                }),
            }),
            updateOne: () => ({ exec: () => Promise.resolve({ modifiedCount: 1 }) }),
        } as unknown as Model<ConfigDocument>,
        gateway
    );
    const simMetrics = await metricsService.getMetrics(true);
    assertEquals(simMetrics.initialCapitalUsdc, 777);
});

Deno.test("BotConfigService.getConfig & SystemConfigService.updateSystemConfig - défaut dryRun=true à la création et purge immédiate sur réduction logRetentionDays", async () => {
    let createdDocDryRun: unknown;
    class MissingConfigModel {
        private readonly data: Record<string, unknown>;
        constructor(data: Record<string, unknown>) {
            createdDocDryRun = data.dryRun;
            this.data = data;
        }
        save() {
            return Promise.resolve({ toObject: () => ({ ...this.data }) });
        }
        static findOne() {
            return { lean: () => ({ exec: () => Promise.resolve(null) }) };
        }
    }

    const gateway = new EventsGateway();
    gateway.setBotDryRun(false); // Même si bot est LIVE, la création initiale d'un doc manquant DOIT seed dryRun=true
    const configService = new BotConfigService(
        MissingConfigModel as unknown as Model<ConfigDocument>,
        gateway,
        {} as unknown as MetricsService
    );
    const initialCfg = await configService.getConfig();
    assertEquals(createdDocDryRun, true);
    assertEquals(initialCfg.dryRun, true);

    const prunedDays: number[] = [];
    let capturedFindOneAndUpdateOpts: Record<string, unknown> | undefined;
    const storedSysDoc: Record<string, unknown> = {
        key: "runtime",
        logRetentionDays: 30,
        requireTwoFactorForAdmins: false,
    };
    const mockSysModel = {
        findOne: () => ({ lean: () => ({ exec: () => Promise.resolve({ ...storedSysDoc }) }) }),
        findOneAndUpdate: (
            _q: unknown,
            update: { $set?: Record<string, unknown> },
            opts?: Record<string, unknown>
        ) => {
            capturedFindOneAndUpdateOpts = opts;
            Object.assign(storedSysDoc, update.$set ?? {});
            return { lean: () => ({ exec: () => Promise.resolve({ ...storedSysDoc }) }) };
        },
    };
    const sysService = new SystemConfigService(
        mockSysModel as unknown as Model<SystemConfigDocument>,
        undefined,
        undefined,
        {
            record: () => Promise.resolve({}),
            pruneOlderThan: (days: number) => {
                prunedDays.push(days);
                return Promise.resolve({ deletedCount: 2 });
            },
        } as unknown as LogsService
    );

    await sysService.updateSystemConfig({ logRetentionDays: 5 });
    await new Promise((r) => setTimeout(r, 15));
    assertEquals(capturedFindOneAndUpdateOpts?.setDefaultsOnInsert, true);
    assertEquals(prunedDays, [5]);
});
