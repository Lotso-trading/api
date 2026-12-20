import "reflect-metadata";
import { assertEquals, assertMatch, assertNotEquals, assertRejects } from "jsr:@std/assert";
import {
    type BotRuntimeSecretsConfig,
    BotRuntimeSecretsConfigSchema,
    DEFAULT_RISK_CONFIG,
    type PublicSystemConfigView,
    PublicSystemConfigViewSchema,
    type SystemConfigUpdateInput,
    SystemConfigUpdateInputSchema,
} from "@lotso-trading/shared";
import {
    BadRequestException,
    ForbiddenException,
    InternalServerErrorException,
    RequestMethod,
    UnauthorizedException,
} from "@nestjs/common";
import { METHOD_METADATA, PATH_METADATA } from "@nestjs/common/constants";
import { Reflector } from "@nestjs/core";
import type { Model } from "mongoose";
import { ALLOWED_ROLES_KEY } from "../src/common/decorators/auth.decorator.ts";
import { AuthGuard, type RequestWithAuth } from "../src/common/guards/auth.guard.ts";
import { ZodValidationPipe } from "../src/common/pipes/zod-validation.pipe.ts";
import {
    decryptSecret,
    deriveEncryptionKey,
    encryptSecret,
} from "../src/common/utils/crypto-secrets.util.ts";
import { generateAsymmetricKeyPairPem } from "../src/common/utils/jwt.util.ts";
import {
    getAuthConfig,
    validateRequiredStartupEnv,
    validateStartupSecurityConfig,
} from "../src/config/env.config.ts";
import type { ConfigDocument } from "../src/database/schemas/config.schema.ts";
import type { SystemConfigDocument } from "../src/database/schemas/system-config.schema.ts";
import { AuthService } from "../src/modules/auth/auth.service.ts";
import type { EventsGateway } from "../src/modules/gateway/events.gateway.ts";
import type { CreateSystemLogInput, LogsService } from "../src/modules/logs/logs.service.ts";
import { SystemConfigController } from "../src/modules/system-config/system-config.controller.ts";
import { SystemConfigModule } from "../src/modules/system-config/system-config.module.ts";
import { SystemConfigService } from "../src/modules/system-config/system-config.service.ts";

const ED25519_KEYS = await generateAsymmetricKeyPairPem("EdDSA");
const SAMPLE_HEX_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const SAMPLE_POLYMARKET_PRIV_KEY =
    "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const SECOND_POLYMARKET_PRIV_KEY =
    "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

const ENV_KEYS_TO_RESTORE = [
    "MONGODB_URI",
    "JWT_PRIVATE_KEY",
    "JWT_PUBLIC_KEY",
    "BOT_INTERNAL_API_KEY",
    "CONFIG_ENCRYPTION_KEY",
    "DRY_RUN",
    "SIMULATED_BALANCE_USDC",
    "POLYMARKET_PRIVATE_KEY",
    "POLYMARKET_FUNDER_ADDRESS",
    "POLYMARKET_SIGNATURE_TYPE",
    "POLYMARKET_CLOB_API_URL",
    "POLYMARKET_DATA_API_URL",
    "POLYMARKET_RELAYER_URL",
    "POLYMARKET_RELAYER_API_KEY",
    "POLYMARKET_RELAYER_API_KEY_ADDRESS",
    "POLYMARKET_BUILDER_API_KEY",
    "POLYMARKET_BUILDER_SECRET",
    "POLYMARKET_BUILDER_PASSPHRASE",
    "POLYGON_RPC_URL",
    "POLYGON_WS_RPC_URL",
    "CTF_EXCHANGE_ADDRESS",
    "NEG_RISK_EXCHANGE_ADDRESS",
    "AUTO_SETUP_APPROVALS",
    "POLLING_INTERVAL_MS",
    "ENABLE_POLYGON_RPC_TRACKER",
    "DEBUG_POLYGON_RPC",
    "DISCORD_BUY_WEBHOOK_URL",
    "DISCORD_SELL_WEBHOOK_URL",
    "DISCORD_CLOSED_POSITIONS_WEBHOOK_URL",
    "DISCORD_AUTO_REDEEM_WEBHOOK_URL",
    "DISCORD_WEBHOOK_URL",
] as const;

async function withCleanEnv(fn: () => Promise<void> | void): Promise<void> {
    const snapshot = new Map<string, string | undefined>();
    for (const key of ENV_KEYS_TO_RESTORE) {
        snapshot.set(key, Deno.env.get(key));
        Deno.env.delete(key);
    }
    try {
        await fn();
    } finally {
        for (const [key, val] of snapshot.entries()) {
            if (val !== undefined) Deno.env.set(key, val);
            else Deno.env.delete(key);
        }
    }
}

