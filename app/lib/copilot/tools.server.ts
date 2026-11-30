import { type ToolSet, tool } from "ai";
import { z } from "zod";
import { log } from "../logging.server";
import type { McpToolContext } from "../mcp/auth";
import { err, ok } from "../mcp/envelope";
import {
	defineSharedTool,
	type McpToolsEnv,
	runTool,
	type SharedToolDefinition,
} from "../mcp/tool-runtime";
import { createBillingToolDefs } from "../mcp/tools/billing";
import { createDiaryToolDefs } from "../mcp/tools/diary";
import { createKitchenEventToolDefs } from "../mcp/tools/events";
import { createGalleyToolDefs } from "../mcp/tools/galley";
import { createInventoryToolDefs } from "../mcp/tools/inventory";
import { createManifestToolDefs } from "../mcp/tools/manifest";
import { createNutritionToolDefs } from "../mcp/tools/nutrition";
import { createPreferencesToolDefs } from "../mcp/tools/preferences";
import { createReadToolDefs } from "../mcp/tools/read";
import { createSavedFoodToolDefs } from "../mcp/tools/saved-food";
import { createSupplyToolDefs } from "../mcp/tools/supply";

export type CopilotToolContext = Pick<
	McpToolContext,
	| "organizationId"
	| "userId"
	| "scopes"
	| "preClaim"
	| "waitUntil"
	| "originatingClient"
>;

export function buildCopilotMcpContext(
	ctx: CopilotToolContext,
): McpToolContext {
	return {
		organizationId: ctx.organizationId,
		userId: ctx.userId,
		scopes: ctx.scopes,
		preClaim: ctx.preClaim,
		authMethod: "oauth",
		apiKeyId: `copilot:${ctx.userId}`,
		keyName: "Ration Copilot",
		keyPrefix: "copilot_",
		agentSurface: "copilot",
		responseProfile: "agent",
		originatingClient: ctx.originatingClient,
		waitUntil: ctx.waitUntil,
	};
}

function envWithCopilotContext(
	env: Cloudflare.Env,
	ctx: CopilotToolContext,
): McpToolsEnv {
	return {
		...env,
		__mcp: buildCopilotMcpContext(ctx),
	} as McpToolsEnv;
}

export const COPILOT_MCP_SCOPES = [
	"mcp:read",
	"mcp:inventory:write",
	"mcp:galley:write",
	"mcp:manifest:write",
	"mcp:supply:write",
	"mcp:preferences:write",
	"mcp:nutrition:read",
	"mcp:nutrition:write",
] as const;

/**
 * AI Search instances the copilot queries. All copilot knowledge — product
 * docs (`docs/fin`), blog (`content/blog`), engineering (`docs/dev`, root
 * `README.md`), and legal (`docs/legal`) — is uploaded to the single
 * `ration-copilot-docs` R2 bucket backing the `ration-docs` instance, so one
 * instance covers everything. Add more entries here to fan out.
 */
const COPILOT_AI_SEARCH_INSTANCES = ["ration-docs"] as const;

async function searchAiSearchInstance(
	env: Cloudflare.Env,
	instanceName: string,
	query: string,
) {
	const binding = env.AI_SEARCH as
		| {
				search?: (request: unknown) => Promise<unknown>;
		  }
		| undefined;
	if (!binding?.search) {
		throw new Error("AI Search binding is not available");
	}
	return binding.search({
		messages: [{ role: "user", content: query }],
		ai_search_options: {
			instance_ids: [instanceName],
			retrieval_type: "hybrid",
			reranking: { enabled: true },
		},
	});
}

function createSearchDocsToolDef(env: Cloudflare.Env): SharedToolDefinition {
	return defineSharedTool({
		name: "search_docs",
		description:
			"Search official Ration docs: product how-tos (docs/fin), blog, engineering README/docs/dev, and legal. Use before answering questions about how the app works. Do not use for live pantry, meals, or shopping state — use inventory/read tools instead.",
		inputSchema: z.object({
			query: z.string().min(1),
		}),
		scopes: ["mcp:read"],
		rateLimitCategory: "mcp_search",
		audit: false,
		handler: async (_ctx, args) => {
			const settled = await Promise.allSettled(
				COPILOT_AI_SEARCH_INSTANCES.map(
					async (instance): Promise<{ instance: string; result: unknown }> => ({
						instance,
						result: await searchAiSearchInstance(env, instance, args.query),
					}),
				),
			);
			const results = settled
				.filter(
					(
						outcome,
					): outcome is PromiseFulfilledResult<{
						instance: string;
						result: unknown;
					}> => outcome.status === "fulfilled",
				)
				.map((outcome) => outcome.value);
			for (const outcome of settled) {
				if (outcome.status === "rejected") {
					log.error("[Copilot] search_docs instance failed", outcome.reason);
				}
			}
			if (results.length === 0) {
				return err(
					"search_docs",
					"internal_error",
					"Ration Copilot knowledge search is unavailable.",
					{
						recoveryHint:
							"Tell the user docs search is temporarily unavailable; answer from general Ration product knowledge cautiously or ask them to retry.",
					},
				);
			}
			return ok("search_docs", { query: args.query, results });
		},
	});
}

