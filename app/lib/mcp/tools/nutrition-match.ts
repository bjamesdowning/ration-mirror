import { z } from "zod";
import { getCargoByIds, updateItem } from "../../cargo.server";
import { normalizeForMatch } from "../../matching";
import { hasAllCoreMacros } from "../../nutrition/cargo-nutrition.server";
import { upsertOrgMatchDecision } from "../../nutrition/match-ledger.server";
import { maybeResolveCargoNutrition } from "../../nutrition/persist.server";
import {
	hydrateUserChosenFood,
	searchFoodCandidates,
} from "../../nutrition/resolve-food.server";
import type { NutritionSnapshot } from "../../nutrition/types";
import { isUsdaNutrientProfileUsable } from "../../nutrition/usda-profile-quality";
import { UuidSchema } from "../../schemas/uuid";
import { toSupportedUnit } from "../../units";
import { resolveAgentFlagContext } from "../agent-flag-context";
import { err, ok } from "../envelope";
import { agentCargoNutrition } from "../nutrition-warnings";
import { defineSharedTool, type McpToolsEnv } from "../tool-runtime";

const CORE = ["energyKcal", "proteinG", "fatG", "carbG"] as const;

/**
 * Fix a wrong or missing USDA match on a Cargo item (#33): search_foods lists
 * candidates, set_nutrition_match records the person's pick for the Galley and
 * re-resolves the item. The pick is stored as a "user" decision in the
 * Galley's match ledger, which resolve reads before the curated alias, the
 * shared cache and the ranker, so later Cargo with the same name gets it too.
 */
