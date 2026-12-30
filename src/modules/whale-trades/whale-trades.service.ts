import type {
    BatchWhaleTradeResolutionsInput,
    UnresolvedWhaleTradeMarket,
    WhaleTradeRecord,
} from "@lotso-trading/shared";
import { Injectable, Optional } from "@nestjs/common";
import { InjectModel } from "@nestjs/mongoose";
import type { Model } from "mongoose";
import { PolymarketMetadataService } from "../../common/services/polymarket-metadata.service.ts";
import {
    buildDryRunFilter,
    resolveEffectiveDryRun,
} from "../../common/utils/execution-mode.util.ts";
import {
    type BatchWhaleSnapshotsInput,
    buildOfficialWhalePnlResponse,
    type OfficialWhalePnlQuery,
    type OfficialWhalePnlResponse,
    type RawWhaleSnapshotDoc,
    type WhaleSnapshotTargetRef,
} from "../../common/utils/whale-snapshots.util.ts";
import { type TargetDocument, TargetModel } from "../../database/schemas/target.schema.ts";
import {
    type WhaleSnapshotDocument,
    WhaleSnapshotModel,
} from "../../database/schemas/whale-snapshot.schema.ts";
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

interface AggregatedUnresolvedMarketRow {
    conditionId?: unknown;
    assetAddress?: unknown;
    outcomeLabel?: unknown;
    marketSlug?: unknown;
    endDate?: unknown;
    minDetectedAt?: unknown;
}

function resolveMarketPriorityTimestamp(endDate: unknown, minDetectedAt: unknown): number {
    if (typeof endDate === "string" && endDate.trim().length > 0) {
        const parsed = Date.parse(endDate);
        if (Number.isFinite(parsed)) {
            return parsed;
        }
    }
    const detected = Number(minDetectedAt);
    return Number.isFinite(detected) && detected > 0 ? detected : Number.MAX_SAFE_INTEGER;
}

@Injectable()
export class WhaleTradesService {
    private readonly lastCheckedMarketAt = new Map<string, number>();
    private readonly checkedMarketTtlMs = 60 * 60 * 1000;

    constructor(
        @InjectModel(WhaleTradeModel.name)
        private readonly whaleTradeModel: Model<WhaleTradeDocument>,
        private readonly eventsGateway: EventsGateway,
        @Optional()
        private readonly metadataService?: PolymarketMetadataService,
        @Optional()
        @InjectModel(WhaleSnapshotModel.name)
        private readonly whaleSnapshotModel?: Model<WhaleSnapshotDocument>,
        @Optional()
        @InjectModel(TargetModel.name)
        private readonly targetModel?: Model<TargetDocument>
    ) {}

    private pruneCheckedMarkets(now: number): void {
        if (this.lastCheckedMarketAt.size <= 5000) return;
        for (const [key, checkedAt] of this.lastCheckedMarketAt.entries()) {
            if (now - checkedAt > this.checkedMarketTtlMs) {
                this.lastCheckedMarketAt.delete(key);
            }
        }
    }

