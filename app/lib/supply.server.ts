import {
	and,
	desc,
	eq,
	gt,
	gte,
	inArray,
	isNull,
	lte,
	or,
	sql,
} from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import {
	activeMealSelection,
	cargo,
	ledger,
	manifestCargoLine,
	meal,
	mealIngredient,
	mealPlan,
	supplyItem,
	supplyList,
	supplyOperation,
	supplySnooze,
} from "../db/schema";
import { computeBaseFields, effectiveBaseFields } from "./base-quantity";
import { assertCargoIngestCapacity, checkCapacity } from "./capacity.server";
import {
	type DockSummary,
	dockSupplyItems,
	ingestCargoItems,
	resolveCargoNutritionFlagContext,
	summarizeDockedItems,
} from "./cargo.server";
import { type CargoIndexRow, fetchOrgCargoIndex } from "./cargo-index.server";
import {
	fulfillCargoSelectionsFromDockedSupplyItems,
	getActiveCargoSelections,
} from "./cargo-selection.server";
import { preferExactCountBase } from "./count-unit-bridge";
import { parseDockExpiresAt } from "./date-utils";
import type { ITEM_DOMAINS } from "./domain";
import { retryOnD1Contention } from "./error-handler";
import type { FlagshipEvaluationContext } from "./feature-flags/context.server";
import {
	buildKitchenEventInserts,
	buildSupplyDockedEvent,
} from "./kitchen-events.server";
import { log } from "./logging.server";
import { getManifestWeekMealsForSupply } from "./manifest.server";
import { resolveSupplyManifestWindow } from "./manifest-dates";
import { cargoMatchKey } from "./matching";
import type { CargoTokenIndexes } from "./matching.server";
import {
	buildCargoIndex,
	buildCargoTokenIndexes,
	ingredientNeedsVectorFallback,
	normalizeForCargoDedup,
	resolveCargoBucketsForIngredient,
	sumConvertedToTarget,
} from "./matching.server";
import { projectNutritionSnapshotToLegacy } from "./nutrition/adapters";
import { resolveDockedCargoNutrition } from "./nutrition/docked-cargo-nutrition.server";
import { isPlanFuelActionsEnabled } from "./nutrition/fast-log-flag.server";
import type { AnyNutritionSnapshot } from "./nutrition/types";
import { getOrganizationMetadata } from "./org-supply-settings.server";
import {
	chunkArray,
	chunkedQuery,
	D1_MAX_BOUND_PARAMS,
	D1_MAX_SUPPLY_ROWS_PER_STATEMENT,
	D1_SAFE_BOUND_PARAMS,
	packByBindBudget,
} from "./query-utils.server";
import {
	getScaleFactor,
	isCountUnit,
	roundShoppingCountQuantity,
	scaleQuantity,
	scaleQuantityExact,
} from "./scale.server";
import {
	DOCK_ITEM_CLAIM_TYPE,
	DOCK_OPERATION_TYPE,
	dockItemClaimId,
	dockOperationId,
	readDockReplay,
} from "./supply-dock-operation.server";
import type { DockedSupplyItemForReconcile } from "./supply-dock-reconcile";
import {
	isManualOnlySupplyItem,
	mergeSupplyOrigins,
	normalizeSupplyOrigins,
	type SupplyItemOrigin,
	shouldClearUnpurchasedSupplyItemOnSync,
} from "./supply-item-origins";
import { assignMissingQuotaSlots } from "./supply-list-capacity.server";
import {
	InvalidListStateError,
	SupplyDockConflictError,
	SupplyItemLimitError,
	SupplyListNotFoundError,
} from "./supply-list-errors";
import {
	canAddFromMealSupplyList,
	canDockSupplyList,
	canIssueSupplyShareToken,
	canMutateSharedSupplyList,
	canMutateSupplyItems,
	canShopSupplyList,
	isUniqueConstraintError,
	LIVE_ONLY_CHECK_MESSAGE,
	LIVE_ONLY_DOCK_MESSAGE,
	pickLegacyLiveCandidate,
	resolveSupplyListState,
	SUPPLY_LIST_NAME,
	SUPPLY_SAVED_ITEM_LIMIT,
} from "./supply-list-kinds";
import { loadSupplyListRow } from "./supply-list-target.server";
import {
	diffSupplyRows,
	type SupplySyncLineCounts,
	supplyItemToDiffLine,
} from "./supply-sync-diff";
import { withSupplySyncLock } from "./supply-sync-lock.server";
import { type TagRecord, tagsToSlugs } from "./tags.server";
import {
	emitSupplySyncError,
	emitSupplySyncInfo,
	type SupplySyncTelemetryContext,
	trackD1BatchSize,
} from "./telemetry.server";
import type { UnitDisplayMode } from "./unit-display-mode";
import {
	type BaseUnit,
	chooseReadableUnitForMode,
	convertFromBaseUnit,
	convertIngredientAmount,
	convertQuantity,
	getUnitMultiplier,
	isCulinaryCountAlias,
	normalizeToBaseUnit,
	type SupportedUnit,
	toCookingUnit,
	toShoppingUnit,
	toSupportedUnit,
} from "./units";
import {
	findSimilarCargoBatch,
	SIMILARITY_THRESHOLDS,
	type SimilarCargoMatch,
} from "./vector.server";

const SHARE_TOKEN_EXPIRY_DAYS = 7;
const SHARE_TOKEN_EXPIRY_SECONDS = SHARE_TOKEN_EXPIRY_DAYS * 24 * 60 * 60;

export interface SupplyItemInput {
	name: string;
	quantity?: number;
	unit?: string;
	domain?: string;
	sourceMealId?: string;
	sourceMealIds?: string[];
	note?: string | null;
	category?: string | null;
	sortOrder?: number;
	/**
	 * Cargo line this Supply Item restocks (Chef 1.12.0 item 1). The caller
	 * must check it belongs to the same kitchen; docking merges into it.
	 */
	sourceCargoId?: string | null;
}

export interface SupplyListInput {
	name?: string;
}

export type SupplyItemWithSource = typeof supplyItem.$inferSelect & {
	sourceMealName: string | null;
	sourceMealNames: string[];
	sourceMealSources: { id: string; name: string }[];
	sourceOrigins: SupplyItemOrigin[];
};

export interface GenerationSummary extends SupplySyncLineCounts {
	/**
	 * Deprecated alias of `newLines` (net shopping lines added).
	 * Kept for one version so older clients that decode `addedItems` keep working.
	 */
	addedItems: number;
	skippedItems: number;
	/** Meal lines the pantry already covers, so sync does not shop them. */
	coveredByCargo: number;
	mealsProcessed: number;
	totalIngredients: number;
}

function emptyGenerationSummary(
	mealsProcessed: number,
	totalIngredients: number,
): GenerationSummary {
	return {
		newLines: 0,
		removedLines: 0,
		changedLines: 0,
		coveredByCargo: 0,
		addedItems: 0,
		skippedItems: 0,
		mealsProcessed,
		totalIngredients,
	};
}

type MealSupplyOrigin = "manifest" | "galley";

type IngredientRow = {
	meal_ingredient: {
		ingredientName: string;
		quantity: number;
		unit: string;
		baseQuantity: number;
		baseUnit: string;
		mealId: string;
	};
	meal_domain: string | null;
	supplyOrigin: MealSupplyOrigin;
};

type AggregatedIngredient = {
	name: string;
	normalizedName: string;
	quantity: number;
	unit: SupportedUnit;
	baseQuantity: number;
	baseUnit: BaseUnit;
	domain: string;
	sourceMealIds: string[];
	sourceOrigins: SupplyItemOrigin[];
};

/**
 * Returns available quantity of `name` in `targetUnit` from `orgCargo`.
 *
 * Uses shared resolveCargoBucketsForIngredient: exact → token → vector.
 * Callers must pre-fetch vectors only for names that miss exact+token.
 */
function getAvailableCargoQuantity(
	name: string,
	targetUnit: SupportedUnit,
	orgCargo: CargoIndexRow[],
	prefetchedVectors: Map<string, SimilarCargoMatch[]>,
	cargoIndex = buildCargoIndex(orgCargo),
	tokenIndexes: CargoTokenIndexes = buildCargoTokenIndexes(cargoIndex.keys()),
): number {
	const { buckets } = resolveCargoBucketsForIngredient(
		name,
		cargoIndex,
		tokenIndexes,
		prefetchedVectors,
	);
	return sumConvertedToTarget(buckets, targetUnit, name);
}

/** Quantities already on the list that should reduce meal gap math after a sync clear. */
function getPersistedListQuantityForGapMath(
	items: (typeof supplyItem.$inferSelect)[],
	normalizedName: string,
	targetUnit: SupportedUnit,
	domain: string,
	ingredientName?: string,
): number {
	const persistedItems = items.filter(
		(item) => item.isPurchased || isManualOnlySupplyItem(item),
	);
	return getExistingListQuantity(
		persistedItems,
		normalizedName,
		targetUnit,
		domain,
		ingredientName,
	);
}

function getExistingListQuantity(
	items: (typeof supplyItem.$inferSelect)[],
	normalizedName: string,
	targetUnit: SupportedUnit,
	domain: string,
	ingredientName?: string,
): number {
	let total = 0;
	for (const item of items) {
		if ((item.domain ?? "food") !== domain) continue;
		// Defensive guard for legacy/corrupt rows so sync never crashes.
		if (typeof item.name !== "string" || item.name.length === 0) continue;
		if (normalizeForCargoDedup(item.name) !== normalizedName) continue;

		const base = effectiveBaseFields(
			item.quantity,
			item.unit,
			item.baseQuantity ?? item.quantity,
			item.baseUnit ?? item.unit,
			ingredientName ?? normalizedName,
		);
		const itemUnit = toSupportedUnit(base.baseUnit);
		const converted = convertIngredientAmount(
			base.baseQuantity,
			itemUnit,
			targetUnit,
			ingredientName ?? normalizedName,
		);
		if (converted !== null) total += converted;
	}

	return total;
}

function mergeIntoAggregation(
	existing: {
		name: string;
		normalizedName: string;
		baseQuantity: number;
		baseUnit: BaseUnit;
		domain: string;
		sourceMealIds: Set<string>;
		sourceOrigins: Set<SupplyItemOrigin>;
	},
	baseQuantity: number,
	baseUnit: BaseUnit,
	mealId: string,
	ingredientName: string,
	supplyOrigin: MealSupplyOrigin,
): boolean {
	if (baseUnit === existing.baseUnit) {
		existing.baseQuantity += baseQuantity;
		existing.sourceMealIds.add(mealId);
		existing.sourceOrigins.add(supplyOrigin);
		return true;
	}

	const targetUnit = baseUnitToSupported(existing.baseUnit);
	const existingInTarget = convertFromBaseUnit(
		existing.baseQuantity,
		existing.baseUnit,
		targetUnit,
	);
	if (existingInTarget === null) return false;

	const addedUnit = baseUnitToSupported(baseUnit);
	const added = convertIngredientAmount(
		baseQuantity,
		addedUnit,
		targetUnit,
		ingredientName,
	);
	if (added === null) return false;

	const merged = normalizeToBaseUnit(existingInTarget + added, targetUnit);
	const settled = preferExactCountBase(
		merged.quantity,
		merged.unit,
		ingredientName,
	);
	existing.baseQuantity = settled.quantity;
	existing.baseUnit = settled.unit as BaseUnit;
	existing.sourceMealIds.add(mealId);
	existing.sourceOrigins.add(supplyOrigin);
	return true;
}

function baseUnitToSupported(baseUnit: BaseUnit): SupportedUnit {
	switch (baseUnit) {
		case "g":
			return "g";
		case "ml":
			return "ml";
		case "oz":
			return "oz";
		default:
			// Count bases (unit, clove, head, slice, …) are their own unit.
			// Falling through to "unit" would drop a clove/head merge.
			return toSupportedUnit(baseUnit);
	}
}

