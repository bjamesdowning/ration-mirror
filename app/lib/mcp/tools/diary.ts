import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { getUserSettings, patchUserSettings } from "../../auth.server";
import {
	logDiaryFood,
	quoteFoodLog,
	saveDiaryFoodToKitchen,
	updateDiaryFood,
	voidDiaryFood,
} from "../../nutrition/diary.server";
import { normalizeDiaryLayout } from "../../nutrition/diary-layout";
import {
	isNutritionFastLogEnabled,
	isNutritionFuelPageEnabled,
	isNutritionSavedFoodEnabled,
} from "../../nutrition/fast-log-flag.server";
import { requireFuelTimeZone } from "../../nutrition/fuel-cap.server";
import { noonOnFuelDate } from "../../nutrition/fuel-date";
import type { DiaryFoodWrite } from "../../schemas/diary";
import {
	DiaryFoodWriteSchema,
	DiaryKitchenSaveSchema,
	DiaryVoidSchema,
} from "../../schemas/diary";
import { UuidSchema } from "../../schemas/uuid";
import {
	resolveAgentFlagContext,
	resolveAgentSurface,
} from "../agent-flag-context";
import type { McpToolContext } from "../auth";
import { err, featureDisabled, ok } from "../envelope";
import {
	defineSharedTool,
	type McpToolsEnv,
	registerSharedMcpTool,
} from "../tool-runtime";

