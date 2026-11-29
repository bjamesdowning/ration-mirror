import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
	isNutritionBarcodeDiaryEnabled,
	isNutritionFuelPageEnabled,
	isNutritionPhotoLogEnabled,
} from "../../nutrition/fast-log-flag.server";
import { lookupFoodBarcode } from "../../nutrition/food-barcode.server";
import { proposeFoodLog } from "../../nutrition/propose-food-log.server";
import { FuelBarcodeSchema } from "../../schemas/fuel";
import { UuidSchema } from "../../schemas/uuid";
import {
	resolveAgentFlagContext,
	resolveAgentSurface,
} from "../agent-flag-context";
import type { McpToolContext } from "../auth";
import { featureDisabled, ok } from "../envelope";
import {
	defineSharedTool,
	type McpToolsEnv,
	registerSharedMcpTool,
} from "../tool-runtime";

function principal(ctx: McpToolContext) {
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

export function createFoodLogToolDefs(env: McpToolsEnv) {
	return [
		defineSharedTool({
			name: "lookup_food_barcode",
			description:
				"Look up a packaged food barcode in USDA Branded Foods for a Fuel entry; only an exact GTIN match counts. A miss returns found:false and custom_add. Writes nothing.",
			inputSchema: z.object({
				barcode: FuelBarcodeSchema,
			}),
			scopes: ["mcp:nutrition:read"],
			rateLimitCategory: "mcp_list",
			audit: false,
			readOnlyHint: true,
			handler: async (ctx, args) => {
				const flagContext = resolveAgentFlagContext(env, ctx);
				if (!(await isNutritionBarcodeDiaryEnabled(env, flagContext))) {
					return featureDisabled(
						"lookup_food_barcode",
						"Barcode food log is unavailable.",
						"Barcode lookup is not on for this account yet.",
					);
				}
				const result = await lookupFoodBarcode(env, args.barcode);
				return ok("lookup_food_barcode", result, { outcome: "no_effect" });
			},
		}),
		defineSharedTool({
			name: "propose_food_log",
			description:
				"Draft Fuel entries from a photo reference: returns a draft with lines and writes nothing. Commit edited lines with log_diary_food and estimated:true, and tell the person it is an AI estimate they can change. Costs 2 credits and needs approval. Not medical advice.",
			inputSchema: z.object({
				operationKey: UuidSchema,
				photoRef: z.string().trim().min(1).max(8_000_000).optional(),
				subject: z
					.enum(["packaged", "meal", "loose_produce", "custom"])
					.optional(),
				barcode: FuelBarcodeSchema.optional(),
			}),
			scopes: ["mcp:nutrition:write"],
			rateLimitCategory: "mcp_write",
			audit: true,
			needsApproval: true,
			idempotentHint: true,
			// #18: list only for callers who can use it.
			mcpListedWhen: async (e) =>
				!(await isNutritionFuelPageEnabled(
					e,
					resolveAgentFlagContext(e, e.__mcp),
				)),
			handler: async (ctx, args) => {
				const flagContext = resolveAgentFlagContext(env, ctx);
				if (await isNutritionFuelPageEnabled(env, flagContext)) {
					return featureDisabled(
						"propose_food_log",
						"Scan to Fuel uses the photo queue.",
						"For this account Scan to Fuel runs in the Ration app; propose_food_log does not call the model.",
					);
				}
				if (!(await isNutritionPhotoLogEnabled(env, flagContext))) {
					return featureDisabled(
						"propose_food_log",
						"Photo food log is unavailable.",
						"Photo logging is not on for this account yet.",
					);
				}
				const result = await proposeFoodLog(
					env,
					principal(ctx),
					flagContext,
					args,
				);
				return ok("propose_food_log", result, {
					outcome: result.replayed ? "replayed" : "committed",
					operationId: args.operationKey,
				});
			},
		}),
	];
}

export async function registerFoodLogTools(
	server: McpServer,
	env: McpToolsEnv,
): Promise<void> {
	const flagContext = resolveAgentFlagContext(env, env.__mcp);
	const [barcode, photo] = await Promise.all([
		isNutritionBarcodeDiaryEnabled(env, flagContext),
		isNutritionPhotoLogEnabled(env, flagContext),
	]);
	for (const definition of createFoodLogToolDefs(env)) {
		if (definition.name === "lookup_food_barcode" && !barcode) continue;
		if (definition.name === "propose_food_log" && !photo) continue;
		registerSharedMcpTool(server, env, definition);
	}
}
