import {
	and,
	asc,
	desc,
	eq,
	gt,
	gte,
	inArray,
	isNotNull,
	lt,
	lte,
	or,
	sql,
} from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { z } from "zod";
import {
	cargo,
	cargoTag,
	ledger,
	type supplyItem,
	tag as tagTable,
} from "../db/schema";
import {
	assertCargoIngestCapacity,
	CapacityExceededError,
	checkCapacity,
} from "./capacity.server";
import { clearSupplyItemCargoRefs } from "./cargo-delete.server";
import { type CargoIndexRow, fetchOrgCargoIndex } from "./cargo-index.server";
import { isExpiredOnUtcCalendar } from "./cargo-utils";
import type { ParsedCsvItem } from "./csv-parser";
import { ITEM_DOMAINS } from "./domain";
import {
	buildCargoJettisonedEvent,
	buildKitchenEventInserts,
	buildSupplyDockedEvent,
} from "./kitchen-events.server";
import { log } from "./logging.server";
import {
	normalizeForCargoDedup,
	normalizeForMatch,
	vectorHitDisagreesOnCut,
} from "./matching";
import { pruneUserMatchDecisions } from "./nutrition/match-ledger.server";
import {
	areIngredientUnitsCompatible,
	convertForIngredient,
} from "./present-quantity";
import {
	chunkArray,
	chunkedQuery,
	D1_MAX_BOUND_PARAMS,
	D1_MAX_TAG_ROWS_PER_STATEMENT,
	packByBindBudget,
} from "./query-utils.server";
import type { KitchenEventSource } from "./schemas/kitchen-events";
import { TagSlugsInputSchema } from "./schemas/tag";
import { UnitSchema } from "./schemas/units";
import { trackD1BatchSize, trackWriteOperation } from "./telemetry.server";
import {
	getUnitMultiplier,
	normalizeUnitAlias,
	type SupportedUnit,
	toSupportedUnit,
} from "./units";
import {
	deleteCargoVectors,
	fillMissingCargoVectors,
	findSimilarCargoBatch,
	SIMILARITY_THRESHOLDS,
	upsertCargoVector,
	upsertCargoVectors,
} from "./vector.server";

export {
	calculateInventoryStatus,
	normalizeForCargoKey,
} from "./cargo-utils";

export {
	getCargoTagIndex,
	getOrganizationTagSlugs as getCargoTags,
	getTagsForCargoIds,
	setCargoTags,
} from "./tags.server";

import { computeBaseFields } from "./base-quantity";
import {
	addUtcDays,
	calculateInventoryStatus,
	getExpiredCargoBounds,
	getExpiringCargoBounds,
	getUtcTodayISO,
	normalizeForCargoKey,
	parseUtcDateISO,
} from "./cargo-utils";
import type { FlagshipEvaluationContext } from "./feature-flags/context.server";
import { buildSystemFlagContext } from "./feature-flags/context.server";
import { isFeatureEnabled } from "./feature-flags/flags.server";
import { normalizeCargoQuantity } from "./format-quantity";
import type { CargoNutritionOutcome } from "./nutrition/cargo-nutrition.server";
import { writeCargoNutritionOutcome } from "./nutrition/cargo-nutrition-outcome.server";
import {
	NUTRITION_MEAL_RECOMPUTE_CONCURRENCY,
	NUTRITION_RESOLVE_CONCURRENCY,
} from "./nutrition/constants";
import { mapWithConcurrency } from "./nutrition/map-concurrency";
import {
	cargoPackageSizeChanged,
	resolveOverrideEditBasis,
	scaleCargoNutritionToPackage,
} from "./nutrition/package-scale";
import {
	maybeResolveCargoNutrition,
	recomputeMealsAffectedByCargoNutrition,
} from "./nutrition/persist.server";
import type { NutritionSnapshot } from "./nutrition/types";
import { bumpReadinessCacheVersions } from "./readiness-cache.server";
import {
	convertDockQuantitySameFamily,
	type DockMatchedBy,
	findDockContainedMatch,
	refuseDockFuzzyMerge,
} from "./supply-dock-match";

/** Vector hits fetched per docked name; ghosts of deleted lines are skipped. */
const DOCK_VECTOR_TOP_K = 5;

import { dedupeTagSlugs, type TagRecord, uniqueTagSlugs } from "./tags";
import { getTagsForCargoIds, resolveTagIds, setCargoTags } from "./tags.server";

const CargoItemBaseSchema = z.object({
	name: z
		.string()
		.min(1, "Name is required")
		.transform((v) => v.toLowerCase()),
	quantity: z.coerce.number().min(0, "Quantity cannot be negative"), // coerce handles string->number from forms
	unit: UnitSchema,
	domain: z.enum(ITEM_DOMAINS).default("food"),
	tags: TagSlugsInputSchema,
	// null = clear expiry; omit/undefined = leave unchanged on partial updates.
	// null must come first — z.coerce.date() accepts null as epoch (1970-01-01).
	expiresAt: z.union([z.null(), z.coerce.date()]).optional(),
	/**
	 * Optional nutrition override (nutrition-engine). `null` clears.
	 * Ignored server-side when nutrition-engine is off.
	 */
	nutrition: z
		.union([
			z.null(),
			z.object({
				source: z.literal("user_override").default("user_override"),
				confidence: z.number().min(0).max(1).default(1),
				verified: z.boolean().default(true),
				per100g: z
					.object({
						energyKcal: z.number(),
						proteinG: z.number(),
						fatG: z.number(),
						carbG: z.number(),
						fiberG: z.number().nullable(),
						sugarG: z.number().nullable(),
						satFatG: z.number().nullable(),
						sodiumMg: z.number().nullable(),
						saltG: z.number().nullable(),
					})
					.nullable()
					.optional(),
				perServing: z
					.object({
						energyKcal: z.number(),
						proteinG: z.number(),
						fatG: z.number(),
						carbG: z.number(),
						fiberG: z.number().nullable(),
						sugarG: z.number().nullable(),
						satFatG: z.number().nullable(),
						sodiumMg: z.number().nullable(),
						saltG: z.number().nullable(),
					})
					.nullable()
					.optional(),
				fdcId: z.number().int().nullable().optional(),
				description: z.string().nullable().optional(),
			}),
		])
		.optional(),
});

export const CargoItemSchema = CargoItemBaseSchema.transform((data) => ({
	...data,
	quantity: normalizeCargoQuantity(data.quantity, data.unit),
	tags: dedupeTagSlugs(data.tags),
}));

export const PartialCargoItemSchema = CargoItemBaseSchema.partial();

export type CargoItemInput = z.infer<typeof CargoItemSchema>;
export type CargoItemUpdateInput = Partial<CargoItemInput>;

/**
 * Fetch inventory items for a specific organization.
 * Ordered by creation date descending (newest first).
 *
 * Pagination: pass `limit` and `offset` for page/cursor-based loading.
 * Omit both to fetch all rows (needed by exports, scan dedup, and supply matching).
 */
export async function getCargo(
	db: D1Database,
	organizationId: string,
	domain?: (typeof ITEM_DOMAINS)[number],
	options?: { limit?: number; offset?: number },
) {
	const d1 = drizzle(db);
	const conditions = [eq(cargo.organizationId, organizationId)];

	if (domain) {
		conditions.push(eq(cargo.domain, domain));
	}

	let query = d1
		.select()
		.from(cargo)
		.where(and(...conditions))
		.orderBy(desc(cargo.createdAt))
		.$dynamic();

	if (options?.limit !== undefined) {
		query = query.limit(options.limit);
	}
	if (options?.offset !== undefined) {
		query = query.offset(options.offset);
	}

	return await query;
}

export type CargoPageSortBy = "createdAt" | "expiresAt";

export type CargoPageCursor =
	| { sortBy: "createdAt"; createdAt: Date; id: string }
	| { sortBy: "expiresAt"; expiresAt: Date; id: string };

/**
 * Cursor-paginated cargo fetch.
 *
 * Default order: `(createdAt desc, id asc)`.
 * With `sortBy: "expiresAt"`: `(expiresAt asc, id asc)` — items without expiry are omitted.
 * Optional `nameContains` (case-insensitive substring) and `tag` (one tag slug
 * in this kitchen) narrow the page. Callers that omit them get the old query.
 */
export async function getCargoPage(
	db: D1Database,
	organizationId: string,
	options: {
		limit: number;
		cursor?: CargoPageCursor | null;
		domain?: (typeof ITEM_DOMAINS)[number];
		expiresBefore?: string;
		expiresAfter?: string;
		sortBy?: CargoPageSortBy;
		nameContains?: string;
		tag?: string;
	},
) {
	const d1 = drizzle(db);
	const sortBy = options.sortBy ?? "createdAt";
	const conditions = [eq(cargo.organizationId, organizationId)];
	if (options.domain) {
		conditions.push(eq(cargo.domain, options.domain));
	}
	const nameNeedle = options.nameContains?.trim().toLowerCase();
	if (nameNeedle) {
		conditions.push(sql`instr(lower(${cargo.name}), ${nameNeedle}) > 0`);
	}
	const tagSlug = options.tag?.trim().toLowerCase();
	if (tagSlug) {
		conditions.push(
			inArray(
				cargo.id,
				d1
					.select({ cargoId: cargoTag.cargoId })
					.from(cargoTag)
					.innerJoin(tagTable, eq(tagTable.id, cargoTag.tagId))
					.where(
						and(
							eq(tagTable.organizationId, organizationId),
							eq(tagTable.slug, tagSlug),
						),
					),
			),
		);
	}
	if (options.expiresBefore) {
		conditions.push(
			isNotNull(cargo.expiresAt),
			lte(cargo.expiresAt, parseUtcDateISO(options.expiresBefore)),
		);
	}
	if (options.expiresAfter) {
		conditions.push(
			isNotNull(cargo.expiresAt),
			gte(cargo.expiresAt, parseUtcDateISO(options.expiresAfter)),
		);
	}

	if (sortBy === "expiresAt") {
		conditions.push(isNotNull(cargo.expiresAt));
		const cursor = options.cursor;
		if (cursor?.sortBy === "expiresAt") {
			const cursorClause = or(
				gt(cargo.expiresAt, cursor.expiresAt),
				and(eq(cargo.expiresAt, cursor.expiresAt), gt(cargo.id, cursor.id)),
			);
			if (cursorClause) conditions.push(cursorClause);
		} else if (cursor?.sortBy === "createdAt") {
			// Mismatched cursor/sort — ignore cursor and start fresh
		}

		const rows = await d1
			.select()
			.from(cargo)
			.where(and(...conditions))
			.orderBy(asc(cargo.expiresAt), asc(cargo.id))
			.limit(options.limit + 1);

		const hasMore = rows.length > options.limit;
		const items = hasMore ? rows.slice(0, options.limit) : rows;
		const last = items[items.length - 1];
		const nextCursor =
			hasMore && last?.expiresAt
				? ({
						sortBy: "expiresAt" as const,
						expiresAt: last.expiresAt,
						id: last.id,
					} satisfies CargoPageCursor)
				: null;
		return { items, nextCursor };
	}

	if (options.cursor?.sortBy === "createdAt") {
		const cursorClause = or(
			lt(cargo.createdAt, options.cursor.createdAt),
			and(
				eq(cargo.createdAt, options.cursor.createdAt),
				gt(cargo.id, options.cursor.id),
			),
		);
		if (cursorClause) conditions.push(cursorClause);
	}

	const rows = await d1
		.select()
		.from(cargo)
		.where(and(...conditions))
		.orderBy(desc(cargo.createdAt), asc(cargo.id))
		.limit(options.limit + 1);

	const hasMore = rows.length > options.limit;
	const items = hasMore ? rows.slice(0, options.limit) : rows;
	const last = items[items.length - 1];
	const nextCursor =
		hasMore && last
			? ({
					sortBy: "createdAt" as const,
					createdAt: last.createdAt,
					id: last.id,
				} satisfies CargoPageCursor)
			: null;
	return { items, nextCursor };
}

