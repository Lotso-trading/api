import {
    buildClosedPositionEmbed,
    buildClosedPositionsSummaryEmbed,
    type ClosedPositionsSummary,
    type OpenPosition,
    type TargetNotificationConfig,
} from "@lotso-trading/shared";
import { Inject, Injectable, type OnModuleInit, Optional } from "@nestjs/common";
import { ModuleRef } from "@nestjs/core";
import { SYSTEM_CONFIG_SERVICE_TOKEN } from "../../common/tokens/service.tokens.ts";
import { sanitizeLogPayload } from "../../common/utils/log-sanitizer.util.ts";
import type { SystemConfigService } from "../system-config/system-config.service.ts";

export const DISCORD_NOTIFIER_WEBHOOK_OVERRIDE = "DISCORD_NOTIFIER_WEBHOOK_OVERRIDE";

@Injectable()
export class DiscordNotifierService implements OnModuleInit {
    private moduleRefResolved = false;
    private readonly notifiedPositions = new Map<string, number>();
    private readonly dedupTtlMs = 10 * 60 * 1000; // 10 minutes
    private readonly maxDedupEntries = 2000;

    constructor(
        @Optional()
        @Inject(DISCORD_NOTIFIER_WEBHOOK_OVERRIDE)
        private readonly webhookUrlOverride?: string,
        @Optional()
        @Inject(SYSTEM_CONFIG_SERVICE_TOKEN)
        private systemConfigService?: Pick<SystemConfigService, "getBotRuntimeConfig">,
        @Optional()
        @Inject(ModuleRef)
        private readonly moduleRef?: ModuleRef
    ) {}

    private resolveSystemConfigService(): void {
        if (this.moduleRefResolved || !this.moduleRef) return;
        this.moduleRefResolved = true;

        if (!this.systemConfigService) {
            try {
                this.systemConfigService = this.moduleRef.get<
                    Pick<SystemConfigService, "getBotRuntimeConfig">
                >(SYSTEM_CONFIG_SERVICE_TOKEN, { strict: false });
            } catch {
                // SystemConfigModule non monté dans ce contexte
            }
        }
    }

    onModuleInit(): void {
        this.resolveSystemConfigService();
    }

    private async resolveGlobalWebhookUrl(): Promise<string | undefined> {
        const override = this.webhookUrlOverride?.trim();
        if (override) {
            return override;
        }

        this.resolveSystemConfigService();
        if (
            !this.systemConfigService ||
            typeof this.systemConfigService.getBotRuntimeConfig !== "function"
        ) {
            return undefined;
        }

        try {
            const cfg = await this.systemConfigService.getBotRuntimeConfig();
            return (
                cfg.discordClosedPositionsWebhookUrl?.trim() ||
                cfg.discordSellWebhookUrl?.trim() ||
                cfg.discordWebhookUrl?.trim() ||
                undefined
            );
        } catch (err: unknown) {
            console.warn(
                "[DiscordNotifier] Lecture des webhooks depuis SystemConfigService échouée:",
                err instanceof Error ? err.message : String(err)
            );
            return undefined;
        }
    }

    private cleanExpiredDedupEntries(now: number): void {
        for (const [key, timestamp] of this.notifiedPositions.entries()) {
            if (now - timestamp > this.dedupTtlMs) {
                this.notifiedPositions.delete(key);
            }
        }
    }

    private async postWebhook(webhookUrl: string, payload: unknown): Promise<void> {
        try {
            const res = await fetch(webhookUrl, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(payload),
                signal: AbortSignal.timeout(8000),
            });

            if (!res.ok) {
                console.warn(`[DiscordNotifier] Erreur réponse webhook: HTTP ${res.status}`);
            }
        } catch (err: unknown) {
            const rawMessage = err instanceof Error ? err.message : String(err);
            const safeMessage = String(sanitizeLogPayload(rawMessage) ?? "Erreur réseau");
            console.warn("[DiscordNotifier] Échec d'envoi du webhook Discord:", safeMessage);
        }
    }

    async sendClosedPositionAlert(
        position: OpenPosition,
        targetAlias?: string,
        targetNotifications?: Partial<TargetNotificationConfig>
    ): Promise<void> {
        if (
            targetNotifications?.discordEnabled === false ||
            targetNotifications?.notifyOnClose === false
        ) {
            return;
        }

        const customWebhook = targetNotifications?.discordWebhookUrl?.trim() || undefined;
        const webhookUrl = customWebhook ?? (await this.resolveGlobalWebhookUrl());
        if (!webhookUrl) return;

        const dedupKey = position.id || position.conditionId;
        const now = Date.now();
        this.cleanExpiredDedupEntries(now);

        if (dedupKey && this.notifiedPositions.has(dedupKey)) {
            console.log(
                `[DiscordNotifier] Alerte clôture ignorée (doublon dédupliqué): ${dedupKey}`
            );
            return;
        }

        if (dedupKey) {
            if (this.notifiedPositions.size >= this.maxDedupEntries) {
                const oldestKey = this.notifiedPositions.keys().next().value;
                if (oldestKey !== undefined) {
                    this.notifiedPositions.delete(oldestKey);
                }
            }
            this.notifiedPositions.set(dedupKey, now);
        }

        const payload = buildClosedPositionEmbed(position, targetAlias);
        await this.postWebhook(webhookUrl, payload);
    }

    async sendSummaryAlert(summary: ClosedPositionsSummary): Promise<void> {
        const webhookUrl = await this.resolveGlobalWebhookUrl();
        if (!webhookUrl) return;

        const payload = buildClosedPositionsSummaryEmbed(summary);
        await this.postWebhook(webhookUrl, payload);
    }
}