export function aggregateIngredients(
	rows: IngredientRow[],
	unitMode: UnitDisplayMode = "metric",
): AggregatedIngredient[] {
	const aggregation = new Map<
		string,
		{
			name: string;
			normalizedName: string;
			baseQuantity: number;
			baseUnit: BaseUnit;
			domain: string;
			sourceMealIds: Set<string>;
			sourceOrigins: Set<SupplyItemOrigin>;
		}
	>();

	for (const row of rows) {
		const ingredient = row.meal_ingredient;
		const domain = row.meal_domain ?? "food";
		const normalizedName = normalizeForCargoDedup(ingredient.ingredientName);
		const rawUnit = ingredient.unit ?? "";
		const safeUnit = toSupportedUnit(rawUnit);
		const rawKey = String(rawUnit).trim().toLowerCase();
		if (rawKey !== safeUnit && !isCulinaryCountAlias(rawKey)) {
			log.warn("[Supply] Unsupported ingredient unit, using count", {
				rawUnit: String(rawUnit),
				safeUnit,
				ingredientName: ingredient.ingredientName,
			});
		}
		const base = effectiveBaseFields(
			ingredient.quantity,
			safeUnit,
			ingredient.baseQuantity,
			ingredient.baseUnit,
			ingredient.ingredientName,
		);
		const key = `${normalizedName}__${domain}`;

		const existing = aggregation.get(key);
		if (existing) {
			const merged = mergeIntoAggregation(
				existing,
				base.baseQuantity,
				base.baseUnit,
				ingredient.mealId,
				ingredient.ingredientName,
				row.supplyOrigin,
			);
			if (!merged) {
				// Incompatible units — keep as separate line with disambiguated key
				const fallbackKey = `${key}__${base.baseUnit}`;
				const fallbackExisting = aggregation.get(fallbackKey);
				if (fallbackExisting) {
					fallbackExisting.baseQuantity += base.baseQuantity;
					fallbackExisting.sourceMealIds.add(ingredient.mealId);
					fallbackExisting.sourceOrigins.add(row.supplyOrigin);
				} else {
					aggregation.set(fallbackKey, {
						name: ingredient.ingredientName,
						normalizedName,
						baseQuantity: base.baseQuantity,
						baseUnit: base.baseUnit,
						domain,
						sourceMealIds: new Set([ingredient.mealId]),
						sourceOrigins: new Set([row.supplyOrigin]),
					});
				}
			}
			continue;
		}

		aggregation.set(key, {
			name: ingredient.ingredientName,
			normalizedName,
			baseQuantity: base.baseQuantity,
			baseUnit: base.baseUnit,
			domain,
			sourceMealIds: new Set([ingredient.mealId]),
			sourceOrigins: new Set([row.supplyOrigin]),
		});
	}

	return Array.from(aggregation.values()).map((entry) => {
		const roundedBase = isCountUnit(entry.baseUnit)
			? roundShoppingCountQuantity(entry.baseQuantity, entry.baseUnit)
			: entry.baseQuantity;
		const readable = chooseReadableUnitForMode(
			roundedBase,
			entry.baseUnit,
			unitMode === "original" ? "metric" : unitMode,
		);
		return {
			name: entry.name,
			normalizedName: entry.normalizedName,
			quantity: readable.quantity,
			unit: readable.unit,
			baseQuantity: roundedBase,
			baseUnit: entry.baseUnit,
			domain: entry.domain,
			sourceMealIds: Array.from(entry.sourceMealIds),
			sourceOrigins: Array.from(entry.sourceOrigins),
		};
	});
}

export { pickLegacyLiveCandidate, SUPPLY_LIST_NAME };

async function insertLiveSupplyList(
	db: D1Database,
	organizationId: string,
): Promise<string> {
	const d1 = drizzle(db);
	const listId = crypto.randomUUID();
	try {
		await d1.insert(supplyList).values({
			id: listId,
			organizationId,
			name: SUPPLY_LIST_NAME,
			kind: "live",
			createdFrom: "manual",
			quotaSlot: 1,
			revision: 0,
		});
		return listId;
	} catch (error) {
		if (!isUniqueConstraintError(error)) throw error;
		const [existing] = await d1
			.select({ id: supplyList.id })
			.from(supplyList)
			.where(
				and(
					eq(supplyList.organizationId, organizationId),
					eq(supplyList.kind, "live"),
				),
			)
			.limit(1);
		if (existing) return existing.id;
		throw error;
	}
}

/**
 * Ensures exactly one Live "Supply" list exists. Never deletes sibling lists.
 */
export async function ensureLiveSupplyList(
	db: D1Database,
	organizationId: string,
	options?: SupplyItemsFetchOptions,
) {
	const d1 = drizzle(db);

	const [live] = await d1
		.select()
		.from(supplyList)
		.where(
			and(
				eq(supplyList.organizationId, organizationId),
				eq(supplyList.kind, "live"),
			),
		)
		.limit(1);

	if (live) {
		return getSupplyListById(db, organizationId, live.id, options);
	}

	const lists = await d1
		.select()
		.from(supplyList)
		.where(eq(supplyList.organizationId, organizationId))
		.orderBy(desc(supplyList.updatedAt), desc(supplyList.id));

	if (lists.length === 0) {
		const listId = await insertLiveSupplyList(db, organizationId);
		return getSupplyListById(db, organizationId, listId, options);
	}

	const candidate = pickLegacyLiveCandidate(lists);
	try {
		await d1
			.update(supplyList)
			.set({
				kind: "live",
				name: SUPPLY_LIST_NAME,
				quotaSlot: 1,
				updatedAt: new Date(),
			})
			.where(
				and(
					eq(supplyList.id, candidate.id),
					eq(supplyList.organizationId, organizationId),
				),
			);
	} catch (error) {
		if (!isUniqueConstraintError(error)) throw error;
	}

	const [resolved] = await d1
		.select({ id: supplyList.id })
		.from(supplyList)
		.where(
			and(
				eq(supplyList.organizationId, organizationId),
				eq(supplyList.kind, "live"),
			),
		)
		.limit(1);
	const liveId = resolved?.id ?? candidate.id;
	await assignMissingQuotaSlots(db, organizationId, liveId);
	return getSupplyListById(db, organizationId, liveId, options);
}

/**
 * Compatibility alias for Live Supply. Never collapses sibling lists.
 */
export async function ensureSupplyList(
	db: D1Database,
	organizationId: string,
	options?: SupplyItemsFetchOptions,
) {
	return ensureLiveSupplyList(db, organizationId, options);
}

/**
 * Filters supply items to those whose names match cargo rows carrying any of the given tags (OR logic).
 */
export function filterSupplyItemsByCargoTags<T extends { name: string }>(
	items: T[],
	cargoRows: { name: string; tags: TagRecord[] }[],
	supplyTags: string[] | undefined,
): T[] {
	if (!supplyTags?.length) return items;
	const tagSet = new Set(supplyTags);
	const normalizedNamesWithTag = new Set(
		cargoRows
			.filter((row) => {
				const slugs = tagsToSlugs(row.tags);
				return slugs.some((slug) => tagSet.has(slug));
			})
			.map((row) => normalizeForCargoDedup(row.name)),
	);
	return items.filter((item) =>
		normalizedNamesWithTag.has(normalizeForCargoDedup(item.name)),
	);
}

/** Bounds the `supply_item` row fetch — omit both to fetch all rows (default, current behavior). */
export interface SupplyItemsFetchOptions {
	limit?: number;
	offset?: number;
	/** Keyset cursor. Rows strictly after this `(createdAt, id)` pair. */
	after?: { createdAt: Date; id: string };
	/** Skip source-meal name lookup. Default true for existing callers. */
	includeSourceMeals?: boolean;
}

/**
 * Retrieves the "Supply" list for an organization.
 * This is the main entry point for the UI.
 *
 * Pass `options.limit`/`options.offset` to bound the item-row fetch;
 * omit to fetch all items (needed by callers that compute totals/merges over
 * the complete list, e.g. supply-sync and the web grocery view).
 */
export async function getSupplyList(
	db: D1Database,
	organizationId: string,
	options?: SupplyItemsFetchOptions,
) {
	return ensureSupplyList(db, organizationId, options);
}

/**
 * Retrieves a single supply list by ID with all its items.
 */
export async function getSupplyListById(
	db: D1Database,
	organizationId: string,
	listId: string,
	options?: SupplyItemsFetchOptions,
) {
	const d1 = drizzle(db);

	const itemConditions = [eq(supplyItem.listId, listId)];
	if (options?.after) {
		const cursorClause = or(
			gt(supplyItem.createdAt, options.after.createdAt),
			and(
				eq(supplyItem.createdAt, options.after.createdAt),
				gt(supplyItem.id, options.after.id),
			),
		);
		if (cursorClause) itemConditions.push(cursorClause);
	}

	const itemsQuery = d1
		.select()
		.from(supplyItem)
		.where(and(...itemConditions))
		.orderBy(supplyItem.createdAt, supplyItem.id)
		.limit(options?.limit ?? Number.MAX_SAFE_INTEGER)
		.offset(options?.offset ?? 0);

	const [lists, itemRows] = await d1.batch([
		d1
			.select()
			.from(supplyList)
			.where(
				and(
					eq(supplyList.id, listId),
					eq(supplyList.organizationId, organizationId),
				),
			),
		itemsQuery,
	]);

	const list = lists[0];
	if (!list) return null;

	// Avoid join-column ambiguity by enriching source meal names in a second pass.
	const sourceMealIds = Array.from(
		new Set(
			itemRows.flatMap((item) => {
				const many =
					Array.isArray(item.sourceMealIds) && item.sourceMealIds.length > 0
						? item.sourceMealIds
						: [];
				if (many.length > 0) return many;
				return item.sourceMealId ? [item.sourceMealId] : [];
			}),
		),
	);

	const includeSourceMeals = options?.includeSourceMeals !== false;
	const mealNameById = new Map<string, string>();
	if (includeSourceMeals && sourceMealIds.length > 0) {
		const sourceMeals = await chunkedQuery(
			sourceMealIds,
			(chunk) =>
				d1
					.select({ id: meal.id, name: meal.name })
					.from(meal)
					.where(inArray(meal.id, chunk)),
			99,
		);
		for (const sourceMeal of sourceMeals) {
			mealNameById.set(sourceMeal.id, sourceMeal.name);
		}
	}

	const items: SupplyItemWithSource[] = itemRows.map((item) => {
		const sourceIds =
			Array.isArray(item.sourceMealIds) && item.sourceMealIds.length > 0
				? item.sourceMealIds
				: item.sourceMealId
					? [item.sourceMealId]
					: [];
		const sourceMealSources = sourceIds
			.map((id) => ({ id, name: mealNameById.get(id) }))
			.filter(
				(x): x is { id: string; name: string } => typeof x.name === "string",
			);
		const sourceMealNames = sourceMealSources.map((x) => x.name);
		const sourceOrigins = normalizeSupplyOrigins(item.sourceOrigins);
		return {
			...item,
			sourceMealIds: sourceIds,
			sourceMealName: sourceMealNames[0] ?? null,
			sourceMealNames,
			sourceMealSources,
			sourceOrigins,
		};
	});

	return {
		...list,
		items,
	};
}

/**
 * Lightweight COUNT-style aggregate for a supply list's item totals — used by
 * the hub widget so per-request counts don't require fetching every row.
 * Only valid when no cargo-tag filter is applied (callers filtering by tag
 * need the full row set to match against item names; see hub.server.ts).
 */
