import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { isFeatureEnabled } from "../../feature-flags/flags.server";
import { ensureMealPlan } from "../../manifest.server";
import { fuelEntryIdsForIntakes } from "../../nutrition/diary.server";
import {
	serializeNutritionGoal,
	serializeNutritionSummary,
} from "../../nutrition/dto.server";
import { isNutritionWaterEnabled } from "../../nutrition/fast-log-flag.server";
import {
	INTAKE_SERVINGS_MAX,
	INTAKE_SERVINGS_MIN,
} from "../../nutrition/intake-amount";
import {
	clearGoal,
	clearManifestIntakes,
	deriveNutritionOperationKey,
	getHistory,
	getSummary,
	logManifestIntakes,
	setGoal,
} from "../../nutrition/service.server";
import { kitchenTodayForOrganization } from "../../org-supply-settings.server";
import {
	IntakeNotesSchema,
	refineIntakeAmountFields,
} from "../../schemas/manifest";
import {
	NutritionGoalUpsertSchema,
	NutritionSummaryQuerySchema,
	WATER_GOAL_MAX_ML,
} from "../../schemas/nutrition";
import { UuidSchema } from "../../schemas/uuid";
import {
	resolveAgentFlagContext,
	resolveAgentSurface,
} from "../agent-flag-context";
import type { McpToolContext } from "../auth";
import { err, featureDisabled, ok } from "../envelope";
import {
	intakeNutritionWarnings,
	withNutritionWarnings,
} from "../nutrition-warnings";
import {
	compactManifestIntakeResult,
	withPerDayVsGoal,
} from "../result-shapes";
import {
	defineSharedTool,
	type McpToolsEnv,
	registerSharedMcpTool,
} from "../tool-runtime";
import { createQuickEatToolDefs } from "./quick-eat";

function nutritionPrincipal(ctx: McpToolContext) {
	const surface = resolveAgentSurface(ctx);
	return {
		userId: ctx.userId,
		organizationId: ctx.organizationId,
		surface,
		authMethod: ctx.authMethod,
		credentialId: ctx.apiKeyId || null,
		clientId: ctx.oauthClientId ?? null,
		scopes: [
			...(ctx.scopes.includes("mcp:nutrition:read") ? ["nutrition:read"] : []),
			...(ctx.scopes.includes("mcp:nutrition:write")
				? ["nutrition:write"]
				: []),
		],
		requestId: crypto.randomUUID(),
	};
}

const intakePortionSchema = z
	.object({
		entryId: UuidSchema,
		servings: z
			.number()
			.min(INTAKE_SERVINGS_MIN)
			.max(INTAKE_SERVINGS_MAX)
			.optional()
			.describe("Meal servings eaten (0.01–100). Use this or amount+unit."),
		amount: z
			.number()
			.positive()
			.optional()
			.describe("Eaten quantity in `unit` when not sending servings alone."),
		unit: z
			.enum(["serving", "servings", "g", "oz"])
			.optional()
			.describe("serving, g, or oz. Required with amount."),
		idempotencyKey: UuidSchema,
		notes: IntakeNotesSchema,
	})
	.superRefine(refineIntakeAmountFields);

/** Nutrition reads are listed when goals or the Manifest nutrition view is on. */
async function nutritionReadListed(env: McpToolsEnv): Promise<boolean> {
	const flagContext = resolveAgentFlagContext(env, env.__mcp);
	const [goalsOn, manifestOn] = await Promise.all([
		isFeatureEnabled(env, "nutrition-goals", flagContext),
		isFeatureEnabled(env, "nutrition-manifest", flagContext),
	]);
	return goalsOn || manifestOn;
}