/**
 * Count inventory items for an organization, optionally filtered by domain.
 * Used for pagination total.
 */
export async function getCargoCount(
	db: D1Database,
	organizationId: string,
	domain?: (typeof ITEM_DOMAINS)[number],
): Promise<number> {
	const d1 = drizzle(db);
	const conditions = [eq(cargo.organizationId, organizationId)];
	if (domain) {
		conditions.push(eq(cargo.domain, domain));
	}
	const [row] = await d1
		.select({ count: sql<number>`count(*)` })
		.from(cargo)
		.where(and(...conditions));
	return Number(row?.count ?? 0);
}

/**
 * Fetch a single cargo item by ID, scoped to the organization.
 */
export async function getCargoItem(
	db: D1Database,
	organizationId: string,
	cargoId: string,
) {
	const d1 = drizzle(db);
	const [item] = await d1
		.select()
		.from(cargo)
		.where(and(eq(cargo.organizationId, organizationId), eq(cargo.id, cargoId)))
		.limit(1);

	return item ?? null;
}

/** Case-insensitive exact cargo name within one kitchen. */
export async function findCargoByExactName(
	db: D1Database,
	organizationId: string,
	name: string,
) {
	const needle = name.trim().toLowerCase();
	if (!needle) return null;
	const d1 = drizzle(db);
	const [item] = await d1
		.select()
		.from(cargo)
		.where(
			and(
				eq(cargo.organizationId, organizationId),
				sql`lower(${cargo.name}) = ${needle}`,
			),
		)
		.limit(1);
	return item ?? null;
}

/**
 * Cargo rows whose name contains the query's longest word (case-insensitive),
 * for the lexical tier of search_ingredients (Chef 1.12.0 item 2). Callers
 * filter with `stockNamesAgree`; this only narrows the scan.
 */