export async function getSupplyItemStats(
	db: D1Database,
	listId: string,
): Promise<{ itemCount: number; purchasedCount: number }> {
	const d1 = drizzle(db);
	const [row] = await d1
		.select({
			itemCount: sql<number>`count(*)`,
			purchasedCount: sql<number>`coalesce(sum(case when ${supplyItem.isPurchased} then 1 else 0 end), 0)`,
		})
		.from(supplyItem)
		.where(eq(supplyItem.listId, listId));

	return {
		itemCount: Math.trunc(Number(row?.itemCount ?? 0)) || 0,
		purchasedCount: Math.trunc(Number(row?.purchasedCount ?? 0)) || 0,
	};
}

/**
 * Retrieves a supply list by share token (public access - no organizationId verification).
 */
export async function getSupplyListByShareToken(
	db: D1Database,
	shareToken: string,
) {
	const d1 = drizzle(db);

	const [lists, items] = await d1.batch([
		d1.select().from(supplyList).where(eq(supplyList.shareToken, shareToken)),
		d1
			.select({
				id: supplyItem.id,
				name: supplyItem.name,
				quantity: supplyItem.quantity,
				unit: supplyItem.unit,
				domain: supplyItem.domain,
				isPurchased: supplyItem.isPurchased,
				sourceOrigins: supplyItem.sourceOrigins,
			})
			.from(supplyItem)
			.innerJoin(supplyList, eq(supplyItem.listId, supplyList.id))
			.where(eq(supplyList.shareToken, shareToken)),
	]);

	const list = lists[0];
	if (!list) return null;

	// Check if share token has expired
	if (list.shareExpiresAt && new Date(list.shareExpiresAt) < new Date()) {
		return null;
	}

	return {
		id: list.id,
		organizationId: list.organizationId,
		name: list.name,
		kind: list.kind,
		archivedAt: list.archivedAt,
		revision: list.revision,
		items: items.map((item) => ({
			...item,
			sourceOrigins: normalizeSupplyOrigins(item.sourceOrigins),
		})),
	};
}

/**
 * Updates a shared grocery item's purchased status and optionally quantity/unit.
 * Public access - validates share token and expiry.
 */
export async function updateSharedItemPurchased(
	db: D1Database,
	shareToken: string,
	itemId: string,
	isPurchased: boolean,
	updates: { quantity?: number; unit?: string },
) {
	const d1 = drizzle(db);

	const [list] = await d1
		.select({
			id: supplyList.id,
			kind: supplyList.kind,
			archivedAt: supplyList.archivedAt,
			shareExpiresAt: supplyList.shareExpiresAt,
		})
		.from(supplyList)
		.where(eq(supplyList.shareToken, shareToken));

	if (!list) throw new Error("Shared list not found");

	if (list.shareExpiresAt && new Date(list.shareExpiresAt) < new Date()) {
		throw new Error("Share link has expired");
	}
	const sharedState = resolveSupplyListState({
		kind: list.kind ?? "live",
		archivedAt: list.archivedAt ?? null,
	});
	if (!canMutateSharedSupplyList(sharedState)) {
		throw new InvalidListStateError(sharedState, LIVE_ONLY_CHECK_MESSAGE);
	}

	const [item] = await d1
		.select({ id: supplyItem.id })
		.from(supplyItem)
		.where(and(eq(supplyItem.id, itemId), eq(supplyItem.listId, list.id)));

	if (!item) throw new Error("Item not found");

	const setValues: Partial<typeof supplyItem.$inferInsert> = {
		isPurchased,
		...(updates.quantity !== undefined && { quantity: updates.quantity }),
		...(updates.unit !== undefined && { unit: updates.unit }),
	};

	await d1.update(supplyItem).set(setValues).where(eq(supplyItem.id, itemId));

	return {
		id: itemId,
		isPurchased,
		quantity: updates.quantity,
		unit: updates.unit,
	};
}

/**
 * Creates a new supply list for an organization.
 * Legacy helper: Live bootstrap uses `ensureLiveSupplyList`. Saved lists use
 * `insertSupplyListWithQuota`.
 */
export async function createSupplyList(
	db: D1Database,
	organizationId: string,
	data?: SupplyListInput,
) {
	const name = data?.name || SUPPLY_LIST_NAME;
	if (name === SUPPLY_LIST_NAME) {
		return ensureLiveSupplyList(db, organizationId);
	}
	const listId = crypto.randomUUID();
	const d1 = drizzle(db);
	await d1.insert(supplyList).values({
		id: listId,
		organizationId,
		name,
		kind: "saved",
		createdFrom: "manual",
	});
	return await getSupplyListById(db, organizationId, listId);
}

/**
 * Updates a supply list's metadata.
 */
export async function updateSupplyList(
	db: D1Database,
	organizationId: string,
	listId: string,
	data: SupplyListInput,
) {
	const existing = await loadSupplyListRow(db, organizationId, listId);
	if (!existing) throw new SupplyListNotFoundError();
	const state = resolveSupplyListState(existing);
	if (state === "live") {
		throw new InvalidListStateError(
			state,
			"The Live Supply list cannot be renamed.",
		);
	}
	if (state === "archived") {
		throw new InvalidListStateError(state);
	}

	const d1 = drizzle(db);
	await d1
		.update(supplyList)
		.set({
			name: data.name || existing.name,
			updatedAt: new Date(),
			revision: (existing.revision ?? 0) + 1,
		})
		.where(eq(supplyList.id, listId));

	return await getSupplyListById(db, organizationId, listId);
}

/**
 * Deletes a supply list and all its items (cascade).
 */
export async function deleteSupplyList(
	db: D1Database,
	organizationId: string,
	listId: string,
) {
	const existing = await loadSupplyListRow(db, organizationId, listId);
	if (!existing) throw new SupplyListNotFoundError();
	if (resolveSupplyListState(existing) === "live") {
		throw new InvalidListStateError(
			"live",
			"The Live Supply list cannot be deleted.",
		);
	}
	const d1 = drizzle(db);
	return await d1
		.delete(supplyList)
		.where(
			and(
				eq(supplyList.id, listId),
				eq(supplyList.organizationId, organizationId),
			),
		);
}

/**
 * Adds an item to a supply list.
 */
export async function addSupplyItem(
	db: D1Database,
	organizationId: string,
	listId: string,
	data: SupplyItemInput,
) {
	const d1 = drizzle(db);
	const list = await loadSupplyListRow(db, organizationId, listId);
	if (!list) throw new SupplyListNotFoundError();
	const state = resolveSupplyListState(list);
	if (!canMutateSupplyItems(state)) {
		throw new InvalidListStateError(state);
	}

	if (state !== "live") {
		const [countRow] = await d1
			.select({ count: sql<number>`count(*)` })
			.from(supplyItem)
			.where(eq(supplyItem.listId, listId));
		if ((countRow?.count ?? 0) >= SUPPLY_SAVED_ITEM_LIMIT) {
			throw new SupplyItemLimitError(SUPPLY_SAVED_ITEM_LIMIT);
		}
	}

	const itemId = crypto.randomUUID();
	const now = new Date();

	await d1.batch([
		d1.insert(supplyItem).values({
			id: itemId,
			listId,
			name: data.name,
			quantity: data.quantity || 1,
			unit: data.unit || "unit",
			...computeBaseFields(data.quantity || 1, data.unit || "unit", data.name),
			domain: data.domain || "food",
			sourceMealId: data.sourceMealId,
			sourceMealIds:
				data.sourceMealIds && data.sourceMealIds.length > 0
					? data.sourceMealIds
					: data.sourceMealId
						? [data.sourceMealId]
						: [],
			sourceOrigins:
				data.sourceMealId || data.sourceMealIds?.length ? [] : ["manual"],
			...(data.sourceCargoId ? { sourceCargoId: data.sourceCargoId } : {}),
			note: data.note ?? null,
			category: data.category ?? null,
			sortOrder: data.sortOrder ?? 0,
			updatedAt: now,
		}),
		d1
			.update(supplyList)
			.set({
				updatedAt: now,
				revision: (list.revision ?? 0) + 1,
			})
			.where(eq(supplyList.id, listId)),
	]);

	const [item] = await d1
		.select()
		.from(supplyItem)
		.where(eq(supplyItem.id, itemId));

	return item;
}

/**
 * Updates a supply item.
 */
export async function updateSupplyItem(
	db: D1Database,
	organizationId: string,
	listId: string,
	itemId: string,
	data: Partial<SupplyItemInput & { isPurchased?: boolean }>,
) {
	const d1 = drizzle(db);

	// Verify list ownership
	const [list] = await d1
		.select()
		.from(supplyList)
		.where(
			and(
				eq(supplyList.id, listId),
				eq(supplyList.organizationId, organizationId),
			),
		);

	if (!list) throw new SupplyListNotFoundError();
	const state = resolveSupplyListState(list);
	if (!canMutateSupplyItems(state)) {
		throw new InvalidListStateError(state);
	}

	// Verify item belongs to list
	const [existing] = await d1
		.select()
		.from(supplyItem)
		.where(and(eq(supplyItem.id, itemId), eq(supplyItem.listId, listId)));

	if (!existing) throw new Error("Supply item not found");

	if (data.isPurchased !== undefined && !canShopSupplyList(state)) {
		throw new InvalidListStateError(state, LIVE_ONLY_CHECK_MESSAGE);
	}

	const nextQuantity = data.quantity ?? existing.quantity;
	const nextUnit = data.unit ?? existing.unit;
	const nextName = data.name ?? existing.name;
	const base = computeBaseFields(nextQuantity, nextUnit, nextName);
	const now = new Date();

	await d1.batch([
		d1
			.update(supplyItem)
			.set({
				name: nextName,
				quantity: nextQuantity,
				unit: nextUnit,
				baseQuantity: base.baseQuantity,
				baseUnit: base.baseUnit,
				domain: data.domain ?? existing.domain,
				isPurchased: data.isPurchased ?? existing.isPurchased,
				note: data.note === undefined ? existing.note : data.note,
				category:
					data.category === undefined ? existing.category : data.category,
				sortOrder: data.sortOrder ?? existing.sortOrder,
				updatedAt: now,
			})
			.where(eq(supplyItem.id, itemId)),
		d1
			.update(supplyList)
			.set({
				updatedAt: now,
				revision: (list.revision ?? 0) + 1,
			})
			.where(eq(supplyList.id, listId)),
	]);

	const [item] = await d1
		.select()
		.from(supplyItem)
		.where(eq(supplyItem.id, itemId));

	return item;
}

/**
 * Converts an item's unit to either shopping-friendly or cooking-friendly form.
 */
export async function convertSupplyItemUnit(
	db: D1Database,
	organizationId: string,
	listId: string,
	itemId: string,
	mode: "shopping" | "cooking",
	preferredSystem: "metric" | "imperial" = "metric",
) {
	const d1 = drizzle(db);

	// Verify list ownership before fetching item to prevent cross-org enumeration.
	const [list] = await d1
		.select()
		.from(supplyList)
		.where(
			and(
				eq(supplyList.id, listId),
				eq(supplyList.organizationId, organizationId),
			),
		);

	if (!list) throw new Error("Supply list not found or unauthorized");

	const [item] = await d1
		.select()
		.from(supplyItem)
		.where(and(eq(supplyItem.id, itemId), eq(supplyItem.listId, listId)));

	if (!item) throw new Error("Supply item not found");

	const sourceUnit = toSupportedUnit(item.unit);
	const converted =
		mode === "cooking"
			? toCookingUnit(item.quantity, sourceUnit, item.name)
			: toShoppingUnit(item.quantity, sourceUnit, item.name, preferredSystem);

	return updateSupplyItem(db, organizationId, listId, itemId, {
		quantity: converted.quantity,
		unit: converted.unit,
	});
}

/**
 * Deletes a supply item.
 */
