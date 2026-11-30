import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { cookDeductionNote } from "../../cook-feedback";
import { cookMealFromGalley } from "../../galley-cook-manifest.server";
import { storedMealName } from "../../meal-name";
import {
	clearMealSelections,
	upsertMealSelection,
	validateMealOwnership,
} from "../../meal-selection.server";
import { createMeal, deleteMeal, updateMeal } from "../../meals.server";
import { isPlanFuelActionsEnabled } from "../../nutrition/fast-log-flag.server";
import {
	recomputeAndStoreMealNutrition,
	setMealNutritionOverride,
} from "../../nutrition/persist.server";
import { kitchenTodayForOrganization } from "../../org-supply-settings.server";
import { parseDirections } from "../../schemas/directions";
import { SLOT_TYPES } from "../../schemas/manifest";
import {
	McpCreateMealSchema,
	McpCreateMealWireSchema,
	McpUpdateMealSchema,
	McpUpdateMealWireSchema,
	storedMealNameFields,
} from "../../schemas/meal";
import { UuidSchema } from "../../schemas/uuid";
import {
	resolveAgentFlagContext,
	resolveAgentSurface,
} from "../agent-flag-context";
import {
	MCP_MEAL_NUTRITION_OVERRIDE_DESCRIPTION,
	McpMealNutritionOverrideField,
	pickUpdateMealNutritionOverride,
	readMcpMealNutritionOverride,
} from "../cargo-nutrition-input";
import { err, ok } from "../envelope";
import {
	agentMealNutrition,
	mealNutritionWarnings,
	withNutritionWarnings,
} from "../nutrition-warnings";
import {
	defineSharedTool,
	type McpToolsEnv,
	registerSharedMcpTool,
} from "../tool-runtime";

/** A stored Meal's nutritionStatus, when the row carries one. */
function mealNutritionStatus(meal: object): string | null | undefined {
	const status = (meal as { nutritionStatus?: unknown }).nutritionStatus;
	return typeof status === "string" ? status : undefined;
}