export function createCopilotToolDefs(
	env: McpToolsEnv,
	options?: { includeDiaryTools?: boolean; includeSavedFoodTools?: boolean },
): SharedToolDefinition[] {
	return [
		createSearchDocsToolDef(env),
		...createReadToolDefs(env),
		...createKitchenEventToolDefs(env),
		...createBillingToolDefs(env),
		...createInventoryToolDefs(env),
		...createGalleyToolDefs(env),
		...createManifestToolDefs(env),
		...createSupplyToolDefs(env),
		...createPreferencesToolDefs(env),
		...createNutritionToolDefs(env),
		...(options?.includeDiaryTools ? createDiaryToolDefs(env) : []),
		...(options?.includeSavedFoodTools ? createSavedFoodToolDefs(env) : []),
	];
}

/**
 * Destructive tools Copilot runs without a host card, whose consent is the
 * chat step (preview, then the person says yes). They took no confirm before
 * v1.13.1, so Copilot binds it like the Approve card does.
 */
export const COPILOT_CONFIRMED_IN_CHAT: ReadonlySet<string> = new Set([
	"apply_inventory_import",
	"apply_inventory_remove",
	"remove_meal_plan_entry",
	"remove_supply_item",
]);

export function toAiSdkTools(
	env: Cloudflare.Env,
	ctx: CopilotToolContext,
	hooks?: {
		onApprovalRequested?: (toolName: string) => void;
		onApprovalResolved?: (toolName: string) => void;
	},
	options?: {
		includeDiaryTools?: boolean;
		includeSavedFoodTools?: boolean;
		/**
		 * Copilot-only approval override, read at call time (so a flag resolved
		 * in `beforeTurn` applies to the same turn). Return `true` to require
		 * host Approve/Deny, `false` to skip it, `undefined` to keep the shared
		 * definition's `needsApproval`. MCP clients never see this.
		 */
		approvalOverride?: (toolName: string) => boolean | undefined;
	},
): ToolSet {
	const toolEnv = envWithCopilotContext(env, ctx);
	const defs = createCopilotToolDefs(toolEnv, options);

	return Object.fromEntries(
		defs.map((def) => {
			const resolveNeedsApproval = (args: Record<string, unknown>): boolean => {
				const override = options?.approvalOverride?.(def.name);
				if (override !== undefined) return override;
				const approval = def.needsApproval;
				if (approval == null) return false;
				if (typeof approval === "function") {
					return Boolean(
						(approval as (a: Record<string, unknown>) => unknown)(args),
					);
				}
				return Boolean(approval);
			};

			return [
				def.name,
				tool({
					description: def.description,
					inputSchema: def.inputSchema,
					needsApproval: (args: Record<string, unknown>) => {
						const needed = resolveNeedsApproval(args);
						if (needed) hooks?.onApprovalRequested?.(def.name);
						return needed;
					},
					execute: async (args) => {
						// Every destructive shared tool needs confirm:true (v1.13.1
						// finding 3). In Copilot the host Approve card is that
						// consent, and the tools below never needed it from the model
						// (their consent is the chat preview step), so bind it here.
						const patchedArgs =
							def.destructiveHint &&
							(resolveNeedsApproval(args as Record<string, unknown>) ||
								COPILOT_CONFIRMED_IN_CHAT.has(def.name))
								? { ...args, confirm: true }
								: args;
						if (resolveNeedsApproval(args as Record<string, unknown>)) {
							hooks?.onApprovalResolved?.(def.name);
						}
						const envelope = await runTool(toolEnv, def, patchedArgs);
						// Return full MCP envelope so the model sees ok/warnings/meta
						// (including meta.replayed) consistently with external MCP clients.
						if (!envelope.ok) {
							return {
								ok: false as const,
								tool: envelope.tool,
								error: envelope.error,
								...(envelope.outcome ? { outcome: envelope.outcome } : {}),
								...(envelope.requestId
									? { requestId: envelope.requestId }
									: {}),
								...(envelope.operationId
									? { operationId: envelope.operationId }
									: {}),
								...(envelope.retryable !== undefined
									? { retryable: envelope.retryable }
									: {}),
								...(envelope.retryAfterMs !== undefined
									? { retryAfterMs: envelope.retryAfterMs }
									: {}),
							};
						}
						return {
							ok: true as const,
							tool: envelope.tool,
							data: envelope.data,
							...(envelope.warnings ? { warnings: envelope.warnings } : {}),
							...(envelope.meta ? { meta: envelope.meta } : {}),
							...(envelope.outcome ? { outcome: envelope.outcome } : {}),
							...(envelope.requestId ? { requestId: envelope.requestId } : {}),
							...(envelope.operationId
								? { operationId: envelope.operationId }
								: {}),
						};
					},
				}),
			];
		}),
	);
}
