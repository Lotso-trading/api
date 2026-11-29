import type {
    BatchWhaleTradeResolutionsInput,
    UnresolvedWhaleTradeMarket,
    WhaleTradeRecord,
} from "@lotso-trading/shared";
import { Injectable } from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import type { Model } from "mongoose";
import {
    type WhaleTradeDocument,
    WhaleTradeModel,
} from "../../database/schemas/whale-trade.schema.ts";
import { EventsGateway } from "../gateway/events.gateway.ts";

function isTrackableConditionId(conditionId: string): boolean {
    if (!conditionId || conditionId === "0x") return false;
    if (/^0x[a-fA-F0-9]{40}$/i.test(conditionId)) return false;
    if (/^0x03[a-fA-F0-9]{30,36}0{24,}$/i.test(conditionId)) return false;
    return true;
}

@Injectable()
export class WhaleTradesService {
    constructor(
        @InjectModel(WhaleTradeModel.name)
        private readonly whaleTradeModel: Model<WhaleTradeDocument>,
        private readonly eventsGateway: EventsGateway
    ) {}

    async recordWhaleTrade(dto: WhaleTradeRecord): Promise<WhaleTradeRecord> {
        const existing = await this.whaleTradeModel
            .findOne({
                $or: [
                    { detectedTradeId: dto.detectedTradeId },
                    ...(dto.transactionHash ? [{ transactionHash: dto.transactionHash }] : []),
                ],
            })
            .lean()
            .exec();

        if (existing) {
            return this.mapToWhaleTradeRecord(existing);
        }

        const created = new this.whaleTradeModel({
            ...dto,
            targetAddress: dto.targetAddress.toLowerCase(),
            assetAddress: dto.assetAddress?.toLowerCase(),
        });
        const saved = await created.save();
        const result = this.mapToWhaleTradeRecord(saved.toObject());
        this.eventsGateway.broadcast("whale-trade:created", result);
        return result;
    }

    async findUnresolvedMarkets(limit = 30): Promise<UnresolvedWhaleTradeMarket[]> {
        const docs = await this.whaleTradeModel
            .find({ resolutionStatus: "OPEN" })
            .sort({ detectedAt: -1 })
            .limit(Math.max(limit * 4, 100))
            .lean()
            .exec();

        const seen = new Set<string>();
        const markets: UnresolvedWhaleTradeMarket[] = [];

        for (const doc of docs) {
            const conditionId = String(doc.conditionId || "");
            if (!isTrackableConditionId(conditionId)) continue;

            const outcomeLabel = doc.outcomeLabel ? String(doc.outcomeLabel) : undefined;
            const dedupeKey = `${conditionId.toLowerCase()}:${(outcomeLabel ?? "").trim().toLowerCase()}`;
            if (seen.has(dedupeKey)) continue;
            seen.add(dedupeKey);

            markets.push({
                conditionId,
                assetAddress: doc.assetAddress ? String(doc.assetAddress) : undefined,
                outcomeLabel,
                marketSlug: doc.marketSlug ? String(doc.marketSlug) : undefined,
            });

            if (markets.length >= limit) break;
        }

        return markets;
    }

