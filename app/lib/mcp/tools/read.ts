import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { buildKitchenSummary } from "../../agent/kitchen-summary.server";
import {
	manifestKitchenStatus,
	manifestTimestampIso,
} from "../../agent/manifest-kitchen-status";
import { buildAgentTemporalContext } from "../../agent/temporal-context.server";
import { detectAllergens, parseAllergens } from "../../allergens";
import { getUserSettings } from "../../auth.server";
import {
	type CargoPageCursor,
	findCargoByExactName,
	getCargoByIds,
	getCargoItem,
	getCargoPage,
	getCargoStats,
	getExpiredCargo,
	getExpiringCargo,
} from "../../cargo.server";
import { addUtcDays } from "../../cargo-utils";
import { isFeatureEnabled } from "../../feature-flags/flags.server";
import {
	getMealPlan,
	getWeekEntries,
	type MealPlanEntryWithMeal,
} from "../../manifest.server";
import { MEAL_MATCH_CANDIDATE_CAP, matchMeals } from "../../matching.server";
import { getMeal, getMealsPage } from "../../meals.server";
import { serializeNutritionSummary } from "../../nutrition/dto.server";
import {
	attachPersonalIntakeToEntries,
	getSummary,
} from "../../nutrition/service.server";
import {
	getOrganizationMetadata,
	kitchenTodayForOrganization,
} from "../../org-supply-settings.server";
import { parseDirections } from "../../schemas/directions";
import { UuidSchema } from "../../schemas/uuid";
import { getSupplyList, getSupplyListById } from "../../supply.server";
import {
	SUPPLY_LIBRARY_DISABLED_MESSAGE,
	SUPPLY_MULTI_LISTS_FLAG,
} from "../../supply-list-kinds";
import { requireSupplyListTarget } from "../../supply-list-target.server";
import { getTagsForCargoIds, tagsToSlugs } from "../../tags.server";
import { findSimilarCargoBatch } from "../../vector.server";
import { MCP_SERVER_VERSION } from "../../version";
import {
	resolveAgentFlagContext,
	resolveAgentSurface,
} from "../agent-flag-context";
import type { McpToolContext } from "../auth";
import {
	decodeCursor,
	decodeInventoryCursor,
	encodeCursor,
	encodeInventoryCursor,
	err,
	featureDisabled,
	ok,
} from "../envelope";
import { mapExpiryCargoItems } from "../expiry-map";
import { splitMealsNeedingIngredients } from "../meal-match-filter";
import {
	NAME_SEARCH_RECALL_THRESHOLD,
	rankIngredientSearchHits,
	STOCK_NAME_MATCH_THRESHOLD,
} from "../name-match";
import {
	agentCargoNutrition,
	cargoNutritionWarnings,
	mealNutritionWarnings,
	withNutritionWarnings,
} from "../nutrition-warnings";
import {
	getKitchenSummaryOutputSchema,
	getMealPlanOutputSchema,
	getSupplyListOutputSchema,
	listMealsOutputSchema,
	matchMealsOutputSchema,
} from "../output-schemas";
import { toAgentMealIndexItem } from "../response-profile";
import { hasScope } from "../scopes";
import {
	defineSharedTool,
	type McpToolsEnv,
	registerSharedMcpTool,
} from "../tool-runtime";

const MAX_PAGE_LIMIT = 200;
const SUPPLY_LIST_PAGE_DEFAULT = 50;
const SUPPLY_LIST_PAGE_MAX = 100;
const SEARCH_EXACT_RECENT_MS = 5 * 60 * 1000;
const MAX_MATCH_MEALS_LIMIT = 50;
const MAX_EXPIRING_DAYS = 90;
const MAX_EXPIRING_ITEMS = 200;
const MAX_EXPIRED_DAYS_BACK = 90;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

async function resolveExpirationAlertDays(
	db: D1Database,
	userId: string,
	explicitDays?: number,
): Promise<number> {
	if (explicitDays !== undefined) {
		return Math.min(explicitDays, MAX_EXPIRING_DAYS);
	}
	const settings = await getUserSettings(db, userId);
	const fromPrefs = settings.expirationAlertDays ?? 7;
	return Math.min(Math.max(fromPrefs, 1), MAX_EXPIRING_DAYS);
}