export async function deleteSupplyItem(
	db: D1Database,
	organizationId: string,
	listId: string,
	itemId: string,
) {
	const d1 = drizzle(db);

	const list = await loadSupplyListRow(db, organizationId, listId);
	if (!list) throw new SupplyListNotFoundError();
	const state = resolveSupplyListState(list);
	if (!canMutateSupplyItems(state)) {
		throw new InvalidListStateError(state);
	}

	await d1.batch([
		d1
			.delete(supplyItem)
			.where(and(eq(supplyItem.id, itemId), eq(supplyItem.listId, listId))),
		d1
			.update(supplyList)
			.set({
				updatedAt: new Date(),
				revision: (list.revision ?? 0) + 1,
			})
			.where(eq(supplyList.id, listId)),
	]);

	return { deleted: true };
}

/** Duration in ms for snooze presets. */
const SNOOZE_DURATIONS_MS: Record<string, number> = {
	"24h": 24 * 60 * 60 * 1000,
	"3d": 3 * 24 * 60 * 60 * 1000,
	"1w": 7 * 24 * 60 * 60 * 1000,
};

/**
 * Snoozes a supply item so it won't be re-added during sync until the duration expires.
 * Meal-sourced items are identified by normalized name + domain.
 */
export async function snoozeSupplyItem(
	db: D1Database,
	organizationId: string,
	listId: string,
	itemId: string,
	duration: "24h" | "3d" | "1w",
) {
	const d1 = drizzle(db);
	const now = new Date();
	const snoozedUntil = new Date(now.getTime() + SNOOZE_DURATIONS_MS[duration]);

	const [list] = await d1
		.select()
		.from(supplyList)
		.where(
			and(
				eq(supplyList.id, listId),
				eq(supplyList.organizationId, organizationId),
			),
		);

	if (!list) throw new SupplyListNotFoundError();
	if (resolveSupplyListState(list) !== "live") {
		throw new InvalidListStateError(
			resolveSupplyListState(list),
			"Snooze is only available on Live Supply.",
		);
	}

	const [existing] = await d1
		.select()
		.from(supplyItem)
		.where(and(eq(supplyItem.id, itemId), eq(supplyItem.listId, listId)));

	if (!existing) throw new Error("Supply item not found");

	const normalizedName = normalizeForCargoDedup(existing.name);
	const domain = existing.domain ?? "food";

	await d1
		.insert(supplySnooze)
		.values({
			organizationId,
			normalizedName,
			domain,
			snoozedUntil,
		})
		.onConflictDoUpdate({
			target: [
				supplySnooze.organizationId,
				supplySnooze.normalizedName,
				supplySnooze.domain,
			],
			set: { snoozedUntil, createdAt: now },
		});

	await d1.batch([
		d1
			.delete(supplyItem)
			.where(and(eq(supplyItem.id, itemId), eq(supplyItem.listId, listId))),
		d1
			.update(supplyList)
			.set({ updatedAt: now })
			.where(eq(supplyList.id, listId)),
	]);

	return { snoozed: true, snoozedUntil };
}

export type ActiveSnooze = {
	id: string;
	normalizedName: string;
	domain: string;
	snoozedUntil: Date;
	createdAt: Date;
};

/**
 * Returns all active (non-expired) snoozes for the organization.
 * Ordered by snoozedUntil ascending.
 */
export async function getActiveSnoozes(
	db: D1Database,
	organizationId: string,
): Promise<ActiveSnooze[]> {
	const d1 = drizzle(db);
	const now = new Date();
	const rows = await d1
		.select({
			id: supplySnooze.id,
			normalizedName: supplySnooze.normalizedName,
			domain: supplySnooze.domain,
			snoozedUntil: supplySnooze.snoozedUntil,
			createdAt: supplySnooze.createdAt,
		})
		.from(supplySnooze)
		.where(
			and(
				eq(supplySnooze.organizationId, organizationId),
				gt(supplySnooze.snoozedUntil, now),
			),
		)
		.orderBy(supplySnooze.snoozedUntil);

	return rows as ActiveSnooze[];
}

/**
 * Unsnoozes (early expires) a supply item by deleting its snooze row.
 * The item will be re-added on the next sync.
 */
export async function unsnoozeSupplyItem(
	db: D1Database,
	organizationId: string,
	snoozeId: string,
) {
	const d1 = drizzle(db);
	await d1
		.delete(supplySnooze)
		.where(
			and(
				eq(supplySnooze.id, snoozeId),
				eq(supplySnooze.organizationId, organizationId),
			),
		);

	return { unsnoozed: true };
}

/**
 * Returns a Set of "normalizedName__domain" keys that are currently snoozed for the org.
 * Call once at sync start to avoid N queries.
 */
async function getActiveSnoozeKeys(
	d1: ReturnType<typeof drizzle>,
	organizationId: string,
): Promise<Set<string>> {
	const now = new Date();
	const rows = await d1
		.select({
			normalizedName: supplySnooze.normalizedName,
			domain: supplySnooze.domain,
		})
		.from(supplySnooze)
		.where(
			and(
				eq(supplySnooze.organizationId, organizationId),
				gt(supplySnooze.snoozedUntil, now),
			),
		);

	const keys = new Set<string>();
	for (const row of rows) {
		keys.add(`${cargoMatchKey(row.normalizedName)}__${row.domain}`);
	}

	// Prune expired snoozes
	await d1
		.delete(supplySnooze)
		.where(
			and(
				eq(supplySnooze.organizationId, organizationId),
				lte(supplySnooze.snoozedUntil, now),
			),
		);

	return keys;
}

/**
 * Generates a share token for a supply list.
 * Share tokens expire after 7 days.
 */
export async function generateShareToken(
	db: D1Database,
	organizationId: string,
	listId: string,
) {
	const d1 = drizzle(db);

	// Verify ownership
	const [list] = await d1
		.select()
		.from(supplyList)
		.where(
			and(
				eq(supplyList.id, listId),
				eq(supplyList.organizationId, organizationId),
			),
		);

	if (!list) throw new Error("Supply list not found or unauthorized");
	const state = resolveSupplyListState(list);
	if (!canIssueSupplyShareToken(state)) {
		throw new InvalidListStateError(state);
	}

	// Generate a URL-safe token
	const shareToken = crypto.randomUUID().replace(/-/g, "");
	const shareExpiresAt = new Date(
		Date.now() + SHARE_TOKEN_EXPIRY_SECONDS * 1000,
	);

	await d1
		.update(supplyList)
		.set({
			shareToken,
			shareExpiresAt,
			updatedAt: new Date(),
		})
		.where(eq(supplyList.id, listId));

	return {
		shareToken,
		shareExpiresAt,
	};
}

/**
 * Revokes the share token for a supply list.
 */
export async function revokeShareToken(
	db: D1Database,
	organizationId: string,
	listId: string,
) {
	const d1 = drizzle(db);

	// Verify ownership
	const [list] = await d1
		.select()
		.from(supplyList)
		.where(
			and(
				eq(supplyList.id, listId),
				eq(supplyList.organizationId, organizationId),
			),
		);

	if (!list) throw new Error("Supply list not found or unauthorized");

	await d1
		.update(supplyList)
		.set({
			shareToken: null,
			shareExpiresAt: null,
			updatedAt: new Date(),
		})
		.where(eq(supplyList.id, listId));

	return { revoked: true };
}

/**
 * Adds missing ingredients from a meal to a supply list.
 * This performs cargo matching to only add items the organization doesn't have.
 * When options.servings is provided, ingredient quantities are scaled accordingly.
 */
export async function addItemsFromMeal(
	env: Env,
	organizationId: string,
	listId: string,
	mealId: string,
	options?: { servings?: number },
) {
	const d1 = drizzle(env.DB);

	// Fetch list, ingredients, and meal record in parallel to avoid 3 sequential round-trips.
	const [[list], ingredients, [mealRecord]] = await Promise.all([
		d1
			.select()
			.from(supplyList)
			.where(
				and(
					eq(supplyList.id, listId),
					eq(supplyList.organizationId, organizationId),
				),
			),
		d1.select().from(mealIngredient).where(eq(mealIngredient.mealId, mealId)),
		d1
			.select({ domain: meal.domain, servings: meal.servings })
			.from(meal)
			.where(eq(meal.id, mealId)),
	]);

	if (!list) throw new SupplyListNotFoundError();
	if (!canAddFromMealSupplyList(resolveSupplyListState(list))) {
		throw new InvalidListStateError(resolveSupplyListState(list));
	}

	const mealDomain = mealRecord?.domain ?? "food";
	const mealBaseServings = mealRecord?.servings ?? 1;

	// Resolve effective servings: explicit option → selection override → base
	let effectiveServings = mealBaseServings;
	if (options?.servings != null) {
		effectiveServings = options.servings;
	} else {
		const [selection] = await d1
			.select({ servingsOverride: activeMealSelection.servingsOverride })
			.from(activeMealSelection)
			.where(
				and(
					eq(activeMealSelection.organizationId, organizationId),
					eq(activeMealSelection.mealId, mealId),
				),
			);
		if (selection?.servingsOverride != null) {
			effectiveServings = selection.servingsOverride;
		}
	}

	const scaleFactor = getScaleFactor(mealBaseServings, effectiveServings);

	if (ingredients.length === 0) {
		return { addedItems: [], skippedItems: [] };
	}

	// Get organization's current cargo and existing list items in parallel
	const [orgCargo, existingListItems] = await Promise.all([
		fetchOrgCargoIndex(env.DB, organizationId),
		d1.select().from(supplyItem).where(eq(supplyItem.listId, listId)),
	]);

	// Pre-fetch Vectorize only for exact+token misses (align with matchMeals).
	const cargoIndex = buildCargoIndex(orgCargo);
	const tokenIndexes = buildCargoTokenIndexes(cargoIndex.keys());
	const missNames = ingredients
		.map((i) => i.ingredientName)
		.filter((name) =>
			ingredientNeedsVectorFallback(name, cargoIndex, tokenIndexes),
		);
	const prefetchedVectors = await findSimilarCargoBatch(
		env,
		organizationId,
		missNames,
		{
			topK: 1,
			threshold: SIMILARITY_THRESHOLDS.INGREDIENT_MATCH,
			floor: "ingredient",
		},
	);

	const addedItems: (typeof supplyItem.$inferSelect)[] = [];
	const skippedItems: { name: string; reason: string }[] = [];

	// Check each ingredient against inventory
	for (const ingredient of ingredients) {
		const targetUnit = ingredient.unit as SupportedUnit;
		const normalizedName = normalizeForCargoDedup(ingredient.ingredientName);
		const scaledRequired = scaleQuantity(
			ingredient.quantity,
			scaleFactor,
			ingredient.unit,
		);
		const availableInCargo = getAvailableCargoQuantity(
			ingredient.ingredientName,
			targetUnit,
			orgCargo,
			prefetchedVectors,
			cargoIndex,
			tokenIndexes,
		);

		if (availableInCargo >= scaledRequired) {
			// Organization has enough of this item
			skippedItems.push({
				name: ingredient.ingredientName,
				reason: "Sufficient quantity in Cargo",
			});
			continue;
		}

		const neededQuantity = scaledRequired - availableInCargo;
		const alreadyInList = getExistingListQuantity(
			existingListItems,
			normalizedName,
			targetUnit,
			mealDomain,
			ingredient.ingredientName,
		);
		const remainingToAdd = Math.max(0, neededQuantity - alreadyInList);

		if (remainingToAdd <= 0) {
			skippedItems.push({
				name: ingredient.ingredientName,
				reason: "Already present in list",
			});
			continue;
		}

		const mergeTarget = existingListItems.find((item) => {
			if ((item.domain ?? "food") !== mealDomain) return false;
			if (normalizeForCargoDedup(item.name) !== normalizedName) return false;
			return getUnitMultiplier(targetUnit, item.unit as SupportedUnit) !== null;
		});

		if (mergeTarget) {
			const delta = convertQuantity(
				remainingToAdd,
				targetUnit,
				mergeTarget.unit as SupportedUnit,
			);
			if (delta !== null) {
				await d1
					.update(supplyItem)
					.set({ quantity: mergeTarget.quantity + delta })
					.where(eq(supplyItem.id, mergeTarget.id));

				mergeTarget.quantity += delta;
				addedItems.push(mergeTarget);
				continue;
			}
		}

		const itemId = crypto.randomUUID();
		const newItemPayload = {
			id: itemId,
			listId,
			name: ingredient.ingredientName,
			quantity: remainingToAdd,
			unit: ingredient.unit,
			domain: mealDomain,
			sourceMealId: mealId,
			sourceMealIds: [mealId],
			updatedAt: new Date(),
		} satisfies typeof supplyItem.$inferInsert;

		await d1.insert(supplyItem).values(newItemPayload);
		const [newItem] = await d1
			.select()
			.from(supplyItem)
			.where(eq(supplyItem.id, itemId));
		addedItems.push(newItem);
		existingListItems.push(newItem);
	}

	// Update list timestamp
	await d1
		.update(supplyList)
		.set({ updatedAt: new Date() })
		.where(eq(supplyList.id, listId));

	return { addedItems, skippedItems };
}