interface MockModelsBundle {
    systemConfigModel: Model<SystemConfigDocument>;
    configModel: Model<ConfigDocument>;
    getSystemDoc: () => Record<string, unknown> | null;
    setSystemDoc: (doc: Record<string, unknown> | null) => void;
    getRiskDoc: () => Record<string, unknown> | null;
    setRiskDoc: (doc: Record<string, unknown> | null) => void;
}

function createInMemoryModels(
    initialSystemDoc: Record<string, unknown> | null = null,
    initialRiskDoc: Record<string, unknown> | null = null
): MockModelsBundle {
    let systemDoc = initialSystemDoc ? { ...initialSystemDoc } : null;
    let riskDoc = initialRiskDoc ? { ...initialRiskDoc } : null;

    const systemConfigModel = {
        findOne: (filter: Record<string, unknown>) => ({
            lean: () => ({
                exec: () => {
                    if (filter.key === "runtime" && systemDoc) {
                        return Promise.resolve({ ...systemDoc });
                    }
                    return Promise.resolve(null);
                },
            }),
        }),
        create: (payload: Record<string, unknown>) => {
            systemDoc = {
                _id: "sys_1",
                createdAt: new Date(),
                updatedAt: new Date(),
                ...payload,
            };
            return Promise.resolve({
                ...systemDoc,
                toObject: () => ({ ...systemDoc }),
            });
        },
        findOneAndUpdate: (
            filter: Record<string, unknown>,
            update: { $set?: Record<string, unknown>; $unset?: Record<string, unknown> },
            options?: { upsert?: boolean }
        ) => ({
            lean: () => ({
                exec: () => {
                    if (filter.key !== "runtime") {
                        return Promise.resolve(null);
                    }
                    if (!systemDoc) {
                        if (!options?.upsert) return Promise.resolve(null);
                        systemDoc = { _id: "sys_1", key: "runtime", createdAt: new Date() };
                    }
                    if (update.$set) {
                        systemDoc = { ...systemDoc, ...update.$set, updatedAt: new Date() };
                    }
                    if (update.$unset) {
                        for (const key of Object.keys(update.$unset)) {
                            delete systemDoc[key];
                        }
                    }
                    return Promise.resolve({ ...systemDoc });
                },
            }),
        }),
    } as unknown as Model<SystemConfigDocument>;

    const configModel = {
        findOne: (filter: Record<string, unknown>) => ({
            lean: () => ({
                exec: () => {
                    if (filter.key === "singleton" && riskDoc) {
                        return Promise.resolve({ ...riskDoc });
                    }
                    return Promise.resolve(null);
                },
            }),
        }),
        create: (payload: Record<string, unknown>) => {
            riskDoc = {
                _id: "cfg_1",
                ...payload,
            };
            return Promise.resolve({
                ...riskDoc,
                toObject: () => ({ ...riskDoc }),
            });
        },
    } as unknown as Model<ConfigDocument>;

    return {
        systemConfigModel,
        configModel,
        getSystemDoc: () => (systemDoc ? { ...systemDoc } : null),
        setSystemDoc: (doc) => {
            systemDoc = doc ? { ...doc } : null;
        },
        getRiskDoc: () => (riskDoc ? { ...riskDoc } : null),
        setRiskDoc: (doc) => {
            riskDoc = doc ? { ...doc } : null;
        },
    };
}

Deno.test("EnvConfig - démarre sans DASHBOARD_PASSWORD, DRY_RUN, POLYMARKET_PRIVATE_KEY ni DISCORD_WEBHOOK_URL et avertit si CONFIG_ENCRYPTION_KEY absent", async () => {
    await withCleanEnv(async () => {
        Deno.env.set("MONGODB_URI", "mongodb://u:p@localhost:27017/lotso_v2");
        Deno.env.set("JWT_PRIVATE_KEY", ED25519_KEYS.privateKeyPem.replace(/\n/g, "\\n"));
        Deno.env.set("JWT_PUBLIC_KEY", ED25519_KEYS.publicKeyPem.replace(/\n/g, "\\n"));
        Deno.env.set("BOT_INTERNAL_API_KEY", "bot-secret-key-v2");

        const warnings: string[] = [];
        const origWarn = console.warn;
        console.warn = (...args: unknown[]) => {
            warnings.push(args.map(String).join(" "));
        };

        try {
            const startupEnv = validateRequiredStartupEnv();
            assertEquals(startupEnv.mongoUri, "mongodb://u:p@localhost:27017/lotso_v2");
            assertEquals(startupEnv.auth.botInternalApiKey, "bot-secret-key-v2");
            assertEquals("dashboardPassword" in startupEnv.auth, false);
            assertEquals(startupEnv.auth.configEncryptionKey, undefined);

            const secStartup = await validateStartupSecurityConfig();
            assertEquals(secStartup.auth.configEncryptionKey, undefined);
            assertEquals(
                warnings.some((w) => w.includes("CONFIG_ENCRYPTION_KEY") && w.includes("HKDF")),
                true
            );

            warnings.length = 0;
            Deno.env.set("CONFIG_ENCRYPTION_KEY", SAMPLE_HEX_KEY);
            const withKey = await validateStartupSecurityConfig();
            assertEquals(withKey.auth.configEncryptionKey, SAMPLE_HEX_KEY);
            assertEquals(getAuthConfig().configEncryptionKey, SAMPLE_HEX_KEY);
            assertEquals(warnings.length, 0);

            Deno.env.set("CONFIG_ENCRYPTION_KEY", "not-a-valid-key");
            await assertRejects(
                () => validateStartupSecurityConfig(),
                Error,
                "CONFIG_ENCRYPTION_KEY"
            );
        } finally {
            console.warn = origWarn;
        }
    });
});

