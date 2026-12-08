import {
    type BotRuntimeSecretsConfig,
    DEFAULT_RISK_CONFIG,
    type PolymarketSignatureType,
    type PublicSystemConfigView,
    type SystemConfigUpdateInput,
} from "@lotso-trading/shared";
import {
    Inject,
    Injectable,
    InternalServerErrorException,
    type OnModuleInit,
    Optional,
} from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import type { Model } from "mongoose";
import {
    decryptSecret,
    deriveEncryptionKey,
    encryptSecret,
    maskSecretValue,
} from "../../common/utils/crypto-secrets.util.ts";
import { normalizePemString } from "../../common/utils/jwt.util.ts";
import { type ConfigDocument, ConfigModel } from "../../database/schemas/config.schema.ts";
import {
    type SystemConfigDocument,
    SystemConfigModel,
} from "../../database/schemas/system-config.schema.ts";
import { EventsGateway } from "../gateway/events.gateway.ts";
import { type CreateSystemLogInput, LogsService } from "../logs/logs.service.ts";

export const SYSTEM_CONFIG_ENCRYPTION_OPTIONS = "SYSTEM_CONFIG_ENCRYPTION_OPTIONS";

export interface SystemConfigEncryptionOptions {
    readonly configEncryptionKey?: string;
    readonly jwtPrivateKey?: string;
    readonly encryptionKeyBytes?: Uint8Array;
}

export interface SystemConfigActor {
    readonly userId?: string;
    readonly username?: string;
    readonly role?: string;
}

const DEFAULT_SYSTEM_CONFIG_VALUES = {
    polymarketSignatureType: 1 as PolymarketSignatureType,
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
} as const;

type SecretDtoKey =
    | "polymarketPrivateKey"
    | "polymarketRelayerApiKey"
    | "polymarketBuilderApiKey"
    | "polymarketBuilderSecret"
    | "polymarketBuilderPassphrase"
    | "polygonWsRpcUrl"
    | "discordBuyWebhookUrl"
    | "discordSellWebhookUrl"
    | "discordClosedPositionsWebhookUrl"
    | "discordAutoRedeemWebhookUrl"
    | "discordWebhookUrl";

type SecretDbKey =
    | "polymarketPrivateKeyEncrypted"
    | "polymarketRelayerApiKeyEncrypted"
    | "polymarketBuilderApiKeyEncrypted"
    | "polymarketBuilderSecretEncrypted"
    | "polymarketBuilderPassphraseEncrypted"
    | "polygonWsRpcUrlEncrypted"
    | "discordBuyWebhookUrlEncrypted"
    | "discordSellWebhookUrlEncrypted"
    | "discordClosedPositionsWebhookUrlEncrypted"
    | "discordAutoRedeemWebhookUrlEncrypted"
    | "discordWebhookUrlEncrypted";

type PublicHasKey =
    | "hasPolymarketPrivateKey"
    | "hasPolymarketRelayerApiKey"
    | "hasPolymarketBuilderApiKey"
    | "hasPolymarketBuilderSecret"
    | "hasPolymarketBuilderPassphrase"
    | "hasPolygonWsRpcUrl"
    | "hasDiscordBuyWebhook"
    | "hasDiscordSellWebhook"
    | "hasDiscordClosedPositionsWebhook"
    | "hasDiscordAutoRedeemWebhook"
    | "hasDiscordWebhook";

type PublicMaskedKey =
    | "maskedPolymarketPrivateKey"
    | "maskedPolymarketRelayerApiKey"
    | "maskedPolymarketBuilderApiKey"
    | "maskedPolygonWsRpcUrl"
    | "maskedDiscordBuyWebhookUrl"
    | "maskedDiscordSellWebhookUrl"
    | "maskedDiscordClosedPositionsWebhookUrl"
    | "maskedDiscordAutoRedeemWebhookUrl"
    | "maskedDiscordWebhookUrl";

interface SecretFieldSpec {
    readonly dtoKey: SecretDtoKey;
    readonly dbKey: SecretDbKey;
    readonly envKeys: readonly string[];
    readonly publicHasKey: PublicHasKey;
    readonly publicMaskedKey?: PublicMaskedKey;
    readonly botEmptyDefault?: string;
    readonly skipPlaceholderPrefix?: string;
}