/**
 * Creates a supply list from ALL organization meals with missing ingredients.
 * Aggregates ingredients across meals and deduplicates by name.
 * Only adds items that are missing or insufficient in inventory.
 */
export async function createSupplyListFromAllMeals(
	env: Env,
	organizationId: string,
	_listName?: string,
	unitMode: UnitDisplayMode = "metric",
): Promise<{
	list: ReturnType<typeof getSupplyListById> extends Promise<infer T>
		? T
		: never;
	summary: GenerationSummary;
}> {
	const d1 = drizzle(env.DB);

	// Get all organization meals
	const meals = await d1
		.select({ id: meal.id })
		.from(meal)
		.where(eq(meal.organizationId, organizationId));

	if (meals.length === 0) {
		const list = await ensureSupplyList(env.DB, organizationId);
		if (!list) throw new Error("Failed to ensure supply list");
		return {
			list,
			summary: emptyGenerationSummary(0, 0),
		};
	}

	// Get all ingredients from all meals
	const rawIngredients = await d1
		.select({
			meal_ingredient: {
				ingredientName: mealIngredient.ingredientName,
				quantity: mealIngredient.quantity,
				unit: mealIngredient.unit,
				baseQuantity: mealIngredient.baseQuantity,
				baseUnit: mealIngredient.baseUnit,
				mealId: mealIngredient.mealId,
			},
			meal_domain: meal.domain,
		})
		.from(mealIngredient)
		.innerJoin(meal, eq(mealIngredient.mealId, meal.id))
		.where(eq(meal.organizationId, organizationId));

	const allIngredients: IngredientRow[] = rawIngredients.map((row) => ({
		...row,
		supplyOrigin: "galley",
	}));

	if (allIngredients.length === 0) {
		const list = await ensureSupplyList(env.DB, organizationId);
		if (!list) throw new Error("Failed to ensure supply list");
		return {
			list,
			summary: emptyGenerationSummary(meals.length, 0),
		};
	}

	return materializeSupplyFromSelections(
		env,
		organizationId,
		allIngredients,
		meals.length,
		undefined,
		unitMode,
	);
}

/**
 * Builds IngredientRow[] for a flat list of { mealId, servingsOverride } occurrences.
 * Each occurrence is included independently so the same meal on multiple days sums correctly.
 */
async function buildIngredientRowsFromOccurrences(
	d1: ReturnType<typeof drizzle>,
	organizationId: string,
	occurrences: Array<{
		mealId: string;
		servingsOverride: number | null;
		supplyOrigin: MealSupplyOrigin;
	}>,
): Promise<IngredientRow[]> {
	if (occurrences.length === 0) return [];

	const allMealIds = [...new Set(occurrences.map((o) => o.mealId))];

	// Batch-load meal metadata and ingredients for all unique meal IDs.
	// Chunk to stay under D1's 100 bound-parameter limit (orgId + inArray).
	const [mealRows, ingredientRows] = await Promise.all([
		chunkedQuery(
			allMealIds,
			(chunk) =>
				d1
					.select({ id: meal.id, domain: meal.domain, servings: meal.servings })
					.from(meal)
					.where(
						and(
							eq(meal.organizationId, organizationId),
							inArray(meal.id, chunk),
						),
					),
			99,
		),
		chunkedQuery(
			allMealIds,
			(chunk) =>
				d1
					.select({
						mealId: mealIngredient.mealId,
						ingredientName: mealIngredient.ingredientName,
						quantity: mealIngredient.quantity,
						unit: mealIngredient.unit,
						baseQuantity: mealIngredient.baseQuantity,
						baseUnit: mealIngredient.baseUnit,
						isOptional: mealIngredient.isOptional,
					})
					.from(mealIngredient)
					.where(inArray(mealIngredient.mealId, chunk)),
			99,
		),
	]);

	const mealMeta = new Map(mealRows.map((m) => [m.id, m]));
	const ingredientsByMeal = new Map<string, typeof ingredientRows>();
	for (const row of ingredientRows) {
		const list = ingredientsByMeal.get(row.mealId) ?? [];
		list.push(row);
		ingredientsByMeal.set(row.mealId, list);
	}

	const result: IngredientRow[] = [];

	for (const occurrence of occurrences) {
		const meta = mealMeta.get(occurrence.mealId);
		if (!meta) continue;

		const baseServings = meta.servings ?? 1;
		const effectiveServings = occurrence.servingsOverride ?? baseServings;
		const scaleFactor = getScaleFactor(baseServings, effectiveServings);
		const domain = meta.domain ?? null;

		const ingredients = ingredientsByMeal.get(occurrence.mealId) ?? [];
		for (const ing of ingredients) {
			if (ing.isOptional) continue;
			// Exact scale preserves fractional counts across Manifest days;
			// aggregateIngredients rounds count units once on the summed total.
			const scaledQty = scaleQuantityExact(ing.quantity, scaleFactor);
			const scaledBaseQty = scaleQuantityExact(ing.baseQuantity, scaleFactor);
			result.push({
				meal_ingredient: {
					ingredientName: ing.ingredientName,
					quantity: scaledQty,
					unit: ing.unit,
					baseQuantity: scaledBaseQty,
					baseUnit: ing.baseUnit,
					mealId: ing.mealId,
				},
				meal_domain: domain,
				supplyOrigin: occurrence.supplyOrigin,
			});
		}
	}

	return result;
}

/** Virtual row before merge — meal gap qty and/or cargo restock qty. */
export type SupplyContribution = {
	name: string;
	normalizedName: string;
	baseQuantity: number;
	baseUnit: BaseUnit;
	domain: string;
	sourceOrigins: SupplyItemOrigin[];
	sourceMealIds: string[];
	sourceCargoId: string | null;
};

export function contributionKey(
	normalizedName: string,
	domain: string,
): string {
	return `${normalizedName}__${domain}`;
}

function mergeContributionQuantities(
	existing: {
		baseQuantity: number;
		baseUnit: BaseUnit;
		name: string;
	},
	incoming: SupplyContribution,
): boolean {
	if (incoming.baseQuantity <= 0) return true;

	if (incoming.baseUnit === existing.baseUnit) {
		existing.baseQuantity += incoming.baseQuantity;
		return true;
	}

	const targetUnit = baseUnitToSupported(existing.baseUnit);
	const existingInTarget = convertFromBaseUnit(
		existing.baseQuantity,
		existing.baseUnit,
		targetUnit,
	);
	if (existingInTarget === null) return false;

	const addedUnit = baseUnitToSupported(incoming.baseUnit);
	const added = convertIngredientAmount(
		incoming.baseQuantity,
		addedUnit,
		targetUnit,
		incoming.name,
	);
	if (added === null) return false;

	const merged = normalizeToBaseUnit(existingInTarget + added, targetUnit);
	const settled = preferExactCountBase(
		merged.quantity,
		merged.unit,
		incoming.name,
	);
	existing.baseQuantity = settled.quantity;
	existing.baseUnit = settled.unit as BaseUnit;
	return true;
}

/** Merges meal and cargo contributions by normalizeForCargoDedup key + domain. */
export function mergeContributionsByKey(
	contributions: SupplyContribution[],
): SupplyContribution[] {
	const aggregation = new Map<
		string,
		{
			name: string;
			normalizedName: string;
			baseQuantity: number;
			baseUnit: BaseUnit;
			domain: string;
			sourceMealIds: Set<string>;
			sourceOrigins: Set<SupplyItemOrigin>;
			sourceCargoId: string | null;
		}
	>();

	for (const contribution of contributions) {
		if (contribution.baseQuantity <= 0) continue;

		const key = contributionKey(
			contribution.normalizedName,
			contribution.domain,
		);
		const existing = aggregation.get(key);

		if (!existing) {
			aggregation.set(key, {
				name: contribution.name,
				normalizedName: contribution.normalizedName,
				baseQuantity: contribution.baseQuantity,
				baseUnit: contribution.baseUnit,
				domain: contribution.domain,
				sourceMealIds: new Set(contribution.sourceMealIds),
				sourceOrigins: new Set(contribution.sourceOrigins),
				sourceCargoId: contribution.sourceCargoId,
			});
			continue;
		}

		const merged = mergeContributionQuantities(existing, contribution);
		if (!merged) {
			const fallbackKey = `${key}__${contribution.baseUnit}`;
			const fallback = aggregation.get(fallbackKey);
			if (fallback) {
				mergeContributionQuantities(fallback, contribution);
				for (const id of contribution.sourceMealIds) {
					fallback.sourceMealIds.add(id);
				}
				for (const origin of contribution.sourceOrigins) {
					fallback.sourceOrigins.add(origin);
				}
			} else {
				aggregation.set(fallbackKey, {
					name: contribution.name,
					normalizedName: contribution.normalizedName,
					baseQuantity: contribution.baseQuantity,
					baseUnit: contribution.baseUnit,
					domain: contribution.domain,
					sourceMealIds: new Set(contribution.sourceMealIds),
					sourceOrigins: new Set(contribution.sourceOrigins),
					sourceCargoId: contribution.sourceCargoId,
				});
			}
			continue;
		}

		for (const id of contribution.sourceMealIds) {
			existing.sourceMealIds.add(id);
		}
		for (const origin of contribution.sourceOrigins) {
			existing.sourceOrigins.add(origin);
		}

		const hasMealOrigin =
			existing.sourceOrigins.has("manifest") ||
			existing.sourceOrigins.has("galley");
		const incomingMealOrigin =
			contribution.sourceOrigins.includes("manifest") ||
			contribution.sourceOrigins.includes("galley");
		if (incomingMealOrigin) {
			existing.name = contribution.name;
		}

		if (contribution.sourceCargoId) {
			existing.sourceCargoId = hasMealOrigin
				? null
				: contribution.sourceCargoId;
		}
	}

	return Array.from(aggregation.values()).map((entry) => ({
		name: entry.name,
		normalizedName: entry.normalizedName,
		baseQuantity: entry.baseQuantity,
		baseUnit: entry.baseUnit,
		domain: entry.domain,
		sourceMealIds: Array.from(entry.sourceMealIds),
		sourceOrigins: mergeSupplyOrigins([], Array.from(entry.sourceOrigins)),
		sourceCargoId: entry.sourceCargoId,
	}));
}

export async function getUnpurchasedSupplyItemIdsToClear(
	d1: ReturnType<typeof drizzle>,
	listId: string,
): Promise<string[]> {
	const unpurchased = await d1
		.select({
			id: supplyItem.id,
			isPurchased: supplyItem.isPurchased,
			sourceMealId: supplyItem.sourceMealId,
			sourceCargoId: supplyItem.sourceCargoId,
			sourceMealIds: supplyItem.sourceMealIds,
			sourceOrigins: supplyItem.sourceOrigins,
		})
		.from(supplyItem)
		.where(
			and(eq(supplyItem.listId, listId), eq(supplyItem.isPurchased, false)),
		);

	return unpurchased
		.filter(shouldClearUnpurchasedSupplyItemOnSync)
		.map((row) => row.id);
}