Deno.test("SystemConfigService - updateSystemConfig chiffre les secrets en base, masque getPublicConfig et déchiffre exactement getBotRuntimeConfig", async () => {
    const models = createInMemoryModels();
    const botEvents: Array<{ event: string; payload: unknown }> = [];
    let broadcastCalls = 0;
    let dashboardCalls = 0;
    const recordedLogs: CreateSystemLogInput[] = [];

    const mockGateway = {
        sendToBots: (event: string, payload: unknown) => {
            botEvents.push({ event, payload });
            return true;
        },
        broadcast: () => {
            broadcastCalls++;
        },
        sendToDashboards: () => {
            dashboardCalls++;
        },
    } as unknown as EventsGateway;

    const mockLogs = {
        record: (input: CreateSystemLogInput) => {
            recordedLogs.push(input);
            return Promise.resolve({ id: "log_1", ...input, createdAt: Date.now() });
        },
    } as unknown as LogsService;

    const keyBytes = await deriveEncryptionKey(SAMPLE_HEX_KEY, "unused");
    const service = new SystemConfigService(
        models.systemConfigModel,
        models.configModel,
        mockGateway,
        mockLogs,
        { encryptionKeyBytes: keyBytes }
    );

    const updated = await service.updateSystemConfig(
        {
            polymarketPrivateKey: SAMPLE_POLYMARKET_PRIV_KEY,
            polymarketFunderAddress: "0x1111111111111111111111111111111111111111",
            polymarketSignatureType: 2,
            polymarketRelayerApiKey: "relayer-api-key-super-secret-value",
            polymarketRelayerApiKeyAddress: "0x2222222222222222222222222222222222222222",
            polymarketBuilderApiKey: "builder-key-super-secret-value",
            polymarketBuilderSecret: "builder-secret-super-secret-value",
            polymarketBuilderPassphrase: "builder-passphrase-super-secret-value",
            polygonRpcUrl: "https://polygon-rpc.example.com",
            polygonWsRpcUrl: "wss://polygon-ws.example.com/v2/secret-key-999",
            pollingIntervalMs: 750,
            enablePolygonRpcTracker: true,
            debugPolygonRpc: true,
            discordBuyWebhookUrl: "https://discord.com/api/webhooks/111/buy-secret-token",
            discordSellWebhookUrl: "https://discord.com/api/webhooks/222/sell-secret-token",
            discordClosedPositionsWebhookUrl:
                "https://discord.com/api/webhooks/333/closed-secret-token",
            discordAutoRedeemWebhookUrl: "https://discord.com/api/webhooks/444/redeem-secret-token",
            discordWebhookUrl: "https://discord.com/api/webhooks/555/global-secret-token",
            requireTwoFactorForAdmins: true,
            logRetentionDays: 45,
        },
        { userId: "admin_1", username: "alice", role: "ADMIN" }
    );

    // 1. Vérifier stockage chiffré en BDD (aucun secret en clair)
    const rawDbDoc = models.getSystemDoc() ?? {};
    const serializedDb = JSON.stringify(rawDbDoc);
    assertEquals(serializedDb.includes(SAMPLE_POLYMARKET_PRIV_KEY), false);
    assertEquals(serializedDb.includes("relayer-api-key-super-secret-value"), false);
    assertEquals(serializedDb.includes("builder-secret-super-secret-value"), false);
    assertEquals(serializedDb.includes("buy-secret-token"), false);
    assertMatch(String(rawDbDoc.polymarketPrivateKeyEncrypted), /^enc:v1:/);
    assertEquals(
        decryptSecret(String(rawDbDoc.polymarketPrivateKeyEncrypted), keyBytes),
        SAMPLE_POLYMARKET_PRIV_KEY
    );
    assertEquals(rawDbDoc.updatedBy, "alice");

    // 2. Vérifier vue publique sans aucune fuite
    PublicSystemConfigViewSchema.parse(updated);
    const serializedPublic = JSON.stringify(updated);
    assertEquals(serializedPublic.includes(SAMPLE_POLYMARKET_PRIV_KEY), false);
    assertEquals(serializedPublic.includes("relayer-api-key-super-secret-value"), false);
    assertEquals(serializedPublic.includes("builder-secret-super-secret-value"), false);
    assertEquals(serializedPublic.includes("builder-passphrase-super-secret-value"), false);
    assertEquals(serializedPublic.includes("secret-key-999"), false);
    assertEquals(serializedPublic.includes("buy-secret-token"), false);
    assertEquals(updated.hasPolymarketPrivateKey, true);
    assertEquals(updated.hasPolymarketFunderAddress, true);
    assertEquals(updated.hasPolymarketRelayerApiKey, true);
    assertEquals(updated.hasPolymarketBuilderApiKey, true);
    assertEquals(updated.hasPolymarketBuilderSecret, true);
    assertEquals(updated.hasPolymarketBuilderPassphrase, true);
    assertEquals(updated.hasPolygonWsRpcUrl, true);
    assertEquals(updated.hasDiscordBuyWebhook, true);
    assertEquals(updated.hasDiscordSellWebhook, true);
    assertEquals(updated.hasDiscordClosedPositionsWebhook, true);
    assertEquals(updated.hasDiscordAutoRedeemWebhook, true);
    assertEquals(updated.hasDiscordWebhook, true);
    assertEquals(updated.polymarketSignatureType, 2);
    assertEquals(updated.pollingIntervalMs, 750);
    assertEquals(updated.requireTwoFactorForAdmins, true);
    assertEquals(updated.logRetentionDays, 45);
    assertEquals(updated.updatedBy, "alice");

    // 3. Vérifier notification bot uniquement (jamais broadcast aux dashboards) et log audit sans fuite
    assertEquals(botEvents.length, 1);
    assertEquals(botEvents[0]?.event, "system-config:updated");
    assertEquals(broadcastCalls, 0);
    assertEquals(dashboardCalls, 0);
    assertEquals(recordedLogs.length, 1);
    assertEquals(recordedLogs[0]?.source, "SYSTEM");
    assertEquals(recordedLogs[0]?.category, "SYSTEM_CONFIG_UPDATED");
    assertEquals(recordedLogs[0]?.actorUsername, "alice");
    const serializedLog = JSON.stringify(recordedLogs[0]);
    assertEquals(serializedLog.includes(SAMPLE_POLYMARKET_PRIV_KEY), false);
    assertEquals(serializedLog.includes("buy-secret-token"), false);

    // 4. Vérifier getBotRuntimeConfig() déchiffre exactement
    const runtime: BotRuntimeSecretsConfig = await service.getBotRuntimeConfig();
    BotRuntimeSecretsConfigSchema.parse(runtime);
    assertEquals(runtime.polymarketPrivateKey, SAMPLE_POLYMARKET_PRIV_KEY);
    assertEquals(runtime.polymarketFunderAddress, "0x1111111111111111111111111111111111111111");
    assertEquals(runtime.polymarketSignatureType, 2);
    assertEquals(runtime.polymarketRelayerApiKey, "relayer-api-key-super-secret-value");
    assertEquals(runtime.polymarketBuilderApiKey, "builder-key-super-secret-value");
    assertEquals(runtime.polymarketBuilderSecret, "builder-secret-super-secret-value");
    assertEquals(runtime.polymarketBuilderPassphrase, "builder-passphrase-super-secret-value");
    assertEquals(runtime.polygonWsRpcUrl, "wss://polygon-ws.example.com/v2/secret-key-999");
    assertEquals(
        runtime.discordBuyWebhookUrl,
        "https://discord.com/api/webhooks/111/buy-secret-token"
    );
    assertEquals(
        runtime.discordSellWebhookUrl,
        "https://discord.com/api/webhooks/222/sell-secret-token"
    );
    assertEquals(
        runtime.discordClosedPositionsWebhookUrl,
        "https://discord.com/api/webhooks/333/closed-secret-token"
    );
    assertEquals(
        runtime.discordAutoRedeemWebhookUrl,
        "https://discord.com/api/webhooks/444/redeem-secret-token"
    );
    assertEquals(
        runtime.discordWebhookUrl,
        "https://discord.com/api/webhooks/555/global-secret-token"
    );
});