function diaryPrincipal(ctx: McpToolContext) {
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

const diaryWriteFields = {
	savedFoodId: UuidSchema.optional(),
	name: z.string().trim().min(1).max(120).optional(),
	manifestDate: z
		.string()
		.regex(/^\d{4}-\d{2}-\d{2}$/)
		.optional(),
	occurredAt: z.string().datetime({ offset: true }).optional(),
	slotType: z
		.enum(["breakfast", "lunch", "dinner", "snack"])
		.nullable()
		.optional(),
	amount: z.number().finite().positive().optional(),
	unit: z.string().trim().min(1).max(40).optional(),
	energyKcal: z.number().finite().nonnegative().optional(),
	proteinG: z.number().finite().nonnegative().optional(),
	carbsG: z.number().finite().nonnegative().optional(),
	fatG: z.number().finite().nonnegative().optional(),
	fiberG: z.number().finite().nonnegative().nullable().optional(),
	per100gEnergyKcal: z.number().finite().nonnegative().optional(),
	per100gProteinG: z.number().finite().nonnegative().optional(),
	per100gCarbsG: z.number().finite().nonnegative().optional(),
	per100gFatG: z.number().finite().nonnegative().optional(),
	per100gFiberG: z.number().finite().nonnegative().nullable().optional(),
	fdcId: z.number().int().positive().optional(),
	idempotencyKey: UuidSchema,
	operationKey: UuidSchema,
	notes: z.string().trim().max(280).nullable().optional(),
	/** The caller estimated the macros (for example from a photo). */
	estimated: z.boolean().optional(),
	fuelDate: z
		.string()
		.regex(/^\d{4}-\d{2}-\d{2}$/, "Must be YYYY-MM-DD")
		.optional()
		.describe(
			"Fuel day (YYYY-MM-DD). Logs at local noon on that day and counts against that day's limit. On update_diary_food, a different day moves the entry.",
		),
	fuelTimeZone: z
		.string()
		.max(64)
		.optional()
		.describe(
			"The person's IANA time zone, for example Europe/Dublin. Needed only when Fuel has no zone yet.",
		),
};

export function toDiaryWrite(args: {
	savedFoodId?: string;
	name?: string;
	manifestDate?: string;
	occurredAt?: string;
	slotType?: "breakfast" | "lunch" | "dinner" | "snack" | null;
	amount?: number;
	unit?: string;
	energyKcal?: number;
	proteinG?: number;
	carbsG?: number;
	fatG?: number;
	fiberG?: number | null;
	per100gEnergyKcal?: number;
	per100gProteinG?: number;
	per100gCarbsG?: number;
	per100gFatG?: number;
	per100gFiberG?: number | null;
	fdcId?: number;
	idempotencyKey: string;
	operationKey: string;
	notes?: string | null;
	estimated?: boolean;
	fuelDate?: string;
	fuelTimeZone?: string;
}) {
	const hasMacros =
		args.energyKcal != null &&
		args.proteinG != null &&
		args.carbsG != null &&
		args.fatG != null;
	const hasPer100g =
		args.per100gEnergyKcal != null &&
		args.per100gProteinG != null &&
		args.per100gCarbsG != null &&
		args.per100gFatG != null;
	return {
		savedFoodId: args.savedFoodId,
		name: args.name,
		manifestDate: args.manifestDate,
		occurredAt: args.occurredAt,
		slotType: args.slotType,
		amount: args.amount,
		unit: args.unit,
		macros: hasMacros
			? {
					energyKcal: args.energyKcal,
					proteinG: args.proteinG,
					carbsG: args.carbsG,
					fatG: args.fatG,
					fiberG: args.fiberG,
				}
			: undefined,
		per100g:
			hasMacros || !hasPer100g
				? undefined
				: {
						energyKcal: args.per100gEnergyKcal,
						proteinG: args.per100gProteinG,
						carbsG: args.per100gCarbsG,
						fatG: args.per100gFatG,
						fiberG: args.per100gFiberG,
					},
		fdcId: args.fdcId != null ? String(args.fdcId) : undefined,
		idempotencyKey: args.idempotencyKey,
		operationKey: args.operationKey,
		notes: args.notes,
		...(args.fuelDate ? { fuelDate: args.fuelDate } : {}),
		...(args.fuelTimeZone ? { fuelTimeZone: args.fuelTimeZone } : {}),
		// A saved food carries its own stored numbers, so it is never an estimate.
		...(args.estimated === true && !args.savedFoodId
			? { compositionSource: "ai_estimate" as const }
			: {}),
	};
}

/**
 * fuelDate without occurredAt: pin the clock to local noon on that day here,
 * the same instant the diary service picks. A replay then hashes the same
 * request instead of a new "now". Reads the stored zone; writes nothing.
 */
export async function pinFuelDayClock(
	env: McpToolsEnv,
	userId: string,
	flagContext: ReturnType<typeof resolveAgentFlagContext>,
	write: DiaryFoodWrite,
): Promise<DiaryFoodWrite> {
	if (!write.fuelDate || write.occurredAt) return write;
	if (!(await isNutritionFuelPageEnabled(env, flagContext))) return write;
	const zone =
		write.fuelTimeZone ?? (await requireFuelTimeZone(env.DB, userId));
	return {
		...write,
		occurredAt: noonOnFuelDate(write.fuelDate, zone).toISOString(),
	};
}

export function createDiaryToolDefs(env: McpToolsEnv) {
	return [
		defineSharedTool({
			name: "quote_food_log",
			description:
				"Quote the credit cost of a Fuel entry before logging. Typed, recent and custom entries cost 0. Writes nothing.",
			inputSchema: z.object({}),
			scopes: ["mcp:nutrition:read"],
			rateLimitCategory: "mcp_list",
			audit: false,
			readOnlyHint: true,
			handler: async (ctx) => {
				const flagContext = resolveAgentFlagContext(env, ctx);
				if (!(await isNutritionFastLogEnabled(env, flagContext))) {
					return featureDisabled(
						"quote_food_log",
						"Daily Fuel is unavailable.",
						"Daily Fuel is not on for this account yet.",
					);
				}
				const quote = await quoteFoodLog(env, diaryPrincipal(ctx), flagContext);
				return ok("quote_food_log", quote, { outcome: "no_effect" });
			},
		}),
		defineSharedTool({
			name: "log_diary_food",
			description:
				"Add a Fuel entry to the caller's Daily Fuel (what they ate). Does not change Cargo, Galley, Manifest or Supply. Needs approval and the person's consent. Pass name with energyKcal, proteinG, carbsG and fatG as given, or savedFoodId. To scale, pass per100g values with amount and unit; a unit without stored grams returns amount_unit_unavailable, so never invent grams. fuelDate (YYYY-MM-DD) logs on another day at local noon; a full day returns conflict fuel_daily_limit. Set estimated: true for numbers you estimated. Returns fuelEntryId. No credits. Not medical advice.",
			inputSchema: z.object(diaryWriteFields),
			scopes: ["mcp:nutrition:write"],
			rateLimitCategory: "mcp_write",
			audit: true,
			needsApproval: true,
			idempotentHint: true,
			handler: async (ctx, args) => {
				const flagContext = resolveAgentFlagContext(env, ctx);
				if (!(await isNutritionFastLogEnabled(env, flagContext))) {
					return featureDisabled(
						"log_diary_food",
						"Daily Fuel is unavailable.",
						"Daily Fuel is not on for this account yet. Do not log a personal food through log_manifest_intake.",
					);
				}
				if (
					args.savedFoodId &&
					!(await isNutritionSavedFoodEnabled(env, flagContext))
				) {
					return featureDisabled(
						"log_diary_food",
						"Saved foods are unavailable.",
						"Saved foods are not on for this account yet.",
					);
				}
				const parsed = DiaryFoodWriteSchema.safeParse(toDiaryWrite(args));
				if (!parsed.success) {
					return err("log_diary_food", "invalid_input", "Invalid food log.", {
						details: parsed.error.flatten(),
					});
				}
				const result = await logDiaryFood(
					env,
					diaryPrincipal(ctx),
					flagContext,
					await pinFuelDayClock(env, ctx.userId, flagContext, parsed.data),
				);
				return ok("log_diary_food", result, {
					outcome: result.replayed ? "replayed" : "committed",
					operationId: result.operationId,
				});
			},
		}),
		defineSharedTool({
			name: "update_diary_food",
			description:
				"Edit one of the caller's Fuel entries. Pass its fuelEntryId (or any intakeId it has had); the reply has the new intakeId, previousIntakeId, and the same fuelEntryId. Does not change Cargo or the Manifest. Needs approval. Same fields as log_diary_food. To move it to another day pass fuelDate and omit occurredAt; otherwise keep occurredAt on its day (a different day returns invalid_input fuel_date_immutable). Not medical advice.",
			inputSchema: z.object({
				intakeId: UuidSchema,
				...diaryWriteFields,
			}),
			scopes: ["mcp:nutrition:write"],
			rateLimitCategory: "mcp_write",
			audit: true,
			needsApproval: true,
			idempotentHint: true,
			handler: async (ctx, args) => {
				const flagContext = resolveAgentFlagContext(env, ctx);
				if (!(await isNutritionFastLogEnabled(env, flagContext))) {
					return featureDisabled(
						"update_diary_food",
						"Daily Fuel is unavailable.",
						"Daily Fuel is not on for this account yet.",
					);
				}
				if (
					args.savedFoodId &&
					!(await isNutritionSavedFoodEnabled(env, flagContext))
				) {
					return featureDisabled(
						"update_diary_food",
						"Saved foods are unavailable.",
						"Saved foods are not on for this account yet.",
					);
				}
				const parsed = DiaryFoodWriteSchema.safeParse(toDiaryWrite(args));
				if (!parsed.success) {
					return err(
						"update_diary_food",
						"invalid_input",
						"Invalid food log.",
						{
							details: parsed.error.flatten(),
						},
					);
				}
				const result = await updateDiaryFood(
					env,
					diaryPrincipal(ctx),
					flagContext,
					args.intakeId,
					await pinFuelDayClock(env, ctx.userId, flagContext, parsed.data),
					// #20: accept a fuelEntryId or an older intakeId.
					{ followEdits: true },
				);
				const { replacedIntakeId, ...reply } = result;
				return ok(
					"update_diary_food",
					{
						...reply,
						previousIntakeId: replacedIntakeId ?? args.intakeId,
						...(parsed.data.fuelDate ? { fuelDate: parsed.data.fuelDate } : {}),
					},
					{
						outcome: result.replayed ? "replayed" : "committed",
						operationId: result.operationId,
					},
				);
			},
		}),
		defineSharedTool({
			name: "void_diary_food",
			description:
				"Remove one of the caller's Fuel entries (fuelEntryId or intakeId). Does not restore Cargo. Destructive: pass confirm:true. Needs approval.",
			inputSchema: DiaryVoidSchema.extend({ intakeId: UuidSchema }),
			scopes: ["mcp:nutrition:write"],
			rateLimitCategory: "mcp_write",
			audit: true,
			needsApproval: true,
			destructiveHint: true,
			idempotentHint: true,
			handler: async (ctx, args) => {
				if (!args.confirm) {
					return err(
						"void_diary_food",
						"invalid_input",
						"Pass confirm:true to void this personal food log.",
					);
				}
				const flagContext = resolveAgentFlagContext(env, ctx);
				if (!(await isNutritionFastLogEnabled(env, flagContext))) {
					return featureDisabled(
						"void_diary_food",
						"Daily Fuel is unavailable.",
						"Daily Fuel is not on for this account yet.",
					);
				}
				const result = await voidDiaryFood(
					env,
					diaryPrincipal(ctx),
					flagContext,
					args.intakeId,
					args,
					{ followEdits: true },
				);
				return ok("void_diary_food", result, {
					outcome: result.replayed ? "replayed" : "committed",
					operationId: result.operationId,
				});
			},
		}),
		defineSharedTool({
			name: "save_diary_food_to_kitchen",
			description:
				"Copy one of the caller's Fuel entries into the kitchen as a Cargo item or a Galley Meal. The Fuel entry stays private. Pass confirm:true.",
			inputSchema: DiaryKitchenSaveSchema.extend({ intakeId: UuidSchema }),
			scopes: ["mcp:nutrition:write"],
			rateLimitCategory: "mcp_write",
			audit: true,
			needsApproval: true,
			destructiveHint: true,
			idempotentHint: true,
			handler: async (ctx, args) => {
				if (!args.confirm) {
					return err(
						"save_diary_food_to_kitchen",
						"invalid_input",
						"Pass confirm:true to copy this food into the kitchen.",
					);
				}
				const flagContext = resolveAgentFlagContext(env, ctx);
				if (!(await isNutritionFastLogEnabled(env, flagContext))) {
					return featureDisabled(
						"save_diary_food_to_kitchen",
						"Daily Fuel is unavailable.",
						"Daily Fuel is not on for this account yet.",
					);
				}
				const result = await saveDiaryFoodToKitchen(
					env,
					diaryPrincipal(ctx),
					flagContext,
					args.intakeId,
					args,
				);
				return ok("save_diary_food_to_kitchen", result, {
					outcome: result.replayed ? "replayed" : "committed",
					operationId: result.operationId,
				});
			},
		}),
		defineSharedTool({
			name: "set_diary_layout",
			description:
				"Set how the caller's Daily Fuel day is shown: timeline (by time) or slots (breakfast, lunch, dinner, snack). Affects only the caller.",
			inputSchema: z.object({
				layout: z.enum(["timeline", "slots"]),
			}),
			scopes: ["mcp:preferences:write"],
			rateLimitCategory: "mcp_write",
			audit: true,
			needsApproval: true,
			idempotentHint: true,
			handler: async (ctx, args) => {
				const flagContext = resolveAgentFlagContext(env, ctx);
				if (!(await isNutritionFastLogEnabled(env, flagContext))) {
					return featureDisabled(
						"set_diary_layout",
						"Daily Fuel is unavailable.",
						"Daily Fuel is not on for this account yet.",
					);
				}
				await patchUserSettings(env.DB, ctx.userId, {
					diaryLayout: args.layout,
				});
				const settings = await getUserSettings(env.DB, ctx.userId);
				return ok("set_diary_layout", {
					diaryLayout: normalizeDiaryLayout(settings.diaryLayout),
				});
			},
		}),
	];
}

export async function registerDiaryNutritionTools(
	server: McpServer,
	env: McpToolsEnv,
): Promise<void> {
	const flagContext = resolveAgentFlagContext(env, env.__mcp);
	if (!(await isNutritionFastLogEnabled(env, flagContext))) return;
	for (const definition of createDiaryToolDefs(env)) {
		registerSharedMcpTool(server, env, definition);
	}
}