async function buildMealContributions(
	env: Env,
	organizationId: string,
	allIngredients: IngredientRow[],
	existingItems: (typeof supplyItem.$inferSelect)[],
	snoozeKeys: Set<string>,
	unitMode: UnitDisplayMode,
): Promise<{ contributions: SupplyContribution[]; coveredByCargo: number }> {
	if (allIngredients.length === 0) {
		return { contributions: [], coveredByCargo: 0 };
	}

	const orgCargo = await fetchOrgCargoIndex(env.DB, organizationId);
	const aggregatedIngredients = aggregateIngredients(allIngredients, unitMode);
	const cargoIndex = buildCargoIndex(orgCargo);
	const tokenIndexes = buildCargoTokenIndexes(cargoIndex.keys());
	const missNames = aggregatedIngredients
		.map((a) => a.name)
		.filter((name) =>
			ingredientNeedsVectorFallback(name, cargoIndex, tokenIndexes),
		);
	const prefetchedVectors = await findSimilarCargoBatch(
		env,
		organizationId,
		missNames,
		{
			topK: 1,
			threshold: SIMILARITY_THRESHOLDS.INGREDIENT_MATCH,
			floor: "ingredient",
		},
	);

	const contributions: SupplyContribution[] = [];
	let coveredByCargo = 0;

	for (const aggregated of aggregatedIngredients) {
		const snoozeKey = `${cargoMatchKey(aggregated.normalizedName)}__${aggregated.domain}`;
		if (snoozeKeys.has(snoozeKey)) continue;

		const targetUnit = toSupportedUnit(aggregated.baseUnit);
		const availableInCargo = getAvailableCargoQuantity(
			aggregated.name,
			targetUnit,
			orgCargo,
			prefetchedVectors,
			cargoIndex,
			tokenIndexes,
		);
		const missingAfterCargo = Math.max(
			0,
			aggregated.baseQuantity - availableInCargo,
		);
		if (missingAfterCargo <= 0) {
			coveredByCargo += 1;
			continue;
		}

		const existingQuantityInList = getPersistedListQuantityForGapMath(
			existingItems,
			aggregated.normalizedName,
			targetUnit,
			aggregated.domain,
			aggregated.name,
		);
		const remainingNeededBase = Math.max(
			0,
			missingAfterCargo - existingQuantityInList,
		);
		if (remainingNeededBase <= 0) continue;

		contributions.push({
			name: aggregated.name,
			normalizedName: aggregated.normalizedName,
			baseQuantity: remainingNeededBase,
			baseUnit: aggregated.baseUnit,
			domain: aggregated.domain,
			sourceOrigins: aggregated.sourceOrigins,
			sourceMealIds: aggregated.sourceMealIds,
			sourceCargoId: null,
		});
	}

	return { contributions, coveredByCargo };
}

async function buildCargoContributions(
	env: Env,
	organizationId: string,
	snoozeKeys: Set<string>,
): Promise<SupplyContribution[]> {
	const d1 = drizzle(env.DB);
	const selections = await getActiveCargoSelections(env.DB, organizationId);
	if (selections.length === 0) return [];

	const cargoIds = selections.map((s) => s.cargoId);
	const cargoRows = await chunkedQuery(
		cargoIds,
		(chunk) =>
			d1
				.select({
					id: cargo.id,
					name: cargo.name,
					unit: cargo.unit,
					domain: cargo.domain,
				})
				.from(cargo)
				.where(
					and(
						eq(cargo.organizationId, organizationId),
						inArray(cargo.id, chunk),
					),
				),
		99,
	);
	const cargoById = new Map(cargoRows.map((c) => [c.id, c]));
	const selectionByCargoId = new Map(selections.map((s) => [s.cargoId, s]));

	const contributions: SupplyContribution[] = [];

	for (const [cargoId, selection] of selectionByCargoId) {
		const cargoRow = cargoById.get(cargoId);
		if (!cargoRow) continue;

		const normalizedName = normalizeForCargoDedup(cargoRow.name);
		const domain = cargoRow.domain ?? "food";
		const snoozeKey = `${cargoMatchKey(normalizedName)}__${domain}`;
		if (snoozeKeys.has(snoozeKey)) continue;

		const restockQty = selection.quantityOverride ?? 1;
		const unit = toSupportedUnit(cargoRow.unit ?? "unit");
		const base = computeBaseFields(restockQty, unit, cargoRow.name);

		contributions.push({
			name: cargoRow.name,
			normalizedName,
			baseQuantity: base.baseQuantity,
			baseUnit: base.baseUnit as BaseUnit,
			domain,
			sourceOrigins: ["cargo"],
			sourceMealIds: [],
			sourceCargoId: cargoId,
		});
	}

	return contributions;
}

function contributionsToSupplyRows(
	listId: string,
	merged: SupplyContribution[],
	unitMode: UnitDisplayMode = "metric",
): (typeof supplyItem.$inferInsert)[] {
	return merged.map((contribution) => {
		const readable = chooseReadableUnitForMode(
			contribution.baseQuantity,
			contribution.baseUnit,
			unitMode === "original" ? "metric" : unitMode,
		);
		return {
			id: crypto.randomUUID(),
			listId,
			name: contribution.name,
			quantity: readable.quantity,
			unit: readable.unit,
			baseQuantity: contribution.baseQuantity,
			baseUnit: contribution.baseUnit,
			domain: contribution.domain,
			isPurchased: false,
			sourceMealId: contribution.sourceMealIds[0] ?? null,
			sourceMealIds: contribution.sourceMealIds,
			sourceOrigins: contribution.sourceOrigins,
			sourceCargoId: contribution.sourceCargoId,
			note: null,
			category: null,
			sortOrder: 0,
			updatedAt: new Date(),
		};
	});
}

async function materializeSupplyFromSelections(
	env: Env,
	organizationId: string,
	allIngredients: IngredientRow[],
	mealsProcessed: number,
	telemetryContext?: SupplySyncTelemetryContext,
	unitMode: UnitDisplayMode = "metric",
	extraCargo: SupplyContribution[] = [],
): Promise<{
	list: NonNullable<Awaited<ReturnType<typeof getSupplyListById>>>;
	summary: GenerationSummary;
}> {
	const startedAtMs = Date.now();
	const d1 = drizzle(env.DB);

	emitSupplySyncInfo(
		"supply_sync.materialize.start",
		telemetryContext ?? {
			trigger: "dashboard_grocery_action_update_list",
			organizationId,
		},
		{
			meals_processed_count: mealsProcessed,
			ingredient_rows_count: allIngredients.length,
		},
	);

	const supplyListData = await ensureSupplyList(env.DB, organizationId);
	if (!supplyListData) {
		throw new Error("Failed to ensure supply list");
	}

	const telemetryWithList = {
		...(telemetryContext ?? {
			trigger: "dashboard_grocery_action_update_list",
		}),
		organizationId,
		listId: supplyListData.id,
	};

	const listBeforeSync = await getSupplyListById(
		env.DB,
		organizationId,
		supplyListData.id,
	);
	if (!listBeforeSync) throw new Error("List retrieval failed");

	const idsToClear = await getUnpurchasedSupplyItemIdsToClear(
		d1,
		supplyListData.id,
	);
	const idsToClearSet = new Set(idsToClear);
	const existingItems = (listBeforeSync.items ?? []).filter(
		(item) => !idsToClearSet.has(item.id),
	);

	const snoozeKeys = await getActiveSnoozeKeys(d1, organizationId);

	const [mealResult, cargoContributions] = await Promise.all([
		buildMealContributions(
			env,
			organizationId,
			allIngredients,
			existingItems,
			snoozeKeys,
			unitMode,
		),
		buildCargoContributions(env, organizationId, snoozeKeys),
	]);
	const mealContributions = mealResult.contributions;
	const coveredByCargo = mealResult.coveredByCargo;

	const merged = mergeContributionsByKey([
		...mealContributions,
		...cargoContributions,
		...extraCargo,
	]);
	const itemsToInsert = contributionsToSupplyRows(
		supplyListData.id,
		merged,
		unitMode,
	);

	const lineDiff = diffSupplyRows(
		(listBeforeSync.items ?? []).map(supplyItemToDiffLine),
		[
			...existingItems.map(supplyItemToDiffLine),
			...itemsToInsert.map(supplyItemToDiffLine),
		],
	);
	const aggregatedCount =
		allIngredients.length > 0
			? aggregateIngredients(allIngredients, unitMode).length
			: 0;
	const skippedCount = Math.max(0, aggregatedCount - mealContributions.length);

	const rowsPerInsert = D1_MAX_SUPPLY_ROWS_PER_STATEMENT;

	// biome-ignore lint/suspicious/noExplicitAny: Drizzle batch types are complex
	const deleteWrites: Array<{ bindCount: number; value: any }> = [];

	for (const idChunk of chunkArray(idsToClear, D1_SAFE_BOUND_PARAMS)) {
		deleteWrites.push({
			bindCount: idChunk.length,
			value: d1.delete(supplyItem).where(inArray(supplyItem.id, idChunk)),
		});
	}

	for (const batch of packByBindBudget(deleteWrites)) {
		trackD1BatchSize("materializeSupplyFromSelections", batch.length, {
			organizationRef: organizationId,
		});
		await retryOnD1Contention(async () => {
			// biome-ignore lint/suspicious/noExplicitAny: Drizzle batch types are complex
			await d1.batch(batch as [any, ...any[]]);
		});
	}

	// Each multi-row INSERT runs alone so batch-wide variable counting cannot
	// combine dense inserts. Row budget uses SUPPLY_ITEM_INSERT_COLUMNS.
	for (const insertChunk of chunkArray(itemsToInsert, rowsPerInsert)) {
		const insertStmt = d1.insert(supplyItem).values(insertChunk);
		trackD1BatchSize("materializeSupplyFromSelections", 1, {
			organizationRef: organizationId,
		});
		// Do not retry inserts: a timeout after commit would duplicate rows.
		// biome-ignore lint/suspicious/noExplicitAny: Drizzle batch types are complex
		await d1.batch([insertStmt] as [any, ...any[]]);
	}

	if (idsToClear.length > 0 || itemsToInsert.length > 0) {
		const touchStmt = d1
			.update(supplyList)
			.set({ updatedAt: new Date() })
			.where(eq(supplyList.id, supplyListData.id));
		trackD1BatchSize("materializeSupplyFromSelections", 1, {
			organizationRef: organizationId,
		});
		await retryOnD1Contention(async () => {
			// biome-ignore lint/suspicious/noExplicitAny: Drizzle batch types are complex
			await d1.batch([touchStmt] as [any, ...any[]]);
		});
	}

	const list = await getSupplyListById(
		env.DB,
		organizationId,
		supplyListData.id,
	);
	if (!list) throw new Error("List retrieval failed");

	emitSupplySyncInfo("supply_sync.materialize.success", telemetryWithList, {
		duration_ms: Date.now() - startedAtMs,
		meals_processed_count: mealsProcessed,
		ingredient_rows_count: allIngredients.length,
		meal_contribution_count: mealContributions.length,
		cargo_contribution_count: cargoContributions.length,
		merged_row_count: merged.length,
		added_items_count: lineDiff.newLines,
		new_lines: lineDiff.newLines,
		removed_lines: lineDiff.removedLines,
		changed_lines: lineDiff.changedLines,
		covered_by_cargo: coveredByCargo,
		skipped_items_count: Math.max(0, skippedCount),
	});

	emitSupplySyncInfo("supply_sync.cargo_restock.success", telemetryWithList, {
		selection_count: cargoContributions.length,
		added_items_count: cargoContributions.length,
		skipped_items_count: 0,
	});

	return {
		list,
		summary: {
			newLines: lineDiff.newLines,
			removedLines: lineDiff.removedLines,
			changedLines: lineDiff.changedLines,
			coveredByCargo,
			addedItems: lineDiff.newLines,
			skippedItems: Math.max(0, skippedCount),
			mealsProcessed,
			totalIngredients: allIngredients.length,
		},
	};
}