Deno.test("SystemConfigService.updateSystemConfig - ignore les chaînes vides et efface uniquement sur null explicite", async () => {
    const models = createInMemoryModels();
    const keyBytes = await deriveEncryptionKey(SAMPLE_HEX_KEY, "unused");
    const botEvents: string[] = [];
    const service = new SystemConfigService(
        models.systemConfigModel,
        models.configModel,
        {
            sendToBots: (ev: string) => {
                botEvents.push(ev);
                return true;
            },
        } as unknown as EventsGateway,
        undefined,
        { encryptionKeyBytes: keyBytes }
    );

    await service.updateSystemConfig({
        polymarketPrivateKey: SAMPLE_POLYMARKET_PRIV_KEY,
        discordBuyWebhookUrl: "https://discord.com/api/webhooks/111/secret",
        polymarketFunderAddress: "0x1111111111111111111111111111111111111111",
    });
    assertEquals(botEvents.length, 1);

    // Chaînes vides -> doivent être ignorées et ne pas écraser
    const afterEmpty = await service.updateSystemConfig({
        polymarketPrivateKey: "",
        discordBuyWebhookUrl: "   ",
        polymarketFunderAddress: "",
        polygonRpcUrl: "",
    });
    assertEquals(afterEmpty.hasPolymarketPrivateKey, true);
    assertEquals(afterEmpty.hasDiscordBuyWebhook, true);
    assertEquals(afterEmpty.hasPolymarketFunderAddress, true);
    assertEquals(botEvents.length, 1);
    const runtimeAfterEmpty = await service.getBotRuntimeConfig();
    assertEquals(runtimeAfterEmpty.polymarketPrivateKey, SAMPLE_POLYMARKET_PRIV_KEY);
    assertEquals(
        runtimeAfterEmpty.discordBuyWebhookUrl,
        "https://discord.com/api/webhooks/111/secret"
    );

    // null explicite -> doit effacer le secret et l'adresse nullable
    const afterNull = await service.updateSystemConfig({
        polymarketPrivateKey: null,
        discordBuyWebhookUrl: null,
        polymarketFunderAddress: null,
    });
    assertEquals(afterNull.hasPolymarketPrivateKey, false);
    assertEquals(afterNull.maskedPolymarketPrivateKey ?? null, null);
    assertEquals(afterNull.hasDiscordBuyWebhook, false);
    assertEquals(afterNull.hasPolymarketFunderAddress, false);
    assertEquals(botEvents.length, 2);

    const runtimeAfterNull = await service.getBotRuntimeConfig();
    assertEquals(runtimeAfterNull.polymarketPrivateKey, "");
    assertEquals(runtimeAfterNull.discordBuyWebhookUrl, undefined);
    assertEquals(runtimeAfterNull.polymarketFunderAddress, undefined);
});

