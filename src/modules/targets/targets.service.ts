import type {
    AddTargetInput,
    SizingMode,
    TargetTrader,
    UpdateTargetInput,
} from "@lotso-trading/shared";
import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import type { Model } from "mongoose";
import { findByIdOrThrow } from "../../common/utils/entity-lookup.util.ts";
import {
    buildDryRunFilter,
    resolveEffectiveDryRun,
} from "../../common/utils/execution-mode.util.ts";
import { CLOSED_LOSS_EXPR, CLOSED_WIN_EXPR } from "../../common/utils/position-stats.util.ts";
import { type PositionDocument, PositionModel } from "../../database/schemas/position.schema.ts";
import { type TargetDocument, TargetModel } from "../../database/schemas/target.schema.ts";
import { EventsGateway } from "../gateway/events.gateway.ts";

interface AggregatedTargetStats {
    realizedPnlUsdc: number;
    wonTrades: number;
    lostTrades: number;
    winRatePercent: number;
}

const NULLABLE_TARGET_FIELDS = [
    "proxyAddress",
    "maxUsdcPerTrade",
    "sizingModeOverride",
    "fixedAmountUsdc",
    "maxExposureUsdc",
    "minWhaleTradeUsdc",
    "copySellOrders",
    "minPrice",
    "maxPrice",
] as const;

@Injectable()
export class TargetsService {
    constructor(
        @InjectModel(TargetModel.name)
        private readonly targetModel: Model<TargetDocument>,
        @InjectModel(PositionModel.name)
        private readonly positionModel: Model<PositionDocument>,
        private readonly eventsGateway: EventsGateway
    ) {}

    private async getTargetsStatsAggregated(): Promise<Map<string, AggregatedTargetStats>> {
        const statsMap = new Map<string, AggregatedTargetStats>();
        try {
            const dryFilter = buildDryRunFilter(resolveEffectiveDryRun(this.eventsGateway));
            const results = await this.positionModel.aggregate([
                { $match: { status: "CLOSED", ...dryFilter } },
                {
                    $group: {
                        _id: { $toLower: "$targetAddress" },
                        realizedPnlUsdc: { $sum: "$realizedPnlUsdc" },
                        wonTrades: {
                            $sum: {
                                $cond: [CLOSED_WIN_EXPR, 1, 0],
                            },
                        },
                        lostTrades: {
                            $sum: {
                                $cond: [CLOSED_LOSS_EXPR, 1, 0],
                            },
                        },
                    },
                },
            ]);

            for (const row of results) {
                if (!row._id) continue;
                const won = Number(row.wonTrades || 0);
                const lost = Number(row.lostTrades || 0);
                const total = won + lost;
                statsMap.set(String(row._id), {
                    realizedPnlUsdc: Math.round(Number(row.realizedPnlUsdc || 0) * 100) / 100,
                    wonTrades: won,
                    lostTrades: lost,
                    winRatePercent: total > 0 ? Math.round((won / total) * 1000) / 10 : 0,
                });
            }
        } catch (err: unknown) {
            console.warn("[TargetsService] Erreur lors de l'agrégation des stats cibles:", err);
        }
        return statsMap;
    }

    async findAll(): Promise<TargetTrader[]> {
        const [docs, statsMap] = await Promise.all([
            this.targetModel.find().lean().exec(),
            this.getTargetsStatsAggregated(),
        ]);
        return docs.map((doc) =>
            this.mapToTrader(doc, statsMap.get(String(doc.address).toLowerCase()))
        );
    }

    async findById(id: string): Promise<TargetTrader> {
        const doc = await findByIdOrThrow(
            this.targetModel,
            id,
            `Baleine cible introuvable avec l'ID ${id}`
        );
        const statsMap = await this.getTargetsStatsAggregated();
        return this.mapToTrader(doc, statsMap.get(String(doc.address).toLowerCase()));
    }

    async findByAddress(address: string): Promise<TargetTrader | null> {
        const doc = await this.targetModel
            .findOne({ address: address.toLowerCase() })
            .lean()
            .exec();
        if (!doc) return null;
        const statsMap = await this.getTargetsStatsAggregated();
        return this.mapToTrader(doc, statsMap.get(String(doc.address).toLowerCase()));
    }

    async create(dto: AddTargetInput): Promise<TargetTrader> {
        const existing = await this.findByAddress(dto.address);
        if (existing) {
            throw new BadRequestException(`Une cible avec l'adresse ${dto.address} existe déjà`);
        }

        const created = new this.targetModel({
            address: dto.address.toLowerCase(),
            proxyAddress: dto.proxyAddress?.toLowerCase(),
            username: dto.username,
            alias: dto.alias,
            enabled: dto.enabled,
            maxUsdcPerTrade: dto.maxUsdcPerTrade,
            weightMultiplier: dto.weightMultiplier,
            sizingModeOverride: dto.sizingModeOverride,
            fixedAmountUsdc: dto.fixedAmountUsdc,
            maxExposureUsdc: dto.maxExposureUsdc,
            minWhaleTradeUsdc: dto.minWhaleTradeUsdc,
            copySellOrders: dto.copySellOrders,
            minPrice: dto.minPrice,
            maxPrice: dto.maxPrice,
            stats: {
                totalCopiedTrades: 0,
                totalCopiedVolumeUsdc: 0,
                realizedPnlUsdc: 0,
                winRatePercent: 0,
            },
        });

        const saved = await created.save();
        const result = this.mapToTrader(saved.toObject());
        this.eventsGateway.broadcast("target:created", result);
        return result;
    }