/**
 * Creates/updates the Supply list from a UNIFIED list of:
 *   - All Manifest current-week entries (each occurrence counts)
 *   - Plus Galley selections whose mealId does NOT appear in the Manifest week
 *     (prevents double-counting when a user plans a meal AND marks it in Galley)
 *   - Plus Cargo restock selections (active_cargo_selection)
 */
async function cargoPlanLineContributions(
	d1: ReturnType<typeof drizzle>,
	organizationId: string,
	window: { startDate: string; endDate: string },
): Promise<SupplyContribution[]> {
	const [plan] = await d1
		.select({ id: mealPlan.id })
		.from(mealPlan)
		.where(
			and(
				eq(mealPlan.organizationId, organizationId),
				eq(mealPlan.isArchived, false),
			),
		)
		.limit(1);
	if (!plan) return [];
	const rows = await d1
		.select({
			cargoId: manifestCargoLine.cargoId,
			quantity: manifestCargoLine.quantity,
			unit: manifestCargoLine.unit,
			name: cargo.name,
			domain: cargo.domain,
		})
		.from(manifestCargoLine)
		.innerJoin(cargo, eq(cargo.id, manifestCargoLine.cargoId))
		.where(
			and(
				eq(manifestCargoLine.planId, plan.id),
				isNull(manifestCargoLine.cookedAt),
				gte(manifestCargoLine.date, window.startDate),
				lte(manifestCargoLine.date, window.endDate),
				eq(cargo.organizationId, organizationId),
			),
		);
	return rows.map((row) => {
		const unit = toSupportedUnit(row.unit ?? "unit");
		const base = computeBaseFields(row.quantity, unit, row.name);
		return {
			name: row.name,
			normalizedName: normalizeForCargoDedup(row.name),
			baseQuantity: base.baseQuantity,
			baseUnit: base.baseUnit as BaseUnit,
			domain: row.domain ?? "food",
			sourceOrigins: ["cargo"],
			sourceMealIds: [],
			sourceCargoId: row.cargoId,
		};
	});
}

export async function createSupplyListFromSelectedMeals(
	env: Env,
	organizationId: string,
	_listName?: string,
	telemetryContext?: SupplySyncTelemetryContext,
	unitMode: UnitDisplayMode = "metric",
	_userId?: string,
	includeCargoPlanLines = false,
): Promise<{
	list: ReturnType<typeof getSupplyListById> extends Promise<infer T>
		? T
		: never;
	summary: GenerationSummary;
}> {
	const startedAtMs = Date.now();
	const telemetry = telemetryContext
		? { ...telemetryContext, organizationId }
		: undefined;

	try {
		return await withSupplySyncLock(env.RATION_KV, organizationId, async () => {
			const d1 = drizzle(env.DB);

			emitSupplySyncInfo(
				"supply_sync.create_selected.start",
				telemetry ?? {
					trigger: "dashboard_grocery_action_update_list",
					organizationId,
				},
			);

			const mealsQueryStartedAtMs = Date.now();

			const orgMetadata = await getOrganizationMetadata(env.DB, organizationId);
			const manifestWindow = resolveSupplyManifestWindow(orgMetadata);

			// Step 1a: Get Manifest occurrences in the org supply planning window
			const manifestOccurrences = await getManifestWeekMealsForSupply(
				env.DB,
				organizationId,
				manifestWindow,
			);

			// Step 1b: Get Galley selections
			const galleyRows = await d1
				.select({
					mealId: activeMealSelection.mealId,
					servingsOverride: activeMealSelection.servingsOverride,
				})
				.from(activeMealSelection)
				.where(eq(activeMealSelection.organizationId, organizationId));

			// Step 1c: Dedupe — exclude Galley selections already in Manifest
			const manifestMealIds = new Set(manifestOccurrences.map((m) => m.mealId));
			const galleySelections = galleyRows.filter(
				(g) => !manifestMealIds.has(g.mealId),
			);

			// Step 1d: Unified list (manifest occurrences + deduped galley)
			const unified: Array<{
				mealId: string;
				servingsOverride: number | null;
				supplyOrigin: MealSupplyOrigin;
			}> = [
				...manifestOccurrences.map((m) => ({
					mealId: m.mealId,
					servingsOverride: m.servingsOverride,
					supplyOrigin: "manifest" as const,
				})),
				...galleySelections.map((g) => ({
					mealId: g.mealId,
					servingsOverride: g.servingsOverride,
					supplyOrigin: "galley" as const,
				})),
			];

			const mealsQueryDurationMs = Date.now() - mealsQueryStartedAtMs;

			const ingredientQueryStartedAtMs = Date.now();
			const allIngredients = await buildIngredientRowsFromOccurrences(
				d1,
				organizationId,
				unified,
			);
			const ingredientQueryDurationMs = Date.now() - ingredientQueryStartedAtMs;

			const extraCargo = includeCargoPlanLines
				? await cargoPlanLineContributions(d1, organizationId, manifestWindow)
				: [];

			const syncResult = await materializeSupplyFromSelections(
				env,
				organizationId,
				allIngredients,
				unified.length,
				telemetry,
				unitMode,
				extraCargo,
			);

			emitSupplySyncInfo(
				"supply_sync.create_selected.success",
				telemetry ?? {
					trigger: "dashboard_grocery_action_update_list",
					organizationId,
				},
				{
					duration_ms: Date.now() - startedAtMs,
					meals_selected_count: unified.length,
					ingredient_rows_count: allIngredients.length,
					meals_query_duration_ms: mealsQueryDurationMs,
					ingredients_query_duration_ms: ingredientQueryDurationMs,
					source: "manifest_and_selection",
					manifest_occurrence_count: manifestOccurrences.length,
					galley_selection_count: galleySelections.length,
					added_items_count: syncResult.summary.addedItems,
					new_lines: syncResult.summary.newLines,
					removed_lines: syncResult.summary.removedLines,
					changed_lines: syncResult.summary.changedLines,
					covered_by_cargo: syncResult.summary.coveredByCargo,
				},
			);

			return syncResult;
		});
	} catch (error) {
		emitSupplySyncError(
			"supply_sync.create_selected.error",
			telemetry ?? {
				trigger: "dashboard_grocery_action_update_list",
				organizationId,
			},
			error,
			{
				duration_ms: Date.now() - startedAtMs,
			},
		);
		throw error;
	}
}

function supplyRowToDockedReconcile(
	row: typeof supplyItem.$inferSelect,
	quantityOverride?: number,
	unitOverride?: string,
): DockedSupplyItemForReconcile {
	const quantity = quantityOverride ?? row.quantity;
	const unit = unitOverride ?? row.unit;
	const base = effectiveBaseFields(
		quantity,
		unit,
		row.baseQuantity ?? quantity,
		row.baseUnit ?? unit,
		row.name,
	);
	return {
		name: row.name,
		domain: row.domain ?? "food",
		quantity,
		unit,
		baseQuantity: base.baseQuantity,
		baseUnit: base.baseUnit,
		sourceCargoId: row.sourceCargoId,
		sourceOrigins: row.sourceOrigins,
	};
}

/** Options for supply list mutations that may re-sync from manifest selections. */
export type SupplyListOperationOptions = {
	unitMode?: UnitDisplayMode;
	userId?: string;
	/** Request-scoped Flagship context for nutrition on dock/ingest. */
	flagContext?: FlagshipEvaluationContext;
};

/** Re-sync supply and reconcile cargo restock toggles after docking to Cargo. */
export async function reconcileSupplyAfterDock(
	env: Env,
	organizationId: string,
	dockedItems: DockedSupplyItemForReconcile[],
	options: SupplyListOperationOptions = {},
): Promise<{
	cargoSelectionsCleared: number;
	cargoSelectionsReduced: number;
}> {
	const unitMode = options.unitMode ?? "metric";
	const includeCargoPlanLines = options.flagContext
		? await isPlanFuelActionsEnabled(env, options.flagContext)
		: false;
	return retryOnD1Contention(async () => {
		const cargoResult = await fulfillCargoSelectionsFromDockedSupplyItems(
			env.DB,
			organizationId,
			dockedItems,
		);

		await createSupplyListFromSelectedMeals(
			env,
			organizationId,
			undefined,
			{
				trigger: "dashboard_grocery_action_update_list",
				organizationId,
			},
			unitMode,
			options.userId,
			includeCargoPlanLines,
		);

		return {
			cargoSelectionsCleared: cargoResult.cleared,
			cargoSelectionsReduced: cargoResult.reduced,
		};
	});
}

/**
 * Docks purchased items from the list into cargo and removes them from the list.
 * `dock.itemIds` (Chef 1.12.0 item 12) limits the dock to those bought Supply
 * Items; ids that are not bought items on this list are returned in
 * `skippedItemIds` and left alone.
 */
export type CompleteSupplyDockOptions = {
	itemIds?: readonly string[];
	/**
	 * Idempotency key (Chef 1.12.1 finding 1). A retry with the same key
	 * returns the first reply with `replayed: true` and docks nothing.
	 */
	operationKey?: string;
	/**
	 * Worker `ctx.waitUntil`. When set, USDA nutrition for new lines and
	 * merge targets without nutrition is looked up after the dock commits
	 * (`nutritionOutcome: { status: "pending" }` in the reply), and vector
	 * upserts run in the background.
	 */
	waitUntil?: (promise: Promise<unknown>) => void;
};