function finiteOrNull(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Compact meal macros for match_meals — no attributions. */
function compactMealMatchNutrition(raw: unknown): {
	perServing: {
		energyKcal: number | null;
		proteinG: number | null;
		carbsG: number | null;
		fatG: number | null;
		fiberG: number | null;
	};
	coverage: number | null;
} | null {
	if (!raw || typeof raw !== "object") return null;
	const record = raw as {
		perServing?: Record<string, unknown>;
		coverage?: unknown;
	};
	const per = record.perServing;
	if (!per || typeof per !== "object") return null;
	return {
		perServing: {
			energyKcal: finiteOrNull(per.energyKcal),
			proteinG: finiteOrNull(per.proteinG),
			carbsG: finiteOrNull(per.carbsG) ?? finiteOrNull(per.carbG),
			fatG: finiteOrNull(per.fatG),
			fiberG: finiteOrNull(per.fiberG),
		},
		coverage: finiteOrNull(record.coverage),
	};
}

function isNutritionConsentError(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	const code =
		"code" in error && typeof error.code === "string" ? error.code : "";
	return (
		code.startsWith("nutrition_consent_") ||
		code === "nutrition_reconsent_required" ||
		error.name === "NutritionConsentRequiredError"
	);
}

/** Same personal-intake gate `get_meal_plan` uses for `personalIntake`. */
async function nutritionManifestReadable(
	env: McpToolsEnv,
	ctx: McpToolContext,
): Promise<boolean> {
	if (!hasScope(ctx, "mcp:nutrition:read")) return false;
	return isFeatureEnabled(
		env,
		"nutrition-manifest",
		resolveAgentFlagContext(env, ctx),
	);
}

function nutritionReadPrincipal(ctx: McpToolContext) {
	return {
		userId: ctx.userId,
		organizationId: ctx.organizationId,
		surface: resolveAgentSurface(ctx),
		authMethod: ctx.authMethod,
		credentialId: ctx.apiKeyId,
		clientId: ctx.oauthClientId ?? null,
		scopes: ["nutrition:read"] as const,
		requestId: crypto.randomUUID(),
	};
}

/**
 * Caller-only plate-up flags. `null` means consent is missing, so the
 * field must be omitted. Cooking a household meal does not set these.
 */
async function lookupLoggedByYou(
	env: McpToolsEnv,
	ctx: McpToolContext,
	entryIds: readonly string[],
): Promise<ReadonlyMap<string, boolean> | null> {
	if (entryIds.length === 0) return new Map();
	try {
		const attached = await attachPersonalIntakeToEntries(
			env,
			nutritionReadPrincipal(ctx),
			resolveAgentFlagContext(env, ctx),
			entryIds.map((id) => ({ id }) as MealPlanEntryWithMeal),
		);
		return new Map(
			attached.map((entry) => [entry.id, entry.personalIntake != null]),
		);
	} catch (error) {
		if (isNutritionConsentError(error)) return null;
		throw error;
	}
}

async function maybePersonalNutritionToday(
	env: McpToolsEnv,
	ctx: McpToolContext,
) {
	if (!hasScope(ctx, "mcp:nutrition:read")) return undefined;
	const flagContext = resolveAgentFlagContext(env, ctx);
	const [goalsOn, manifestOn] = await Promise.all([
		isFeatureEnabled(env, "nutrition-goals", flagContext),
		isFeatureEnabled(env, "nutrition-manifest", flagContext),
	]);
	if (!goalsOn && !manifestOn) return undefined;
	const today = await kitchenTodayForOrganization(env.DB, ctx.organizationId);
	try {
		const summary = await getSummary(
			env,
			{
				userId: ctx.userId,
				organizationId: ctx.organizationId,
				surface: resolveAgentSurface(ctx),
				authMethod: ctx.authMethod,
				credentialId: ctx.apiKeyId || null,
				clientId: ctx.oauthClientId ?? null,
				scopes: ["nutrition:read"],
				requestId: crypto.randomUUID(),
			},
			flagContext,
			today,
			today,
		);
		const serialized = serializeNutritionSummary(summary);
		return {
			consumed: serialized.totals,
			goal: serialized.goal,
			vsGoal: serialized.vsGoal,
		};
	} catch (error) {
		if (isNutritionConsentError(error)) {
			return undefined;
		}
		throw error;
	}
}

/**
 * The date inside a decoded pagination cursor, or null when `new Date()`
 * cannot read it. A tampered cursor is `invalid_input`, never an Invalid
 * Date in a query. MCP-only: the shared cursor decoder is unchanged.
 */
export function readCursorDate(value: string): Date | null {
	const date = new Date(value);
	return Number.isFinite(date.getTime()) ? date : null;
}

export function createReadToolDefs(env: McpToolsEnv) {
	return [
		defineSharedTool({
			name: "get_context",
			description:
				"Return how the caller signed in (authMethod, plus keyName for an API key with a readable name; OAuth sign-ins usually have no keyName, so do not rely on it), scopes, capabilities, onboarding, a slim kitchen tier/credits snapshot, temporal (today and expiry semantics), the MCP version, versions.toolsList (a fingerprint of the tool list; if it differs from the one you saw with your cached tools/list, list tools again), and suggested next actions. It returns no kitchen, user, or key ids. For full pantry/manifest/supply status prefer get_kitchen_summary.",
			inputSchema: z.object({}),
			scopes: ["mcp:read"],
			rateLimitCategory: "mcp_list",
			audit: false,
			handler: async (ctx) => {
				const origin = (env.BETTER_AUTH_URL ?? "").replace(/\/$/, "");
				const {
					getAgentOnboardingState,
					buildGetContextCapabilities,
					buildSuggestedNextActions,
					buildNutritionCapabilityNotes,
				} = await import("../../agent/onboarding.server");
				const { getAgentKitchenSnapshot } = await import(
					"../../agent/kitchen-snapshot.server"
				);
				const { resolveAgentFlagContext } = await import(
					"../agent-flag-context"
				);
				const onboarding = await getAgentOnboardingState(
					env,
					ctx.organizationId,
					origin,
				);
				const kitchenFull = await getAgentKitchenSnapshot(
					env,
					ctx.organizationId,
				);
				const kitchen = {
					tier: kitchenFull.tier,
					tierExpired: kitchenFull.tierExpired,
					credits: kitchenFull.credits,
					capacity: {
						cargo: kitchenFull.capacity.cargo,
						meals: kitchenFull.capacity.meals,
					},
				};
				const flagContext = resolveAgentFlagContext(env, ctx);
				const caps = await (
					await import("../../nutrition/feature-policy.server")
				).resolveNutritionCapabilities(env, flagContext, {
					queueConfigured: Boolean(
						(env as { NUTRITION_RECOMPUTE_QUEUE?: unknown })
							.NUTRITION_RECOMPUTE_QUEUE,
					),
				});
				const nutritionFlags = {
					engine: caps.engine,
					manifest: caps.manifest,
					goals: caps.goals,
					cookLogSplit: caps.cookLogSplit,
				};
				const capabilities = buildGetContextCapabilities(
					ctx.scopes,
					nutritionFlags,
				);
				const nutritionNotes = buildNutritionCapabilityNotes(nutritionFlags);
				const suggestedNextActions = buildSuggestedNextActions(
					onboarding,
					capabilities,
					kitchenFull,
				);
				return ok("get_context", {
					organizationId: ctx.organizationId,
					apiKeyId: ctx.apiKeyId,
					keyName: ctx.keyName,
					keyPrefix: ctx.keyPrefix,
					scopes: ctx.scopes,
					authMethod: ctx.authMethod,
					onboarding,
					kitchen,
					capabilities,
					suggestedNextActions,
					temporal: buildAgentTemporalContext(
						new Date(),
						await getOrganizationMetadata(env.DB, ctx.organizationId),
					),
					versions: {
						mcp: MCP_SERVER_VERSION,
						toolsList: await currentToolsListFingerprint(env),
					},
					note: "For detailed pantry/manifest/supply status call get_kitchen_summary.",
					...(nutritionNotes.length > 0 ? { nutritionNotes } : {}),
				});
			},
		}),
		defineSharedTool({
			name: "search_ingredients",
			description: `Search pantry (Cargo) items by name. An exact pantry name (case-insensitive) comes first, then semantic matches (recall threshold ${NAME_SEARCH_RECALL_THRESHOLD}) highest matchScore first. Each hit has matchScore, reason (exact_name, semantic_match, name_disagrees, below_cook_threshold) and cookMatch: true only when matchScore is at least ${STOCK_NAME_MATCH_THRESHOLD} (the cook threshold) and the name agrees with the query ('milk' can be 'Whole milk'; 'rice' is never 'Rice vinegar'). cookMatch false is a recall hint and does not change stock.`,
			inputSchema: z.object({
				query: z.string().min(1).describe("The ingredient to search for"),
				topK: z
					.number()
					.int()
					.min(1)
					.max(20)
					.optional()
					.describe("Maximum number of results to return (default 5, max 20)"),
			}),
			scopes: ["mcp:read"],
			rateLimitCategory: "mcp_search",
			audit: false,
			handler: async (ctx, a) => {
				const topK = a.topK ?? 5;
				const [results, exact] = await Promise.all([
					findSimilarCargoBatch(env, ctx.organizationId, [a.query], {
						topK,
						threshold: NAME_SEARCH_RECALL_THRESHOLD,
						floor: "recall",
					}),
					findCargoByExactName(env.DB, ctx.organizationId, a.query),
				]);
				const vectorMatches = results.get(a.query) || [];
				if (vectorMatches.length === 0 && !exact) {
					return ok(
						"search_ingredients",
						{ matches: [] },
						{
							meta: { embeddingMayBePending: true },
							warnings: [
								"No semantic matches. If the item was just added, embeddings may still be backfilling — try list_inventory or get_cargo_item by id.",
							],
						},
					);
				}
				const cargoRows =
					vectorMatches.length > 0
						? await getCargoByIds(
								env.DB,
								ctx.organizationId,
								vectorMatches.map((m) => m.itemId),
							)
						: [];
				const scoreByItemId = new Map(
					vectorMatches.map((m) => [m.itemId, m.score]),
				);
				const items = rankIngredientSearchHits(
					a.query,
					exact ?? null,
					cargoRows.map((row) => ({
						row,
						score: scoreByItemId.get(row.id) ?? 0,
					})),
					topK,
				);
				const exactCreatedMs = exact
					? exact.createdAt instanceof Date
						? exact.createdAt.getTime()
						: Date.parse(String(exact.createdAt))
					: Number.NaN;
				const recentExactWithoutVector =
					exact != null &&
					!scoreByItemId.has(exact.id) &&
					Number.isFinite(exactCreatedMs) &&
					Date.now() - exactCreatedMs >= 0 &&
					Date.now() - exactCreatedMs < SEARCH_EXACT_RECENT_MS;
				return ok(
					"search_ingredients",
					{ matches: items },
					recentExactWithoutVector
						? {
								meta: { embeddingMayBePending: true },
								warnings: [
									"Exact name matched a row written in the last few minutes. Embeddings may still be backfilling.",
								],
							}
						: undefined,
				);
			},
		}),
		defineSharedTool({
			name: "list_inventory",
			description:
				"Retrieve ingredients in the pantry. Cursor-paginated: pass `cursor` from a previous response to fetch the next page. Default limit 100, max 200. Optional UTC expiry filters and expiresAt sort, `nameContains` (case-insensitive substring) and `tag` (one tag slug). expiresAt is an ISO-8601 string or null. Includes the nutrition snapshot when present; pass includeNutrition:false for a lighter page when you only need names and quantities. Keep the same filters when you pass a cursor. nutritionWarnings (only when present) flags numbers that look wrong; confirm them with the person before relying on them.",
			inputSchema: z.object({
				domain: z
					.enum(["food", "household", "alcohol"])
					.optional()
					.describe("Filter by domain"),
				limit: z
					.number()
					.int()
					.min(1)
					.max(MAX_PAGE_LIMIT)
					.optional()
					.describe(`Page size (default 100, max ${MAX_PAGE_LIMIT})`),
				cursor: z
					.string()
					.optional()
					.describe("Cursor from a previous response's meta.nextCursor"),
				expiresBefore: z
					.string()
					.regex(ISO_DATE, "Must be YYYY-MM-DD format")
					.optional()
					.describe("Include items expiring on or before this UTC date"),
				expiresAfter: z
					.string()
					.regex(ISO_DATE, "Must be YYYY-MM-DD format")
					.optional()
					.describe("Include items expiring on or after this UTC date"),
				sortBy: z
					.enum(["createdAt", "expiresAt"])
					.optional()
					.default("createdAt")
					.describe(
						"Sort order: createdAt (newest first) or expiresAt (soonest first; omits items without expiry)",
					),
				nameContains: z
					.string()
					.trim()
					.min(1)
					.max(100)
					.optional()
					.describe(
						"Only items whose name contains this text (case-insensitive)",
					),
				tag: z
					.string()
					.trim()
					.min(1)
					.max(64)
					.optional()
					.describe("Only items carrying this tag slug (e.g. dairy)"),
				includeNutrition: z
					.boolean()
					.optional()
					.describe(
						"Include each item's nutrition snapshot (default true). Pass false to keep the page small.",
					),
			}),
			scopes: ["mcp:read"],
			rateLimitCategory: "mcp_list",
			audit: false,
			handler: async (ctx, a) => {
				const limit = a.limit ?? 100;
				const includeNutrition = a.includeNutrition !== false;
				const sortBy = a.sortBy ?? "createdAt";
				const decoded = a.cursor ? decodeInventoryCursor(a.cursor) : null;
				if (a.cursor && !decoded) {
					return err(
						"list_inventory",
						"invalid_input",
						"Malformed cursor; omit it to start from the first page.",
					);
				}
				if (decoded && decoded.sortBy !== sortBy) {
					return err(
						"list_inventory",
						"invalid_input",
						"Cursor sortBy does not match the current sortBy parameter.",
					);
				}
				let pageCursor: CargoPageCursor | null = null;
				if (decoded) {
					const rawDate =
						decoded.sortBy === "expiresAt"
							? decoded.expiresAt
							: decoded.createdAt;
					const cursorDate = rawDate ? readCursorDate(rawDate) : null;
					if (!cursorDate) {
						return err(
							"list_inventory",
							"invalid_input",
							"Malformed cursor; omit it to start from the first page.",
						);
					}
					pageCursor =
						decoded.sortBy === "expiresAt"
							? { sortBy: "expiresAt", expiresAt: cursorDate, id: decoded.id }
							: { sortBy: "createdAt", createdAt: cursorDate, id: decoded.id };
				}
				const { items, nextCursor } = await getCargoPage(
					env.DB,
					ctx.organizationId,
					{
						limit,
						cursor: pageCursor,
						domain: a.domain,
						expiresBefore: a.expiresBefore,
						expiresAfter: a.expiresAfter,
						sortBy,
						nameContains: a.nameContains,
						tag: a.tag,
					},
				);
				const tagMap = await getTagsForCargoIds(
					env.DB,
					items.map((c) => c.id),
				);
				const mapped = items.map((c) => ({
					id: c.id,
					name: c.name,
					quantity: c.quantity,
					unit: c.unit,
					domain: c.domain,
					tags: tagsToSlugs(tagMap.get(c.id) ?? []),
					expiresAt: c.expiresAt,
					...(includeNutrition && c.nutrition
						? {
								nutrition: c.nutrition,
								...withNutritionWarnings(cargoNutritionWarnings(c)),
							}
						: {}),
				}));
				return ok("list_inventory", mapped, {
					meta: {
						nextCursor: nextCursor
							? encodeInventoryCursor(
									nextCursor.sortBy === "expiresAt"
										? {
												sortBy: "expiresAt",
												expiresAt: nextCursor.expiresAt.toISOString(),
												id: nextCursor.id,
											}
										: {
												sortBy: "createdAt",
												createdAt: nextCursor.createdAt.toISOString(),
												id: nextCursor.id,
											},
								)
							: null,
					},
				});
			},
		}),
		defineSharedTool({
			name: "get_cargo_item",
			description:
				"Fetch one pantry item by id (name, quantity, unit, domain, tags, expiresAt, and nutrition when present). Useful before update_cargo_item. nutrition.per100g is the authoritative per-100 g (or 100 ml) value. nutrition.perServing, when set, covers what nutrition.serving.basis says: household_portion (a USDA household serving of serving.grams, e.g. 30 g), one_unit (one counted unit, from gramsPerUnit) or package_total (the whole item as entered). Scale from per100g when you know the grams eaten. nutritionWarnings (only when present) flags numbers that look wrong; confirm them with the person before relying on them.",
			inputSchema: z.object({
				itemId: UuidSchema.describe("Cargo item id"),
			}),
			scopes: ["mcp:read"],
			rateLimitCategory: "mcp_list",
			audit: false,
			handler: async (ctx, a) => {
				const item = await getCargoItem(env.DB, ctx.organizationId, a.itemId);
				if (!item) {
					return err(
						"get_cargo_item",
						"not_found",
						`Cargo item ${a.itemId} not found.`,
						{
							recoveryHint:
								"Call list_inventory to find a valid itemId, then retry.",
						},
					);
				}
				const tagMap = await getTagsForCargoIds(env.DB, [item.id]);
				return ok("get_cargo_item", {
					id: item.id,
					name: item.name,
					quantity: item.quantity,
					unit: item.unit,
					domain: item.domain,
					tags: tagsToSlugs(tagMap.get(item.id) ?? []),
					expiresAt: item.expiresAt,
					...(item.nutrition
						? {
								nutrition: agentCargoNutrition(item.nutrition),
								...withNutritionWarnings(cargoNutritionWarnings(item)),
							}
						: {}),
				});
			},
		}),
		defineSharedTool({
			name: "get_supply_list",
			description:
				"Retrieve Live Supply, or a Saved list when listId is set and the supply list library is enabled. Cursor-paginated (default 50, max 100). sourceMeals is omitted unless includeSourceMeals is true. Item ids feed update_supply_item, mark_supply_purchased_bulk, and remove_supply_item (Live only).",
			inputSchema: z.object({
				listId: UuidSchema.optional(),
				limit: z
					.number()
					.int()
					.min(1)
					.max(SUPPLY_LIST_PAGE_MAX)
					.optional()
					.describe(
						`Page size (default ${SUPPLY_LIST_PAGE_DEFAULT}, max ${SUPPLY_LIST_PAGE_MAX})`,
					),
				cursor: z
					.string()
					.optional()
					.describe("Cursor from a previous response's meta.nextCursor"),
				includeSourceMeals: z
					.boolean()
					.optional()
					.describe("Include source meal names on each line. Default false."),
			}),
			outputSchema: getSupplyListOutputSchema,
			scopes: ["mcp:read"],
			rateLimitCategory: "mcp_list",
			audit: false,
			handler: async (ctx, a) => {
				const limit = Math.min(
					a.limit ?? SUPPLY_LIST_PAGE_DEFAULT,
					SUPPLY_LIST_PAGE_MAX,
				);
				const decoded = a.cursor ? decodeCursor(a.cursor) : null;
				const afterDate = decoded ? readCursorDate(decoded.createdAt) : null;
				if (a.cursor && !afterDate) {
					return err(
						"get_supply_list",
						"invalid_input",
						"Malformed cursor; omit it to start from the first page.",
					);
				}
				const fetchOptions = {
					limit: limit + 1,
					after:
						decoded && afterDate
							? { createdAt: afterDate, id: decoded.id }
							: undefined,
					includeSourceMeals: a.includeSourceMeals === true,
				};
				let targetListId = a.listId;
				if (a.listId) {
					const enabled = await isFeatureEnabled(
						env,
						SUPPLY_MULTI_LISTS_FLAG,
						resolveAgentFlagContext(env, ctx),
					);
					if (!enabled) {
						return featureDisabled(
							"get_supply_list",
							SUPPLY_LIBRARY_DISABLED_MESSAGE,
							SUPPLY_LIBRARY_DISABLED_MESSAGE,
						);
					}
					await requireSupplyListTarget(env.DB, ctx.organizationId, a.listId, {
						multiListsEnabled: true,
					});
				} else {
					const live = await getSupplyList(env.DB, ctx.organizationId, {
						limit: 1,
					});
					if (!live) {
						return ok("get_supply_list", null);
					}
					targetListId = live.id;
				}
				if (!targetListId) {
					return ok("get_supply_list", null);
				}
				const fullList = await getSupplyListById(
					env.DB,
					ctx.organizationId,
					targetListId,
					fetchOptions,
				);
				if (!fullList) {
					return ok("get_supply_list", null);
				}
				const hasMore = fullList.items.length > limit;
				const pageItems = hasMore
					? fullList.items.slice(0, limit)
					: fullList.items;
				const last = pageItems[pageItems.length - 1];
				const lastCreated =
					last?.createdAt instanceof Date
						? last.createdAt.toISOString()
						: last
							? new Date(last.createdAt).toISOString()
							: null;
				return ok(
					"get_supply_list",
					{
						id: fullList.id,
						name: fullList.name,
						items: pageItems.map((i) => ({
							id: i.id,
							name: i.name,
							quantity: i.quantity,
							unit: i.unit,
							domain: i.domain,
							isPurchased: i.isPurchased,
							...(a.includeSourceMeals === true
								? { sourceMeals: i.sourceMealNames }
								: {}),
						})),
					},
					{
						meta: {
							nextCursor:
								hasMore && last && lastCreated
									? encodeCursor({ createdAt: lastCreated, id: last.id })
									: null,
						},
					},
				);
			},
		}),
		defineSharedTool({
			name: "get_meal_plan",
			description:
				"Retrieve the user's meal plan. days defaults to 7 (inclusive, max 14). When startDate is omitted, the window starts on the kitchen's local today, or today UTC when the kitchen has no time zone yet. Stored dates are not rewritten. Returns scheduled meals by date and slot (breakfast, lunch, dinner, snack), including cookedAt/consumedAt. status is planned or cooked for the household: cooked when cookedAt or a legacy consumedAt is set. Cooking is not eating. gramsPerServing is recipe-ingredient mass per serving when known — use it to convert plated grams/oz for log_manifest_intake; do not invent grams if it is null. When nutrition-manifest is on, the key has mcp:nutrition:read, and intake consent exists, each entry includes the caller's personalIntake and loggedByYou (true only after that caller logs a serving). Callers without that gate never receive loggedByYou. Pantry expiry stays on UTC calendar days.",
			inputSchema: z.object({
				startDate: z
					.string()
					.regex(/^\d{4}-\d{2}-\d{2}$/, "Must be YYYY-MM-DD format")
					.optional()
					.describe(
						"Window start (YYYY-MM-DD). Defaults to the kitchen's local today, or today UTC when no kitchen time zone is stored.",
					),
				days: z
					.number()
					.int()
					.min(1)
					.max(14)
					.optional()
					.default(7)
					.describe(
						"Inclusive day count from startDate. Defaults to 7, max 14.",
					),
			}),
			outputSchema: getMealPlanOutputSchema,
			scopes: ["mcp:read"],
			rateLimitCategory: "mcp_list",
			audit: false,
			handler: async (ctx, a) => {
				const plan = await getMealPlan(env.DB, ctx.organizationId);
				if (!plan) {
					return ok("get_meal_plan", null);
				}
				const startDate =
					a.startDate ??
					(await kitchenTodayForOrganization(env.DB, ctx.organizationId));
				const days = a.days ?? 7;
				const endDate = addUtcDays(startDate, days - 1);
				let entries = await getWeekEntries(env.DB, plan.id, startDate, endDate);
				// Personal intake is mcp:nutrition:read — never leak under mcp:read alone.
				if (await nutritionManifestReadable(env, ctx)) {
					try {
						entries = await attachPersonalIntakeToEntries(
							env,
							nutritionReadPrincipal(ctx),
							resolveAgentFlagContext(env, ctx),
							entries,
						);
					} catch (error) {
						if (!isNutritionConsentError(error)) {
							throw error;
						}
					}
				}
				return ok("get_meal_plan", {
					planId: plan.id,
					planName: plan.name,
					startDate,
					endDate,
					entries: entries.map((e) => ({
						id: e.id,
						date: e.date,
						slotType: e.slotType,
						mealId: e.mealId,
						mealName: e.mealName,
						servings: e.servingsOverride ?? e.mealServings,
						gramsPerServing: e.gramsPerServing ?? null,
						notes: e.notes,
						consumedAt: manifestTimestampIso(e.consumedAt),
						cookedAt: manifestTimestampIso(e.cookedAt),
						status: manifestKitchenStatus(e.cookedAt, e.consumedAt),
						...(e.personalIntake !== undefined
							? {
									personalIntake: e.personalIntake,
									loggedByYou: e.personalIntake != null,
								}
							: {}),
					})),
				});
			},
		}),
		defineSharedTool({
			name: "list_meals",
			description:
				"Galley index (cursor-paginated, default limit 100, max 200). Returns id, name, type, servings, domain, tag slugs, and compact per-serving nutrition. Ingredients are omitted unless includeIngredients is true. Directions and attributions are on get_meal. nutritionWarnings (only when present) flags numbers that look wrong; confirm them with the person before relying on them.",
			inputSchema: z.object({
				tag: z.string().optional(),
				domain: z.enum(["food", "household", "alcohol"]).optional(),
				limit: z.number().int().min(1).max(MAX_PAGE_LIMIT).optional(),
				cursor: z.string().optional(),
				includeIngredients: z
					.boolean()
					.optional()
					.describe(
						"Default false. False omits ingredients. True includes ingredient lines.",
					),
			}),
			outputSchema: listMealsOutputSchema,
			scopes: ["mcp:read"],
			rateLimitCategory: "mcp_list",
			audit: false,
			handler: async (ctx, a) => {
				const limit = a.limit ?? 100;
				const includeIngredients = a.includeIngredients === true;
				const decoded = a.cursor ? decodeCursor(a.cursor) : null;
				const cursorDate = decoded ? readCursorDate(decoded.createdAt) : null;
				if (a.cursor && !cursorDate) {
					return err(
						"list_meals",
						"invalid_input",
						"Malformed cursor; omit it to start from the first page.",
					);
				}
				const cursor =
					decoded && cursorDate
						? { createdAt: cursorDate, id: decoded.id }
						: null;
				const { items, nextCursor } = await getMealsPage(
					env.DB,
					ctx.organizationId,
					{
						limit,
						cursor,
						tag: a.tag,
						domain: a.domain,
						// Always load lines: the warnings need them to ignore water,
						// salt and spices (#16). They are returned only on request.
						includeIngredients: true,
					},
				);
				const mapped = items.map((m) => ({
					...toAgentMealIndexItem(
						{
							id: m.id,
							name: m.name,
							domain: m.domain,
							type: m.type,
							servings: m.servings,
							tags: m.tags,
							nutrition: m.nutrition,
							nutritionStatus: m.nutritionStatus,
							ingredients: includeIngredients
								? m.ingredients.map((i) => ({
										ingredientName: i.ingredientName,
										quantity: i.quantity,
										unit: i.unit,
										cargoId: i.cargoId ?? undefined,
										isOptional: i.isOptional ?? false,
										orderIndex: i.orderIndex ?? 0,
									}))
								: undefined,
						},
						{ includeIngredients },
					),
					...withNutritionWarnings(
						mealNutritionWarnings({
							nutrition: m.nutrition,
							nutritionStatus: m.nutritionStatus,
							servings: m.servings,
							ingredients: m.ingredients,
						}),
					),
				}));
				return ok("list_meals", mapped, {
					meta: {
						nextCursor: nextCursor
							? encodeCursor({
									createdAt: nextCursor.createdAt.toISOString(),
									id: nextCursor.id,
								})
							: null,
					},
				});
			},
		}),
		defineSharedTool({
			name: "get_meal",
			description:
				"Fetch one Galley meal by id, including directions, ingredients, equipment, and nutrition attributions. Use list_meals to choose an id. nutritionWarnings (only when present) flags numbers that look wrong; confirm them with the person before relying on them.",
			inputSchema: z.object({
				mealId: UuidSchema.describe("Meal id from list_meals"),
			}),
			scopes: ["mcp:read"],
			rateLimitCategory: "mcp_list",
			audit: false,
			handler: async (ctx, a) => {
				const meal = await getMeal(env.DB, ctx.organizationId, a.mealId);
				if (!meal) {
					return err("get_meal", "not_found", `Meal ${a.mealId} not found.`, {
						recoveryHint: "Call list_meals to find a valid meal id.",
					});
				}
				return ok("get_meal", {
					id: meal.id,
					name: meal.name,
					domain: meal.domain,
					description: meal.description ?? undefined,
					directions: parseDirections(meal.directions ?? undefined),
					equipment: meal.equipment ?? [],
					servings: meal.servings ?? 1,
					prepTime: meal.prepTime ?? undefined,
					cookTime: meal.cookTime ?? undefined,
					customFields: meal.customFields ?? {},
					type: meal.type,
					tags: meal.tags,
					ingredients: meal.ingredients.map((i) => ({
						ingredientName: i.ingredientName,
						quantity: i.quantity,
						unit: i.unit,
						cargoId: i.cargoId ?? undefined,
						isOptional: i.isOptional ?? false,
						orderIndex: i.orderIndex ?? 0,
					})),
					...(meal.nutrition ? { nutrition: meal.nutrition } : {}),
					...(meal.nutritionStatus
						? { nutritionStatus: meal.nutritionStatus }
						: {}),
					...withNutritionWarnings(
						mealNutritionWarnings({
							nutrition: meal.nutrition,
							nutritionStatus: meal.nutritionStatus,
							servings: meal.servings,
							ingredients: meal.ingredients,
						}),
					),
				});
			},
		}),
		defineSharedTool({
			name: "match_meals",
			description:
				"Find meals that can be made with the current pantry. Use 'strict' for fully cookable, 'delta' to see partial matches with what's missing. When the user has allergens configured, each result includes allergenFlags; use allergenPolicy 'exclude' to omit unsafe meals. Each result includes servings, nutritionStatus, and compact nutrition.perServing (energyKcal, proteinG, carbsG, fatG, fiberG) plus coverage when known — no attributions. Use with get_nutrition_summary.vsGoal when the user asks what to eat that fits remaining calories. Optional maxEnergyKcal excludes meals whose known per-serving energy is greater than the cap; meals with unknown kcal stay in the list. Meals with no required ingredients are never listed in strict mode; in delta mode they come last with needsIngredients:true, canMake:false and matchPercentage 0. nutritionWarnings (only when present) flags numbers that look wrong; confirm them with the person before relying on them.",
			inputSchema: z.object({
				mode: z.enum(["strict", "delta"]).optional().default("strict"),
				minMatch: z.number().min(0).max(100).optional().default(50),
				limit: z
					.number()
					.int()
					.positive()
					.max(MAX_MATCH_MEALS_LIMIT)
					.optional()
					.default(10),
				tags: z.string().optional(),
				allergenPolicy: z
					.enum(["flag", "exclude"])
					.optional()
					.default("flag")
					.describe(
						"flag: include allergenFlags on each meal; exclude: omit meals matching user allergens",
					),
				maxEnergyKcal: z
					.number()
					.positive()
					.max(20_000)
					.optional()
					.describe(
						"Exclude meals whose known per-serving energyKcal is greater than this cap. Unknown nutrition stays listed.",
					),
			}),
			outputSchema: matchMealsOutputSchema,
			scopes: ["mcp:read"],
			rateLimitCategory: "mcp_search",
			audit: false,
			handler: async (ctx, a) => {
				const limit = Math.min(a.limit ?? 10, MAX_MATCH_MEALS_LIMIT);
				const settings = await getUserSettings(env.DB, ctx.userId);
				const userAllergens = parseAllergens(settings.allergens);
				const allergenPolicy = a.allergenPolicy ?? "flag";
				// Ask for every scored candidate: Meals with no required ingredients
				// score 100 in the shared matcher and would otherwise take slots
				// before the filter below drops them (#14).
				const results = await matchMeals(env, ctx.organizationId, {
					mode: a.mode ?? "strict",
					minMatch: a.minMatch ?? 50,
					limit: MEAL_MATCH_CANDIDATE_CAP,
					preLimit: MEAL_MATCH_CANDIDATE_CAP,
					tags: a.tags,
				});
				const { ranked, needsIngredients } =
					splitMealsNeedingIngredients(results);
				const empty = new Set(needsIngredients);
				// strict: never list them. delta: after every real match, flagged.
				const ordered =
					(a.mode ?? "strict") === "strict"
						? ranked
						: [...ranked, ...needsIngredients];

				const mapped = ordered
					.map((r) => {
						const ingredientNames = (r.meal.ingredients ?? []).map(
							(i) => i.ingredientName,
						);
						const allergenFlags =
							userAllergens.length > 0
								? detectAllergens(ingredientNames, userAllergens)
								: [];
						const nutrition = compactMealMatchNutrition(r.meal.nutrition);
						const noIngredients = empty.has(r);
						return {
							mealId: r.meal.id,
							mealName: r.meal.name,
							matchPercentage: noIngredients
								? 0
								: Math.round(r.matchPercentage),
							canMake: noIngredients ? false : r.canMake,
							...(noIngredients ? { needsIngredients: true } : {}),
							servings: r.meal.servings ?? null,
							nutritionStatus: r.meal.nutritionStatus ?? null,
							nutrition,
							...withNutritionWarnings(
								mealNutritionWarnings({
									nutrition: r.meal.nutrition,
									nutritionStatus: r.meal.nutritionStatus,
									servings: r.meal.servings,
									ingredients: r.meal.ingredients,
								}),
							),
							allergenSafe: allergenFlags.length === 0,
							allergenFlags,
							missingIngredients: r.missingIngredients.map((m) => ({
								name: m.name,
								needed: `${m.requiredQuantity} ${m.unit}`,
								optional: m.isOptional,
							})),
						};
					})
					.filter(
						(row) =>
							allergenPolicy !== "exclude" ||
							userAllergens.length === 0 ||
							row.allergenSafe,
					)
					.filter((row) => {
						if (a.maxEnergyKcal == null) return true;
						const kcal = row.nutrition?.perServing.energyKcal;
						if (kcal == null) return true;
						return kcal <= a.maxEnergyKcal;
					})
					.slice(0, limit);

				return ok("match_meals", mapped);
			},
		}),
		defineSharedTool({
			name: "get_expiring_items",
			description:
				"FUTURE window only: list pantry items expiring today through N days ahead (UTC calendar days). Defaults to the user's expirationAlertDays when days is omitted. Already-expired items are in get_expired_items. Useful for reducing food waste and planning rescue meals.",
			inputSchema: z.object({
				days: z
					.number()
					.int()
					.positive()
					.max(MAX_EXPIRING_DAYS)
					.optional()
					.describe(
						"Lookahead window in UTC calendar days (defaults to user expirationAlertDays, usually 7)",
					),
			}),
			scopes: ["mcp:read"],
			rateLimitCategory: "mcp_list",
			audit: false,
			handler: async (ctx, a) => {
				const now = new Date();
				const lookaheadDays = await resolveExpirationAlertDays(
					env.DB,
					ctx.userId,
					a.days,
				);
				const expiringItems = await getExpiringCargo(
					env.DB,
					ctx.organizationId,
					lookaheadDays,
					MAX_EXPIRING_ITEMS,
					undefined,
					now,
				);
				return ok(
					"get_expiring_items",
					mapExpiryCargoItems(expiringItems, now),
				);
			},
		}),
		defineSharedTool({
			name: "get_expired_items",
			description:
				"List ALL pantry items whose expiry date is before today (UTC calendar days). No time window by default — expired is expired, regardless of age or stored status. Optional daysBack filters a lookback window. Per-item status is display nuance only. Useful for waste cleanup.",
			inputSchema: z.object({
				daysBack: z
					.number()
					.int()
					.positive()
					.max(MAX_EXPIRED_DAYS_BACK)
					.optional()
					.describe(
						"Optional UTC calendar days lookback filter (max 90). Omit for all expired items.",
					),
			}),
			scopes: ["mcp:read"],
			rateLimitCategory: "mcp_list",
			audit: false,
			handler: async (ctx, a) => {
				const now = new Date();
				const daysBack =
					a.daysBack === undefined
						? null
						: Math.min(a.daysBack, MAX_EXPIRED_DAYS_BACK);
				const [expiredItems, cargoStats] = await Promise.all([
					getExpiredCargo(
						env.DB,
						ctx.organizationId,
						daysBack,
						MAX_EXPIRING_ITEMS,
						undefined,
						now,
					),
					getCargoStats(env.DB, ctx.organizationId, now),
				]);
				return ok("get_expired_items", mapExpiryCargoItems(expiredItems, now), {
					meta: {
						expiredTotal: cargoStats.expiredCount,
						daysBack,
						total: expiredItems.length,
					},
				});
			},
		}),
		defineSharedTool({
			name: "get_kitchen_summary",
			description:
				"Single-call operational snapshot: temporal context, tier/credits/capacity, cargo stats with expiring/expired previews, meal plan entries, and active supply list preview. Prefer this for 'how is my kitchen?' before fanning out to granular tools. Meal plan status is planned or cooked (cookedAt or legacy consumedAt). Cooking is not eating. loggedByYou is included only when nutrition-manifest is on, the key has mcp:nutrition:read, and intake consent exists; it is the caller's own plate-up. When mcp:nutrition:read is granted and nutrition flags are on, includes personalNutritionToday (caller-only consumed/goal/vsGoal for the kitchen's local today, or today UTC when no zone is stored) — never household-shared. Pantry expiry stays on UTC calendar days.",
			inputSchema: z.object({
				manifestDays: z
					.number()
					.int()
					.min(1)
					.max(7)
					.optional()
					.default(1)
					.describe(
						"Meal plan lookahead in UTC calendar days starting today (default 1, max 7)",
					),
			}),
			outputSchema: getKitchenSummaryOutputSchema,
			scopes: ["mcp:read"],
			rateLimitCategory: "mcp_list",
			audit: false,
			handler: async (ctx, a) => {
				const manifestDays = a.manifestDays ?? 1;
				const includeLoggedByYou = await nutritionManifestReadable(env, ctx);
				const summary = await buildKitchenSummary(
					env,
					ctx.organizationId,
					ctx.userId,
					{
						manifestDays,
						...(includeLoggedByYou
							? {
									loggedByYouForEntries: (entryIds) =>
										lookupLoggedByYou(env, ctx, entryIds),
								}
							: {}),
					},
				);
				const personalNutritionToday = await maybePersonalNutritionToday(
					env,
					ctx,
				);
				return ok("get_kitchen_summary", {
					...summary,
					...(personalNutritionToday ? { personalNutritionToday } : {}),
				});
			},
		}),
	];
}

/**
 * Fingerprint of the caller's own tools/list (gap 1). Loaded lazily: the
 * fingerprint module imports the tool registry, which imports this file.
 */
async function currentToolsListFingerprint(
	env: McpToolsEnv,
): Promise<string | null> {
	try {
		const { toolsListFingerprintForEnv } = await import("../tools-fingerprint");
		return await toolsListFingerprintForEnv(
			env as unknown as Parameters<typeof toolsListFingerprintForEnv>[0],
		);
	} catch {
		return null;
	}
}

export function registerReadTools(server: McpServer, env: McpToolsEnv): void {
	for (const definition of createReadToolDefs(env)) {
		registerSharedMcpTool(server, env, definition);
	}
}
