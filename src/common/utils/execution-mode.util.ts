import type { EventsGateway } from "../../modules/gateway/events.gateway.ts";

/**
 * Détermine le mode d'exécution actif (`dryRun === true` pour simulation, `false` pour Live réel).
 * Priorise la configuration persistée en BDD (`configuredDryRun`), puis le runtime bot si absent, sinon `true` par défaut.
 */
export function resolveEffectiveDryRun(eventsGateway?: EventsGateway | null): boolean {
    const configuredDryRun =
        typeof eventsGateway?.getConfiguredDryRun === "function"
            ? eventsGateway.getConfiguredDryRun()
            : null;
    if (configuredDryRun !== null && configuredDryRun !== undefined) {
        return configuredDryRun;
    }
    const gatewayDryRun =
        typeof eventsGateway?.getBotDryRun === "function" ? eventsGateway.getBotDryRun() : null;
    if (gatewayDryRun !== null && gatewayDryRun !== undefined) {
        return gatewayDryRun;
    }
    return true;
}

/**
 * Construit un prédicat MongoDB isolant strictement les données Live (`isDryRun: false`)
 * des données de simulation (incluant d'anciens documents sans champ `isDryRun` en mode Dry-Run).
 */
export function buildDryRunFilter(isDryRun: boolean): Record<string, unknown> {
    return isDryRun ? { isDryRun: { $ne: false } } : { isDryRun: false };
}
