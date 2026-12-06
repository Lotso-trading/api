import type { EventsGateway } from "../../modules/gateway/events.gateway.ts";

/**
 * Détermine le mode d'exécution actif (`dryRun === true` pour simulation, `false` pour Live réel).
 * Utilise le runtime déclaré par le bot via EventsGateway en priorité, puis l'env serveur `DRY_RUN`.
 */
export function resolveEffectiveDryRun(eventsGateway?: EventsGateway | null): boolean {
    const gatewayDryRun =
        typeof eventsGateway?.getBotDryRun === "function" ? eventsGateway.getBotDryRun() : null;
    if (gatewayDryRun !== null) return gatewayDryRun;
    return Deno.env.get("DRY_RUN") !== "false";
}

/**
 * Construit un prédicat MongoDB isolant strictement les données Live (`isDryRun: false`)
 * des données de simulation (incluant d'anciens documents sans champ `isDryRun` en mode Dry-Run).
 */
export function buildDryRunFilter(isDryRun: boolean): Record<string, unknown> {
    return isDryRun ? { isDryRun: { $ne: false } } : { isDryRun: false };
}