const SECRET_FIELD_SPECS: readonly SecretFieldSpec[] = [
    {
        dtoKey: "polymarketPrivateKey",
        dbKey: "polymarketPrivateKeyEncrypted",
        envKeys: ["POLYMARKET_PRIVATE_KEY"],
        publicHasKey: "hasPolymarketPrivateKey",
        publicMaskedKey: "maskedPolymarketPrivateKey",
        botEmptyDefault: "",
        skipPlaceholderPrefix: "your_",
    },
    {
        dtoKey: "polymarketRelayerApiKey",
        dbKey: "polymarketRelayerApiKeyEncrypted",
        envKeys: ["POLYMARKET_RELAYER_API_KEY"],
        publicHasKey: "hasPolymarketRelayerApiKey",
        publicMaskedKey: "maskedPolymarketRelayerApiKey",
    },
    {
        dtoKey: "polymarketBuilderApiKey",
        dbKey: "polymarketBuilderApiKeyEncrypted",
        envKeys: ["POLYMARKET_BUILDER_API_KEY", "POLY_BUILDER_API_KEY"],
        publicHasKey: "hasPolymarketBuilderApiKey",
        publicMaskedKey: "maskedPolymarketBuilderApiKey",
    },
    {
        dtoKey: "polymarketBuilderSecret",
        dbKey: "polymarketBuilderSecretEncrypted",
        envKeys: ["POLYMARKET_BUILDER_SECRET", "POLY_BUILDER_SECRET"],
        publicHasKey: "hasPolymarketBuilderSecret",
    },
    {
        dtoKey: "polymarketBuilderPassphrase",
        dbKey: "polymarketBuilderPassphraseEncrypted",
        envKeys: ["POLYMARKET_BUILDER_PASSPHRASE", "POLY_BUILDER_PASSPHRASE"],
        publicHasKey: "hasPolymarketBuilderPassphrase",
    },
    {
        dtoKey: "polygonWsRpcUrl",
        dbKey: "polygonWsRpcUrlEncrypted",
        envKeys: ["POLYGON_WS_RPC_URL"],
        publicHasKey: "hasPolygonWsRpcUrl",
        publicMaskedKey: "maskedPolygonWsRpcUrl",
        botEmptyDefault: "",
    },
    {
        dtoKey: "discordBuyWebhookUrl",
        dbKey: "discordBuyWebhookUrlEncrypted",
        envKeys: ["DISCORD_BUY_WEBHOOK_URL"],
        publicHasKey: "hasDiscordBuyWebhook",
        publicMaskedKey: "maskedDiscordBuyWebhookUrl",
    },
    {
        dtoKey: "discordSellWebhookUrl",
        dbKey: "discordSellWebhookUrlEncrypted",
        envKeys: ["DISCORD_SELL_WEBHOOK_URL"],
        publicHasKey: "hasDiscordSellWebhook",
        publicMaskedKey: "maskedDiscordSellWebhookUrl",
    },
    {
        dtoKey: "discordClosedPositionsWebhookUrl",
        dbKey: "discordClosedPositionsWebhookUrlEncrypted",
        envKeys: ["DISCORD_CLOSED_POSITIONS_WEBHOOK_URL"],
        publicHasKey: "hasDiscordClosedPositionsWebhook",
        publicMaskedKey: "maskedDiscordClosedPositionsWebhookUrl",
    },
    {
        dtoKey: "discordAutoRedeemWebhookUrl",
        dbKey: "discordAutoRedeemWebhookUrlEncrypted",
        envKeys: ["DISCORD_AUTO_REDEEM_WEBHOOK_URL"],
        publicHasKey: "hasDiscordAutoRedeemWebhook",
        publicMaskedKey: "maskedDiscordAutoRedeemWebhookUrl",
    },
    {
        dtoKey: "discordWebhookUrl",
        dbKey: "discordWebhookUrlEncrypted",
        envKeys: ["DISCORD_WEBHOOK_URL"],
        publicHasKey: "hasDiscordWebhook",
        publicMaskedKey: "maskedDiscordWebhookUrl",
    },
];