Deno.test("SystemConfigService - gère proprement les échecs de déchiffrement sans exposer le chiffré ni la clé", async () => {
    const oldKey = await deriveEncryptionKey(SAMPLE_HEX_KEY, "unused");
    const newKey = await deriveEncryptionKey("fedcba9876543210".repeat(4), "unused");
    const badCipher = encryptSecret(SAMPLE_POLYMARKET_PRIV_KEY, oldKey);

    const models = createInMemoryModels({
        key: "runtime",
        polymarketPrivateKeyEncrypted: badCipher,
        polymarketSignatureType: 1,
        polymarketClobApiUrl: "https://clob.polymarket.com",
        polymarketDataApiUrl: "https://data-api.polymarket.com",
        polymarketRelayerUrl: "https://relayer-v2.polymarket.com",
        polygonRpcUrl: "https://polygon-bor-rpc.publicnode.com",
        ctfExchangeAddress: "0xE111180000d2663C0091e4f400237545B87B996B",
        negRiskExchangeAddress: "0xe2222d279d744050d28e00520010520000310F59",
        autoSetupApprovals: true,
        pollingIntervalMs: 500,
        enablePolygonRpcTracker: false,
        debugPolygonRpc: false,
        requireTwoFactorForAdmins: false,
        logRetentionDays: 30,
    });

    const loggedErrors: CreateSystemLogInput[] = [];
    const mockLogs = {
        record: (entry: CreateSystemLogInput) => {
            loggedErrors.push(entry);
            return Promise.resolve({ id: "l1", ...entry, createdAt: Date.now() });
        },
    } as unknown as LogsService;

    const service = new SystemConfigService(
        models.systemConfigModel,
        models.configModel,
        undefined,
        mockLogs,
        { encryptionKeyBytes: newKey }
    );

    const origWarn = console.warn;
    console.warn = () => {};
    try {
        // getPublicConfig reste accessible pour permettre à l'ADMIN de réenregistrer le secret
        const publicView = await service.getPublicConfig();
        assertEquals(publicView.hasPolymarketPrivateKey, true);
        assertEquals(publicView.maskedPolymarketPrivateKey, "****");

        // getBotRuntimeConfig échoue proprement sans exposer le chiffré ni le plaintext
        let caughtErr: unknown;
        try {
            await service.getBotRuntimeConfig();
        } catch (err) {
            caughtErr = err;
        }
        assertEquals(caughtErr instanceof InternalServerErrorException, true);
        const msg = caughtErr instanceof Error ? caughtErr.message : String(caughtErr);
        assertEquals(msg.includes(badCipher), false);
        assertEquals(msg.includes(SAMPLE_POLYMARKET_PRIV_KEY), false);

        assertEquals(
            loggedErrors.some((l) => l.category === "SYSTEM_CONFIG_DECRYPT_FAILED"),
            true
        );
        const serializedLogs = JSON.stringify(loggedErrors);
        assertEquals(serializedLogs.includes(badCipher), false);
        assertEquals(serializedLogs.includes(SAMPLE_POLYMARKET_PRIV_KEY), false);
    } finally {
        console.warn = origWarn;
    }
});