export function createNutritionToolDefs(env: McpToolsEnv) {
	return [
		defineSharedTool({
			name: "get_nutrition_summary",
			description:
				"The caller's daily nutrition totals (energy, macros, fibre) for from..to (default the kitchen's today), with the active goal. For 'how much is left' read vsGoal (last day) or days[].vsGoal; do not subtract yourself. Totals may include Fuel entries logged in other kitchens. Not the iPhone Macros averages. Not medical advice.",
			inputSchema: z.object({
				from: z
					.string()
					.regex(/^\d{4}-\d{2}-\d{2}$/, "Must be YYYY-MM-DD")
					.optional()
					.describe(
						"Inclusive start date (defaults to the kitchen's local today, or today UTC when no zone is stored)",
					),
				to: z
					.string()
					.regex(/^\d{4}-\d{2}-\d{2}$/, "Must be YYYY-MM-DD")
					.optional()
					.describe(
						"Inclusive end date (defaults to the kitchen's local today, or today UTC when no zone is stored)",
					),
			}),
			scopes: ["mcp:nutrition:read"],
			rateLimitCategory: "mcp_list",
			audit: false,
			readOnlyHint: true,
			// #18: list only for callers who can use it.
			mcpListedWhen: nutritionReadListed,
			handler: async (ctx, a) => {
				const flagContext = resolveAgentFlagContext(env, ctx);
				const [goalsOn, manifestOn] = await Promise.all([
					isFeatureEnabled(env, "nutrition-goals", flagContext),
					isFeatureEnabled(env, "nutrition-manifest", flagContext),
				]);
				if (!goalsOn && !manifestOn) {
					return featureDisabled(
						"get_nutrition_summary",
						"Nutrition summary is unavailable while nutrition flags are off.",
						"Nutrition totals are not on for this account yet. Use Cargo, Galley and Manifest without them.",
					);
				}
				const today = await kitchenTodayForOrganization(
					env.DB,
					ctx.organizationId,
				);
				const parsed = NutritionSummaryQuerySchema.safeParse({
					from: a.from ?? today,
					to: a.to ?? today,
				});
				if (!parsed.success) {
					return err(
						"get_nutrition_summary",
						"invalid_input",
						"from must be on or before to (YYYY-MM-DD).",
						{ details: parsed.error.flatten() },
					);
				}
				const principal = nutritionPrincipal(ctx);
				const summary = await getSummary(
					env,
					principal,
					flagContext,
					parsed.data.from,
					parsed.data.to,
				);
				return ok(
					"get_nutrition_summary",
					withPerDayVsGoal(serializeNutritionSummary(summary)),
					{
						outcome: "no_effect",
						requestId: principal.requestId,
					},
				);
			},
		}),
		defineSharedTool({
			name: "list_nutrition_intakes",
			description:
				"The caller's Fuel entries and eaten Manifest servings for a UTC date range, cursor-paginated (default 100, max 200). May include entries from other kitchens. Confirm very large values with the person. Not medical advice.",
			inputSchema: z.object({
				from: z
					.string()
					.regex(/^\d{4}-\d{2}-\d{2}$/, "Must be YYYY-MM-DD")
					.describe("Inclusive UTC start date"),
				to: z
					.string()
					.regex(/^\d{4}-\d{2}-\d{2}$/, "Must be YYYY-MM-DD")
					.describe("Inclusive UTC end date"),
				limit: z.number().int().min(1).max(200).optional(),
				cursor: z.string().optional(),
			}),
			scopes: ["mcp:nutrition:read"],
			rateLimitCategory: "mcp_list",
			audit: false,
			readOnlyHint: true,
			// #18: list only for callers who can use it.
			mcpListedWhen: nutritionReadListed,
			handler: async (ctx, a) => {
				const flagContext = resolveAgentFlagContext(env, ctx);
				const [goalsOn, manifestOn] = await Promise.all([
					isFeatureEnabled(env, "nutrition-goals", flagContext),
					isFeatureEnabled(env, "nutrition-manifest", flagContext),
				]);
				if (!goalsOn && !manifestOn) {
					return featureDisabled(
						"list_nutrition_intakes",
						"Nutrition intake history is unavailable while nutrition flags are off.",
						"Nutrition totals are not on for this account yet. Use get_meal_plan for the schedule.",
					);
				}
				const parsed = NutritionSummaryQuerySchema.safeParse({
					from: a.from,
					to: a.to,
				});
				if (!parsed.success) {
					return err(
						"list_nutrition_intakes",
						"invalid_input",
						"from must be on or before to (YYYY-MM-DD).",
						{ details: parsed.error.flatten() },
					);
				}
				const principal = nutritionPrincipal(ctx);
				const result = await getHistory(
					env,
					principal,
					flagContext,
					parsed.data.from,
					parsed.data.to,
					{ limit: a.limit ?? 100, cursor: a.cursor },
				);
				// #20: a stable fuelEntryId per row and `name` beside mealName.
				const fuelIds = await fuelEntryIdsForIntakes(
					env,
					ctx.userId,
					result.items.map((item) => item.id),
				).catch(() => new Map<string, string>());
				return ok(
					"list_nutrition_intakes",
					{
						items: result.items.map((item) => ({
							...item,
							name: item.mealName ?? null,
							fuelEntryId: fuelIds.get(item.id) ?? item.id,
							...withNutritionWarnings(intakeNutritionWarnings(item)),
						})),
					},
					{
						meta: { nextCursor: result.nextCursor },
						outcome: "no_effect",
						requestId: principal.requestId,
					},
				);
			},
		}),
		defineSharedTool({
			name: "set_nutrition_goal",
			description:
				"Set the caller's daily nutrition goal (any of energy, macros, fibre, water; at least one) using operationKey. Store only numbers the person states. Do not suggest, calculate, or invent a target. Not medical advice.",
			inputSchema: z.object({
				dailyEnergyKcal: z
					.number()
					.positive()
					.max(20_000)
					.nullable()
					.optional(),
				proteinG: z.number().nonnegative().max(2_000).nullable().optional(),
				carbsG: z
					.number()
					.nonnegative()
					.max(2_000)
					.nullable()
					.optional()
					.describe(
						"Daily carbohydrate grams. carbG is an alias stored as carbsG.",
					),
				carbG: z
					.number()
					.nonnegative()
					.max(2_000)
					.nullable()
					.optional()
					.describe("Alias of carbsG. Persisted as carbsG."),
				fatG: z.number().nonnegative().max(2_000).nullable().optional(),
				fiberG: z.number().nonnegative().max(500).nullable().optional(),
				waterMl: z
					.number()
					.int()
					.min(1)
					.max(WATER_GOAL_MAX_ML)
					.nullable()
					.optional()
					.describe(
						"Daily water goal in whole ml. Omit to keep the current water goal; null clears it. Sending only waterMl keeps the other targets.",
					),
				effectiveFrom: z
					.string()
					.regex(/^\d{4}-\d{2}-\d{2}$/, "Must be YYYY-MM-DD"),
				operationKey: UuidSchema,
			}),
			scopes: ["mcp:nutrition:write"],
			rateLimitCategory: "mcp_write",
			audit: true,
			idempotentHint: true,
			// #18: list only for callers who can use it.
			mcpListedWhen: (e) =>
				isFeatureEnabled(
					e,
					"nutrition-goals",
					resolveAgentFlagContext(e, e.__mcp),
				),
			handler: async (ctx, a) => {
				const flagContext = resolveAgentFlagContext(env, ctx);
				const enabled = await isFeatureEnabled(
					env,
					"nutrition-goals",
					flagContext,
				);
				if (!enabled) {
					return featureDisabled(
						"set_nutrition_goal",
						"Nutrition goals are not on for this account yet.",
						"Nutrition goals are not on for this account yet.",
					);
				}
				if (
					a.waterMl !== undefined &&
					!(await isNutritionWaterEnabled(env, flagContext))
				) {
					return featureDisabled(
						"set_nutrition_goal",
						"Water tracking is unavailable.",
						"Water goals are not on for this account yet. Send the goal without waterMl.",
					);
				}
				const parsed = NutritionGoalUpsertSchema.safeParse(a);
				if (!parsed.success) {
					return err(
						"set_nutrition_goal",
						"invalid_input",
						"Set at least one nutrient target.",
						{ details: parsed.error.flatten() },
					);
				}
				const principal = nutritionPrincipal(ctx);
				const result = await setGoal(env, principal, flagContext, {
					operationKey: parsed.data.operationKey,
					dailyEnergyKcal: parsed.data.dailyEnergyKcal,
					proteinG: parsed.data.proteinG,
					carbsG: parsed.data.carbsG,
					fatG: parsed.data.fatG,
					fiberG: parsed.data.fiberG ?? null,
					effectiveFrom: parsed.data.effectiveFrom,
					...(parsed.data.waterMl !== undefined
						? { waterMl: parsed.data.waterMl }
						: {}),
					...(parsed.data.keepOtherTargets ? { keepOtherTargets: true } : {}),
				});
				return ok(
					"set_nutrition_goal",
					{
						goal: serializeNutritionGoal(result.goal),
						operationId: result.operationId,
						replayed: result.replayed,
					},
					{
						outcome: result.replayed ? "replayed" : "committed",
						requestId: principal.requestId,
						operationId: result.operationId,
					},
				);
			},
		}),
		defineSharedTool({
			name: "clear_nutrition_goal",
			description:
				"Close the caller's open nutrition goals as of asOfDate (default the kitchen's today), using operationKey.",
			inputSchema: z.object({
				asOfDate: z
					.string()
					.regex(/^\d{4}-\d{2}-\d{2}$/, "Must be YYYY-MM-DD")
					.optional()
					.describe(
						"Calendar date to close goals as of (default: kitchen local today, or UTC when no zone is stored)",
					),
				operationKey: UuidSchema,
			}),
			scopes: ["mcp:nutrition:write"],
			rateLimitCategory: "mcp_write",
			audit: true,
			needsApproval: true,
			destructiveHint: true,
			idempotentHint: true,
			// #18: list only for callers who can use it.
			mcpListedWhen: (e) =>
				isFeatureEnabled(
					e,
					"nutrition-goals",
					resolveAgentFlagContext(e, e.__mcp),
				),
			handler: async (ctx, a) => {
				const flagContext = resolveAgentFlagContext(env, ctx);
				const enabled = await isFeatureEnabled(
					env,
					"nutrition-goals",
					flagContext,
				);
				if (!enabled) {
					return featureDisabled(
						"clear_nutrition_goal",
						"Nutrition goals are not on for this account yet.",
						"Nutrition goals are not on for this account yet.",
					);
				}
				const asOfDate =
					a.asOfDate ??
					(await kitchenTodayForOrganization(env.DB, ctx.organizationId));
				const principal = nutritionPrincipal(ctx);
				const result = await clearGoal(env, principal, flagContext, {
					operationKey: a.operationKey,
					asOfDate,
				});
				return ok(
					"clear_nutrition_goal",
					{ ...result, asOfDate },
					{
						outcome: result.replayed
							? "replayed"
							: result.cleared
								? "committed"
								: "no_effect",
						requestId: principal.requestId,
						operationId: result.operationId,
					},
				);
			},
		}),
		defineSharedTool({
			name: "log_manifest_intake",
			description:
				"Log the caller's eaten servings of cooked Manifest entries as Fuel entries. Never deducts Cargo. Needs consent. Pass operationKey and portions [{entryId, servings or amount+unit, idempotencyKey, notes?}] (1-50); servings 0.01–100, or g/oz/serving when gramsPerServing is known. Returns one line per serving and the day totals. Not medical advice.",
			inputSchema: z.object({
				portions: z.array(intakePortionSchema).min(1).max(50),
				operationKey: UuidSchema.optional(),
			}),
			scopes: ["mcp:nutrition:write"],
			rateLimitCategory: "mcp_write",
			audit: true,
			idempotentHint: true,
			needsApproval: (args) =>
				Array.isArray(args.portions) && args.portions.length > 1,
			handler: async (ctx, a) => {
				const flagContext = resolveAgentFlagContext(env, ctx);
				const plan = await ensureMealPlan(env.DB, ctx.organizationId);
				const principal = nutritionPrincipal(ctx);
				const result = await logManifestIntakes(env, principal, flagContext, {
					operationKey:
						a.operationKey ??
						(await deriveNutritionOperationKey(
							a.portions.map((portion) => portion.idempotencyKey),
						)),
					planId: plan.id,
					items: a.portions,
				});
				return ok("log_manifest_intake", compactManifestIntakeResult(result), {
					outcome: result.replayed ? "replayed" : "committed",
					requestId: principal.requestId,
					operationId: result.operationId,
				});
			},
		}),
		defineSharedTool({
			name: "clear_manifest_intake",
			description:
				"Remove the caller's eaten Fuel entries for cooked Manifest entries, using operationKey. Does not uncook or restore Cargo.",
			inputSchema: z.object({
				entryIds: z.array(UuidSchema).min(1).max(50),
				operationKey: UuidSchema,
			}),
			scopes: ["mcp:nutrition:write"],
			rateLimitCategory: "mcp_write",
			audit: true,
			needsApproval: true,
			destructiveHint: true,
			idempotentHint: true,
			handler: async (ctx, a) => {
				const flagContext = resolveAgentFlagContext(env, ctx);
				const plan = await ensureMealPlan(env.DB, ctx.organizationId);
				const principal = nutritionPrincipal(ctx);
				const result = await clearManifestIntakes(env, principal, flagContext, {
					operationKey: a.operationKey,
					planId: plan.id,
					entryIds: a.entryIds,
				});
				return ok(
					"clear_manifest_intake",
					{
						clearedCount: result.items.filter((item) => item.voidedIntakeId)
							.length,
						...result,
					},
					{
						outcome: result.replayed ? "replayed" : "committed",
						requestId: principal.requestId,
						operationId: result.operationId,
					},
				);
			},
		}),
		...createQuickEatToolDefs(env),
	];
}

export function registerNutritionTools(
	server: McpServer,
	env: McpToolsEnv,
): void {
	for (const definition of createNutritionToolDefs(env)) {
		registerSharedMcpTool(server, env, definition);
	}
}