const PLAIN_STRING_UPDATE_SPECS = [
    { key: "polymarketFunderAddress", clearValue: null },
    { key: "polymarketRelayerApiKeyAddress", clearValue: null },
    {
        key: "polymarketClobApiUrl",
        clearValue: DEFAULT_SYSTEM_CONFIG_VALUES.polymarketClobApiUrl,
    },
    {
        key: "polymarketDataApiUrl",
        clearValue: DEFAULT_SYSTEM_CONFIG_VALUES.polymarketDataApiUrl,
    },
    {
        key: "polymarketRelayerUrl",
        clearValue: DEFAULT_SYSTEM_CONFIG_VALUES.polymarketRelayerUrl,
    },
    { key: "polygonRpcUrl", clearValue: DEFAULT_SYSTEM_CONFIG_VALUES.polygonRpcUrl },
    { key: "ctfExchangeAddress", clearValue: DEFAULT_SYSTEM_CONFIG_VALUES.ctfExchangeAddress },
    {
        key: "negRiskExchangeAddress",
        clearValue: DEFAULT_SYSTEM_CONFIG_VALUES.negRiskExchangeAddress,
    },
] as const;

const SCALAR_UPDATE_FIELDS = [
    "polymarketSignatureType",
    "autoSetupApprovals",
    "pollingIntervalMs",
    "enablePolygonRpcTracker",
    "debugPolygonRpc",
    "requireTwoFactorForAdmins",
    "logRetentionDays",
] as const;

function readNonEmptyEnv(keys: readonly string[], skipPrefix?: string): string | undefined {
    for (const key of keys) {
        const trimmed = Deno.env.get(key)?.trim();
        if (!trimmed) continue;
        if (skipPrefix && trimmed.startsWith(skipPrefix)) continue;
        return trimmed;
    }
    return undefined;
}

function parseSignatureType(raw: string | undefined): PolymarketSignatureType {
    const trimmed = raw?.trim();
    if (trimmed === "0") return 0;
    if (trimmed === "2") return 2;
    return 1;
}

function parseBoundedInt(
    raw: string | undefined,
    fallback: number,
    min: number,
    max: number
): number {
    const trimmed = raw?.trim();
    if (!trimmed) return fallback;
    const parsed = Number(trimmed);
    if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
        return fallback;
    }
    return parsed;
}

function parseNonNegativeNumber(raw: string | undefined, fallback: number): number {
    const trimmed = raw?.trim();
    if (!trimmed) return fallback;
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || parsed < 0) {
        return fallback;
    }
    return parsed;
}

function parseUpdatedAtMs(value: unknown): number | undefined {
    if (value instanceof Date) {
        const ms = value.getTime();
        return Number.isFinite(ms) && ms >= 0 ? Math.floor(ms) : undefined;
    }
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
        return Math.floor(value);
    }
    return undefined;
}

function isMongoDuplicateKeyError(err: unknown): boolean {
    if (typeof err !== "object" || err === null) return false;
    const rec = err as { code?: unknown; name?: unknown };
    return (
        rec.code === 11000 &&
        (rec.name === "MongoServerError" || rec.name === "MongoError" || rec.name === undefined)
    );
}

function resolveNonEmptyString(value: unknown, fallback: string): string {
    return typeof value === "string" && value.trim().length > 0 ? value.trim() : fallback;
}