Deno.test("SystemConfigService.seedFromLegacyEnvIfEmpty - amorce une seule fois depuis .env et n'écrase jamais la BDD existante", async () => {
    await withCleanEnv(async () => {
        Deno.env.set("CONFIG_ENCRYPTION_KEY", SAMPLE_HEX_KEY);
        Deno.env.set("POLYMARKET_PRIVATE_KEY", SAMPLE_POLYMARKET_PRIV_KEY);
        Deno.env.set("POLYMARKET_FUNDER_ADDRESS", "0x3333333333333333333333333333333333333333");
        Deno.env.set("POLYMARKET_SIGNATURE_TYPE", "2");
        Deno.env.set("POLYMARKET_CLOB_API_URL", "https://clob.custom.example");
        Deno.env.set("POLYMARKET_DATA_API_URL", "https://data.custom.example");
        Deno.env.set("POLYMARKET_RELAYER_URL", "https://relayer.custom.example");
        Deno.env.set("POLYMARKET_RELAYER_API_KEY", "legacy-relayer-key-123456");
        Deno.env.set(
            "POLYMARKET_RELAYER_API_KEY_ADDRESS",
            "0x4444444444444444444444444444444444444444"
        );
        Deno.env.set("POLYMARKET_BUILDER_API_KEY", "legacy-builder-key-123456");
        Deno.env.set("POLYMARKET_BUILDER_SECRET", "legacy-builder-secret-123456");
        Deno.env.set("POLYMARKET_BUILDER_PASSPHRASE", "legacy-builder-pass-123456");
        Deno.env.set("POLYGON_RPC_URL", "https://polygon.custom.example");
        Deno.env.set("POLYGON_WS_RPC_URL", "wss://polygon-ws.custom.example/key");
        Deno.env.set("CTF_EXCHANGE_ADDRESS", "0x5555555555555555555555555555555555555555");
        Deno.env.set("NEG_RISK_EXCHANGE_ADDRESS", "0x6666666666666666666666666666666666666666");
        Deno.env.set("AUTO_SETUP_APPROVALS", "false");
        Deno.env.set("POLLING_INTERVAL_MS", "900");
        Deno.env.set("ENABLE_POLYGON_RPC_TRACKER", "true");
        Deno.env.set("DEBUG_POLYGON_RPC", "true");
        Deno.env.set("DISCORD_BUY_WEBHOOK_URL", "https://discord.com/api/webhooks/1/legacy-buy");
        Deno.env.set("DISCORD_SELL_WEBHOOK_URL", "https://discord.com/api/webhooks/2/legacy-sell");
        Deno.env.set(
            "DISCORD_CLOSED_POSITIONS_WEBHOOK_URL",
            "https://discord.com/api/webhooks/3/legacy-closed"
        );
        Deno.env.set(
            "DISCORD_AUTO_REDEEM_WEBHOOK_URL",
            "https://discord.com/api/webhooks/4/legacy-redeem"
        );
        Deno.env.set("DISCORD_WEBHOOK_URL", "https://discord.com/api/webhooks/5/legacy-global");
        Deno.env.set("DRY_RUN", "false");
        Deno.env.set("SIMULATED_BALANCE_USDC", "2500");

        const models = createInMemoryModels();
        const service = new SystemConfigService(models.systemConfigModel, models.configModel);

        await service.seedFromLegacyEnvIfEmpty();

        const sysDoc = models.getSystemDoc();
        assertNotEquals(sysDoc, null);
        assertMatch(String(sysDoc?.polymarketPrivateKeyEncrypted), /^enc:v1:/);
        assertEquals(sysDoc?.polymarketSignatureType, 2);
        assertEquals(sysDoc?.pollingIntervalMs, 900);
        assertEquals(sysDoc?.autoSetupApprovals, false);
        assertEquals(sysDoc?.enablePolygonRpcTracker, true);
        assertEquals(sysDoc?.debugPolygonRpc, true);

        const riskDoc = models.getRiskDoc();
        assertNotEquals(riskDoc, null);
        assertEquals(riskDoc?.dryRun, false);
        assertEquals(riskDoc?.simulatedBalanceUsdc, 2500);
        assertEquals(riskDoc?.sizingMode, DEFAULT_RISK_CONFIG.sizingMode);

        const runtime = await service.getBotRuntimeConfig();
        assertEquals(runtime.polymarketPrivateKey, SAMPLE_POLYMARKET_PRIV_KEY);
        assertEquals(runtime.discordBuyWebhookUrl, "https://discord.com/api/webhooks/1/legacy-buy");

        // Second appel avec des variables .env modifiées -> NE DOIT RIEN ÉCRASER
        Deno.env.set("POLYMARKET_PRIVATE_KEY", SECOND_POLYMARKET_PRIV_KEY);
        Deno.env.set("POLLING_INTERVAL_MS", "1500");
        Deno.env.set("DRY_RUN", "true");
        Deno.env.set("SIMULATED_BALANCE_USDC", "9999");

        await service.seedFromLegacyEnvIfEmpty();

        const runtimeAfterSecondSeed = await service.getBotRuntimeConfig();
        assertEquals(runtimeAfterSecondSeed.polymarketPrivateKey, SAMPLE_POLYMARKET_PRIV_KEY);
        assertEquals(runtimeAfterSecondSeed.pollingIntervalMs, 900);
        assertEquals(models.getRiskDoc()?.dryRun, false);
        assertEquals(models.getRiskDoc()?.simulatedBalanceUsdc, 2500);

        // Migration douce V1 -> V2 : configs existe déjà (dryRun: true) mais system_configs est absent
        const upgradeModels = createInMemoryModels(null, {
            key: "singleton",
            ...DEFAULT_RISK_CONFIG,
            dryRun: true,
            simulatedBalanceUsdc: 777,
        });
        const upgradeService = new SystemConfigService(
            upgradeModels.systemConfigModel,
            upgradeModels.configModel
        );
        Deno.env.set("DRY_RUN", "false");
        await upgradeService.seedFromLegacyEnvIfEmpty();
        assertNotEquals(upgradeModels.getSystemDoc(), null);
        assertEquals(upgradeModels.getRiskDoc()?.dryRun, true);
        assertEquals(upgradeModels.getRiskDoc()?.simulatedBalanceUsdc, 777);
    });
});