    async update(id: string, dto: UpdateTargetInput): Promise<TargetTrader> {
        const setFields: Record<string, unknown> = {
            ...(dto.alias !== undefined && { alias: dto.alias }),
            ...(dto.username !== undefined && { username: dto.username }),
            ...(dto.enabled !== undefined && { enabled: dto.enabled }),
            ...(dto.weightMultiplier !== undefined && {
                weightMultiplier: dto.weightMultiplier,
            }),
        };
        const unsetFields: Record<string, string> = {};

        for (const field of NULLABLE_TARGET_FIELDS) {
            const val = dto[field];
            if (val === null) {
                unsetFields[field] = "";
            } else if (val !== undefined) {
                setFields[field] =
                    field === "proxyAddress" && typeof val === "string" ? val.toLowerCase() : val;
            }
        }

        const updateOp: Record<string, unknown> = {};
        if (Object.keys(setFields).length > 0) {
            updateOp.$set = setFields;
        }
        if (Object.keys(unsetFields).length > 0) {
            updateOp.$unset = unsetFields;
        }

        const updated = await this.targetModel
            .findByIdAndUpdate(id, updateOp, { returnDocument: "after" })
            .lean()
            .exec();

        if (!updated) {
            throw new NotFoundException(`Baleine cible introuvable avec l'ID ${id}`);
        }

        const statsMap = await this.getTargetsStatsAggregated();
        const result = this.mapToTrader(
            updated,
            statsMap.get(String(updated.address).toLowerCase())
        );
        this.eventsGateway.broadcast("target:updated", result);
        return result;
    }

    async delete(id: string): Promise<boolean> {
        const result = await this.targetModel.findByIdAndDelete(id).exec();
        if (!result) {
            throw new NotFoundException(`Baleine cible introuvable avec l'ID ${id}`);
        }
        this.eventsGateway.broadcast("target:deleted", { id });
        return true;
    }

    private mapToTrader(rawDoc: unknown, aggregatedStats?: AggregatedTargetStats): TargetTrader {
        const doc = rawDoc as Record<string, unknown>;
        const baseStats = (doc.stats as TargetTrader["stats"]) || {
            totalCopiedTrades: 0,
            totalCopiedVolumeUsdc: 0,
            realizedPnlUsdc: 0,
            winRatePercent: 0,
        };

        const stats: TargetTrader["stats"] = {
            totalCopiedTrades: Number(baseStats.totalCopiedTrades || 0),
            totalCopiedVolumeUsdc: Number(baseStats.totalCopiedVolumeUsdc || 0),
            realizedPnlUsdc: aggregatedStats
                ? aggregatedStats.realizedPnlUsdc
                : Number(baseStats.realizedPnlUsdc || 0),
            winRatePercent: aggregatedStats
                ? aggregatedStats.winRatePercent
                : Number(baseStats.winRatePercent || 0),
            wonTrades: aggregatedStats?.wonTrades ?? Number(baseStats.wonTrades || 0),
            lostTrades: aggregatedStats?.lostTrades ?? Number(baseStats.lostTrades || 0),
        };

        const readOptionalNumber = (value: unknown): number | undefined =>
            value !== undefined && value !== null ? Number(value) : undefined;

        return {
            id: String(doc._id ?? doc.id),
            address: String(doc.address),
            proxyAddress: doc.proxyAddress ? String(doc.proxyAddress) : undefined,
            username: doc.username ? String(doc.username) : undefined,
            alias: String(doc.alias),
            enabled: Boolean(doc.enabled),
            maxUsdcPerTrade: readOptionalNumber(doc.maxUsdcPerTrade),
            weightMultiplier: Number(doc.weightMultiplier ?? 1.0),
            sizingModeOverride: doc.sizingModeOverride
                ? (String(doc.sizingModeOverride) as SizingMode)
                : undefined,
            fixedAmountUsdc: readOptionalNumber(doc.fixedAmountUsdc),
            maxExposureUsdc: readOptionalNumber(doc.maxExposureUsdc),
            minWhaleTradeUsdc: readOptionalNumber(doc.minWhaleTradeUsdc),
            copySellOrders:
                typeof doc.copySellOrders === "boolean" ? doc.copySellOrders : undefined,
            minPrice: readOptionalNumber(doc.minPrice),
            maxPrice: readOptionalNumber(doc.maxPrice),
            stats,
            createdAt: doc.createdAt instanceof Date ? doc.createdAt.getTime() : Date.now(),
            updatedAt: doc.updatedAt instanceof Date ? doc.updatedAt.getTime() : Date.now(),
        };
    }
}