function resolveOptionalString(value: unknown): string | undefined {
    return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function resolveBooleanField(value: unknown, fallback: boolean): boolean {
    return typeof value === "boolean" ? value : fallback;
}

function resolveIntField(value: unknown, fallback: number): number {
    return typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback;
}

function extractSharedRuntimeFields(doc: Record<string, unknown>) {
    const sigType = doc.polymarketSignatureType;
    const polymarketSignatureType: PolymarketSignatureType =
        sigType === 0 || sigType === 1 || sigType === 2
            ? sigType
            : DEFAULT_SYSTEM_CONFIG_VALUES.polymarketSignatureType;

    return {
        polymarketSignatureType,
        polymarketClobApiUrl: resolveNonEmptyString(
            doc.polymarketClobApiUrl,
            DEFAULT_SYSTEM_CONFIG_VALUES.polymarketClobApiUrl
        ),
        polymarketDataApiUrl: resolveNonEmptyString(
            doc.polymarketDataApiUrl,
            DEFAULT_SYSTEM_CONFIG_VALUES.polymarketDataApiUrl
        ),
        polymarketRelayerUrl: resolveNonEmptyString(
            doc.polymarketRelayerUrl,
            DEFAULT_SYSTEM_CONFIG_VALUES.polymarketRelayerUrl
        ),
        polygonRpcUrl: resolveNonEmptyString(
            doc.polygonRpcUrl,
            DEFAULT_SYSTEM_CONFIG_VALUES.polygonRpcUrl
        ),
        ctfExchangeAddress: resolveNonEmptyString(
            doc.ctfExchangeAddress,
            DEFAULT_SYSTEM_CONFIG_VALUES.ctfExchangeAddress
        ),
        negRiskExchangeAddress: resolveNonEmptyString(
            doc.negRiskExchangeAddress,
            DEFAULT_SYSTEM_CONFIG_VALUES.negRiskExchangeAddress
        ),
        autoSetupApprovals: resolveBooleanField(
            doc.autoSetupApprovals,
            DEFAULT_SYSTEM_CONFIG_VALUES.autoSetupApprovals
        ),
        pollingIntervalMs: resolveIntField(
            doc.pollingIntervalMs,
            DEFAULT_SYSTEM_CONFIG_VALUES.pollingIntervalMs
        ),
        enablePolygonRpcTracker: resolveBooleanField(
            doc.enablePolygonRpcTracker,
            DEFAULT_SYSTEM_CONFIG_VALUES.enablePolygonRpcTracker
        ),
        debugPolygonRpc: resolveBooleanField(
            doc.debugPolygonRpc,
            DEFAULT_SYSTEM_CONFIG_VALUES.debugPolygonRpc
        ),
    };
}

@Injectable()
export class SystemConfigService implements OnModuleInit {
    private encryptionKeyPromise: Promise<Uint8Array> | null = null;

    constructor(
        @InjectModel(SystemConfigModel.name)
        private readonly systemConfigModel: Model<SystemConfigDocument>,
        @Optional()
        @InjectModel(ConfigModel.name)
        private readonly configModel?: Model<ConfigDocument>,
        @Optional()
        @Inject(EventsGateway)
        private readonly eventsGateway?: EventsGateway,
        @Optional()
        @Inject(LogsService)
        private readonly logsService?: LogsService,
        @Optional()
        @Inject(SYSTEM_CONFIG_ENCRYPTION_OPTIONS)
        private readonly encryptionOptions?: SystemConfigEncryptionOptions
    ) {}

    async onModuleInit(): Promise<void> {
        await this.seedFromLegacyEnvIfEmpty();
    }

    private getEncryptionKey(): Promise<Uint8Array> {
        if (this.encryptionOptions?.encryptionKeyBytes) {
            return Promise.resolve(this.encryptionOptions.encryptionKeyBytes);
        }
        if (!this.encryptionKeyPromise) {
            const explicitKey =
                this.encryptionOptions?.configEncryptionKey?.trim() ||
                Deno.env.get("CONFIG_ENCRYPTION_KEY")?.trim() ||
                undefined;
            const jwtPrivateKeyPem = normalizePemString(
                this.encryptionOptions?.jwtPrivateKey ?? Deno.env.get("JWT_PRIVATE_KEY") ?? ""
            );
            this.encryptionKeyPromise = deriveEncryptionKey(explicitKey, jwtPrivateKeyPem).catch(
                (err) => {
                    this.encryptionKeyPromise = null;
                    throw err;
                }
            );
        }
        return this.encryptionKeyPromise;
    }

    private async safeRecordLog(input: CreateSystemLogInput): Promise<void> {
        if (!this.logsService) return;
        try {
            await this.logsService.record(input);
        } catch (err: unknown) {
            console.warn(
                "[SystemConfigService] Échec d'enregistrement dans LogsService:",
                err instanceof Error ? err.message : String(err)
            );
        }
    }

    private hasAnyEncryptedSecret(doc: Record<string, unknown>): boolean {
        return SECRET_FIELD_SPECS.some((spec) => {
            const raw = doc[spec.dbKey];
            return typeof raw === "string" && raw.trim().length > 0;
        });
    }

    private async ensureRuntimeDocument(): Promise<Record<string, unknown>> {
        const existing = await this.systemConfigModel.findOne({ key: "runtime" }).lean().exec();
        if (existing) {
            return existing as unknown as Record<string, unknown>;
        }
        await this.seedFromLegacyEnvIfEmpty();
        const seeded = await this.systemConfigModel.findOne({ key: "runtime" }).lean().exec();
        return (seeded ?? { key: "runtime", ...DEFAULT_SYSTEM_CONFIG_VALUES }) as unknown as Record<
            string,
            unknown
        >;
    }

    async seedFromLegacyEnvIfEmpty(): Promise<void> {
        const existingSystem = await this.systemConfigModel
            .findOne({ key: "runtime" })
            .lean()
            .exec();

        if (!existingSystem) {
            const rawSecrets = new Map<SecretDtoKey, string>();
            for (const spec of SECRET_FIELD_SPECS) {
                const envVal = readNonEmptyEnv(spec.envKeys, spec.skipPlaceholderPrefix);
                if (envVal) {
                    rawSecrets.set(spec.dtoKey, envVal);
                }
            }

            const keyBytes = rawSecrets.size > 0 ? await this.getEncryptionKey() : null;
            const encryptedFields: Record<string, string | null> = {};
            for (const spec of SECRET_FIELD_SPECS) {
                const plain = rawSecrets.get(spec.dtoKey);
                encryptedFields[spec.dbKey] =
                    plain && keyBytes ? encryptSecret(plain, keyBytes) : null;
            }

            const seedPayload: Record<string, unknown> = {
                key: "runtime",
                ...encryptedFields,
                polymarketFunderAddress:
                    readNonEmptyEnv(["POLYMARKET_FUNDER_ADDRESS"], "your_") ?? null,
                polymarketSignatureType: parseSignatureType(
                    Deno.env.get("POLYMARKET_SIGNATURE_TYPE")
                ),
                polymarketClobApiUrl:
                    readNonEmptyEnv(["POLYMARKET_CLOB_API_URL"]) ??
                    DEFAULT_SYSTEM_CONFIG_VALUES.polymarketClobApiUrl,
                polymarketDataApiUrl:
                    readNonEmptyEnv(["POLYMARKET_DATA_API_URL"]) ??
                    DEFAULT_SYSTEM_CONFIG_VALUES.polymarketDataApiUrl,
                polymarketRelayerUrl:
                    readNonEmptyEnv(["POLYMARKET_RELAYER_URL"]) ??
                    DEFAULT_SYSTEM_CONFIG_VALUES.polymarketRelayerUrl,
                polymarketRelayerApiKeyAddress:
                    readNonEmptyEnv(["POLYMARKET_RELAYER_API_KEY_ADDRESS"]) ?? null,
                polygonRpcUrl:
                    readNonEmptyEnv(["POLYGON_RPC_URL"]) ??
                    DEFAULT_SYSTEM_CONFIG_VALUES.polygonRpcUrl,
                ctfExchangeAddress:
                    readNonEmptyEnv(["CTF_EXCHANGE_ADDRESS"]) ??
                    DEFAULT_SYSTEM_CONFIG_VALUES.ctfExchangeAddress,
                negRiskExchangeAddress:
                    readNonEmptyEnv(["NEG_RISK_EXCHANGE_ADDRESS"]) ??
                    DEFAULT_SYSTEM_CONFIG_VALUES.negRiskExchangeAddress,
                autoSetupApprovals:
                    Deno.env.get("AUTO_SETUP_APPROVALS")?.trim().toLowerCase() !== "false",
                pollingIntervalMs: parseBoundedInt(
                    Deno.env.get("POLLING_INTERVAL_MS"),
                    DEFAULT_SYSTEM_CONFIG_VALUES.pollingIntervalMs,
                    100,
                    60_000
                ),
                enablePolygonRpcTracker:
                    Deno.env.get("ENABLE_POLYGON_RPC_TRACKER")?.trim().toLowerCase() === "true",
                debugPolygonRpc: Deno.env.get("DEBUG_POLYGON_RPC")?.trim().toLowerCase() === "true",
                requireTwoFactorForAdmins: DEFAULT_SYSTEM_CONFIG_VALUES.requireTwoFactorForAdmins,
                logRetentionDays: DEFAULT_SYSTEM_CONFIG_VALUES.logRetentionDays,
                updatedBy: null,
            };

            try {
                await this.systemConfigModel.create(seedPayload);
            } catch (err: unknown) {
                if (!isMongoDuplicateKeyError(err)) {
                    throw err;
                }
            }
        }

        if (this.configModel) {
            const existingRisk = await this.configModel.findOne({ key: "singleton" }).lean().exec();
            if (!existingRisk) {
                const dryRun = Deno.env.get("DRY_RUN")?.trim().toLowerCase() !== "false";
                const simulatedBalanceUsdc = parseNonNegativeNumber(
                    Deno.env.get("SIMULATED_BALANCE_USDC"),
                    DEFAULT_RISK_CONFIG.simulatedBalanceUsdc
                );
                try {
                    await this.configModel.create({
                        key: "singleton",
                        ...DEFAULT_RISK_CONFIG,
                        dryRun,
                        simulatedBalanceUsdc,
                    });
                } catch (err: unknown) {
                    if (!isMongoDuplicateKeyError(err)) {
                        throw err;
                    }
                }
            }
        }
    }

    async getPublicConfig(): Promise<PublicSystemConfigView> {
        const doc = await this.ensureRuntimeDocument();
        return await this.mapToPublicView(doc);
    }

    async getBotRuntimeConfig(): Promise<BotRuntimeSecretsConfig> {
        const doc = await this.ensureRuntimeDocument();
        const needsDecryption = this.hasAnyEncryptedSecret(doc);

        let keyBytes: Uint8Array | null = null;
        if (needsDecryption) {
            try {
                keyBytes = await this.getEncryptionKey();
            } catch {
                await this.safeRecordLog({
                    level: "ERROR",
                    source: "API",
                    category: "SYSTEM_CONFIG_DECRYPT_FAILED",
                    message:
                        "Impossible de dériver la clé de déchiffrement pour la configuration runtime.",
                });
                throw new InternalServerErrorException(
                    "Impossible de déchiffrer la configuration système (vérifiez CONFIG_ENCRYPTION_KEY ou mettez à jour les secrets)."
                );
            }
        }

        const decryptedValues: Partial<Record<SecretDtoKey, string | undefined>> = {};
        const failedFields: string[] = [];

        for (const spec of SECRET_FIELD_SPECS) {
            const cipher = resolveOptionalString(doc[spec.dbKey]);
            if (!cipher) {
                decryptedValues[spec.dtoKey] = spec.botEmptyDefault;
                continue;
            }
            try {
                if (!keyBytes) {
                    throw new Error("Encryption key missing");
                }
                decryptedValues[spec.dtoKey] = decryptSecret(cipher, keyBytes);
            } catch {
                failedFields.push(spec.dtoKey);
            }
        }

        if (failedFields.length > 0) {
            await this.safeRecordLog({
                level: "ERROR",
                source: "API",
                category: "SYSTEM_CONFIG_DECRYPT_FAILED",
                message:
                    "Impossible de déchiffrer un ou plusieurs secrets de la configuration runtime (clé modifiée ou donnée altérée).",
                details: { failedFields },
            });
            console.warn(
                `[SystemConfigService] Échec de déchiffrement runtime pour champ(s): ${failedFields.join(", ")}`
            );
            throw new InternalServerErrorException(
                "Impossible de déchiffrer la configuration système (vérifiez CONFIG_ENCRYPTION_KEY ou mettez à jour les secrets)."
            );
        }

        const sharedFields = extractSharedRuntimeFields(doc);
        const updatedAt = parseUpdatedAtMs(doc.updatedAt);

        return {
            ...sharedFields,
            polymarketPrivateKey: decryptedValues.polymarketPrivateKey ?? "",
            ...(resolveOptionalString(doc.polymarketFunderAddress)
                ? { polymarketFunderAddress: resolveOptionalString(doc.polymarketFunderAddress) }
                : {}),
            ...(decryptedValues.polymarketRelayerApiKey
                ? { polymarketRelayerApiKey: decryptedValues.polymarketRelayerApiKey }
                : {}),
            ...(resolveOptionalString(doc.polymarketRelayerApiKeyAddress)
                ? {
                      polymarketRelayerApiKeyAddress: resolveOptionalString(
                          doc.polymarketRelayerApiKeyAddress
                      ),
                  }
                : {}),
            ...(decryptedValues.polymarketBuilderApiKey
                ? { polymarketBuilderApiKey: decryptedValues.polymarketBuilderApiKey }
                : {}),
            ...(decryptedValues.polymarketBuilderSecret
                ? { polymarketBuilderSecret: decryptedValues.polymarketBuilderSecret }
                : {}),
            ...(decryptedValues.polymarketBuilderPassphrase
                ? { polymarketBuilderPassphrase: decryptedValues.polymarketBuilderPassphrase }
                : {}),
            polygonWsRpcUrl: decryptedValues.polygonWsRpcUrl ?? "",
            ...(decryptedValues.discordBuyWebhookUrl
                ? { discordBuyWebhookUrl: decryptedValues.discordBuyWebhookUrl }
                : {}),
            ...(decryptedValues.discordSellWebhookUrl
                ? { discordSellWebhookUrl: decryptedValues.discordSellWebhookUrl }
                : {}),
            ...(decryptedValues.discordClosedPositionsWebhookUrl
                ? {
                      discordClosedPositionsWebhookUrl:
                          decryptedValues.discordClosedPositionsWebhookUrl,
                  }
                : {}),
            ...(decryptedValues.discordAutoRedeemWebhookUrl
                ? { discordAutoRedeemWebhookUrl: decryptedValues.discordAutoRedeemWebhookUrl }
                : {}),
            ...(decryptedValues.discordWebhookUrl
                ? { discordWebhookUrl: decryptedValues.discordWebhookUrl }
                : {}),
            ...(updatedAt !== undefined ? { updatedAt } : {}),
        };
    }

    async updateSystemConfig(
        dto: SystemConfigUpdateInput,
        actor?: SystemConfigActor
    ): Promise<PublicSystemConfigView> {
        const setFields: Record<string, unknown> = {};
        const updatedFields: string[] = [];
        const clearedFields: string[] = [];

        const secretsToEncrypt: Array<{ spec: SecretFieldSpec; plaintext: string }> = [];
        for (const spec of SECRET_FIELD_SPECS) {
            const incoming = dto[spec.dtoKey];
            if (incoming === undefined) continue;
            if (incoming === null) {
                setFields[spec.dbKey] = null;
                clearedFields.push(spec.dtoKey);
                continue;
            }
            const trimmed = incoming.trim();
            if (trimmed.length === 0) {
                continue;
            }
            secretsToEncrypt.push({ spec, plaintext: trimmed });
        }

        if (secretsToEncrypt.length > 0) {
            const keyBytes = await this.getEncryptionKey();
            for (const item of secretsToEncrypt) {
                setFields[item.spec.dbKey] = encryptSecret(item.plaintext, keyBytes);
                updatedFields.push(item.spec.dtoKey);
            }
        }

        for (const spec of PLAIN_STRING_UPDATE_SPECS) {
            const incoming = dto[spec.key];
            if (incoming === undefined) continue;
            if (incoming === null) {
                setFields[spec.key] = spec.clearValue;
                clearedFields.push(spec.key);
                continue;
            }
            const trimmed = incoming.trim();
            if (trimmed.length === 0) continue;
            setFields[spec.key] = trimmed;
            updatedFields.push(spec.key);
        }

        for (const field of SCALAR_UPDATE_FIELDS) {
            const incoming = dto[field];
            if (incoming === undefined) continue;
            setFields[field] = incoming;
            updatedFields.push(field);
        }

        if (updatedFields.length === 0 && clearedFields.length === 0) {
            return await this.getPublicConfig();
        }

        const existing = await this.systemConfigModel.findOne({ key: "runtime" }).lean().exec();
        if (!existing) {
            await this.seedFromLegacyEnvIfEmpty();
        }
        const previousRetentionDays = resolveIntField(
            existing?.logRetentionDays,
            DEFAULT_SYSTEM_CONFIG_VALUES.logRetentionDays
        );

        const actorLabel = actor?.username?.trim() || actor?.userId?.trim() || undefined;
        if (actorLabel) {
            setFields.updatedBy = actorLabel;
        }

        const updatedDoc = await this.systemConfigModel
            .findOneAndUpdate(
                { key: "runtime" },
                { $set: setFields },
                { returnDocument: "after", upsert: true, setDefaultsOnInsert: true }
            )
            .lean()
            .exec();

        this.eventsGateway?.sendToBots?.("system-config:updated", { updatedAt: Date.now() });

        if (
            dto.logRetentionDays !== undefined &&
            dto.logRetentionDays < previousRetentionDays &&
            typeof this.logsService?.pruneOlderThan === "function"
        ) {
            const nextDays = dto.logRetentionDays;
            void Promise.resolve(this.logsService.pruneOlderThan(nextDays)).catch(
                (err: unknown) => {
                    console.warn(
                        "[SystemConfigService] Purge rétention logs immédiate ignorée:",
                        err instanceof Error ? err.message : String(err)
                    );
                }
            );
        }

        await this.safeRecordLog({
            level: "INFO",
            source: "SYSTEM",
            category: "SYSTEM_CONFIG_UPDATED",
            message: `Configuration système mise à jour (${updatedFields.length} modifié(s), ${clearedFields.length} effacé(s))`,
            details: {
                updatedFields,
                ...(clearedFields.length > 0 ? { clearedFields } : {}),
            },
            ...(actor?.userId?.trim() ? { actorUserId: actor.userId.trim() } : {}),
            ...(actor?.username?.trim() ? { actorUsername: actor.username.trim() } : {}),
        });

        const docRecord = (updatedDoc ?? {
            key: "runtime",
            ...DEFAULT_SYSTEM_CONFIG_VALUES,
        }) as unknown as Record<string, unknown>;
        return await this.mapToPublicView(docRecord);
    }

    private async mapToPublicView(doc: Record<string, unknown>): Promise<PublicSystemConfigView> {
        let keyBytes: Uint8Array | null = null;
        if (this.hasAnyEncryptedSecret(doc)) {
            try {
                keyBytes = await this.getEncryptionKey();
            } catch {
                console.warn(
                    "[SystemConfigService] Clé de déchiffrement indisponible pour le masquage de la vue publique."
                );
            }
        }

        const hasMap: Record<PublicHasKey, boolean> = {
            hasPolymarketPrivateKey: false,
            hasPolymarketRelayerApiKey: false,
            hasPolymarketBuilderApiKey: false,
            hasPolymarketBuilderSecret: false,
            hasPolymarketBuilderPassphrase: false,
            hasPolygonWsRpcUrl: false,
            hasDiscordBuyWebhook: false,
            hasDiscordSellWebhook: false,
            hasDiscordClosedPositionsWebhook: false,
            hasDiscordAutoRedeemWebhook: false,
            hasDiscordWebhook: false,
        };

        const maskedMap: Record<PublicMaskedKey, string | null> = {
            maskedPolymarketPrivateKey: null,
            maskedPolymarketRelayerApiKey: null,
            maskedPolymarketBuilderApiKey: null,
            maskedPolygonWsRpcUrl: null,
            maskedDiscordBuyWebhookUrl: null,
            maskedDiscordSellWebhookUrl: null,
            maskedDiscordClosedPositionsWebhookUrl: null,
            maskedDiscordAutoRedeemWebhookUrl: null,
            maskedDiscordWebhookUrl: null,
        };

        for (const spec of SECRET_FIELD_SPECS) {
            const cipher = resolveOptionalString(doc[spec.dbKey]);
            if (!cipher) {
                hasMap[spec.publicHasKey] = false;
                continue;
            }
            hasMap[spec.publicHasKey] = true;
            if (!spec.publicMaskedKey) continue;

            if (!keyBytes) {
                maskedMap[spec.publicMaskedKey] = "****";
                continue;
            }
            try {
                const plain = decryptSecret(cipher, keyBytes);
                maskedMap[spec.publicMaskedKey] = maskSecretValue(plain) ?? "****";
            } catch {
                console.warn(
                    `[SystemConfigService] Secret illisible dans la vue publique pour le champ ${spec.dtoKey}.`
                );
                maskedMap[spec.publicMaskedKey] = "****";
            }
        }

        const funderAddress = resolveOptionalString(doc.polymarketFunderAddress);
        const sharedFields = extractSharedRuntimeFields(doc);
        const updatedAt = parseUpdatedAtMs(doc.updatedAt);

        return {
            ...hasMap,
            ...maskedMap,
            ...sharedFields,
            hasPolymarketFunderAddress: Boolean(funderAddress),
            maskedFunderAddress: funderAddress ? (maskSecretValue(funderAddress) ?? null) : null,
            polymarketRelayerApiKeyAddress:
                resolveOptionalString(doc.polymarketRelayerApiKeyAddress) ?? null,
            requireTwoFactorForAdmins: resolveBooleanField(
                doc.requireTwoFactorForAdmins,
                DEFAULT_SYSTEM_CONFIG_VALUES.requireTwoFactorForAdmins
            ),
            logRetentionDays: resolveIntField(
                doc.logRetentionDays,
                DEFAULT_SYSTEM_CONFIG_VALUES.logRetentionDays
            ),
            ...(updatedAt !== undefined ? { updatedAt } : {}),
            updatedBy: resolveOptionalString(doc.updatedBy) ?? null,
        };
    }
}