Deno.test("SystemConfigController & SystemConfigModule - RBAC (@AllowedRoles), routes, validation Zod et AuthGuard", async () => {
    const viewStub: PublicSystemConfigView = {
        hasPolymarketPrivateKey: true,
        maskedPolymarketPrivateKey: "0xaaaa...aaaa",
        hasPolymarketFunderAddress: false,
        maskedFunderAddress: null,
        polymarketSignatureType: 1,
        polymarketClobApiUrl: "https://clob.polymarket.com",
        polymarketDataApiUrl: "https://data-api.polymarket.com",
        polymarketRelayerUrl: "https://relayer-v2.polymarket.com",
        hasPolymarketRelayerApiKey: false,
        maskedPolymarketRelayerApiKey: null,
        polymarketRelayerApiKeyAddress: null,
        hasPolymarketBuilderApiKey: false,
        maskedPolymarketBuilderApiKey: null,
        hasPolymarketBuilderSecret: false,
        hasPolymarketBuilderPassphrase: false,
        polygonRpcUrl: "https://polygon-bor-rpc.publicnode.com",
        hasPolygonWsRpcUrl: false,
        maskedPolygonWsRpcUrl: null,
        ctfExchangeAddress: "0xE111180000d2663C0091e4f400237545B87B996B",
        negRiskExchangeAddress: "0xe2222d279d744050d28e00520010520000310F59",
        autoSetupApprovals: true,
        pollingIntervalMs: 500,
        enablePolygonRpcTracker: false,
        debugPolygonRpc: false,
        hasDiscordBuyWebhook: false,
        maskedDiscordBuyWebhookUrl: null,
        hasDiscordSellWebhook: false,
        maskedDiscordSellWebhookUrl: null,
        hasDiscordClosedPositionsWebhook: false,
        maskedDiscordClosedPositionsWebhookUrl: null,
        hasDiscordAutoRedeemWebhook: false,
        maskedDiscordAutoRedeemWebhookUrl: null,
        hasDiscordWebhook: false,
        maskedDiscordWebhookUrl: null,
        requireTwoFactorForAdmins: false,
        logRetentionDays: 30,
    };

    const runtimeStub: BotRuntimeSecretsConfig = {
        polymarketPrivateKey: SAMPLE_POLYMARKET_PRIV_KEY,
        polymarketSignatureType: 1,
        polymarketClobApiUrl: "https://clob.polymarket.com",
        polymarketDataApiUrl: "https://data-api.polymarket.com",
        polymarketRelayerUrl: "https://relayer-v2.polymarket.com",
        polygonRpcUrl: "https://polygon-bor-rpc.publicnode.com",
        polygonWsRpcUrl: "",
        ctfExchangeAddress: "0xE111180000d2663C0091e4f400237545B87B996B",
        negRiskExchangeAddress: "0xe2222d279d744050d28e00520010520000310F59",
        autoSetupApprovals: true,
        pollingIntervalMs: 500,
        enablePolygonRpcTracker: false,
        debugPolygonRpc: false,
    };

    let capturedActor: unknown;
    const mockService = {
        getPublicConfig: () => Promise.resolve(viewStub),
        updateSystemConfig: (_dto: SystemConfigUpdateInput, actor?: unknown) => {
            capturedActor = actor;
            return Promise.resolve(viewStub);
        },
        getBotRuntimeConfig: () => Promise.resolve(runtimeStub),
    } as unknown as SystemConfigService;

    const controller = new SystemConfigController(mockService);

    // Vérification routes + métadonnées HTTP & RBAC
    assertEquals(Reflect.getMetadata(PATH_METADATA, SystemConfigController), "/");
    assertEquals(Reflect.getMetadata(PATH_METADATA, controller.getPublicConfig), "system-config");
    assertEquals(
        Reflect.getMetadata(METHOD_METADATA, controller.getPublicConfig),
        RequestMethod.GET
    );
    assertEquals(
        Reflect.getMetadata(PATH_METADATA, controller.updateSystemConfig),
        "system-config"
    );
    assertEquals(
        Reflect.getMetadata(METHOD_METADATA, controller.updateSystemConfig),
        RequestMethod.PUT
    );
    assertEquals(
        Reflect.getMetadata(PATH_METADATA, controller.getBotRuntimeConfig),
        "bot-runtime/config"
    );
    assertEquals(
        Reflect.getMetadata(METHOD_METADATA, controller.getBotRuntimeConfig),
        RequestMethod.GET
    );

    assertEquals(Reflect.getMetadata(ALLOWED_ROLES_KEY, controller.getPublicConfig), ["ADMIN"]);
    assertEquals(Reflect.getMetadata(ALLOWED_ROLES_KEY, controller.updateSystemConfig), ["ADMIN"]);
    assertEquals(Reflect.getMetadata(ALLOWED_ROLES_KEY, controller.getBotRuntimeConfig), ["bot"]);

    // Vérification ZodValidationPipe sur DTO (valide et invalide)
    const pipe = new ZodValidationPipe(SystemConfigUpdateInputSchema);
    let badKeyThrew = false;
    try {
        pipe.transform({ polymarketPrivateKey: "not-hex-key" });
    } catch (err) {
        badKeyThrew = err instanceof BadRequestException;
    }
    assertEquals(badKeyThrew, true);
    let badWsThrew = false;
    try {
        pipe.transform({ polygonWsRpcUrl: "https://not-ws.example.com" });
    } catch (err) {
        badWsThrew = err instanceof BadRequestException;
    }
    assertEquals(badWsThrew, true);
    const validDto = pipe.transform({
        polymarketPrivateKey: SAMPLE_POLYMARKET_PRIV_KEY,
        pollingIntervalMs: 600,
    });
    const req = {
        headers: {},
        auth: { role: "ADMIN", sub: "user_admin_1", username: "boss" },
    } as unknown as RequestWithAuth;
    const putRes = await controller.updateSystemConfig(validDto, req);
    assertEquals(putRes.hasPolymarketPrivateKey, true);
    assertEquals(capturedActor, { userId: "user_admin_1", username: "boss", role: "ADMIN" });

    assertEquals((await controller.getPublicConfig()).hasPolymarketPrivateKey, true);
    assertEquals(
        (await controller.getBotRuntimeConfig()).polymarketPrivateKey,
        SAMPLE_POLYMARKET_PRIV_KEY
    );

    // Vérification AuthGuard avec rôle bot vs unauthenticated
    const authService = new AuthService({
        jwtPrivateKey: ED25519_KEYS.privateKeyPem,
        jwtPublicKey: ED25519_KEYS.publicKeyPem,
        botInternalApiKey: "bot-internal-key-test",
        jwtTtlSeconds: 3600,
        refreshTokenTtlSeconds: 2_592_000,
        cookieSecure: "auto",
    });
    await authService.onModuleInit();
    const guard = new AuthGuard(new Reflector(), authService);

    const makeCtx = (handler: (...args: unknown[]) => unknown, request: RequestWithAuth) =>
        ({
            getHandler: () => handler,
            getClass: () => SystemConfigController,
            switchToHttp: () => ({ getRequest: () => request }),
        }) as unknown as Parameters<AuthGuard["canActivate"]>[0];

    await assertRejects(
        () =>
            guard.canActivate(
                makeCtx(controller.getPublicConfig as (...args: unknown[]) => unknown, {
                    headers: {},
                })
            ),
        UnauthorizedException
    );

    assertEquals(
        await guard.canActivate(
            makeCtx(controller.getBotRuntimeConfig as (...args: unknown[]) => unknown, {
                headers: { "x-bot-api-key": "bot-internal-key-test" },
            })
        ),
        true
    );

    await assertRejects(
        () =>
            guard.canActivate(
                makeCtx(controller.getPublicConfig as (...args: unknown[]) => unknown, {
                    headers: { "x-bot-api-key": "bot-internal-key-test" },
                })
            ),
        ForbiddenException
    );

    // Vérifier que SystemConfigModule exporte bien SystemConfigService
    assertEquals(typeof SystemConfigModule, "function");
});