    async syncResolutions(
        input: BatchWhaleTradeResolutionsInput
    ): Promise<{ updatedCount: number }> {
        let updatedCount = 0;

        for (const item of input.items) {
            if (!item.conditionId) continue;

            if (item.isClosed && item.resolutionType) {
                const openDocs = await this.whaleTradeModel
                    .find({
                        conditionId: item.conditionId,
                        resolutionStatus: "OPEN",
                    })
                    .lean()
                    .exec();

                for (const doc of openDocs) {
                    const resolvedAt = item.resolvedAt ?? Date.now();
                    if (item.resolutionType === "CANCELLED") {
                        const docOutcome = doc.outcomeLabel?.trim().toLowerCase();
                        const itemOutcome = item.outcomeLabel?.trim().toLowerCase();
                        if (itemOutcome && docOutcome && docOutcome !== itemOutcome) {
                            continue;
                        }
                        const cancelPayout = item.payoutPricePerShare ?? 0.5;
                        const res = await this.whaleTradeModel.updateOne(
                            { _id: doc._id, resolutionStatus: "OPEN" },
                            {
                                $set: {
                                    resolutionStatus: "RESOLVED_CANCELLED",
                                    payoutPricePerShare: cancelPayout,
                                    currentMarketPrice: cancelPayout,
                                    ...(item.endDate && !doc.endDate
                                        ? { endDate: item.endDate }
                                        : {}),
                                    resolvedAt,
                                },
                            }
                        );
                        updatedCount += res.modifiedCount ?? 0;
                    } else if (item.winningOutcome) {
                        const docOutcome = (doc.outcomeLabel || "Yes").trim().toLowerCase();
                        const winningNorm = item.winningOutcome.trim().toLowerCase();
                        const isWin = docOutcome === winningNorm;
                        const payout = isWin ? 1.0 : 0.0;
                        const res = await this.whaleTradeModel.updateOne(
                            { _id: doc._id, resolutionStatus: "OPEN" },
                            {
                                $set: {
                                    resolutionStatus: isWin ? "RESOLVED_WIN" : "RESOLVED_LOSS",
                                    resolvedOutcome: item.winningOutcome,
                                    payoutPricePerShare: payout,
                                    currentMarketPrice: payout,
                                    ...(item.endDate && !doc.endDate
                                        ? { endDate: item.endDate }
                                        : {}),
                                    resolvedAt,
                                },
                            }
                        );
                        updatedCount += res.modifiedCount ?? 0;
                    }
                }
                continue;
            }

            if (
                !item.isClosed &&
                typeof item.currentMarketPrice === "number" &&
                Number.isFinite(item.currentMarketPrice) &&
                item.currentMarketPrice > 0 &&
                item.currentMarketPrice < 1
            ) {
                const filter: Record<string, unknown> = {
                    conditionId: item.conditionId,
                    resolutionStatus: "OPEN",
                };
                if (item.assetAddress) {
                    filter.assetAddress = item.assetAddress.toLowerCase();
                } else if (item.outcomeLabel) {
                    filter.outcomeLabel = item.outcomeLabel;
                }

                const res = await this.whaleTradeModel.updateMany(filter, {
                    $set: {
                        currentMarketPrice: item.currentMarketPrice,
                    },
                });
                updatedCount += res.modifiedCount ?? 0;
            }
        }

        if (updatedCount > 0) {
            this.eventsGateway.broadcast("metrics:updated", { updatedAt: Date.now() });
        }

        return { updatedCount };
    }

    private mapToWhaleTradeRecord(rawDoc: unknown): WhaleTradeRecord {
        const doc = rawDoc as Record<string, unknown>;
        return {
            detectedTradeId: String(doc.detectedTradeId),
            targetAddress: String(doc.targetAddress),
            conditionId: String(doc.conditionId),
            assetAddress: doc.assetAddress ? String(doc.assetAddress) : undefined,
            marketSlug: doc.marketSlug ? String(doc.marketSlug) : undefined,
            eventSlug: doc.eventSlug ? String(doc.eventSlug) : undefined,
            marketQuestion: doc.marketQuestion ? String(doc.marketQuestion) : undefined,
            outcomeLabel: doc.outcomeLabel ? String(doc.outcomeLabel) : undefined,
            endDate: doc.endDate ? String(doc.endDate) : undefined,
            side: doc.side as WhaleTradeRecord["side"],
            price: Number(doc.price),
            sizeShares: Number(doc.sizeShares),
            sizeUsdc: Number(doc.sizeUsdc),
            transactionHash: doc.transactionHash ? String(doc.transactionHash) : undefined,
            detectedAt: Number(doc.detectedAt),
            source: (doc.source as WhaleTradeRecord["source"]) || "POLYMARKET_API",
            isDryRun: doc.isDryRun === undefined ? true : Boolean(doc.isDryRun),
            botAction: doc.botAction as WhaleTradeRecord["botAction"],
            botTradeId: doc.botTradeId ? String(doc.botTradeId) : undefined,
            botCostUsdc: Number(doc.botCostUsdc ?? 0),
            botShares: Number(doc.botShares ?? 0),
            botExecutedPrice:
                doc.botExecutedPrice !== undefined ? Number(doc.botExecutedPrice) : undefined,
            rejectionReason: doc.rejectionReason ? String(doc.rejectionReason) : undefined,
            rejectionCategory: doc.rejectionCategory
                ? (doc.rejectionCategory as WhaleTradeRecord["rejectionCategory"])
                : undefined,
            intendedOrderUsdc: Number(doc.intendedOrderUsdc ?? 0),
            intendedShares: Number(doc.intendedShares ?? 0),
            intendedPrice: doc.intendedPrice !== undefined ? Number(doc.intendedPrice) : undefined,
            resolutionStatus:
                (doc.resolutionStatus as WhaleTradeRecord["resolutionStatus"]) || "OPEN",
            resolvedOutcome: doc.resolvedOutcome ? String(doc.resolvedOutcome) : undefined,
            payoutPricePerShare:
                doc.payoutPricePerShare !== undefined ? Number(doc.payoutPricePerShare) : undefined,
            currentMarketPrice:
                doc.currentMarketPrice !== undefined ? Number(doc.currentMarketPrice) : undefined,
            resolvedAt: doc.resolvedAt !== undefined ? Number(doc.resolvedAt) : undefined,
        };
    }
}