    async recordWhaleTrade(dto: WhaleTradeRecord): Promise<WhaleTradeRecord> {
        const normalizedTarget = dto.targetAddress.toLowerCase();
        const normalizedAsset = dto.assetAddress?.toLowerCase();
        const existing = await this.whaleTradeModel
            .findOne({
                $or: [
                    { detectedTradeId: dto.detectedTradeId },
                    ...(dto.transactionHash
                        ? [
                              {
                                  transactionHash: dto.transactionHash,
                                  targetAddress: normalizedTarget,
                                  ...(normalizedAsset ? { assetAddress: normalizedAsset } : {}),
                                  side: dto.side,
                                  price: dto.price,
                                  sizeShares: dto.sizeShares,
                              },
                          ]
                        : []),
                ],
            })
            .lean()
            .exec();

        if (existing) {
            return this.mapToWhaleTradeRecord(existing);
        }

        const dtoOpts = dto as WhaleTradeRecord & {
            groupItemTitle?: string;
            eventTitle?: string;
            outcomeOptions?: string[];
        };
        let resolvedGroupItemTitle = dtoOpts.groupItemTitle;
        let resolvedEventTitle = dtoOpts.eventTitle;
        let resolvedOutcomeOptions = dtoOpts.outcomeOptions;
        let resolvedEventSlug = dto.eventSlug;
        let resolvedMarketQuestion = dto.marketQuestion;
        let resolvedOutcomeLabel = dto.outcomeLabel;
        let resolvedEndDate = dto.endDate;

        if (
            this.metadataService &&
            dto.conditionId &&
            dto.conditionId !== "0x" &&
            (!resolvedGroupItemTitle || !resolvedEventTitle || !resolvedOutcomeLabel)
        ) {
            const meta = await this.metadataService.resolveMarketMetadata(
                dto.conditionId,
                dto.marketSlug,
                dto.assetAddress
            );
            resolvedGroupItemTitle = resolvedGroupItemTitle || meta.groupItemTitle;
            resolvedEventTitle = resolvedEventTitle || meta.eventTitle;
            resolvedOutcomeOptions = resolvedOutcomeOptions || meta.outcomeOptions;
            resolvedEventSlug = resolvedEventSlug || meta.eventSlug;
            resolvedMarketQuestion = resolvedMarketQuestion || meta.marketQuestion;
            resolvedOutcomeLabel = meta.outcomeLabel || resolvedOutcomeLabel;
            resolvedEndDate = resolvedEndDate || meta.endDate;
        }

        const created = new this.whaleTradeModel({
            ...dto,
            eventSlug: resolvedEventSlug,
            marketQuestion: resolvedMarketQuestion,
            outcomeLabel: resolvedOutcomeLabel,
            endDate: resolvedEndDate,
            ...(resolvedGroupItemTitle ? { groupItemTitle: resolvedGroupItemTitle } : {}),
            ...(resolvedEventTitle ? { eventTitle: resolvedEventTitle } : {}),
            ...(resolvedOutcomeOptions?.length ? { outcomeOptions: resolvedOutcomeOptions } : {}),
            targetAddress: dto.targetAddress.toLowerCase(),
            assetAddress: dto.assetAddress?.toLowerCase(),
        });
        const saved = await created.save();
        const result = this.mapToWhaleTradeRecord(saved.toObject());
        this.eventsGateway.broadcast("whale-trade:created", result);
        return result;
    }