export function createNutritionMatchToolDefs(env: McpToolsEnv) {
	return [
		defineSharedTool({
			name: "search_foods",
			description:
				"List USDA foods for a name so the person can pick the right one, for example after add_cargo_item returned a low_confidence or no_nutrition warning. Read-only. Each candidate has fdcId, description, matchScore (0-1, best first), per100g values (null when USDA does not list a value) and complete (all of energyKcal, proteinG, fatG, carbG known). Foods with none of those four values are left out. Pass the chosen fdcId to set_nutrition_match; the item then gets per100g, and perServing for one USDA household serving (nutrition.serving says its grams).",
			inputSchema: z.object({
				query: z
					.string()
					.trim()
					.min(1)
					.describe("Food name, e.g. 'whole milk'"),
				limit: z
					.number()
					.int()
					.min(1)
					.max(10)
					.optional()
					.describe("Maximum candidates (default 5, max 10)"),
			}),
			scopes: ["mcp:read"],
			rateLimitCategory: "mcp_search",
			audit: false,
			handler: async (_ctx, a) => {
				const candidates = await searchFoodCandidates(
					env,
					a.query,
					a.limit ?? 5,
				);
				return ok(
					"search_foods",
					{
						candidates: candidates.map((c) => ({
							fdcId: c.fdcId,
							description: c.description,
							matchScore: c.matchScore,
							per100g: c.per100g,
							complete: hasAllCoreMacros(c.per100g),
						})),
					},
					candidates.length === 0
						? {
								warnings: [
									`No USDA food matched "${a.query}". Try a simpler name, or send nutrition per 100 g with update_cargo_item.`,
								],
							}
						: undefined,
				);
			},
		}),
		defineSharedTool({
			name: "set_nutrition_match",
			description:
				"Attach the USDA food the person picked (fdcId from search_foods) to a Cargo item. Remembered for this Galley: Cargo with the same name gets the same food from now on. Meals that use the item are re-totalled in the background; mealsQueued says how many. The food must list energyKcal, proteinG, fatG and carbG. To enter label numbers instead, use update_cargo_item nutrition.",
			inputSchema: z.object({
				itemId: UuidSchema,
				fdcId: z
					.number()
					.int()
					.positive()
					.describe("USDA FoodData Central id from search_foods"),
			}),
			scopes: ["mcp:inventory:write"],
			rateLimitCategory: "mcp_write",
			audit: true,
			handler: async (ctx, a) => {
				const [item] = await getCargoByIds(env.DB, ctx.organizationId, [
					a.itemId,
				]);
				if (!item) {
					return err(
						"set_nutrition_match",
						"not_found",
						`Cargo item ${a.itemId} not found.`,
						{
							details: { field: "itemId" },
							recoveryHint:
								"Call search_ingredients or list_inventory to find a valid itemId.",
						},
					);
				}
				const food = await hydrateUserChosenFood(env, a.fdcId);
				if (!food) {
					return err(
						"set_nutrition_match",
						"not_found",
						`USDA food ${a.fdcId} is not in the nutrition database.`,
						{
							details: { field: "fdcId" },
							recoveryHint: "Pick an fdcId returned by search_foods.",
						},
					);
				}
				if (!hasAllCoreMacros(food.nutrientsPer100g)) {
					const missing = CORE.filter((k) => food.nutrientsPer100g[k] == null);
					return err(
						"set_nutrition_match",
						"invalid_input",
						`USDA food ${a.fdcId} does not list ${missing.join(", ")}.`,
						{
							details: { field: "fdcId", missing },
							recoveryHint:
								"Pick a candidate with complete:true, or send label values per 100 g with update_cargo_item nutrition.",
						},
					);
				}
				if (!isUsdaNutrientProfileUsable(food.nutrientsPer100g)) {
					return err(
						"set_nutrition_match",
						"invalid_input",
						`USDA food ${a.fdcId} has energy that does not fit its protein, fat and carbs, so it is not used.`,
						{
							details: { field: "fdcId" },
							recoveryHint:
								"Pick another candidate, or send label values per 100 g with update_cargo_item nutrition.",
						},
					);
				}
				const normalizedName = normalizeForMatch(item.name);
				if (!normalizedName) {
					return err(
						"set_nutrition_match",
						"invalid_input",
						"This Cargo item's name has no letters to match on.",
						{
							details: { field: "itemId" },
							recoveryHint:
								"Rename the item with update_cargo_item, then try again.",
						},
					);
				}
				await upsertOrgMatchDecision(env, {
					organizationId: ctx.organizationId,
					normalizedName,
					fdcId: a.fdcId,
					description: food.description,
					resolutionKind: "hit",
					decisionSource: "user",
					matchQuality: "verified",
					matchScore: null,
					scoreMargin: null,
					reviewedByUserId: ctx.userId,
				});
				const flagContext = resolveAgentFlagContext(env, ctx);
				const snapshot: NutritionSnapshot | null =
					await maybeResolveCargoNutrition(env, item.name, flagContext, {
						allowAiEstimate: false,
						quantity: item.quantity,
						unit: toSupportedUnit(item.unit) ?? null,
						organizationId: ctx.organizationId,
						userId: ctx.userId,
					});
				if (!snapshot || snapshot.fdcId !== a.fdcId) {
					return err(
						"set_nutrition_match",
						"feature_disabled",
						"The pick was saved for this Galley but not applied to the item: nutrition is off for this kitchen.",
						{
							details: { field: "fdcId" },
							recoveryHint:
								"The pick is remembered and applies when nutrition is on.",
						},
					);
				}
				let mealsQueued: number | undefined;
				const updated = await updateItem(
					env,
					ctx.organizationId,
					item.id,
					{},
					{
						userId: ctx.userId,
						flagContext,
						setNutrition: snapshot,
						onMealsQueued: (count) => {
							mealsQueued = count;
						},
					},
				);
				if (!updated) {
					return err(
						"set_nutrition_match",
						"not_found",
						`Cargo item ${a.itemId} not found.`,
						{ details: { field: "itemId" } },
					);
				}
				return ok("set_nutrition_match", {
					id: updated.id,
					name: updated.name,
					fdcId: a.fdcId,
					description: food.description,
					nutrition: agentCargoNutrition(updated.nutrition),
					...(mealsQueued ? { mealsQueued } : {}),
				});
			},
		}),
	];
}