export function createGalleyToolDefs(env: McpToolsEnv) {
	return [
		defineSharedTool({
			name: "create_meal",
			description:
				"Create a Meal in the Galley from a complete structured Meal (Ingredients, directions, servings). No credits. For a link, read the page or caption yourself and pass the structured Meal; Copilot users should use Galley Import. Confirm any nutritionWarnings with the person.",
			inputSchema: z.object({
				meal: McpCreateMealWireSchema,
			}),
			scopes: ["mcp:galley:write"],
			rateLimitCategory: "mcp_write",
			audit: true,
			handler: async (ctx, a) => {
				const submittedName = a.meal.name;
				const parsed = McpCreateMealSchema.parse(a.meal);
				const created = await createMeal(env.DB, ctx.organizationId, parsed, {
					env,
					userId: ctx.userId,
				});
				const nameFields = storedMealNameFields(
					storedMealName(submittedName),
					created?.name ?? parsed.name,
				);
				return ok(
					"create_meal",
					{
						id: created?.id,
						name: nameFields.name,
						...(nameFields.submittedName
							? { submittedName: nameFields.submittedName }
							: {}),
						servings: created?.servings,
						ingredientCount: created?.ingredients.length ?? 0,
						tags: created?.tags ?? [],
						directions: parseDirections(created?.directions ?? undefined),
						...(created?.nutrition
							? { nutrition: agentMealNutrition(created.nutrition) }
							: {}),
						// v1.13.1 finding 5: the same warnings get_meal returns.
						...(created
							? withNutritionWarnings(
									mealNutritionWarnings({
										nutrition: created.nutrition,
										nutritionStatus: mealNutritionStatus(created),
										servings: created.servings,
										ingredients: created.ingredients,
									}),
								)
							: {}),
					},
					nameFields.warning ? { warnings: [nameFields.warning] } : undefined,
				);
			},
		}),
		defineSharedTool({
			name: "update_meal",
			description:
				"Update a Galley Meal: pass the complete meal object with id (from get_meal). nutritionOverride sets per-serving values yourself; null returns to totals computed from Ingredients. The reply has nutrition.source: meal_override, computed, or null while computing. Confirm any nutritionWarnings with the person.",
			inputSchema: z.object({
				meal: McpUpdateMealWireSchema.extend({
					nutritionOverride: McpMealNutritionOverrideField.optional().describe(
						"Same as the top-level nutritionOverride. Send it in one place only.",
					),
				}),
				nutritionOverride: McpMealNutritionOverrideField.optional().describe(
					MCP_MEAL_NUTRITION_OVERRIDE_DESCRIPTION,
				),
			}),
			scopes: ["mcp:galley:write"],
			rateLimitCategory: "mcp_write",
			audit: true,
			handler: async (ctx, a) => {
				const picked = pickUpdateMealNutritionOverride(
					a.nutritionOverride,
					a.meal.nutritionOverride,
				);
				if (picked.kind === "conflict") {
					return err(
						"update_meal",
						"invalid_input",
						"nutritionOverride was sent both at the top level and inside meal. Send it once.",
						{
							details: { field: "meal.nutritionOverride" },
							recoveryHint:
								"Keep the top-level nutritionOverride and remove meal.nutritionOverride.",
						},
					);
				}
				const override = readMcpMealNutritionOverride(picked.raw);
				if (override?.kind === "invalid") {
					const field =
						picked.kind === "nested"
							? `meal.${override.field}`
							: override.field;
					return err("update_meal", "invalid_input", override.message, {
						details: { field },
						recoveryHint:
							"Send nutritionOverride as { energyKcal, proteinG, fatG, carbsG } per serving, null to clear, or omit it.",
					});
				}
				const submittedName = a.meal.name;
				const parsed = McpUpdateMealSchema.parse(a.meal);
				const { id, ...mealInput } = parsed;
				const updated = await updateMeal(
					env.DB,
					ctx.organizationId,
					id,
					mealInput,
					{ env, userId: ctx.userId },
				);
				if (!updated) {
					return err("update_meal", "not_found", "Meal not found.", {
						recoveryHint: "Call list_meals to find a valid meal id.",
					});
				}
				let nutrition = updated.nutrition;
				if (override) {
					const stored = await setMealNutritionOverride(
						env,
						env.DB,
						id,
						ctx.organizationId,
						override.kind === "set" ? override.perServing : null,
						resolveAgentFlagContext(env, ctx),
					);
					nutrition = stored ?? null;
					if (override.kind === "clear") {
						// Return the recomputed Ingredient totals, not an empty reply.
						nutrition = await recomputeAndStoreMealNutrition(
							env,
							env.DB,
							id,
							ctx.organizationId,
							resolveAgentFlagContext(env, ctx),
						).catch(() => null);
					}
				}
				const nameFields = storedMealNameFields(
					storedMealName(submittedName),
					updated.name,
				);
				const warnings = [
					...(nameFields.warning ? [nameFields.warning] : []),
					...(override?.kind === "set" && override.aliasesUsed.length > 0
						? [
								`Nutrition aliases mapped to canonical fields: ${override.aliasesUsed.join(", ")}. Prefer energyKcal, proteinG, fatG, carbsG.`,
							]
						: []),
				];
				return ok(
					"update_meal",
					{
						id: updated.id,
						name: nameFields.name,
						...(nameFields.submittedName
							? { submittedName: nameFields.submittedName }
							: {}),
						domain: updated.domain,
						description: updated.description,
						directions: parseDirections(updated.directions ?? undefined),
						servings: updated.servings,
						ingredients: updated.ingredients.map((i) => ({
							ingredientName: i.ingredientName,
							quantity: i.quantity,
							unit: i.unit,
							isOptional: i.isOptional === true,
						})),
						tags: updated.tags,
						...(nutrition || override?.kind === "clear"
							? { nutrition: nutrition ? agentMealNutrition(nutrition) : null }
							: {}),
						// v1.13.1 finding 5: the same warnings get_meal returns.
						...withNutritionWarnings(
							mealNutritionWarnings({
								nutrition,
								// An override or a fresh recompute is current.
								nutritionStatus: override
									? "current"
									: mealNutritionStatus(updated),
								servings: updated.servings,
								ingredients: updated.ingredients,
							}),
						),
					},
					warnings.length > 0 ? { warnings } : undefined,
				);
			},
		}),
		defineSharedTool({
			name: "delete_meal",
			description:
				"Delete a Meal from the Galley, with its Ingredients, tags and Manifest entries.",
			inputSchema: z.object({
				mealId: UuidSchema,
			}),
			scopes: ["mcp:galley:write"],
			rateLimitCategory: "mcp_write",
			audit: true,
			needsApproval: true,
			destructiveHint: true,
			handler: async (ctx, a) => {
				const result = await deleteMeal(env.DB, ctx.organizationId, a.mealId);
				if (!result.deleted) {
					return err("delete_meal", "not_found", "Meal not found.");
				}
				return ok("delete_meal", {
					deleted: true,
					mealId: a.mealId,
					deletedPlanEntryCount: result.deletedPlanEntryCount,
				});
			},
		}),
		defineSharedTool({
			name: "set_active_meals",
			description:
				"Set the Galley's selected Meals to exactly mealIds (clears the rest), optionally syncing Supply.",
			inputSchema: z.object({
				mealIds: z.array(UuidSchema).max(50),
				syncSupply: z.boolean().optional().default(false),
			}),
			scopes: ["mcp:galley:write"],
			rateLimitCategory: "mcp_write",
			audit: true,
			needsApproval: (args) => args.syncSupply === true,
			handler: async (ctx, a) => {
				for (const mealId of a.mealIds) {
					const owns = await validateMealOwnership(
						env.DB,
						ctx.organizationId,
						mealId,
					);
					if (!owns) {
						return err(
							"set_active_meals",
							"not_found",
							`Meal ${mealId} not found.`,
						);
					}
				}
				await clearMealSelections(env.DB, ctx.organizationId);
				for (const mealId of a.mealIds) {
					await upsertMealSelection(env.DB, ctx.organizationId, mealId, null);
				}
				let supplySynced = false;
				if (a.syncSupply) {
					const includeCargoPlanLines = await isPlanFuelActionsEnabled(
						env,
						resolveAgentFlagContext(env, ctx),
					);
					const { createSupplyListFromSelectedMeals } = await import(
						"../../supply.server"
					);
					await createSupplyListFromSelectedMeals(
						env,
						ctx.organizationId,
						undefined,
						{
							trigger: "mcp_sync_supply",
							organizationId: ctx.organizationId,
						},
						"metric",
						ctx.userId,
						includeCargoPlanLines,
					);
					supplySynced = true;
				}
				return ok("set_active_meals", {
					activeCount: a.mealIds.length,
					mealIds: a.mealIds,
					supplySynced,
				});
			},
		}),
		defineSharedTool({
			name: "clear_active_meals",
			description: "Clear every selected Meal in the Galley.",
			inputSchema: z.object({}),
			scopes: ["mcp:galley:write"],
			rateLimitCategory: "mcp_write",
			audit: true,
			needsApproval: true,
			destructiveHint: true,
			handler: async (ctx, _a) => {
				const result = await clearMealSelections(env.DB, ctx.organizationId);
				return ok("clear_active_meals", result);
			},
		}),
		defineSharedTool({
			name: "consume_meal",
			description:
				"Cook a Galley Meal and deduct its Ingredients from Cargo; may also add a cooked entry to today's Manifest. Logs no Fuel entry: when offerPersonalLog is true, ask first, then use log_manifest_intake.",
			inputSchema: z.object({
				mealId: UuidSchema,
				servings: z.number().int().positive().optional(),
				confirmInsufficient: z.boolean().optional(),
				date: z
					.string()
					.regex(/^\d{4}-\d{2}-\d{2}$/)
					.optional()
					.describe(
						"YYYY-MM-DD for the Manifest bridge (defaults to the kitchen's local today, or today UTC when no zone is stored).",
					),
				slotType: z.enum(SLOT_TYPES).optional(),
			}),
			scopes: ["mcp:galley:write", "mcp:inventory:write"],
			rateLimitCategory: "mcp_write",
			audit: true,
			needsApproval: (args) => args.confirmInsufficient === true,
			handler: async (ctx, a) => {
				const surface = resolveAgentSurface(ctx);
				const result = await cookMealFromGalley(
					env,
					ctx.organizationId,
					a.mealId,
					{
						flagContext: resolveAgentFlagContext(env, ctx),
						servings: a.servings,
						confirmInsufficient: a.confirmInsufficient,
						userId: ctx.userId,
						source: surface,
						date:
							a.date ??
							(await kitchenTodayForOrganization(env.DB, ctx.organizationId)),
						slotType: a.slotType,
					},
				);
				if (result.requiresConfirmation) {
					return ok("consume_meal", {
						consumed: false,
						requiresConfirmation: true,
						missingIngredients: result.missingIngredients,
						mealId: a.mealId,
						note: "Insufficient cargo. Retry with confirmInsufficient: true to cook and deduct what's available.",
					});
				}
				return ok("consume_meal", {
					consumed: true,
					requiresConfirmation: false,
					missingIngredients: undefined,
					mealId: a.mealId,
					servings: result.servings ?? a.servings ?? "default",
					deductions: result.deductions,
					partialCook: result.partialCook ?? false,
					skippedIngredients: result.skippedIngredients,
					bridgedToManifest: result.bridgedToManifest,
					entryId: result.entry?.id,
					offerPersonalLog: result.offerPersonalLog,
					note: cookDeductionNote({
						partialCook: result.partialCook,
						skippedIngredients: result.skippedIngredients,
						deductionCount: result.deductions.length,
					}),
				});
			},
		}),
	];
}

export function registerGalleyTools(server: McpServer, env: McpToolsEnv): void {
	for (const definition of createGalleyToolDefs(env)) {
		registerSharedMcpTool(server, env, definition);
	}
}