    async findUnresolvedMarkets(limit = 30): Promise<UnresolvedWhaleTradeMarket[]> {
        const dryFilter = buildDryRunFilter(resolveEffectiveDryRun(this.eventsGateway));
        const now = Date.now();
        this.pruneCheckedMarkets(now);

        const modelWithAggregate = this.whaleTradeModel as unknown as {
            aggregate?: (pipeline: Record<string, unknown>[]) => {
                exec?: () => Promise<AggregatedUnresolvedMarketRow[]>;
            } & PromiseLike<AggregatedUnresolvedMarketRow[]>;
        };

        if (typeof modelWithAggregate.aggregate === "function") {
            const aggQuery = modelWithAggregate.aggregate([
                { $match: { resolutionStatus: "OPEN", ...dryFilter } },
                {
                    $group: {
                        _id: {
                            conditionId: { $toLower: "$conditionId" },
                            outcomeLabel: { $toLower: { $ifNull: ["$outcomeLabel", ""] } },
                        },
                        conditionId: { $first: "$conditionId" },
                        assetAddress: { $first: "$assetAddress" },
                        outcomeLabel: { $first: "$outcomeLabel" },
                        marketSlug: { $first: "$marketSlug" },
                        endDate: { $first: "$endDate" },
                        minDetectedAt: { $min: "$detectedAt" },
                    },
                },
            ]);
            const rows =
                typeof aggQuery.exec === "function" ? await aggQuery.exec() : await aggQuery;

            const deduped = new Map<
                string,
                { market: UnresolvedWhaleTradeMarket; lastChecked: number; priorityTs: number }
            >();

            for (const row of rows) {
                const conditionId = String(row.conditionId || "");
                if (!isTrackableConditionId(conditionId)) continue;

                const outcomeLabel = row.outcomeLabel ? String(row.outcomeLabel) : undefined;
                const dedupeKey = `${conditionId.toLowerCase()}:${(outcomeLabel ?? "").trim().toLowerCase()}`;
                if (deduped.has(dedupeKey)) continue;

                deduped.set(dedupeKey, {
                    market: {
                        conditionId,
                        assetAddress: row.assetAddress ? String(row.assetAddress) : undefined,
                        outcomeLabel,
                        marketSlug: row.marketSlug ? String(row.marketSlug) : undefined,
                    },
                    lastChecked: this.lastCheckedMarketAt.get(dedupeKey) ?? 0,
                    priorityTs: resolveMarketPriorityTimestamp(row.endDate, row.minDetectedAt),
                });
            }

            const sorted = Array.from(deduped.entries()).sort((a, b) => {
                if (a[1].lastChecked !== b[1].lastChecked) {
                    return a[1].lastChecked - b[1].lastChecked;
                }
                return a[1].priorityTs - b[1].priorityTs;
            });

            const selected = sorted.slice(0, limit);
            for (const [dedupeKey] of selected) {
                this.lastCheckedMarketAt.set(dedupeKey, now);
            }
            return selected.map(([, entry]) => entry.market);
        }

        const docs = await this.whaleTradeModel
            .find({ resolutionStatus: "OPEN", ...dryFilter })
            .sort({ detectedAt: 1 })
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

        const closedConditionIds = Array.from(
            new Set(
                input.items
                    .filter((item) =>
                        Boolean(item.conditionId && item.isClosed && item.resolutionType)
                    )
                    .map((item) => item.conditionId)
            )
        );

        const openDocsByCondition = new Map<
            string,
            Array<{
                _id?: unknown;
                conditionId?: unknown;
                outcomeLabel?: string;
                endDate?: string;
            }>
        >();

        if (closedConditionIds.length > 0) {
            const allOpenDocs = await this.whaleTradeModel
                .find({
                    conditionId: { $in: closedConditionIds },
                    resolutionStatus: "OPEN",
                })
                .lean()
                .exec();

            for (const doc of allOpenDocs) {
                const cid = String(doc.conditionId || "");
                const existing = openDocsByCondition.get(cid);
                if (existing) {
                    existing.push(doc);
                } else {
                    openDocsByCondition.set(cid, [doc]);
                }
            }
        }

        const updateOneOps: Array<{
            filter: Record<string, unknown>;
            update: { $set: Record<string, unknown> };
        }> = [];
        const updateManyOps: Array<{
            filter: Record<string, unknown>;
            update: { $set: Record<string, unknown> };
        }> = [];

        for (const item of input.items) {
            if (!item.conditionId) continue;

            if (item.isClosed && item.resolutionType) {
                const openDocs = openDocsByCondition.get(item.conditionId) ?? [];

                for (const doc of openDocs) {
                    const resolvedAt = item.resolvedAt ?? Date.now();
                    if (item.resolutionType === "CANCELLED") {
                        const docOutcome = doc.outcomeLabel?.trim().toLowerCase();
                        const itemOutcome = item.outcomeLabel?.trim().toLowerCase();
                        if (itemOutcome && docOutcome && docOutcome !== itemOutcome) {
                            continue;
                        }
                        const cancelPayout = item.payoutPricePerShare ?? 0.5;
                        updateOneOps.push({
                            filter: { _id: doc._id, resolutionStatus: "OPEN" },
                            update: {
                                $set: {
                                    resolutionStatus: "RESOLVED_CANCELLED",
                                    payoutPricePerShare: cancelPayout,
                                    currentMarketPrice: cancelPayout,
                                    ...(item.endDate && !doc.endDate
                                        ? { endDate: item.endDate }
                                        : {}),
                                    resolvedAt,
                                },
                            },
                        });
                    } else if (item.winningOutcome) {
                        const docOutcome = (doc.outcomeLabel || "Yes").trim().toLowerCase();
                        const winningNorm = item.winningOutcome.trim().toLowerCase();
                        const isWin = docOutcome === winningNorm;
                        const payout = isWin ? 1.0 : 0.0;
                        updateOneOps.push({
                            filter: { _id: doc._id, resolutionStatus: "OPEN" },
                            update: {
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
                            },
                        });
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

                updateManyOps.push({
                    filter,
                    update: {
                        $set: {
                            currentMarketPrice: item.currentMarketPrice,
                        },
                    },
                });
            }
        }

        if (
            (updateOneOps.length > 0 || updateManyOps.length > 0) &&
            typeof (this.whaleTradeModel as unknown as { bulkWrite?: unknown }).bulkWrite ===
                "function"
        ) {
            const bulkRes = await this.whaleTradeModel.bulkWrite([
                ...updateOneOps.map((op) => ({ updateOne: op })),
                ...updateManyOps.map((op) => ({ updateMany: op })),
            ]);
            updatedCount += bulkRes.modifiedCount ?? 0;
        } else {
            for (const op of updateOneOps) {
                const res = await this.whaleTradeModel.updateOne(op.filter, op.update);
                updatedCount += res.modifiedCount ?? 0;
            }
            for (const op of updateManyOps) {
                const res = await this.whaleTradeModel.updateMany(op.filter, op.update);
                updatedCount += res.modifiedCount ?? 0;
            }
        }

        if (updatedCount > 0) {
            this.eventsGateway.broadcast("metrics:updated", { updatedAt: Date.now() });
        }

        return { updatedCount };
    }

    async recordSnapshots(
        input: BatchWhaleSnapshotsInput
    ): Promise<{ upsertedCount: number; modifiedCount: number }> {
        if (!this.whaleSnapshotModel) {
            return { upsertedCount: 0, modifiedCount: 0 };
        }

        const ops = input.items.map((item) => {
            const targetAddress = item.targetAddress.toLowerCase();
            const walletAddress = item.walletAddress.toLowerCase();
            const timestamp =
                item.timestamp < 100_000_000_000 ? item.timestamp * 1000 : item.timestamp;
            const setFields: Record<string, unknown> = {
                walletAddress,
                realizedPnlUsdc: item.realizedPnlUsdc,
                totalPnlUsdc: item.totalPnlUsdc,
                volumeUsdc: item.volumeUsdc,
                tradeCount: item.tradeCount,
                source: item.source,
            };
            if (item.unrealizedPnlUsdc !== undefined) {
                setFields.unrealizedPnlUsdc = item.unrealizedPnlUsdc;
            }
            if (item.positionsValueUsdc !== undefined) {
                setFields.positionsValueUsdc = item.positionsValueUsdc;
            }
            if (item.biggestWinUsdc !== undefined) {
                setFields.biggestWinUsdc = item.biggestWinUsdc;
            }
            return {
                updateOne: {
                    filter: { targetAddress, timestamp },
                    update: {
                        $set: setFields,
                        $setOnInsert: { targetAddress, timestamp },
                    },
                    upsert: true,
                },
            };
        });

        const res = await this.whaleSnapshotModel.bulkWrite(ops);
        const upsertedCount = res.upsertedCount ?? 0;
        const modifiedCount = res.modifiedCount ?? 0;

        if (upsertedCount > 0 || modifiedCount > 0) {
            this.eventsGateway.broadcast("whale-snapshots:updated", {
                updatedAt: Date.now(),
                count: upsertedCount + modifiedCount,
            });
        }

        return { upsertedCount, modifiedCount };
    }

    async getOfficialWhalePnl(query: OfficialWhalePnlQuery): Promise<OfficialWhalePnlResponse> {
        if (!this.whaleSnapshotModel) {
            return buildOfficialWhalePnlResponse({ snapshots: [], targets: [], query });
        }

        const [snapshotDocs, targetDocs] = await Promise.all([
            this.whaleSnapshotModel
                .find({})
                .select({
                    _id: 0,
                    targetAddress: 1,
                    walletAddress: 1,
                    timestamp: 1,
                    realizedPnlUsdc: 1,
                    unrealizedPnlUsdc: 1,
                    totalPnlUsdc: 1,
                    volumeUsdc: 1,
                    tradeCount: 1,
                    positionsValueUsdc: 1,
                    biggestWinUsdc: 1,
                    source: 1,
                })
                .sort({ timestamp: 1 })
                .lean()
                .exec(),
            this.targetModel
                ? this.targetModel.find({}).select({ _id: 0, address: 1, alias: 1 }).lean().exec()
                : Promise.resolve([]),
        ]);

        return buildOfficialWhalePnlResponse({
            snapshots: snapshotDocs as unknown as RawWhaleSnapshotDoc[],
            targets: targetDocs as unknown as WhaleSnapshotTargetRef[],
            query,
        });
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
            ...(doc.groupItemTitle ? { groupItemTitle: String(doc.groupItemTitle) } : {}),
            ...(doc.eventTitle ? { eventTitle: String(doc.eventTitle) } : {}),
            ...(Array.isArray(doc.outcomeOptions) && doc.outcomeOptions.length > 0
                ? { outcomeOptions: doc.outcomeOptions.map(String) }
                : {}),
            endDate: doc.endDate ? String(doc.endDate) : undefined,
            side: doc.side as WhaleTradeRecord["side"],
            price: Number(doc.price),
            sizeShares: Number(doc.sizeShares),
            sizeUsdc: Number(doc.sizeUsdc),
            transactionHash: doc.transactionHash ? String(doc.transactionHash) : undefined,
            detectedAt: Number(doc.detectedAt),
            source: (doc.source as WhaleTradeRecord["source"]) || "POLYMARKET_API",
            isDryRun: doc.isDryRun !== false,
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