export async function findCargoNameContainsCandidates(
	db: D1Database,
	organizationId: string,
	query: string,
	limit = 25,
) {
	const words = query
		.toLowerCase()
		.split(/[^\p{L}\p{N}]+/u)
		.filter((word) => word.length >= 2);
	const longest = words.sort((a, b) => b.length - a.length)[0];
	if (!longest) return [];
	const pattern = `%${longest.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
	const d1 = drizzle(db);
	return d1
		.select()
		.from(cargo)
		.where(
			and(
				eq(cargo.organizationId, organizationId),
				sql`lower(${cargo.name}) LIKE ${pattern} ESCAPE '\\'`,
			),
		)
		.limit(limit);
}

/**
 * Returns the IDs of the previous and next cargo items in the org-scoped list
 * (ordered by createdAt desc, id asc for tie-breaker).
 * Uses cursor-based queries; no pagination needed.
 */
export async function getAdjacentCargoIds(
	db: D1Database,
	organizationId: string,
	current: { id: string; createdAt: Date },
	filters: { domain?: string },
): Promise<{ prevId: string | null; nextId: string | null }> {
	const d1 = drizzle(db);
	const baseConditions = [eq(cargo.organizationId, organizationId)];
	if (
		filters.domain &&
		ITEM_DOMAINS.includes(filters.domain as (typeof ITEM_DOMAINS)[number])
	) {
		baseConditions.push(eq(cargo.domain, filters.domain));
	}
	const baseWhere = and(...baseConditions);

	// Prev: item with (createdAt > current) OR (createdAt = current AND id < current) — newer in DESC list
	const prevQuery = d1
		.select({ id: cargo.id })
		.from(cargo)
		.where(
			and(
				baseWhere,
				or(
					gt(cargo.createdAt, current.createdAt),
					and(eq(cargo.createdAt, current.createdAt), lt(cargo.id, current.id)),
				),
			),
		)
		.orderBy(asc(cargo.createdAt), desc(cargo.id))
		.limit(1);

	// Next: item with (createdAt < current) OR (createdAt = current AND id > current) — older in DESC list
	const nextQuery = d1
		.select({ id: cargo.id })
		.from(cargo)
		.where(
			and(
				baseWhere,
				or(
					lt(cargo.createdAt, current.createdAt),
					and(eq(cargo.createdAt, current.createdAt), gt(cargo.id, current.id)),
				),
			),
		)
		.orderBy(desc(cargo.createdAt), asc(cargo.id))
		.limit(1);

	const [prevResult, nextResult] = await d1.batch([prevQuery, nextQuery]);
	return {
		prevId: prevResult[0]?.id ?? null,
		nextId: nextResult[0]?.id ?? null,
	};
}

/**
 * Fetch a specific set of cargo rows by their IDs, scoped to the organization.
 * Used by MCP search to resolve Vectorize matches without a full-table scan.
 * Uses chunkedQuery to stay under D1's 100 bound-parameter limit.
 */
export async function getCargoByIds(
	db: D1Database,
	organizationId: string,
	ids: string[],
) {
	if (ids.length === 0) return [];
	const d1 = drizzle(db);
	// orgId = 1 param; inArray adds N. Use chunkSize 99 to stay under 100.
	return chunkedQuery(
		ids,
		(chunk) =>
			d1
				.select()
				.from(cargo)
				.where(
					and(
						eq(cargo.organizationId, organizationId),
						inArray(cargo.id, chunk),
					),
				)
				.limit(chunk.length),
		99,
	);
}

/** Attach junction-table tags to cargo rows by id. */
export async function attachTagsToCargo<T extends { id: string }>(
	db: D1Database,
	items: T[],
): Promise<(T & { tags: TagRecord[] })[]> {
	if (items.length === 0) return [];
	const tagMap = await getTagsForCargoIds(
		db,
		items.map((item) => item.id),
	);
	return items.map((item) => ({
		...item,
		tags: tagMap.get(item.id) ?? [],
	}));
}

/** getCargo with tags from the centralized tag registry. */
export async function getCargoWithTags(
	db: D1Database,
	organizationId: string,
	domain?: (typeof ITEM_DOMAINS)[number],
	options?: { limit?: number; offset?: number },
) {
	const items = await getCargo(db, organizationId, domain, options);
	return attachTagsToCargo(db, items);
}

type MergeCandidate = {
	id: string;
	name: string;
	quantity: number;
	unit: SupportedUnit;
	score: number;
	convertedQuantity: number;
};

export type AddOrMergeItemResult =
	| {
			status: "created";
			item: typeof cargo.$inferSelect;
	  }
	| {
			status: "merged";
			item: typeof cargo.$inferSelect;
	  }
	| {
			status: "merge_candidate";
			candidate: MergeCandidate;
	  }
	| {
			status: "invalid_merge_target";
	  };

export interface AddOrMergeItemOptions {
	forceCreateNew?: boolean;
	allowFuzzyCandidate?: boolean;
	mergeTargetId?: string;
	/** ctx.waitUntil from the Worker execution context — ensures vector upserts survive response completion */
	waitUntil?: (promise: Promise<unknown>) => void;
	/** Optional user id for nutrition flag evaluation context */
	userId?: string | null;
	/** Prefer request-scoped Flagship context (web/ios/mcp) over system fallback. */
	flagContext?: FlagshipEvaluationContext;
}

function isCompatibleUnit(
	a: string,
	b: string,
	ingredientName?: string,
): boolean {
	if (getUnitMultiplier(a as SupportedUnit, b as SupportedUnit) !== null) {
		return true;
	}
	if (!ingredientName) return false;
	return areIngredientUnitsCompatible(a, b, ingredientName);
}

function convertForMerge(
	quantity: number,
	from: SupportedUnit,
	to: SupportedUnit,
	ingredientName: string,
): number | null {
	const direct = convertForIngredient(quantity, from, to, ingredientName);
	return direct;
}

export interface IngestItem {
	name: string;
	quantity: number;
	unit: SupportedUnit;
	domain: (typeof ITEM_DOMAINS)[number];
	tags: string[];
	expiresAt?: Date | null;
	mergeTargetId?: string;
	/**
	 * Supply dock only: the Cargo line this Supply Item was planned from.
	 * With `dockMatching`, it is tried before any name match.
	 */
	sourceCargoId?: string | null;
	/** Optional user nutrition override; when absent, resolve via nutrition-engine if enabled. */
	nutrition?: NutritionSnapshot | null;
}

export interface IngestItemResult {
	status:
		| "merged"
		| "created"
		| "capacity_exceeded"
		| "merge_candidate"
		| "invalid_merge_target"
		| "error";
	item?: typeof cargo.$inferSelect;
	mergedInto?: { id: string; name: string };
	/** Supply dock only: which rule picked the merge target. */
	matchedBy?: DockMatchedBy;
	mergeCandidate?: MergeCandidate;
	error?: string;
	/** Why auto-resolved nutrition was or wasn't attached (created rows only). */
	nutritionOutcome?: CargoNutritionOutcome;
}

export interface IngestCargoOptions {
	skipVectorPhase?: boolean;
	/** When true, vector matches return merge_candidate instead of auto-merging (for manual add UI) */
	returnMergeCandidateOnFuzzy?: boolean;
	/** ctx.waitUntil from the Worker execution context — ensures vector upserts survive response completion */
	waitUntil?: (promise: Promise<unknown>) => void;
	/** When true, invalid mergeTargetId returns error. When false, fall through to exact/vector/create (batch) */
	strictMergeTarget?: boolean;
	/** When true, always create new rows (skip all merge resolution) */
	forceCreateNew?: boolean;
	/** Optional user id for nutrition flag evaluation context */
	userId?: string | null;
	/**
	 * Request-scoped Flagship context (web / ios / mcp / copilot).
	 * When omitted, falls back to `system` + userId (background / legacy callers).
	 */
	flagContext?: FlagshipEvaluationContext;
	/**
	 * When true, USDA misses may AI-estimate (requires nutrition-ai-estimate).
	 * Only set from AI ingest confirm paths (receipt scan batch).
	 */
	allowAiNutritionEstimate?: boolean;
	/**
	 * Supply dock rules (#9, `supply-dock-match.ts`): merge on the linked
	 * Cargo line (`sourceCargoId`), then the exact normalised name. A vector
	 * hit merges only when the names agree and the units are in the same
	 * family; otherwise a new Cargo line is created.
	 */
	dockMatching?: boolean;
	/**
	 * Chef 1.12.1 finding 1: do not look up USDA nutrition on the request path
	 * for lines that bring no typed nutrition. New lines are created without
	 * nutrition and report `nutritionOutcome: { status: "pending" }`; merges
	 * skip the USDA backfill of a target without nutrition. The caller resolves
	 * them after the commit (see `resolveDockedCargoNutrition`).
	 */
	deferNutrition?: boolean;
	/**
	 * Chef 1.12.1 finding 1: statements committed in the same D1 batch (one
	 * transaction) as the Cargo writes, `before` first. Used by the Supply dock
	 * to claim its operation key and clear the docked Supply Items atomically.
	 * The Cargo writes are not split into chunks when this is set.
	 */
	atomicWith?: {
		// biome-ignore lint/suspicious/noExplicitAny: Drizzle batch items are heterogeneous
		before: any[];
		/** Built from the per-item results (same order as `items`). */
		// biome-ignore lint/suspicious/noExplicitAny: Drizzle batch items are heterogeneous
		after: (results: IngestItemResult[]) => any[];
	};
}

/** Prefer request context so platform/version Flagship rules match resolve. */
export function resolveCargoNutritionFlagContext(
	env: { RATION_ENV?: string },
	options?: {
		userId?: string | null;
		flagContext?: FlagshipEvaluationContext;
	},
): FlagshipEvaluationContext {
	if (options?.flagContext) return options.flagContext;
	return buildSystemFlagContext(env, options?.userId);
}

/**
 * Central ingestion: resolve duplicates (string + vector), then merge or create.
 * All cargo entry points (manual add, scan batch, CSV import, supply dock) route here.
 */
export async function ingestCargoItems(
	env: Env,
	organizationId: string,
	items: IngestItem[],
	options?: IngestCargoOptions,
): Promise<IngestItemResult[]> {
	if (items.length === 0) return [];

	const d1 = drizzle(env.DB);
	const existingCargo = await fetchOrgCargoIndex(env.DB, organizationId);

	const cargoById = new Map<string, CargoIndexRow>();
	const cargoByKey = new Map<string, CargoIndexRow[]>();
	for (const c of existingCargo) {
		cargoById.set(c.id, c);
		const key = `${normalizeForCargoKey(c.name)}__${c.domain}`;
		const arr = cargoByKey.get(key) ?? [];
		arr.push(c);
		cargoByKey.set(key, arr);
	}

	const quantityByCargoId = new Map<string, number>();
	for (const c of existingCargo) {
		quantityByCargoId.set(c.id, c.quantity);
	}

	type Resolved =
		| {
				action: "merge";
				targetId: string;
				convertedQty: number;
				matchedBy?: DockMatchedBy;
		  }
		| { action: "merge_candidate"; candidate: MergeCandidate }
		| { action: "invalid_merge_target" }
		| { action: "create" };

	const resolved: (Resolved | undefined)[] = new Array(items.length);
	const toVectorResolve: number[] = [];

	for (let i = 0; i < items.length; i++) {
		const it = items[i];
		if (options?.forceCreateNew) {
			resolved[i] = { action: "create" };
			continue;
		}
		const unit = it.unit as SupportedUnit;
		const key = `${normalizeForCargoKey(it.name)}__${it.domain}`;

		if (options?.dockMatching && it.sourceCargoId && !it.mergeTargetId) {
			const linked = cargoById.get(it.sourceCargoId);
			const converted =
				linked &&
				linked.domain === it.domain &&
				isCompatibleUnit(linked.unit, it.unit, it.name)
					? convertForMerge(
							it.quantity,
							unit,
							linked.unit as SupportedUnit,
							it.name,
						)
					: null;
			if (linked && converted !== null) {
				resolved[i] = {
					action: "merge",
					targetId: linked.id,
					convertedQty: converted,
					matchedBy: "linked_item",
				};
				const cur = quantityByCargoId.get(linked.id) ?? linked.quantity;
				quantityByCargoId.set(
					linked.id,
					normalizeCargoQuantity(cur + converted, linked.unit as SupportedUnit),
				);
				continue;
			}
		}

		if (it.mergeTargetId) {
			const target = cargoById.get(it.mergeTargetId);
			if (
				target &&
				target.domain === it.domain &&
				isCompatibleUnit(target.unit, it.unit, it.name)
			) {
				const converted = convertForMerge(
					it.quantity,
					unit,
					target.unit as SupportedUnit,
					it.name,
				);
				if (converted !== null) {
					resolved[i] = {
						action: "merge",
						targetId: target.id,
						convertedQty: converted,
					};
					const cur = quantityByCargoId.get(target.id) ?? target.quantity;
					quantityByCargoId.set(
						target.id,
						normalizeCargoQuantity(
							cur + converted,
							target.unit as SupportedUnit,
						),
					);
					continue;
				}
			}
			if (options?.strictMergeTarget) {
				resolved[i] = { action: "invalid_merge_target" };
				continue;
			}
		}

		const exactBucket = cargoByKey.get(key) ?? [];
		const exact = exactBucket.find((c) =>
			isCompatibleUnit(c.unit, it.unit, it.name),
		);
		if (exact) {
			const converted = convertForMerge(
				it.quantity,
				unit,
				exact.unit as SupportedUnit,
				it.name,
			);
			if (converted !== null) {
				resolved[i] = {
					action: "merge",
					targetId: exact.id,
					convertedQty: converted,
					matchedBy: "exact_name",
				};
				const cur = quantityByCargoId.get(exact.id) ?? exact.quantity;
				quantityByCargoId.set(
					exact.id,
					normalizeCargoQuantity(cur + converted, exact.unit as SupportedUnit),
				);
				continue;
			}
		}

		if (options?.dockMatching) {
			// Chef 1.12.0 item 2: a lexical tier that needs no vectors, so a
			// missing or stale embedding cannot turn "milk" into a new line
			// next to "Whole milk".
			const contained = findDockContainedMatch(it, existingCargo);
			const converted = contained
				? convertDockQuantitySameFamily(it.quantity, it.unit, contained.unit)
				: null;
			if (contained && converted !== null) {
				resolved[i] = {
					action: "merge",
					targetId: contained.id,
					convertedQty: converted,
					matchedBy: "contained_name",
				};
				const cur = quantityByCargoId.get(contained.id) ?? contained.quantity;
				quantityByCargoId.set(
					contained.id,
					normalizeCargoQuantity(
						cur + converted,
						contained.unit as SupportedUnit,
					),
				);
				continue;
			}
		}

		if (options?.skipVectorPhase) {
			resolved[i] = { action: "create" };
			continue;
		}
		toVectorResolve.push(i);
	}

	const referenced: Array<{ id: string; name: string; domain: string }> = [];
	for (const row of resolved) {
		if (row?.action !== "merge") continue;
		const target = cargoById.get(row.targetId);
		if (!target?.id || !target.name?.trim()) continue;
		referenced.push({
			id: target.id,
			name: target.name,
			domain: target.domain ?? "food",
		});
	}
	await fillMissingCargoVectors(
		env,
		organizationId,
		referenced,
		options?.flagContext,
	);

	if (
		toVectorResolve.length > 0 &&
		env.AI &&
		(env.VECTORIZE || "VECTORIZE_EG2" in env)
	) {
		const uniqueNames = [...new Set(toVectorResolve.map((i) => items[i].name))];
		const similarityMap = await findSimilarCargoBatch(
			env,
			organizationId,
			uniqueNames,
			{
				// Chef 1.12.0 item 2: Vectorize can still return deleted Cargo
				// lines (deletes are asynchronous). With topK 1 such a ghost hid
				// the live line, so fetch a few and use the best live one.
				topK: DOCK_VECTOR_TOP_K,
				threshold: SIMILARITY_THRESHOLDS.CARGO_MERGE,
				floor: "merge",
			},
		);

		for (const idx of toVectorResolve) {
			const it = items[idx];
			const similar = similarityMap.get(it.name);
			const best = similar?.find((hit) => cargoById.has(hit.itemId));
			let handled = false;
			if (best && !vectorHitDisagreesOnCut(it.name, best.itemName)) {
				const target = cargoById.get(best.itemId);
				const dockRefusal =
					options?.dockMatching && target
						? refuseDockFuzzyMerge(it, target)
						: null;
				if (
					target &&
					!dockRefusal &&
					target.domain === it.domain &&
					isCompatibleUnit(target.unit, it.unit, it.name)
				) {
					// Dock: same unit family only, never mass↔volume through density.
					const converted = options?.dockMatching
						? convertDockQuantitySameFamily(it.quantity, it.unit, target.unit)
						: convertForMerge(
								it.quantity,
								it.unit as SupportedUnit,
								target.unit as SupportedUnit,
								it.name,
							);
					if (converted !== null) {
						if (options?.returnMergeCandidateOnFuzzy) {
							resolved[idx] = {
								action: "merge_candidate",
								candidate: {
									id: target.id,
									name: target.name,
									quantity: target.quantity,
									unit: target.unit as SupportedUnit,
									score: best.score,
									convertedQuantity: converted,
								},
							};
						} else {
							resolved[idx] = {
								action: "merge",
								targetId: target.id,
								convertedQty: converted,
								matchedBy: "similar_name",
							};
							const cur = quantityByCargoId.get(target.id) ?? target.quantity;
							quantityByCargoId.set(
								target.id,
								normalizeCargoQuantity(
									cur + converted,
									target.unit as SupportedUnit,
								),
							);
						}
						handled = true;
					}
				}
			}
			if (!handled) {
				resolved[idx] = { action: "create" };
			}
		}
	} else {
		for (const idx of toVectorResolve) {
			resolved[idx] = { action: "create" };
		}
	}

	const mergeCandidateResult = resolved.find(
		(r) => r?.action === "merge_candidate",
	);
	if (
		mergeCandidateResult &&
		mergeCandidateResult.action === "merge_candidate"
	) {
		return [
			{
				status: "merge_candidate" as const,
				mergeCandidate: mergeCandidateResult.candidate,
			},
		];
	}
	const invalidMergeResult = resolved.find(
		(r) => r?.action === "invalid_merge_target",
	);
	if (invalidMergeResult) {
		return [{ status: "invalid_merge_target" as const }];
	}

	const createCount = resolved.filter((r) => r?.action === "create").length;
	const capacity = await checkCapacity(
		env,
		organizationId,
		"cargo",
		createCount,
	);
	if (!capacity.allowed) {
		return items.map(() => ({
			status: "capacity_exceeded" as const,
			error: "capacity_exceeded",
		}));
	}

	const now = new Date();
	// biome-ignore lint/suspicious/noExplicitAny: Drizzle batch requires tuple, we build dynamically
	const batchOps: any[] = [];
	const newCargoForVector: Array<{ id: string; name: string; domain: string }> =
		[];
	const results: IngestItemResult[] = [];
	const mergedTargetIds = new Set<string>();
	const pendingTagSets: Array<{
		resultIndex: number;
		cargoId: string;
		slugs: string[];
	}> = [];
	const pendingMergeTagSets: Array<{ cargoId: string; slugs: string[] }> = [];

	const nutritionFlagContext = resolveCargoNutritionFlagContext(env, options);
	const nutritionEngineOn = await isFeatureEnabled(
		env,
		"nutrition-engine",
		nutritionFlagContext,
	);
	const createIndexes = resolved
		.map((r, i) => (r?.action === "create" ? i : -1))
		.filter((i) => i >= 0);
	const nutritionByIndex = new Map<number, NutritionSnapshot | null>();
	const nutritionOutcomeByIndex = new Map<number, CargoNutritionOutcome>();
	const mergeNutritionByTargetId = new Map<string, NutritionSnapshot | null>();

	const mergeBackfillIndexes: number[] = [];
	const deferNutrition = options?.deferNutrition === true;
	if (nutritionEngineOn && !deferNutrition) {
		const seenMergeTargets = new Set<string>();
		for (let i = 0; i < items.length; i++) {
			const r = resolved[i];
			if (r?.action !== "merge") continue;
			const it = items[i];
			if (it.nutrition) continue;
			const target = cargoById.get(r.targetId);
			if (!target || target.nutrition != null) continue;
			if (seenMergeTargets.has(r.targetId)) continue;
			seenMergeTargets.add(r.targetId);
			mergeBackfillIndexes.push(i);
		}
	}

	if (
		nutritionEngineOn &&
		(createIndexes.length > 0 || mergeBackfillIndexes.length > 0)
	) {
		await mapWithConcurrency(
			[...createIndexes, ...mergeBackfillIndexes],
			NUTRITION_RESOLVE_CONCURRENCY,
			async (i) => {
				const it = items[i];
				const r = resolved[i];
				if (deferNutrition && !it.nutrition) {
					nutritionOutcomeByIndex.set(i, { status: "pending" });
					return;
				}
				if (it.nutrition) {
					const raw: NutritionSnapshot = {
						...it.nutrition,
						source: it.nutrition.source ?? "user_override",
					};
					nutritionByIndex.set(
						i,
						scaleCargoNutritionToPackage(raw, it.quantity, it.unit, it.name),
					);
					return;
				}
				const snapshot = await maybeResolveCargoNutrition(
					env,
					it.name,
					nutritionFlagContext,
					{
						quantity: it.quantity,
						unit: it.unit,
						allowAiEstimate: options?.allowAiNutritionEstimate === true,
						// Scan review (a person checks the numbers) keeps medium matches.
						acceptMediumMatch: options?.allowAiNutritionEstimate === true,
						organizationId,
						userId: options?.userId ?? undefined,
						onOutcome: (outcome) => nutritionOutcomeByIndex.set(i, outcome),
					},
				);
				nutritionByIndex.set(i, snapshot);
				if (r?.action === "merge") {
					mergeNutritionByTargetId.set(r.targetId, snapshot);
				}
			},
		);
	}

	for (let i = 0; i < items.length; i++) {
		const it = items[i];
		const r = resolved[i] ?? { action: "create" as const };
		if (r.action === "merge") {
			const target = cargoById.get(r.targetId);
			const newQty = quantityByCargoId.get(r.targetId);
			if (!target || newQty === undefined) continue;
			const mergedBase = computeBaseFields(newQty, target.unit, target.name);
			// Derive density from the incoming package qty/unit, not merged total.
			let mergeNutrition: NutritionSnapshot | undefined;
			if (nutritionEngineOn && it.nutrition) {
				mergeNutrition = scaleCargoNutritionToPackage(
					{
						...it.nutrition,
						source: it.nutrition.source ?? "user_override",
					},
					it.quantity,
					it.unit,
					it.name,
				);
			} else if (
				nutritionEngineOn &&
				target.nutrition == null &&
				mergeNutritionByTargetId.has(r.targetId)
			) {
				const snap = mergeNutritionByTargetId.get(r.targetId);
				if (snap) mergeNutrition = snap;
			} else if (
				nutritionEngineOn &&
				(target.nutrition as NutritionSnapshot | null)?.source ===
					"user_override" &&
				newQty !== target.quantity
			) {
				// Chef 1.12.0 item 1: typed values describe the whole stock, so
				// the snapshot follows the merged quantity (same rule as
				// update_cargo_item). USDA household servings are not scaled.
				mergeNutrition = scaleCargoNutritionToPackage(
					target.nutrition as NutritionSnapshot,
					newQty,
					target.unit as SupportedUnit,
					target.name,
					{
						previousQuantity: target.quantity,
						previousUnit: target.unit as SupportedUnit,
					},
				);
			}
			if (!mergedTargetIds.has(r.targetId)) {
				mergedTargetIds.add(r.targetId);
				batchOps.push(
					d1
						.update(cargo)
						.set({
							quantity: newQty,
							baseQuantity: mergedBase.baseQuantity,
							baseUnit: mergedBase.baseUnit,
							updatedAt: now,
							...(mergeNutrition ? { nutrition: mergeNutrition } : {}),
						})
						.where(
							and(
								eq(cargo.id, r.targetId),
								eq(cargo.organizationId, organizationId),
							),
						),
				);
			}
			const mergeTagSlugs = dedupeTagSlugs(it.tags ?? []);
			if (mergeTagSlugs.length > 0) {
				pendingMergeTagSets.push({
					cargoId: target.id,
					slugs: mergeTagSlugs,
				});
			}
			results.push({
				status: "merged",
				item: {
					...target,
					organizationId,
					quantity: newQty,
					baseQuantity: mergedBase.baseQuantity,
					baseUnit: mergedBase.baseUnit,
					status:
						typeof target.status === "string" && target.status.length > 0
							? target.status
							: calculateInventoryStatus(target.expiresAt ?? null),
					createdAt: target.createdAt instanceof Date ? target.createdAt : now,
					updatedAt: now,
					expiresAt: target.expiresAt ?? null,
					nutrition: mergeNutrition ?? target.nutrition ?? null,
				} as typeof cargo.$inferSelect,
				mergedInto: { id: target.id, name: target.name },
				...(options?.dockMatching && r.matchedBy
					? { matchedBy: r.matchedBy }
					: {}),
			});
			continue;
		}

		const newId = crypto.randomUUID();
		const normalizedQty = normalizeCargoQuantity(it.quantity, it.unit);
		const base = computeBaseFields(normalizedQty, it.unit, it.name);
		const tagSlugs = dedupeTagSlugs(it.tags);
		const nutrition = nutritionByIndex.get(i) ?? null;
		batchOps.push(
			d1.insert(cargo).values({
				id: newId,
				organizationId,
				name: it.name,
				quantity: normalizedQty,
				unit: it.unit,
				baseQuantity: base.baseQuantity,
				baseUnit: base.baseUnit,
				domain: it.domain,
				status: calculateInventoryStatus(it.expiresAt),
				expiresAt: it.expiresAt ?? null,
				nutrition,
				createdAt: now,
				updatedAt: now,
			}),
		);
		const newRow = {
			id: newId,
			organizationId,
			name: it.name,
			quantity: normalizedQty,
			unit: it.unit,
			domain: it.domain,
			status: calculateInventoryStatus(it.expiresAt),
			expiresAt: it.expiresAt ?? null,
			nutrition,
			createdAt: now,
			updatedAt: now,
		} as typeof cargo.$inferSelect;
		cargoById.set(newId, newRow);
		quantityByCargoId.set(newId, normalizedQty);
		const key = `${normalizeForCargoKey(it.name)}__${it.domain}`;
		const arr = cargoByKey.get(key) ?? [];
		arr.push(newRow);
		cargoByKey.set(key, arr);
		newCargoForVector.push({
			id: newId,
			name: it.name,
			domain: it.domain ?? "food",
		});
		const nutritionOutcome = nutritionOutcomeByIndex.get(i);
		results.push({
			status: "created",
			item: newRow,
			...(nutritionOutcome ? { nutritionOutcome } : {}),
		});
		pendingTagSets.push({
			resultIndex: results.length - 1,
			cargoId: newId,
			slugs: tagSlugs,
		});
	}

	if (options?.atomicWith) {
		const all = [
			...options.atomicWith.before,
			...batchOps,
			...options.atomicWith.after(results),
		];
		if (all.length > 0) {
			trackD1BatchSize("ingestCargoItems", all.length, {
				organizationRef: organizationId,
			});
			await trackWriteOperation(
				"ingestCargoItems",
				async () => {
					// One batch = one transaction: all of it lands, or none (F1).
					// biome-ignore lint/suspicious/noExplicitAny: Drizzle batch types are complex
					await d1.batch(all as [any, ...any[]]);
				},
				{ organizationRef: organizationId },
			);
		}
	} else if (batchOps.length > 0) {
		trackD1BatchSize("ingestCargoItems", batchOps.length, {
			organizationRef: organizationId,
		});
		await trackWriteOperation(
			"ingestCargoItems",
			async () => {
				for (const opChunk of chunkArray(batchOps, D1_MAX_BOUND_PARAMS)) {
					// biome-ignore lint/suspicious/noExplicitAny: Drizzle batch types are complex
					await d1.batch(opChunk as [any, ...any[]]);
				}
			},
			{
				organizationRef: organizationId,
			},
		);
	}

	if (pendingTagSets.length > 0) {
		// Per-row cap via dedupeTagSlugs; then uncapped union across the batch.
		const allSlugs = uniqueTagSlugs(
			pendingTagSets.flatMap((p) => dedupeTagSlugs(p.slugs)),
		);
		const tagIdsBySlug = new Map<string, string>();
		if (allSlugs.length > 0) {
			const resolvedTagIds = await resolveTagIds(
				env.DB,
				organizationId,
				allSlugs,
			);
			for (let i = 0; i < allSlugs.length; i++) {
				tagIdsBySlug.set(allSlugs[i], resolvedTagIds[i]);
			}
		}
		const tagUpdates = pendingTagSets.map(({ cargoId, slugs }) => ({
			cargoId,
			tagIds: dedupeTagSlugs(slugs)
				.map((slug) => tagIdsBySlug.get(slug))
				.filter((id): id is string => typeof id === "string"),
		}));
		await applyCargoTagsForImportBatch(env.DB, tagUpdates);

		const tagsByCargoId = await getTagsForCargoIds(
			env.DB,
			pendingTagSets.map((p) => p.cargoId),
		);
		for (const { resultIndex, cargoId } of pendingTagSets) {
			const result = results[resultIndex];
			if (result?.item) {
				result.item = {
					...result.item,
					tags: tagsByCargoId.get(cargoId) ?? [],
				} as typeof cargo.$inferSelect;
			}
		}
	}

	if (pendingMergeTagSets.length > 0) {
		const mergeSlugs = uniqueTagSlugs(
			pendingMergeTagSets.flatMap((entry) => entry.slugs),
		);
		const resolvedTagIds = await resolveTagIds(
			env.DB,
			organizationId,
			mergeSlugs,
			options?.userId,
		);
		const tagIdsBySlug = new Map(
			mergeSlugs.map((slug, index) => [slug, resolvedTagIds[index]]),
		);
		const junctionRows = pendingMergeTagSets.flatMap(({ cargoId, slugs }) =>
			dedupeTagSlugs(slugs)
				.map((slug) => tagIdsBySlug.get(slug))
				.filter((id): id is string => typeof id === "string")
				.map((tagId) => ({ cargoId, tagId })),
		);
		for (const chunk of chunkArray(
			junctionRows,
			D1_MAX_TAG_ROWS_PER_STATEMENT,
		)) {
			if (chunk.length === 0) continue;
			await d1.insert(cargoTag).values(chunk).onConflictDoNothing();
		}
		const tagsByCargoId = await getTagsForCargoIds(
			env.DB,
			pendingMergeTagSets.map((entry) => entry.cargoId),
		);
		for (const result of results) {
			if (result.status !== "merged" || !result.item) continue;
			const tags = tagsByCargoId.get(result.item.id);
			if (!tags) continue;
			result.item = {
				...result.item,
				tags,
			} as typeof cargo.$inferSelect;
		}
	}

	// Chef 1.12.1 F2: keep why a new line has no nutrition, so get_cargo_item
	// and list_inventory can show the same warning as this reply.
	const outcomeWrites = results.flatMap((r) =>
		r.status === "created" &&
		r.item &&
		r.nutritionOutcome &&
		r.nutritionOutcome.status !== "matched"
			? [
					writeCargoNutritionOutcome(
						env,
						organizationId,
						r.item.id,
						r.nutritionOutcome,
					),
				]
			: [],
	);
	if (outcomeWrites.length > 0) await Promise.all(outcomeWrites);

	if (newCargoForVector.length > 0) {
		const upsertPromise = upsertCargoVectors(
			env,
			organizationId,
			newCargoForVector,
		).catch((err) => {
			log.error("[Vector] batch upsert failed for ingest:", err);
		});
		if (options?.waitUntil) {
			// Prefer background completion so MCP/Copilot tools return fast.
			options.waitUntil(upsertPromise);
		} else {
			// No waitUntil (tests / miswired callers): await so embeddings are not dropped.
			await upsertPromise;
		}
	}

	const mutated = results.some(
		(r) => r.status === "created" || r.status === "merged",
	);
	if (mutated) {
		await bumpReadinessCacheVersions(env.RATION_KV, organizationId);
	}

	// Refresh meals when ingest wrote any usable cargo nutrition density.
	if (nutritionEngineOn) {
		const densityTargets = new Map<string, string>();
		for (let i = 0; i < results.length; i++) {
			const result = results[i];
			const it = items[i];
			if (!result || !it || !result.item) continue;
			if (result.status !== "created" && result.status !== "merged") continue;
			const item = result.item;
			const densitySnap =
				result.status === "created"
					? (item.nutrition as NutritionSnapshot | null | undefined)
					: (it.nutrition ??
						(result.mergedInto
							? mergeNutritionByTargetId.get(result.mergedInto.id)
							: null) ??
						(item.nutrition as NutritionSnapshot | null | undefined));
			if (
				!densitySnap ||
				(densitySnap.source !== "user_override" &&
					densitySnap.source !== "usda" &&
					densitySnap.source !== "ai_estimate")
			) {
				continue;
			}
			const id =
				result.status === "merged" && result.mergedInto
					? result.mergedInto.id
					: item.id;
			const name =
				result.status === "merged" && result.mergedInto
					? result.mergedInto.name
					: item.name;
			densityTargets.set(id, name);
		}
		if (densityTargets.size > 0) {
			const recomputePromise = mapWithConcurrency(
				[...densityTargets.entries()],
				NUTRITION_MEAL_RECOMPUTE_CONCURRENCY,
				([cargoId, cargoName]) =>
					recomputeMealsAffectedByCargoNutrition(
						env,
						env.DB,
						organizationId,
						cargoId,
						cargoName,
						nutritionFlagContext,
					),
			).catch((err) =>
				log.error("[Nutrition] meal recompute after ingest failed:", err),
			);
			if (options?.waitUntil) {
				options.waitUntil(recomputePromise);
			} else {
				await recomputePromise;
			}
		}
	}

	return results;
}

/**
 * Add a new item to the organization's inventory.
 * Supports merge-on-add to prevent duplicate inventory rows.
 * Thin wrapper around ingestCargoItems.
 */
export async function addOrMergeItem(
	env: Env,
	organizationId: string,
	data: CargoItemInput,
	options: AddOrMergeItemOptions = {},
) {
	const [result] = await ingestCargoItems(
		env,
		organizationId,
		[
			{
				name: data.name,
				quantity: data.quantity,
				unit: data.unit,
				domain: data.domain,
				tags: data.tags,
				expiresAt: data.expiresAt,
				mergeTargetId: options.mergeTargetId,
				nutrition: data.nutrition
					? {
							source: data.nutrition.source ?? "user_override",
							confidence: data.nutrition.confidence ?? 1,
							verified: data.nutrition.verified === true,
							per100g: data.nutrition.per100g ?? null,
							perServing: data.nutrition.perServing ?? null,
							fdcId: data.nutrition.fdcId ?? null,
							description: data.nutrition.description ?? null,
						}
					: undefined,
			},
		],
		{
			forceCreateNew: options.forceCreateNew,
			returnMergeCandidateOnFuzzy: options.allowFuzzyCandidate,
			strictMergeTarget: true,
			waitUntil: options.waitUntil,
			userId: options.userId,
			flagContext: options.flagContext,
		},
	);

	if (!result) {
		throw new Error("ingestCargoItems returned no result");
	}

	if (result.status === "merge_candidate" && result.mergeCandidate) {
		return {
			status: "merge_candidate" as const,
			candidate: result.mergeCandidate,
		};
	}
	if (result.status === "invalid_merge_target") {
		return { status: "invalid_merge_target" as const };
	}
	if (result.status === "capacity_exceeded") {
		const capacity = await checkCapacity(env, organizationId, "cargo", 1);
		throw new CapacityExceededError({
			resource: "cargo",
			current: capacity.current,
			limit: capacity.limit,
			tier: capacity.tier,
			isExpired: capacity.isExpired,
			canAdd: capacity.canAdd,
		});
	}
	if (result.status === "error") {
		throw new Error(result.error ?? "Ingest failed");
	}

	if (!result.item) {
		throw new Error("Ingest succeeded but no item returned");
	}
	return { status: result.status as "merged" | "created", item: result.item };
}

/**
 * Update an existing inventory item.
 * Security: Ensures the item belongs to the organization.
 * Also updates the vector embedding for semantic search.
 */
export async function updateItem(
	env: Env,
	organizationId: string,
	itemId: string,
	data: CargoItemUpdateInput,
	options?: {
		userId?: string | null;
		flagContext?: FlagshipEvaluationContext;
		/**
		 * Server-trusted nutrition replacement (e.g. USDA refresh).
		 * Bypasses client override schema — never accept this from request body.
		 */
		setNutrition?: NutritionSnapshot | null;
		/** Called with the number of Meals queued for a nutrition recompute. */
		onMealsQueued?: (count: number) => void;
	},
) {
	const d1 = drizzle(env.DB);

	const [existing] = await d1
		.select()
		.from(cargo)
		.where(and(eq(cargo.id, itemId), eq(cargo.organizationId, organizationId)))
		.limit(1);

	if (!existing) {
		return null;
	}

	const nextExpiresAt =
		data.expiresAt !== undefined ? data.expiresAt : existing.expiresAt;
	const nextName = data.name ?? existing.name;
	const nextUnit = data.unit ?? (existing.unit as CargoItemInput["unit"]);
	const nextQuantity =
		data.quantity !== undefined
			? normalizeCargoQuantity(data.quantity, nextUnit)
			: existing.quantity;
	const nextStatus = calculateInventoryStatus(nextExpiresAt);
	const nextDomain =
		data.domain ?? (existing.domain as CargoItemInput["domain"]);
	const base = computeBaseFields(nextQuantity, nextUnit, nextName);

	const flagContext = resolveCargoNutritionFlagContext(env, options);
	const nutritionEngineOn = await isFeatureEnabled(
		env,
		"nutrition-engine",
		flagContext,
	);

	const nutritionTouched =
		nutritionEngineOn &&
		(data.nutrition !== undefined ||
			options?.setNutrition !== undefined ||
			(data.name !== undefined && data.name !== existing.name) ||
			data.quantity !== undefined ||
			data.unit !== undefined);

	let nextNutrition = existing.nutrition ?? null;
	if (!nutritionEngineOn) {
		// Ignore client nutrition overrides and rename re-resolve when flag off.
		nextNutrition = existing.nutrition ?? null;
	} else if (options?.setNutrition !== undefined) {
		nextNutrition = options.setNutrition;
	} else if (data.nutrition === null) {
		nextNutrition = null;
	} else if (data.nutrition !== undefined) {
		const raw: NutritionSnapshot = {
			source: data.nutrition.source ?? "user_override",
			confidence: data.nutrition.confidence ?? 1,
			verified: data.nutrition.verified === true,
			per100g: data.nutrition.per100g ?? null,
			perServing: data.nutrition.perServing ?? null,
			fdcId: data.nutrition.fdcId ?? null,
			description: data.nutrition.description ?? null,
		};
		nextNutrition =
			raw.source === "user_override"
				? scaleCargoNutritionToPackage(
						// Older web/iOS editors post the edit as perServing only;
						// read it against the stored per100g so it can't corrupt it.
						resolveOverrideEditBasis(raw, existing.nutrition ?? null),
						nextQuantity,
						nextUnit,
						nextName,
						{
							previousQuantity: existing.quantity,
							previousUnit: existing.unit as SupportedUnit,
						},
					)
				: scaleCargoNutritionToPackage(raw, nextQuantity, nextUnit, nextName);
	} else if (data.name !== undefined && data.name !== existing.name) {
		nextNutrition = await maybeResolveCargoNutrition(
			env,
			nextName,
			flagContext,
			{ quantity: nextQuantity, unit: nextUnit },
		);
	} else if (
		existing.nutrition &&
		cargoPackageSizeChanged(
			existing.quantity,
			existing.unit,
			nextQuantity,
			nextUnit,
		) &&
		(data.quantity !== undefined || data.unit !== undefined)
	) {
		// Rescale package totals from density when qty/unit change (scan fix-ups).
		nextNutrition = scaleCargoNutritionToPackage(
			existing.nutrition,
			nextQuantity,
			nextUnit,
			nextName,
			{
				previousQuantity: existing.quantity,
				previousUnit: existing.unit as SupportedUnit,
			},
		);
	}

	const [updatedItem] = await d1
		.update(cargo)
		.set({
			name: nextName,
			quantity: nextQuantity,
			unit: nextUnit,
			baseQuantity: base.baseQuantity,
			baseUnit: base.baseUnit,
			domain: nextDomain,
			status: nextStatus,
			expiresAt: nextExpiresAt,
			nutrition: nextNutrition,
			updatedAt: new Date(),
		})
		.where(and(eq(cargo.id, itemId), eq(cargo.organizationId, organizationId)))
		.returning();

	if (updatedItem && data.tags !== undefined) {
		await setCargoTags(
			env.DB,
			organizationId,
			itemId,
			dedupeTagSlugs(data.tags),
		);
	}

	if (updatedItem && data.name !== undefined) {
		upsertCargoVector(env, organizationId, {
			id: updatedItem.id,
			name: updatedItem.name,
			domain: updatedItem.domain ?? "food",
		}).catch((err) => log.error("[Vector] upsert failed for update:", err));
	}

	if (!updatedItem) {
		return null;
	}

	const shouldRecomputeMeals =
		nutritionEngineOn &&
		(data.nutrition !== undefined ||
			options?.setNutrition !== undefined ||
			(nutritionTouched &&
				(nextNutrition?.source === "user_override" ||
					existing.nutrition?.source === "user_override")));
	if (shouldRecomputeMeals) {
		await recomputeMealsAffectedByCargoNutrition(
			env,
			env.DB,
			organizationId,
			itemId,
			updatedItem.name,
			flagContext,
		)
			.then((count) => options?.onMealsQueued?.(count))
			.catch((err) =>
				log.error("[Nutrition] meal recompute after cargo update failed:", err),
			);
	}

	const tagMap = await getTagsForCargoIds(env.DB, [itemId]);
	await bumpReadinessCacheVersions(env.RATION_KV, organizationId);
	return { ...updatedItem, tags: tagMap.get(itemId) ?? [] };
}

/**
 * Delete (Jettison) an item from the inventory.
 * Security: Ensures the item belongs to the organization.
 * Emits a cargo_jettisoned Flight Recorder event (snapshot before delete).
 *
 * Event insert must run **before** cargo DELETE: kitchen_event.cargo_id FKs
 * the cargo row; inserting after delete fails with a foreign-key constraint.
 * ON DELETE SET NULL then clears cargo_id on the new event (subjectName remains).
 */
export async function jettisonItem(
	env: Env,
	organizationId: string,
	itemId: string,
	options?: { userId?: string | null; source?: KitchenEventSource },
) {
	const d1 = drizzle(env.DB);

	const [existing] = await d1
		.select()
		.from(cargo)
		.where(and(eq(cargo.id, itemId), eq(cargo.organizationId, organizationId)))
		.limit(1);

	await clearSupplyItemCargoRefs(d1, [itemId]);

	// biome-ignore lint/suspicious/noExplicitAny: Drizzle batch types are complex
	const stmts: any[] = [];

	if (existing) {
		const { stmts: eventStmts } = buildKitchenEventInserts(d1, [
			buildCargoJettisonedEvent({
				organizationId,
				userId: options?.userId,
				cargoId: existing.id,
				name: existing.name,
				quantity: existing.quantity,
				unit: existing.unit,
				domain: existing.domain ?? undefined,
				wasExpired: existing.expiresAt
					? isExpiredOnUtcCalendar(existing.expiresAt)
					: false,
				expiresAt: existing.expiresAt,
				source: options?.source,
			}),
		]);
		stmts.push(...eventStmts);
	}

	stmts.push(
		d1
			.delete(cargo)
			.where(
				and(eq(cargo.id, itemId), eq(cargo.organizationId, organizationId)),
			),
	);

	// biome-ignore lint/suspicious/noExplicitAny: Drizzle batch types are complex
	await d1.batch(stmts as [any, ...any[]]);

	// Awaited (Chef 1.12.0 item 2): a fire-and-forget delete can be dropped
	// when the request ends, leaving a ghost vector that outranks live lines.
	await deleteCargoVectors(env, [itemId]).catch((err) =>
		log.error("[Vector] delete failed:", err),
	);
	if (existing) {
		await pruneMatchDecisionsAfterDelete(env, d1, organizationId, [
			existing.name,
		]);
	}
	await bumpReadinessCacheVersions(env.RATION_KV, organizationId);
}

/**
 * Chef 1.12.0 item 11: a set_nutrition_match pick is kept while some Cargo
 * line in the kitchen still has that name, and dropped with the last one.
 * Best effort: a failure here never fails the delete.
 */
async function pruneMatchDecisionsAfterDelete(
	env: Env,
	d1: ReturnType<typeof drizzle>,
	organizationId: string,
	deletedNames: readonly string[],
): Promise<void> {
	try {
		const names = deletedNames.map(normalizeForMatch).filter(Boolean);
		if (names.length === 0) return;
		const remaining = await d1
			.select({ name: cargo.name })
			.from(cargo)
			.where(eq(cargo.organizationId, organizationId));
		await pruneUserMatchDecisions(
			env,
			organizationId,
			names,
			new Set(remaining.map((row) => normalizeForMatch(row.name))),
		);
	} catch (error) {
		log.error("[Nutrition] pruning match picks failed:", error);
	}
}

/**
 * Fetch inventory items that are expiring within the specified number of days.
 * Returns items ordered by expiration date (soonest first).
 *
 * @param db - D1 Database instance
 * @param organizationId - Organization ID to filter inventory
 * @param daysUntilExpiry - Number of days to look ahead (default: 7)
 * @param limit - Maximum number of items to return (default: 10)
 */
export async function getExpiringCargo(
	db: D1Database,
	organizationId: string,
	daysUntilExpiry = 7,
	limit = 10,
	domain?: string,
	now = new Date(),
) {
	const d1 = drizzle(db);
	const { startOfToday, endOfWindow } = getExpiringCargoBounds(
		daysUntilExpiry,
		now,
	);

	return await d1
		.select()
		.from(cargo)
		.where(
			and(
				eq(cargo.organizationId, organizationId),
				isNotNull(cargo.expiresAt),
				lte(cargo.expiresAt, endOfWindow),
				gte(cargo.expiresAt, startOfToday),
				...(domain ? [eq(cargo.domain, domain)] : []),
			),
		)
		.orderBy(asc(cargo.expiresAt))
		.limit(limit);
}

/**
 * Fetch inventory items whose expiry calendar date is before today (UTC).
 * Optional lookback limits how far back to search; omit for all expired items.
 */
export async function getExpiredCargo(
	db: D1Database,
	organizationId: string,
	daysBack?: number | null,
	limit = 200,
	domain?: string,
	now = new Date(),
) {
	const d1 = drizzle(db);
	const today = getUtcTodayISO(now);
	const startOfToday = parseUtcDateISO(today);
	const earliest =
		daysBack != null && daysBack > 0
			? getExpiredCargoBounds(daysBack, now).earliest
			: null;

	return await d1
		.select()
		.from(cargo)
		.where(
			and(
				eq(cargo.organizationId, organizationId),
				isNotNull(cargo.expiresAt),
				lt(cargo.expiresAt, startOfToday),
				...(earliest ? [gte(cargo.expiresAt, earliest)] : []),
				...(domain ? [eq(cargo.domain, domain)] : []),
			),
		)
		.orderBy(desc(cargo.expiresAt))
		.limit(limit);
}

/**
 * Get a count summary of inventory for the dashboard.
 *
 * @param db - D1 Database instance
 * @param organizationId - Organization ID to filter inventory
 */
export async function getCargoStats(
	db: D1Database,
	organizationId: string,
	now = new Date(),
) {
	const d1 = drizzle(db);

	const { startOfToday, endOfWindow } = getExpiringCargoBounds(7, now);

	// Three SQL COUNT aggregates in a single D1 batch round-trip.
	// Evaluates entirely inside D1 (SQLite) using the cargo_org_idx index —
	// only three integer rows cross the network instead of all cargo row data.
	const [totalResult, expiringResult, expiredResult] = await d1.batch([
		d1
			.select({ count: sql<number>`count(*)` })
			.from(cargo)
			.where(eq(cargo.organizationId, organizationId)),
		d1
			.select({ count: sql<number>`count(*)` })
			.from(cargo)
			.where(
				and(
					eq(cargo.organizationId, organizationId),
					isNotNull(cargo.expiresAt),
					gte(cargo.expiresAt, startOfToday),
					lte(cargo.expiresAt, endOfWindow),
				),
			),
		d1
			.select({ count: sql<number>`count(*)` })
			.from(cargo)
			.where(
				and(
					eq(cargo.organizationId, organizationId),
					isNotNull(cargo.expiresAt),
					lt(cargo.expiresAt, startOfToday),
				),
			),
	]);

	return {
		totalItems: Math.trunc(Number(totalResult[0]?.count ?? 0)) || 0,
		expiringCount: Math.trunc(Number(expiringResult[0]?.count ?? 0)) || 0,
		expiredCount: Math.trunc(Number(expiredResult[0]?.count ?? 0)) || 0,
	};
}

/**
 * Recompute stored cargo.status from expiresAt using UTC calendar-day semantics.
 * Write-time status goes stale as days pass; the daily cron refreshes it.
 * Returns the number of rows updated.
 */
export async function refreshStaleCargoStatuses(
	db: D1Database,
	now = new Date(),
): Promise<number> {
	const today = getUtcTodayISO(now);
	const startOfToday = parseUtcDateISO(today);
	const decayEnd = parseUtcDateISO(addUtcDays(today, 2)); // daysUntil < 3 → through +2
	const nowUnix = Math.floor(now.getTime() / 1000);

	// Three targeted UPDATEs — cheaper than scanning every row into the Worker.
	const biohazard = await db
		.prepare(
			`UPDATE cargo
			 SET status = 'biohazard', updated_at = ?1
			 WHERE expires_at IS NOT NULL
			   AND expires_at < ?2
			   AND status != 'biohazard'`,
		)
		.bind(nowUnix, Math.floor(startOfToday.getTime() / 1000))
		.run();

	const decay = await db
		.prepare(
			`UPDATE cargo
			 SET status = 'decay_imminent', updated_at = ?1
			 WHERE expires_at IS NOT NULL
			   AND expires_at >= ?2
			   AND expires_at <= ?3
			   AND status != 'decay_imminent'`,
		)
		.bind(
			nowUnix,
			Math.floor(startOfToday.getTime() / 1000),
			Math.floor(decayEnd.getTime() / 1000),
		)
		.run();

	const stable = await db
		.prepare(
			`UPDATE cargo
			 SET status = 'stable', updated_at = ?1
			 WHERE (
			   (expires_at IS NULL AND status != 'stable')
			   OR (
			     expires_at IS NOT NULL
			     AND expires_at > ?2
			     AND status != 'stable'
			   )
			 )`,
		)
		.bind(nowUnix, Math.floor(decayEnd.getTime() / 1000))
		.run();

	return (
		(biohazard.meta?.changes ?? 0) +
		(decay.meta?.changes ?? 0) +
		(stable.meta?.changes ?? 0)
	);
}

const APPLY_IMPORT_MAX_ROWS = 500;
const CARGO_IMPORT_UPDATE_BATCH_SIZE = 20;

type CargoRow = typeof cargo.$inferSelect;

function buildCargoImportUpdateSet(
	existing: CargoRow,
	item: ParsedCsvItem,
): {
	set: {
		name: string;
		quantity: number;
		unit: string;
		baseQuantity: number;
		baseUnit: string;
		domain: string;
		status: string;
		expiresAt: Date | null;
		updatedAt: Date;
	};
	vectorPayload?: { id: string; name: string; domain: string };
} {
	const nextExpiresAt = item.expiresAt
		? new Date(`${item.expiresAt}T00:00:00Z`)
		: existing.expiresAt;
	const nextName = item.name;
	const nextUnit = normalizeUnitAlias(item.unit);
	const nextQuantity = normalizeCargoQuantity(item.quantity, nextUnit);
	const nextStatus = calculateInventoryStatus(nextExpiresAt);
	const nextDomain =
		(item.domain as CargoItemInput["domain"]) ??
		(existing.domain as CargoItemInput["domain"]);
	const base = computeBaseFields(nextQuantity, nextUnit, nextName);

	return {
		set: {
			name: nextName,
			quantity: nextQuantity,
			unit: nextUnit,
			baseQuantity: base.baseQuantity,
			baseUnit: base.baseUnit,
			domain: nextDomain,
			status: nextStatus,
			expiresAt: nextExpiresAt,
			updatedAt: new Date(),
		},
		vectorPayload:
			nextName !== existing.name
				? {
						id: existing.id,
						name: nextName,
						domain: nextDomain ?? "food",
					}
				: undefined,
	};
}

async function applyCargoTagsForImportBatch(
	db: D1Database,
	updates: Array<{ cargoId: string; tagIds: string[] }>,
): Promise<void> {
	if (updates.length === 0) return;
	const d1 = drizzle(db);
	const cargoIds = updates.map((row) => row.cargoId);

	for (const idChunk of chunkArray(cargoIds, 99)) {
		await d1.delete(cargoTag).where(inArray(cargoTag.cargoId, idChunk));
	}

	const junctionRows = updates.flatMap((row) =>
		row.tagIds.map((tagId) => ({ cargoId: row.cargoId, tagId })),
	);
	for (const chunk of chunkArray(junctionRows, D1_MAX_TAG_ROWS_PER_STATEMENT)) {
		await d1.insert(cargoTag).values(chunk);
	}
}

async function bulkUpdateCargoImportItems(
	env: Env,
	organizationId: string,
	items: ParsedCsvItem[],
	existingById: Map<string, CargoRow>,
	tagIdsBySlug: Map<string, string>,
): Promise<{
	updated: number;
	updatedIds: string[];
	errors: Array<{ name: string; error: string }>;
}> {
	const result = {
		updated: 0,
		updatedIds: [] as string[],
		errors: [] as Array<{ name: string; error: string }>,
	};
	const d1 = drizzle(env.DB);

	for (const batch of chunkArray(items, CARGO_IMPORT_UPDATE_BATCH_SIZE)) {
		const validItems = batch.filter(
			(item): item is ParsedCsvItem & { id: string } =>
				!!item.id && existingById.has(item.id),
		);
		if (validItems.length === 0) continue;

		try {
			const updateStmts = validItems.map((item) => {
				const { set } = buildCargoImportUpdateSet(
					existingById.get(item.id) as CargoRow,
					item,
				);
				return d1
					.update(cargo)
					.set(set)
					.where(
						and(
							eq(cargo.id, item.id),
							eq(cargo.organizationId, organizationId),
						),
					);
			});

			// biome-ignore lint/suspicious/noExplicitAny: Drizzle batch types are complex
			await d1.batch(updateStmts as [any, ...any[]]);

			const tagUpdates = validItems.map((item) => {
				const slugs = dedupeTagSlugs(item.tags ?? []);
				const tagIds = slugs.map((slug) => {
					const id = tagIdsBySlug.get(slug);
					if (!id) throw new Error(`tag_not_resolved:${slug}`);
					return id;
				});
				return { cargoId: item.id, tagIds };
			});
			await applyCargoTagsForImportBatch(env.DB, tagUpdates);

			const vectorPayloads = validItems
				.map(
					(item) =>
						buildCargoImportUpdateSet(
							existingById.get(item.id) as CargoRow,
							item,
						).vectorPayload,
				)
				.filter((payload): payload is NonNullable<typeof payload> => !!payload);

			if (vectorPayloads.length > 0) {
				upsertCargoVectors(env, organizationId, vectorPayloads).catch((err) =>
					log.error("[Vector] bulk upsert failed for import update:", err),
				);
			}

			result.updated += validItems.length;
			result.updatedIds.push(...validItems.map((item) => item.id));
		} catch (batchError) {
			for (const item of validItems) {
				try {
					const updateData: CargoItemUpdateInput = {
						name: item.name,
						quantity: item.quantity,
						unit: normalizeUnitAlias(item.unit) as CargoItemInput["unit"],
						domain: (item.domain as CargoItemInput["domain"]) ?? "food",
						tags: item.tags ?? [],
						expiresAt: item.expiresAt
							? new Date(`${item.expiresAt}T00:00:00Z`)
							: undefined,
					};
					const updated = await updateItem(
						env,
						organizationId,
						item.id,
						updateData,
					);
					if (updated) {
						result.updated += 1;
						result.updatedIds.push(item.id);
					}
				} catch (e) {
					result.errors.push({
						name: item.name,
						error:
							e instanceof Error
								? e.message
								: batchError instanceof Error
									? batchError.message
									: String(e),
					});
				}
			}
		}
	}

	return result;
}

export interface ApplyCargoImportResult {
	imported: number;
	updated: number;
	/** Cargo ids created by this import, in row order, without duplicates. */
	createdIds: string[];
	/** Cargo ids updated or merged into, in row order, without duplicates. */
	updatedIds: string[];
	errors: Array<{ name: string; error: string }>;
}

/**
 * Shared import logic: apply parsed cargo rows (from CSV or batch JSON).
 * Upsert by id when present and existing in org; otherwise use ingestCargoItems.
 */
export async function applyCargoImport(
	env: Env,
	organizationId: string,
	parsedItems: ParsedCsvItem[],
	options?: { waitUntil?: (promise: Promise<unknown>) => void },
): Promise<ApplyCargoImportResult> {
	const result: ApplyCargoImportResult = {
		imported: 0,
		updated: 0,
		createdIds: [],
		updatedIds: [],
		errors: [],
	};
	const items = parsedItems.slice(0, APPLY_IMPORT_MAX_ROWS);
	const d1 = drizzle(env.DB);

	const existingRows = await d1
		.select({ id: cargo.id })
		.from(cargo)
		.where(eq(cargo.organizationId, organizationId));
	const existingIds = new Set(existingRows.map((r) => r.id));

	const toUpdate: ParsedCsvItem[] = [];
	const toCreate: ParsedCsvItem[] = [];
	for (const item of items) {
		if (item.id && existingIds.has(item.id)) {
			toUpdate.push(item);
		} else {
			toCreate.push(item);
		}
	}

	if (toUpdate.length > 0) {
		const updateIds = toUpdate
			.map((item) => item.id)
			.filter((id): id is string => !!id);
		const existingCargoRows = await chunkedQuery(updateIds, (chunk) =>
			d1
				.select()
				.from(cargo)
				.where(
					and(
						eq(cargo.organizationId, organizationId),
						inArray(cargo.id, chunk),
					),
				),
		);
		const existingById = new Map(existingCargoRows.map((row) => [row.id, row]));

		const allTagSlugs = uniqueTagSlugs(
			toUpdate.flatMap((item) => dedupeTagSlugs(item.tags ?? [])),
		);
		const tagIdsBySlug = new Map<string, string>();
		if (allTagSlugs.length > 0) {
			const resolvedTagIds = await resolveTagIds(
				env.DB,
				organizationId,
				allTagSlugs,
			);
			for (let i = 0; i < allTagSlugs.length; i++) {
				tagIdsBySlug.set(allTagSlugs[i], resolvedTagIds[i]);
			}
		}

		const bulkResult = await bulkUpdateCargoImportItems(
			env,
			organizationId,
			toUpdate,
			existingById,
			tagIdsBySlug,
		);
		result.updated += bulkResult.updated;
		result.updatedIds.push(...bulkResult.updatedIds);
		result.errors.push(...bulkResult.errors);
	}

	if (toCreate.length > 0) {
		const ingestItems: IngestItem[] = toCreate.map((p) => ({
			name: p.name,
			quantity: p.quantity,
			unit: normalizeUnitAlias(p.unit) as SupportedUnit,
			domain: (p.domain as (typeof ITEM_DOMAINS)[number]) ?? "food",
			tags: Array.isArray(p.tags) ? p.tags : [],
			expiresAt: p.expiresAt ? new Date(`${p.expiresAt}T00:00:00Z`) : undefined,
		}));
		const ingestResults = await ingestCargoItems(
			env,
			organizationId,
			ingestItems,
			{
				strictMergeTarget: false,
				// Import/MCP/Copilot path is credit-free: skip Workers AI + Vectorize
				// fuzzy merge so apply stays fast and matches preview classification.
				skipVectorPhase: true,
				waitUntil: options?.waitUntil,
			},
		);
		for (let i = 0; i < ingestResults.length; i++) {
			const r = ingestResults[i];
			const p = toCreate[i];
			if (r.status === "created" || r.status === "merged") {
				if (r.status === "created") {
					result.imported += 1;
					if (r.item) result.createdIds.push(r.item.id);
				} else {
					result.updated += 1;
					if (r.item) result.updatedIds.push(r.item.id);
				}
			} else if (r.status === "capacity_exceeded" || r.status === "error") {
				result.errors.push({ name: p.name, error: r.error ?? r.status });
			}
		}
	}

	result.createdIds = [...new Set(result.createdIds)];
	result.updatedIds = [...new Set(result.updatedIds)].filter(
		(id) => !result.createdIds.includes(id),
	);
	return result;
}

/**
 * One-time cleanup utility to merge duplicate inventory records.
 * Groups by normalized name + unit compatibility and consolidates quantities.
 */
export async function deduplicateCargo(db: D1Database, organizationId: string) {
	const d1 = drizzle(db);
	const items = await d1
		.select()
		.from(cargo)
		.where(eq(cargo.organizationId, organizationId))
		.orderBy(asc(cargo.createdAt));

	const groups = new Map<string, (typeof cargo.$inferSelect)[]>();
	for (const item of items) {
		const normalizedName = normalizeForCargoDedup(item.name);
		const key = `${normalizedName}__${item.domain}`;
		const existing = groups.get(key) ?? [];
		existing.push(item);
		groups.set(key, existing);
	}

	let mergedGroups = 0;
	let deletedItems = 0;

	for (const bucket of groups.values()) {
		const processed = new Set<string>();
		for (const primary of bucket) {
			if (processed.has(primary.id)) continue;
			processed.add(primary.id);

			let mergedQuantity = primary.quantity;
			const toDelete: string[] = [];
			for (const candidate of bucket) {
				if (candidate.id === primary.id || processed.has(candidate.id))
					continue;
				const converted = convertForMerge(
					candidate.quantity,
					candidate.unit as SupportedUnit,
					primary.unit as SupportedUnit,
					primary.name,
				);
				if (converted === null) continue;

				mergedQuantity += converted;
				toDelete.push(candidate.id);
				processed.add(candidate.id);
			}

			if (toDelete.length === 0) continue;

			const normalizedQty = normalizeCargoQuantity(
				mergedQuantity,
				primary.unit as SupportedUnit,
			);

			await d1
				.update(cargo)
				.set({ quantity: normalizedQty, updatedAt: new Date() })
				.where(eq(cargo.id, primary.id));

			await clearSupplyItemCargoRefs(d1, toDelete);
			for (const deleteChunk of chunkArray(toDelete, D1_MAX_BOUND_PARAMS)) {
				await d1.delete(cargo).where(inArray(cargo.id, deleteChunk));
			}
			mergedGroups++;
			deletedItems += toDelete.length;
		}
	}

	return { mergedGroups, deletedItems };
}

/** Where one docked Supply Item went in Cargo (#9). */
export interface DockedCargoItem {
	name: string;
	quantity: number;
	unit: string;
	status: "merged" | "created";
	/** Present when the item was added to an existing Cargo line. */
	mergedInto?: { id: string; name: string };
	/**
	 * Which dock rule picked `mergedInto`; always present, `null` when the
	 * item became a new Cargo line (Chef 1.12.0 item 4).
	 */
	matchedBy: DockMatchedBy | null;
	/** Present when the item became a new Cargo line. */
	created?: { id: string; name: string };
	/**
	 * New Cargo lines only (Chef 1.12.0 item 10): what USDA auto-resolve did
	 * for the line. Missing when nutrition is off for the caller.
	 */
	nutritionOutcome?: CargoNutritionOutcome;
}

/** Per-item dock summary from ingest results, in Supply Item order. */
export function summarizeDockedItems(
	items: ReadonlyArray<{ name: string; quantity: number; unit: string }>,
	ingestResults: ReadonlyArray<IngestItemResult>,
): DockedCargoItem[] {
	const out: DockedCargoItem[] = [];
	items.forEach((it, index) => {
		const r = ingestResults[index];
		if (r?.status === "merged" && r.mergedInto) {
			out.push({
				name: it.name,
				quantity: it.quantity,
				unit: it.unit,
				status: "merged",
				mergedInto: { id: r.mergedInto.id, name: r.mergedInto.name },
				matchedBy: r.matchedBy ?? null,
			});
		} else if (r?.status === "created" && r.item) {
			out.push({
				name: it.name,
				quantity: it.quantity,
				unit: it.unit,
				status: "created",
				matchedBy: null,
				created: { id: r.item.id, name: r.item.name },
				...(r.nutritionOutcome ? { nutritionOutcome: r.nutritionOutcome } : {}),
			});
		}
	});
	return out;
}

export type DockSummary = {
	updated: number;
	created: number;
	items: DockedCargoItem[];
};

function summarizeDock(
	items: (typeof supplyItem.$inferSelect)[],
	ingestResults: IngestItemResult[],
): DockSummary {
	let updated = 0;
	let created = 0;
	for (const r of ingestResults) {
		if (r.status === "merged") updated += 1;
		else if (r.status === "created") created += 1;
	}
	return {
		updated,
		created,
		items: summarizeDockedItems(items, ingestResults),
	};
}

/**
 * Docks purchased supply items into the cargo.
 * Uses ingestCargoItems with the dock rules (#9, `supply-dock-match.ts`):
 * linked Cargo line, then exact name, then an agreeing same-unit-family
 * vector hit; anything else is a new Cargo line.
 * Logs to ledger for each docked item and emits supply_docked Flight Recorder events.
 */
export async function dockSupplyItems(
	env: Env,
	organizationId: string,
	items: (typeof supplyItem.$inferSelect)[],
	options?: {
		userId?: string | null;
		source?: KitchenEventSource;
		flagContext?: FlagshipEvaluationContext;
		/** F1: background work (vector upserts) instead of awaiting it. */
		waitUntil?: (promise: Promise<unknown>) => void;
		/** F1: skip USDA on the request path; see IngestCargoOptions. */
		deferNutrition?: boolean;
		/**
		 * F1: commit these with the Cargo writes, the ledger rows and the
		 * supply_docked events in one D1 batch (one transaction).
		 */
		atomicWith?: {
			// biome-ignore lint/suspicious/noExplicitAny: Drizzle batch items are heterogeneous
			before: any[];
			/** Built from the dock summary, so it can store the reply. */
			after: (summary: DockSummary) => unknown[];
		};
	},
) {
	const d1 = drizzle(env.DB);
	const results: {
		updated: number;
		created: number;
		items: DockedCargoItem[];
	} = { updated: 0, created: 0, items: [] };

	if (items.length === 0) return results;

	const ingestItems: IngestItem[] = items.map((it) => ({
		name: it.name,
		quantity: it.quantity,
		unit: toSupportedUnit(it.unit) as SupportedUnit,
		domain: it.domain as (typeof ITEM_DOMAINS)[number],
		tags: [],
		sourceCargoId: it.sourceCargoId,
	}));

	const buildRecordOps = (ingestResults: IngestItemResult[]) => {
		const ledgerOps = items.map((it) =>
			d1.insert(ledger).values({
				organizationId,
				amount: 0,
				reason: `dock: ${it.name} (+${it.quantity} ${it.unit})`,
			}),
		);
		const dockEvents = items.map((it, index) => {
			const ingest = ingestResults[index];
			const cargoId = ingest?.item?.id ?? ingest?.mergedInto?.id ?? null;
			return buildSupplyDockedEvent({
				organizationId,
				userId: options?.userId,
				itemName: it.name,
				quantity: it.quantity,
				unit: it.unit,
				domain: it.domain ?? undefined,
				cargoId,
				sourceCargoId: it.sourceCargoId,
				source: options?.source,
			});
		});
		const { budgeted: eventBudgeted } = buildKitchenEventInserts(
			d1,
			dockEvents,
		);
		// Ledger single-row inserts ~4 binds; kitchen_event multi-row inserts are dense.
		return [
			...ledgerOps.map((stmt) => ({ bindCount: 4, value: stmt })),
			...eventBudgeted,
		];
	};

	const atomicWith = options?.atomicWith;
	const ingestResults = await ingestCargoItems(
		env,
		organizationId,
		ingestItems,
		{
			strictMergeTarget: false,
			userId: options?.userId,
			flagContext: options?.flagContext,
			dockMatching: true,
			waitUntil: options?.waitUntil,
			deferNutrition: options?.deferNutrition,
			...(atomicWith
				? {
						atomicWith: {
							before: atomicWith.before,
							after: (ingested: IngestItemResult[]) => [
								...buildRecordOps(ingested).map((op) => op.value),
								...atomicWith.after(summarizeDock(items, ingested)),
							],
						},
					}
				: {}),
		},
	);

	const hasCapacityError = ingestResults.some(
		(r) => r.status === "capacity_exceeded",
	);
	if (hasCapacityError) {
		const capacity = await checkCapacity(
			env,
			organizationId,
			"cargo",
			items.length,
		);
		assertCargoIngestCapacity(ingestResults, capacity);
	}

	Object.assign(results, summarizeDock(items, ingestResults));

	// Atomic docks already committed these with the Cargo writes.
	if (atomicWith) return results;
	// Budget across the whole batch to stay under D1's 100-param ceiling.
	for (const batch of packByBindBudget(buildRecordOps(ingestResults))) {
		// biome-ignore lint/suspicious/noExplicitAny: Drizzle batch types are complex
		await d1.batch(batch as [any, ...any[]]);
	}

	return results;
}
