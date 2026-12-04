import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { isNutritionWaterEnabled } from "../../nutrition/fast-log-flag.server";
import { NutritionOperationValidationError } from "../../nutrition/service.server";
import {
	getWaterSummary,
	logWater,
	voidWaterLog,
	WaterDailyLimitError,
	WaterLogNotFoundError,
} from "../../nutrition/water.server";
import {
	toWaterMl,
	WATER_DAY_MAX_ML,
	WATER_LOG_MAX_ML,
} from "../../nutrition/water-units";
import { NUTRITION_SUMMARY_MAX_SPAN_DAYS } from "../../schemas/nutrition";
import { UuidSchema } from "../../schemas/uuid";
import {
	resolveAgentFlagContext,
	resolveAgentSurface,
} from "../agent-flag-context";
import type { McpToolContext } from "../auth";
import { err, featureDisabled, ok, type ToolEnvelope } from "../envelope";
import {
	defineSharedTool,
	type McpToolsEnv,
	registerSharedMcpTool,
} from "../tool-runtime";

const DATE = /^\d{4}-\d{2}-\d{2}$/;

function principal(ctx: McpToolContext) {
	return {
		userId: ctx.userId,
		organizationId: ctx.organizationId,
		surface: resolveAgentSurface(ctx),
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

const disabled = (tool: string) =>
	featureDisabled(
		tool,
		"Water tracking is unavailable.",
		"Water tracking in Daily Fuel is not on for this account yet.",
	);

/** Water-specific failures the shared mapper does not know. */
function waterError(tool: string, error: unknown): ToolEnvelope<never> {
	if (error instanceof WaterDailyLimitError) {
		return err(tool, "conflict", error.message, {
			details: {
				code: "water_daily_limit",
				limitMl: error.limitMl,
				remainingMl: error.remainingMl,
			},
			recoveryHint:
				"Tell the person the day is at the 10 L water limit. Do not retry the same day with a new key.",
		});
	}
	if (error instanceof WaterLogNotFoundError) {
		return err(tool, "not_found", error.message, {
			recoveryHint:
				"Call get_water_summary with includeLogs:true to find the water log id.",
		});
	}
	if (error instanceof NutritionOperationValidationError) {
		return err(tool, "invalid_input", error.message, {
			recoveryHint: "Fix the named field, then retry the same tool.",
		});
	}
	throw error;
}

function dayDiffInclusive(from: string, to: string): number {
	const start = Date.parse(`${from}T00:00:00.000Z`);
	const end = Date.parse(`${to}T00:00:00.000Z`);
	return Math.floor((end - start) / 86_400_000) + 1;
}

export function createWaterToolDefs(env: McpToolsEnv) {
	return [
		defineSharedTool({
			name: "log_water",
			description: `Log water the person says they drank to their Daily Fuel. Pass amount with unit ml, l or fl_oz (US); stored as whole ml, at most ${WATER_LOG_MAX_ML} ml per log and ${WATER_DAY_MAX_ML} ml per day (conflict water_daily_limit). fuelDate (YYYY-MM-DD) logs on another day at local noon. Reuse idempotencyKey on retry. Free, never counts toward the Fuel limit. Needs the person's Fuel consent. Not medical advice.`,
			inputSchema: z.object({
				amount: z.number().positive().max(WATER_LOG_MAX_ML),
				unit: z.enum(["ml", "l", "fl_oz"]),
				idempotencyKey: UuidSchema,
				fuelDate: z
					.string()
					.regex(DATE, "Must be YYYY-MM-DD")
					.optional()
					.describe("Fuel day (YYYY-MM-DD). Logs at local noon on that day."),
				occurredAt: z.string().datetime({ offset: true }).optional(),
				fuelTimeZone: z
					.string()
					.max(64)
					.optional()
					.describe(
						"The person's IANA time zone, for example Europe/Dublin. Needed only when Fuel has no zone yet.",
					),
			}),
			scopes: ["mcp:nutrition:write"],
			rateLimitCategory: "mcp_write",
			audit: true,
			idempotentHint: true,
			handler: async (ctx, args) => {
				const flagContext = resolveAgentFlagContext(env, ctx);
				if (!(await isNutritionWaterEnabled(env, flagContext))) {
					return disabled("log_water");
				}
				const amountMl = toWaterMl(args.amount, args.unit);
				if (
					!Number.isInteger(amountMl) ||
					amountMl < 1 ||
					amountMl > WATER_LOG_MAX_ML
				) {
					return err(
						"log_water",
						"invalid_input",
						`amount must be 1 to ${WATER_LOG_MAX_ML} ml once converted.`,
					);
				}
				try {
					const result = await logWater(env, principal(ctx), flagContext, {
						amountMl,
						idempotencyKey: args.idempotencyKey,
						fuelDate: args.fuelDate,
						occurredAt: args.occurredAt ? new Date(args.occurredAt) : undefined,
						fuelTimeZone: args.fuelTimeZone,
					});
					return ok("log_water", result, {
						outcome: result.replayed ? "replayed" : "committed",
						operationId: args.idempotencyKey,
					});
				} catch (error) {
					return waterError("log_water", error);
				}
			},
		}),
		defineSharedTool({
			name: "void_water_log",
			description:
				"Remove one of the caller's water logs by id (undo). A second call is a no-op.",
			inputSchema: z.object({
				id: UuidSchema,
			}),
			scopes: ["mcp:nutrition:write"],
			rateLimitCategory: "mcp_write",
			audit: true,
			destructiveHint: true,
			idempotentHint: true,
			handler: async (ctx, args) => {
				const flagContext = resolveAgentFlagContext(env, ctx);
				if (!(await isNutritionWaterEnabled(env, flagContext))) {
					return disabled("void_water_log");
				}
				try {
					const result = await voidWaterLog(env, principal(ctx), flagContext, {
						id: args.id,
					});
					return ok("void_water_log", result, {
						outcome: result.replayed ? "replayed" : "committed",
						operationId: args.id,
					});
				} catch (error) {
					return waterError("void_water_log", error);
				}
			},
		}),
		defineSharedTool({
			name: "get_water_summary",
			description: `The caller's water per Fuel day from..to (YYYY-MM-DD, at most ${NUTRITION_SUMMARY_MAX_SPAN_DAYS} days): totalMl, goalMl (null when no water goal) and count. includeLogs adds the live logs (at most 500). Writes nothing.`,
			inputSchema: z.object({
				from: z.string().regex(DATE, "Must be YYYY-MM-DD"),
				to: z.string().regex(DATE, "Must be YYYY-MM-DD"),
				includeLogs: z.boolean().optional(),
			}),
			scopes: ["mcp:nutrition:read"],
			rateLimitCategory: "mcp_list",
			audit: false,
			readOnlyHint: true,
			handler: async (ctx, args) => {
				const flagContext = resolveAgentFlagContext(env, ctx);
				if (!(await isNutritionWaterEnabled(env, flagContext))) {
					return disabled("get_water_summary");
				}
				const span = dayDiffInclusive(args.from, args.to);
				if (
					!Number.isFinite(span) ||
					span < 1 ||
					span > NUTRITION_SUMMARY_MAX_SPAN_DAYS
				) {
					return err(
						"get_water_summary",
						"invalid_input",
						`from must be on or before to, at most ${NUTRITION_SUMMARY_MAX_SPAN_DAYS} days.`,
					);
				}
				try {
					const result = await getWaterSummary(
						env,
						principal(ctx),
						flagContext,
						args,
					);
					return ok("get_water_summary", result, { outcome: "no_effect" });
				} catch (error) {
					return waterError("get_water_summary", error);
				}
			},
		}),
	];
}

/** Listed only while nutrition-water (and so nutrition-fuel-page) is on. */
export async function registerWaterTools(
	server: McpServer,
	env: McpToolsEnv,
): Promise<void> {
	const flagContext = resolveAgentFlagContext(env, env.__mcp);
	if (!(await isNutritionWaterEnabled(env, flagContext))) return;
	for (const definition of createWaterToolDefs(env)) {
		registerSharedMcpTool(server, env, definition);
	}
}