export async function completeSupplyList(
	env: Env,
	organizationId: string,
	listId: string,
	options: SupplyListOperationOptions = {},
	dock: CompleteSupplyDockOptions = {},
) {
	const d1 = drizzle(env.DB);
	const list = await loadSupplyListRow(env.DB, organizationId, listId);
	if (!list) throw new SupplyListNotFoundError();
	const state = resolveSupplyListState(list);
	if (!canDockSupplyList(state)) {
		throw new InvalidListStateError(state, LIVE_ONLY_DOCK_MESSAGE);
	}
	const operationKey = dock.operationKey;
	const keyFields = operationKey ? { operationKey } : {};

	// 0. A retry with the same key returns the first reply (F1).
	if (operationKey) {
		const replay = await readDockReplay<Record<string, unknown>>(
			env.DB,
			organizationId,
			operationKey,
		);
		if (replay.found) return dockReplayResult(replay.result, operationKey);
	}

	// 1. Get purchased items
	const allPurchased = await d1
		.select()
		.from(supplyItem)
		.where(
			and(eq(supplyItem.listId, listId), eq(supplyItem.isPurchased, true)),
		);
	const wanted = dock.itemIds ? new Set(dock.itemIds) : null;
	const purchasedItems = wanted
		? allPurchased.filter((item) => wanted.has(item.id))
		: allPurchased;
	const skippedItemIds = wanted
		? [...wanted].filter((id) => !purchasedItems.some((item) => item.id === id))
		: [];

	if (purchasedItems.length === 0) {
		return {
			docked: 0,
			created: 0,
			message: "No purchased items to dock",
			...(wanted ? { skippedItemIds } : {}),
			...keyFields,
		};
	}

	// 2. Dock them (shared dock rules for web, iOS, MCP and Copilot, #9) in
	// one D1 batch with the claim rows and the Supply clear (F1).
	const appliedAt = new Date();
	const claimRows = purchasedItems.map((item) => ({
		id: crypto.randomUUID(),
		organizationId,
		listId,
		operationId: dockItemClaimId(item.id),
		operationType: DOCK_ITEM_CLAIM_TYPE,
		appliedAt,
		resultJson: null,
	}));
	const before: unknown[] = chunkArray(
		claimRows,
		DOCK_CLAIM_ROWS_PER_INSERT,
	).map((chunk) => d1.insert(supplyOperation).values(chunk));
	const deleteOps = chunkArray(purchasedItems, D1_MAX_BOUND_PARAMS - 1).map(
		(chunk) =>
			d1.delete(supplyItem).where(
				and(
					eq(supplyItem.listId, listId),
					inArray(
						supplyItem.id,
						chunk.map((item) => item.id),
					),
				),
			),
	);
	const deferNutrition = Boolean(dock.waitUntil);
	let results: Awaited<ReturnType<typeof dockSupplyItems>>;
	try {
		results = await dockSupplyItems(env, organizationId, purchasedItems, {
			userId: options.userId,
			flagContext: options.flagContext,
			waitUntil: dock.waitUntil,
			deferNutrition,
			atomicWith: {
				before,
				after: (summary) => [
					...(operationKey
						? [
								d1.insert(supplyOperation).values({
									id: crypto.randomUUID(),
									organizationId,
									listId,
									operationId: dockOperationId(operationKey),
									operationType: DOCK_OPERATION_TYPE,
									appliedAt,
									resultJson: JSON.stringify(
										dockedReply(summary, wanted ? skippedItemIds : null),
									),
								}),
							]
						: []),
					...deleteOps,
				],
			},
		});
	} catch (error) {
		if (!isUniqueConstraintError(error)) throw error;
		// Another request docked these first; nothing of ours landed.
		if (operationKey) {
			const replay = await readDockReplay<Record<string, unknown>>(
				env.DB,
				organizationId,
				operationKey,
			);
			if (replay.found) return dockReplayResult(replay.result, operationKey);
		}
		throw new SupplyDockConflictError();
	}

	// 3. Nutrition lookups for new lines run after the commit (F1).
	if (deferNutrition && dock.waitUntil) {
		const pendingCargoIds = results.items.flatMap((item) => {
			if (item.status === "created" && item.created) {
				return item.nutritionOutcome?.status === "pending"
					? [item.created.id]
					: [];
			}
			return item.mergedInto ? [item.mergedInto.id] : [];
		});
		if (pendingCargoIds.length > 0) {
			dock.waitUntil(
				resolveDockedCargoNutrition(
					env,
					organizationId,
					pendingCargoIds,
					resolveCargoNutritionFlagContext(env, options),
					{ userId: options.userId },
				).catch((error) =>
					log.error("[Supply] deferred dock nutrition failed", {
						error: String(error),
					}),
				),
			);
		}
	}

	// 4. Reconcile restock toggles and rebuild Supply. The dock has already
	// committed, so a failure here is reported, not thrown (a throw would
	// invite a retry of a dock that already happened).
	const dockedForReconcile = purchasedItems.map((item) =>
		supplyRowToDockedReconcile(item),
	);
	let reconcileResult = {
		cargoSelectionsCleared: 0,
		cargoSelectionsReduced: 0,
	};
	let supplyResyncFailed = false;
	try {
		reconcileResult = await reconcileSupplyAfterDock(
			env,
			organizationId,
			dockedForReconcile,
			options,
		);
	} catch (error) {
		supplyResyncFailed = true;
		log.error("[Supply] reconcile after dock failed", {
			error: String(error),
		});
	}

	const reply = {
		...dockedReply(results, wanted ? skippedItemIds : null),
		cargoSelectionsCleared: reconcileResult.cargoSelectionsCleared,
		cargoSelectionsReduced: reconcileResult.cargoSelectionsReduced,
		...(supplyResyncFailed ? { supplyResyncFailed: true } : {}),
		...keyFields,
	};

	// 5. Store the whole reply for replays (carry-over item 2). The row was
	// written in the dock batch before reconcile ran; this adds the
	// reconcile counts. It stays a superset of the batch's JSON, so older
	// code still reads it. If this write fails, a replay returns the batch's
	// copy.
	if (operationKey) {
		try {
			await d1
				.update(supplyOperation)
				.set({ resultJson: JSON.stringify(reply) })
				.where(
					and(
						eq(supplyOperation.organizationId, organizationId),
						eq(supplyOperation.operationId, dockOperationId(operationKey)),
						eq(supplyOperation.operationType, DOCK_OPERATION_TYPE),
					),
				);
		} catch (error) {
			log.error("[Supply] storing the dock reply for replays failed", {
				error: String(error),
			});
		}
	}

	return reply;
}

/** Rows per claim insert: 7 columns each, under D1's 100 bound parameters. */
const DOCK_CLAIM_ROWS_PER_INSERT = 14;

function dockedReply(results: DockSummary, skippedItemIds: string[] | null) {
	return {
		docked: results.updated + results.created,
		summary: { updated: results.updated, created: results.created },
		/** Where each Supply Item went: mergedInto {id, name} or created {id, name}. */
		items: results.items,
		message: undefined,
		...(skippedItemIds ? { skippedItemIds } : {}),
	};
}

/**
 * The first reply for this key, exactly as it was sent, plus
 * `replayed: true` (carry-over item 2). Nothing was docked again.
 */
function dockReplayResult(
	stored: Record<string, unknown> | null,
	operationKey: string,
) {
	if (!stored) {
		return {
			docked: 0,
			message:
				"Already docked with this operationKey; nothing was docked again.",
			replayed: true as const,
			operationKey,
		};
	}
	return { ...stored, replayed: true as const, operationKey };
}

export type SupplyScanCompleteInput = {
	scanItemId: string;
	supplyItemId: string | null;
	dock: {
		name: string;
		quantity: number;
		unit: string;
		domain: string;
		tags?: string[];
		expiresAt?: string;
		mergeTargetId?: string;
		nutrition?: AnyNutritionSnapshot | null;
	};
	updateSupply?: { quantity: number; unit: string };
};

/**
 * Docks receipt-selected items to Cargo and reconciles linked supply rows.
 */
export async function completeSupplyFromScan(
	env: Env,
	organizationId: string,
	listId: string,
	pairs: SupplyScanCompleteInput[],
	options: SupplyListOperationOptions = {},
) {
	if (pairs.length === 0) {
		return { docked: 0, supplyUpdated: 0, supplyRemoved: 0 };
	}

	const d1 = drizzle(env.DB);

	const [list] = await d1
		.select({ id: supplyList.id })
		.from(supplyList)
		.where(
			and(
				eq(supplyList.id, listId),
				eq(supplyList.organizationId, organizationId),
			),
		)
		.limit(1);

	if (!list) throw new Error("Supply list not found or unauthorized");

	const linkedIds = pairs
		.map((p) => p.supplyItemId)
		.filter((id): id is string => Boolean(id));
	const linkedRows =
		linkedIds.length > 0
			? await chunkedQuery(linkedIds, (chunk) =>
					d1
						.select()
						.from(supplyItem)
						.where(
							and(eq(supplyItem.listId, listId), inArray(supplyItem.id, chunk)),
						),
				)
			: [];
	const rowById = new Map(linkedRows.map((row) => [row.id, row]));

	const dockInputs = pairs.map((p) => ({
		sourceCargoId: p.supplyItemId
			? (rowById.get(p.supplyItemId)?.sourceCargoId ?? null)
			: null,
		name: p.dock.name,
		quantity: p.dock.quantity,
		unit: toSupportedUnit(p.dock.unit) as SupportedUnit,
		domain: p.dock.domain as (typeof ITEM_DOMAINS)[number],
		tags: p.dock.tags ?? [],
		expiresAt: p.dock.expiresAt
			? (parseDockExpiresAt(p.dock.expiresAt) ?? undefined)
			: undefined,
		mergeTargetId: p.dock.mergeTargetId,
		...(p.dock.nutrition != null
			? { nutrition: projectNutritionSnapshotToLegacy(p.dock.nutrition) }
			: {}),
	}));

	const ingestResults = await ingestCargoItems(
		env,
		organizationId,
		dockInputs,
		{
			strictMergeTarget: false,
			userId: options.userId,
			flagContext: options.flagContext,
			// Same server policy as cargo photo scan_review confirm.
			allowAiNutritionEstimate: true,
			// Same dock rules as completeSupplyList (#9). A reviewed
			// mergeTargetId still wins over name matching.
			dockMatching: true,
		},
	);

	// All-or-nothing: never soft-succeed with docked:0 or clear supply on capacity miss.
	const hasCapacityError = ingestResults.some(
		(r) => r.status === "capacity_exceeded",
	);
	if (hasCapacityError) {
		const capacity = await checkCapacity(
			env,
			organizationId,
			"cargo",
			dockInputs.length,
		);
		assertCargoIngestCapacity(ingestResults, capacity);
	}

	let updated = 0;
	let created = 0;
	for (const r of ingestResults) {
		if (r.status === "merged") updated += 1;
		else if (r.status === "created") created += 1;
	}
	const ingestResult = { updated, created };

	const dockedForReconcile: DockedSupplyItemForReconcile[] = [];
	for (const pair of pairs) {
		if (!pair.supplyItemId) continue;
		const row = rowById.get(pair.supplyItemId);
		if (!row) continue;
		dockedForReconcile.push(
			supplyRowToDockedReconcile(row, pair.dock.quantity, pair.dock.unit),
		);
	}

	const reconcileResult = await reconcileSupplyAfterDock(
		env,
		organizationId,
		dockedForReconcile,
		options,
	);

	const ledgerOps = pairs.map((p) =>
		d1.insert(ledger).values({
			organizationId,
			amount: 0,
			reason: `dock: ${p.dock.name} (+${p.dock.quantity} ${p.dock.unit})`,
		}),
	);

	const dockEvents = pairs.map((p, index) => {
		const ingest = ingestResults[index];
		return buildSupplyDockedEvent({
			organizationId,
			itemName: p.dock.name,
			quantity: p.dock.quantity,
			unit: p.dock.unit,
			domain: p.dock.domain,
			cargoId: ingest?.item?.id ?? ingest?.mergedInto?.id ?? null,
			source: "web",
		});
	});
	const { budgeted: eventBudgeted } = buildKitchenEventInserts(d1, dockEvents);

	// biome-ignore lint/suspicious/noExplicitAny: Drizzle batch types are complex
	const budgeted: Array<{ bindCount: number; value: any }> = [
		...ledgerOps.map((stmt) => ({ bindCount: 4, value: stmt })),
		...eventBudgeted,
	];
	let supplyUpdated = 0;
	const removeIds = new Set<string>();

	for (const pair of pairs) {
		if (!pair.supplyItemId) continue;
		removeIds.add(pair.supplyItemId);
		if (pair.updateSupply) {
			supplyUpdated++;
			budgeted.push({
				// id + listId + 3 SET fields
				bindCount: 5,
				value: d1
					.update(supplyItem)
					.set({
						quantity: pair.updateSupply.quantity,
						unit: pair.updateSupply.unit,
						isPurchased: true,
					})
					.where(
						and(
							eq(supplyItem.id, pair.supplyItemId),
							eq(supplyItem.listId, listId),
						),
					),
			});
		}
	}

	for (const itemId of removeIds) {
		budgeted.push({
			bindCount: 2,
			value: d1
				.delete(supplyItem)
				.where(and(eq(supplyItem.id, itemId), eq(supplyItem.listId, listId))),
		});
	}

	budgeted.push({
		bindCount: 2,
		value: d1
			.update(supplyList)
			.set({ updatedAt: new Date() })
			.where(eq(supplyList.id, listId)),
	});

	for (const batch of packByBindBudget(budgeted)) {
		// biome-ignore lint/suspicious/noExplicitAny: Drizzle batch types are complex
		await d1.batch(batch as [any, ...any[]]);
	}

	return {
		docked: ingestResult.updated + ingestResult.created,
		items: summarizeDockedItems(
			pairs.map((p) => p.dock),
			ingestResults,
		),
		supplyUpdated,
		supplyRemoved: removeIds.size,
		cargoSelectionsCleared: reconcileResult.cargoSelectionsCleared,
		cargoSelectionsReduced: reconcileResult.cargoSelectionsReduced,
	};
}
