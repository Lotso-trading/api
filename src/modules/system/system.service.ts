import {
    formatBuildVersion,
    parseDenoJsonVersion,
    type ServiceVersions,
} from "@lotso-trading/shared";
import { Injectable } from "@nestjs/common";
import { EventsGateway } from "../gateway/events.gateway.ts";

function readVersionFromJson(fileUrl: URL, fallback: string): string {
    try {
        const raw = Deno.readTextFileSync(fileUrl);
        return parseDenoJsonVersion(raw, fallback);
    } catch {
        // Fallback silencieux si le fichier n'est pas accessible
    }
    return fallback;
}

@Injectable()
export class SystemService {
    private readonly apiVersion: string;
    private readonly sharedVersion: string;

    constructor(private readonly eventsGateway: EventsGateway) {
        const apiDenoJson = new URL("../../../deno.json", import.meta.url);
        const workspaceSharedDeno = new URL(
            "../../../../../packages/shared/deno.json",
            import.meta.url
        );

        const envApiVersion = Deno.env.get("API_VERSION")?.trim();
        this.apiVersion = envApiVersion
            ? formatBuildVersion(envApiVersion)
            : readVersionFromJson(apiDenoJson, "1.0.0");

        let installedSharedVersion = "";
        try {
            const resolvedShared = import.meta.resolve("@lotso-trading/shared");
            if (!resolvedShared.includes("/packages/shared/src/")) {
                const installedSharedPkg = new URL("../package.json", resolvedShared);
                installedSharedVersion = readVersionFromJson(installedSharedPkg, "");
            }
        } catch {
            // Fallback silencieux si la résolution échoue
        }

        const envSharedVersion = Deno.env.get("SHARED_VERSION")?.trim();
        this.sharedVersion = envSharedVersion
            ? formatBuildVersion(envSharedVersion)
            : installedSharedVersion || readVersionFromJson(workspaceSharedDeno, "1.0.0");

        this.eventsGateway.onBotPresenceChange(() => {
            this.broadcastVersions();
        });

        this.eventsGateway.onBotVersionChange(() => {
            this.broadcastVersions();
        });
    }

    getVersions(): ServiceVersions {
        return {
            api: this.apiVersion,
            bot: this.eventsGateway.getBotVersion(),
            shared: this.sharedVersion,
            botOnline: this.eventsGateway.isBotConnected(),
            updatedAt: Date.now(),
        };
    }

    broadcastVersions(): ServiceVersions {
        const versions = this.getVersions();
        this.eventsGateway.broadcast("system:versions", versions);
        return versions;
    }
}
