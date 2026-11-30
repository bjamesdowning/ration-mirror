import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getUserSettings } from "../../auth.server";
import { getCargoByIds } from "../../cargo.server";
import { isFeatureEnabled } from "../../feature-flags/flags.server";
import { isPlanFuelActionsEnabled } from "../../nutrition/fast-log-flag.server";
import { UNIT_FIELD_DESCRIPTION, UuidSchema } from "../../schemas/uuid";
import {
	addSupplyItem,
	completeSupplyList,
	createSupplyListFromSelectedMeals,
	deleteSupplyItem,
	ensureSupplyList,
	getSupplyListById,
	updateSupplyItem,
} from "../../supply.server";
import { deriveDockOperationKey } from "../../supply-dock-operation.server";
import {
	LIVE_ONLY_DOCK_MESSAGE,
	MUTABLE_SUPPLY_LIST_STATES,
	SUPPLY_LIBRARY_DISABLED_MESSAGE,
	SUPPLY_MULTI_LISTS_FLAG,
} from "../../supply-list-kinds";
import { requireSupplyListTarget } from "../../supply-list-target.server";
import {
	archiveSupplyList,
	createCatalogList,
	createSupplyListFromReceipt,
	deleteSupplyStaple,
	duplicateSupplyList,
	getSupplyCatalog,
	listSupplyStaples,
	transferSupplyItems,
	upsertSupplyStaple,
} from "../../supply-lists.server";
import { formatSupplySyncCounts } from "../../supply-sync-diff";
import { resolveUnitDisplayMode } from "../../unit-display-mode";
import { resolveAgentFlagContext } from "../agent-flag-context";
import type { McpToolContext } from "../auth";
import { err, featureDisabled, ok, type ToolEnvelope } from "../envelope";
import { withDockNutritionHints } from "../nutrition-warnings";
import {
	defineSharedTool,
	type McpToolsEnv,
	registerSharedMcpTool,
} from "../tool-runtime";

async function requireSupplyLibrary(
	env: McpToolsEnv,
	ctx: McpToolContext,
	tool: string,
) {
	const enabled = await isFeatureEnabled(
		env,
		SUPPLY_MULTI_LISTS_FLAG,
		resolveAgentFlagContext(env, ctx),
	);
	if (!enabled) {
		return featureDisabled(
			tool,
			SUPPLY_LIBRARY_DISABLED_MESSAGE,
			SUPPLY_LIBRARY_DISABLED_MESSAGE,
		);
	}
	return null;
}

/**
 * complete_supply_list idempotency key (Chef 1.12.1 finding 1): the caller's
 * operationKey, else one derived from listId + itemIds. A whole-list dock
 * without a key gets none (the claim rows still stop a double dock).
 */
export function completeSupplyListOperationKey(args: {
	operationKey?: unknown;
	itemIds?: unknown;
	listId?: unknown;
}): string | undefined {
	if (typeof args.operationKey === "string") return args.operationKey;
	if (!Array.isArray(args.itemIds) || args.itemIds.length === 0)
		return undefined;
	const ids = args.itemIds.filter((id): id is string => typeof id === "string");
	// Supply Item ids are unique, so the (optional) listId only scopes it.
	return deriveDockOperationKey(
		typeof args.listId === "string" ? args.listId : "live",
		ids,
	);
}

/**
 * v1.13.1 finding 4: the dock committed, but the step after it failed:
 * settling the restock picks (Cargo selections) for the docked lines and
 * rebuilding the Live Supply List. The Cargo is right; the picks may still
 * be on, so a later rebuild can list those items again. There is no MCP
 * tool for restock picks, so the hint sends the person to the app. Never
 * dock again: that would add the items twice.
 */
export const SUPPLY_RESYNC_RECOVERY_HINT =
	"The items are in Cargo; do not dock again. Supply was not refreshed, so re-read get_supply_list; if docked items are still listed, their restock picks are still on: ask the person to check them in the app.";

function withSupplyResyncHint<T extends object>(result: T): T {
	return (result as { supplyResyncFailed?: boolean }).supplyResyncFailed
		? { ...result, recoveryHint: SUPPLY_RESYNC_RECOVERY_HINT }
		: result;
}

export function createSupplyToolDefs(env: McpToolsEnv) {
	return [
		defineSharedTool({
			name: "add_supply_item",
			description:
				"Add a Supply Item to the Live Supply List, or to a saved list with listId. Pass cargoId to link the line to a Cargo item so docking merges into it. Does not check off or dock.",
			inputSchema: z.object({
				name: z.string().min(1),
				quantity: z.number().positive().optional(),
				unit: z.string().optional().describe(UNIT_FIELD_DESCRIPTION),
				domain: z
					.enum(["food", "household", "alcohol"])
					.optional()
					.default("food"),
				listId: UuidSchema.optional(),
				cargoId: UuidSchema.optional().describe(
					"Cargo item this restocks; docking merges into it.",
				),
			}),
			scopes: ["mcp:supply:write"],
			rateLimitCategory: "mcp_write",
			audit: true,
			handler: async (ctx, a) => {
				if (a.cargoId) {
					// Chef 1.12.0 item 1: only a Cargo item in this kitchen.
					const [linked] = await getCargoByIds(env.DB, ctx.organizationId, [
						a.cargoId,
					]);
					if (!linked) {
						return err(
							"add_supply_item",
							"not_found",
							"No Cargo item with that cargoId in this kitchen.",
							{
								recoveryHint:
									"Call list_inventory or search_ingredients for the id, or leave cargoId out. Nothing was changed.",
								details: { field: "cargoId" },
							},
						);
					}
				}
				let list = await ensureSupplyList(env.DB, ctx.organizationId);
				if (a.listId) {
					const enabled = await isFeatureEnabled(
						env,
						SUPPLY_MULTI_LISTS_FLAG,
						resolveAgentFlagContext(env, ctx),
					);
					if (!enabled) {
						return featureDisabled(
							"add_supply_item",
							SUPPLY_LIBRARY_DISABLED_MESSAGE,
							SUPPLY_LIBRARY_DISABLED_MESSAGE,
						);
					}
					await requireSupplyListTarget(env.DB, ctx.organizationId, a.listId, {
						multiListsEnabled: true,
						allowedStates: MUTABLE_SUPPLY_LIST_STATES,
					});
					list = await getSupplyListById(env.DB, ctx.organizationId, a.listId);
				}
				if (!list) {
					return err(
						"add_supply_item",
						"internal_error",
						"Could not locate or create supply list.",
					);
				}
				const item = await addSupplyItem(env.DB, ctx.organizationId, list.id, {
					name: a.name,
					quantity: a.quantity,
					unit: a.unit,
					domain: a.domain ?? "food",
					sourceCargoId: a.cargoId ?? null,
				});
				return ok("add_supply_item", {
					id: item.id,
					name: item.name,
					quantity: item.quantity,
					unit: item.unit,
					sourceCargoId: item.sourceCargoId ?? null,
				});
			},
		}),
		defineSharedTool({
			name: "update_supply_item",
			description:
				"Update a Supply Item on the Live list. quantity may be 0 (still to buy).",
			inputSchema: z.object({
				itemId: UuidSchema,
				name: z.string().min(1).optional(),
				quantity: z
					.number()
					.min(
						0,
						"Quantity cannot be negative. 0 keeps the line as a buy reminder.",
					)
					.optional(),
				unit: z.string().optional().describe(UNIT_FIELD_DESCRIPTION),
			}),
			scopes: ["mcp:supply:write"],
			rateLimitCategory: "mcp_write",
			audit: true,
			handler: async (ctx, a) => {
				const list = await ensureSupplyList(env.DB, ctx.organizationId);
				if (!list) {
					return err(
						"update_supply_item",
						"internal_error",
						"Could not locate or create supply list.",
					);
				}
				const item = await updateSupplyItem(
					env.DB,
					ctx.organizationId,
					list.id,
					a.itemId,
					{ name: a.name, quantity: a.quantity, unit: a.unit },
				);
				if (!item) {
					return err(
						"update_supply_item",
						"not_found",
						`Item ${a.itemId} not found on supply list.`,
						{
							recoveryHint:
								"Call get_supply_list to find a valid itemId on the active list.",
						},
					);
				}
				return ok("update_supply_item", {
					id: item.id,
					name: item.name,
					quantity: item.quantity,
					unit: item.unit,
					sourceCargoId: item.sourceCargoId ?? null,
				});
			},
		}),
		defineSharedTool({
			name: "remove_supply_item",
			description:
				"Remove a Supply Item from the list. If it was bought, use mark_supply_purchased_bulk then complete_supply_list.",
			inputSchema: z.object({ itemId: UuidSchema }),
			scopes: ["mcp:supply:write"],
			rateLimitCategory: "mcp_write",
			audit: true,
			destructiveHint: true,
			idempotentHint: true,
			handler: async (ctx, a) => {
				const list = await ensureSupplyList(env.DB, ctx.organizationId);
				if (!list) {
					return err(
						"remove_supply_item",
						"internal_error",
						"Could not locate or create supply list.",
					);
				}
				await deleteSupplyItem(env.DB, ctx.organizationId, list.id, a.itemId);
				return ok("remove_supply_item", { removed: true, itemId: a.itemId });
			},
		}),
		defineSharedTool({
			name: "mark_supply_purchased_bulk",
			description:
				"Mark one or many Supply Items bought or not bought (max 50).",
			inputSchema: z.object({
				itemIds: z.array(UuidSchema).min(1).max(50),
				purchased: z.boolean().optional().default(true),
			}),
			scopes: ["mcp:supply:write"],
			rateLimitCategory: "mcp_write",
			audit: true,
			handler: async (ctx, a) => {
				const list = await ensureSupplyList(env.DB, ctx.organizationId);
				if (!list) {
					return err(
						"mark_supply_purchased_bulk",
						"internal_error",
						"Could not locate or create supply list.",
					);
				}
				const purchased = a.purchased ?? true;
				const results = await Promise.all(
					a.itemIds.map(async (itemId) => {
						const item = await updateSupplyItem(
							env.DB,
							ctx.organizationId,
							list.id,
							itemId,
							{ isPurchased: purchased },
						);
						return { itemId, ok: !!item };
					}),
				);
				const updatedIds = results.filter((r) => r.ok).map((r) => r.itemId);
				const missing = results.filter((r) => !r.ok).map((r) => r.itemId);
				return ok("mark_supply_purchased_bulk", {
					updated: updatedIds.length,
					itemIds: updatedIds,
					missing: missing.length > 0 ? missing : undefined,
					isPurchased: purchased,
				});
			},
		}),
		defineSharedTool({
			name: "sync_supply_from_selected_meals",
			description:
				"Rebuild the Live Supply List from this week's Manifest and the selected Galley Meals (Supply → Update list). summary.newLines, removedLines and changedLines count net lines.",
			inputSchema: z.object({
				unitMode: z.enum(["metric", "imperial"]).optional(),
			}),
			scopes: ["mcp:supply:write"],
			rateLimitCategory: "mcp_supply_sync",
			audit: true,
			handler: async (ctx, a) => {
				const includeCargoPlanLines = await isPlanFuelActionsEnabled(
					env,
					resolveAgentFlagContext(env, ctx),
				);
				const result = await createSupplyListFromSelectedMeals(
					env,
					ctx.organizationId,
					undefined,
					{ trigger: "mcp_sync_supply", organizationId: ctx.organizationId },
					a.unitMode ?? "metric",
					ctx.userId,
					includeCargoPlanLines,
				);
				const list = result.list;
				if (!list) {
					return err(
						"sync_supply_from_selected_meals",
						"internal_error",
						"Supply sync did not return a list.",
					);
				}
				const fullList = await getSupplyListById(
					env.DB,
					ctx.organizationId,
					list.id,
				);
				return ok("sync_supply_from_selected_meals", {
					listId: list.id,
					summary: result.summary,
					message: formatSupplySyncCounts(result.summary),
					itemCount: fullList?.items.length ?? 0,
				});
			},
		}),
		defineSharedTool({
			name: "complete_supply_list",
			description:
				"Dock bought Supply Items from the Live list into Cargo and remove them from the list (all bought items, or only itemIds). Each item merges into its linked Cargo item, else a Cargo line with the same name, else the same food in the same unit family; otherwise a new Cargo line is created. Each item reports matchedBy (linked_item, exact_name, contained_name, similar_name, or null when created) and mergedInto or created {id, name}; new lines carry nutritionOutcome. USDA nutrition for new lines is looked up after the dock (nutritionOutcome.status pending with a nutrition_pending warning); read the line again with get_cargo_item for the result. Idempotent: the reply carries operationKey (yours, or one derived from itemIds); a retry with the same operationKey, or the same itemIds, returns the first reply with replayed:true and docks nothing again. On timeout_ambiguous, retry with that operationKey. supplyResyncFailed:true means the dock went through but Supply was not refreshed: follow its recoveryHint.",
			inputSchema: z.object({
				listId: UuidSchema.optional(),
				itemIds: z
					.array(UuidSchema)
					.min(1)
					.max(200)
					.optional()
					.describe(
						"Only dock these bought Supply Items; others stay on the list.",
					),
				operationKey: UuidSchema.optional().describe(
					"Idempotency key (UUID). Reuse it to retry; a replay returns the first reply. Without it, a key is derived from listId + itemIds when itemIds is set.",
				),
			}),
			operationKeyFor: (args) => completeSupplyListOperationKey(args),
			scopes: ["mcp:supply:write", "mcp:inventory:write"],
			rateLimitCategory: "mcp_write",
			audit: true,
			needsApproval: true,
			destructiveHint: true,
			handler: async (ctx, a) => {
				let list = await ensureSupplyList(env.DB, ctx.organizationId);
				if (a.listId) {
					const enabled = await isFeatureEnabled(
						env,
						SUPPLY_MULTI_LISTS_FLAG,
						resolveAgentFlagContext(env, ctx),
					);
					if (!enabled) {
						return featureDisabled(
							"complete_supply_list",
							SUPPLY_LIBRARY_DISABLED_MESSAGE,
							SUPPLY_LIBRARY_DISABLED_MESSAGE,
						);
					}
					await requireSupplyListTarget(env.DB, ctx.organizationId, a.listId, {
						multiListsEnabled: true,
						allowedStates: ["live"],
						message: LIVE_ONLY_DOCK_MESSAGE,
					});
					list = await getSupplyListById(env.DB, ctx.organizationId, a.listId);
				}
				if (!list) {
					return err(
						"complete_supply_list",
						"internal_error",
						"Could not locate supply list.",
					);
				}
				const userSettings = await getUserSettings(env.DB, ctx.userId);
				const unitDisplayMode = resolveUnitDisplayMode(userSettings);
				const result = await completeSupplyList(
					env,
					ctx.organizationId,
					list.id,
					{
						unitMode: unitDisplayMode,
						userId: ctx.userId,
						flagContext: resolveAgentFlagContext(env, ctx),
					},
					{
						itemIds: a.itemIds,
						// Same args → same key as a timeout_ambiguous reply names.
						operationKey: completeSupplyListOperationKey(a),
						waitUntil: ctx.waitUntil,
					},
				);
				return ok(
					"complete_supply_list",
					withSupplyResyncHint(withDockNutritionHints(result)),
				);
			},
		}),
		defineSharedTool({
			name: "list_supply_lists",
			description:
				"Live, saved, template and archived Supply Lists in this kitchen.",
			inputSchema: z.object({}),
			scopes: ["mcp:read"],
			rateLimitCategory: "mcp_list",
			audit: false,
			// #18: list only for callers who can use it.
			mcpListedWhen: (e) =>
				isFeatureEnabled(
					e,
					SUPPLY_MULTI_LISTS_FLAG,
					resolveAgentFlagContext(e, e.__mcp),
				),
			handler: async (ctx) => {
				const blocked = await requireSupplyLibrary(
					env,
					ctx,
					"list_supply_lists",
				);
				if (blocked) return blocked;
				const catalog = await getSupplyCatalog(env, ctx.organizationId);
				return ok("list_supply_lists", catalog);
			},
		}),
		defineSharedTool({
			name: "create_supply_list",
			description: "Create a saved or template Supply List.",
			inputSchema: z.object({
				name: z.string().min(1).max(100),
				kind: z.enum(["saved", "template"]).optional(),
			}),
			scopes: ["mcp:supply:write"],
			rateLimitCategory: "mcp_write",
			audit: true,
			// #18: list only for callers who can use it.
			mcpListedWhen: (e) =>
				isFeatureEnabled(
					e,
					SUPPLY_MULTI_LISTS_FLAG,
					resolveAgentFlagContext(e, e.__mcp),
				),
			handler: async (ctx, a) => {
				const blocked = await requireSupplyLibrary(
					env,
					ctx,
					"create_supply_list",
				);
				if (blocked) return blocked;
				const list = await createCatalogList({
					env,
					organizationId: ctx.organizationId,
					name: a.name,
					kind: a.kind ?? "saved",
				});
				return ok("create_supply_list", {
					id: list?.id,
					name: list?.name,
					kind: list?.kind,
				});
			},
		}),
		defineSharedTool({
			name: "duplicate_supply_list",
			description: "Copy a Supply List into a saved or template list.",
			inputSchema: z.object({
				listId: UuidSchema,
				name: z.string().min(1).max(100).optional(),
				kind: z.enum(["saved", "template"]).optional(),
			}),
			scopes: ["mcp:supply:write"],
			rateLimitCategory: "mcp_write",
			audit: true,
			// #18: list only for callers who can use it.
			mcpListedWhen: (e) =>
				isFeatureEnabled(
					e,
					SUPPLY_MULTI_LISTS_FLAG,
					resolveAgentFlagContext(e, e.__mcp),
				),
			handler: async (ctx, a) => {
				const blocked = await requireSupplyLibrary(
					env,
					ctx,
					"duplicate_supply_list",
				);
				if (blocked) return blocked;
				const list = await duplicateSupplyList({
					env,
					organizationId: ctx.organizationId,
					listId: a.listId,
					name: a.name,
					kind: a.kind,
				});
				return ok("duplicate_supply_list", {
					id: list?.id,
					name: list?.name,
					kind: list?.kind,
				});
			},
		}),
		defineSharedTool({
			name: "archive_supply_list",
			description:
				"Archive a saved Supply List. The Live list cannot be archived.",
			inputSchema: z.object({
				listId: UuidSchema,
			}),
			scopes: ["mcp:supply:write"],
			rateLimitCategory: "mcp_write",
			audit: true,
			// #18: list only for callers who can use it.
			mcpListedWhen: (e) =>
				isFeatureEnabled(
					e,
					SUPPLY_MULTI_LISTS_FLAG,
					resolveAgentFlagContext(e, e.__mcp),
				),
			handler: async (ctx, a) => {
				const blocked = await requireSupplyLibrary(
					env,
					ctx,
					"archive_supply_list",
				);
				if (blocked) return blocked;
				const list = await archiveSupplyList(
					env.DB,
					ctx.organizationId,
					a.listId,
				);
				return ok("archive_supply_list", {
					id: list?.id,
					name: list?.name,
					archivedAt: list?.archivedAt ?? null,
				});
			},
		}),
		defineSharedTool({
			name: "transfer_supply_items",
			description: "Copy or move Supply Items between Supply Lists.",
			inputSchema: z.object({
				sourceListId: UuidSchema,
				targetListId: UuidSchema,
				itemIds: z.array(UuidSchema).min(1),
				mode: z.enum(["copy", "move"]),
			}),
			scopes: ["mcp:supply:write"],
			rateLimitCategory: "mcp_write",
			audit: true,
			// #18: list only for callers who can use it.
			mcpListedWhen: (e) =>
				isFeatureEnabled(
					e,
					SUPPLY_MULTI_LISTS_FLAG,
					resolveAgentFlagContext(e, e.__mcp),
				),
			handler: async (ctx, a) => {
				const blocked = await requireSupplyLibrary(
					env,
					ctx,
					"transfer_supply_items",
				);
				if (blocked) return blocked;
				const result = await transferSupplyItems({
					env,
					organizationId: ctx.organizationId,
					sourceListId: a.sourceListId,
					targetListId: a.targetListId,
					itemIds: a.itemIds,
					mode: a.mode,
				});
				return ok("transfer_supply_items", {
					sourceId: result.source?.id,
					targetId: result.target?.id,
				});
			},
		}),
		defineSharedTool({
			name: "manage_supply_staples",
			description:
				"List, add, update or delete kitchen staples used to seed saved Supply Lists.",
			inputSchema: z.object({
				action: z.enum(["list", "upsert", "delete"]),
				stapleId: UuidSchema.optional(),
				name: z.string().min(1).max(200).optional(),
				quantity: z.number().positive().optional(),
				unit: z.string().optional().describe(UNIT_FIELD_DESCRIPTION),
				domain: z.enum(["food", "household", "alcohol"]).optional(),
			}),
			scopes: ["mcp:supply:write"],
			rateLimitCategory: "mcp_write",
			audit: true,
			// #18: list only for callers who can use it.
			mcpListedWhen: (e) =>
				isFeatureEnabled(
					e,
					SUPPLY_MULTI_LISTS_FLAG,
					resolveAgentFlagContext(e, e.__mcp),
				),
			handler: async (ctx, a): Promise<ToolEnvelope<unknown>> => {
				const blocked = await requireSupplyLibrary(
					env,
					ctx,
					"manage_supply_staples",
				);
				if (blocked) return blocked;
				if (a.action === "list") {
					const staples = await listSupplyStaples(env.DB, ctx.organizationId);
					return ok("manage_supply_staples", { staples });
				}
				if (a.action === "delete") {
					if (!a.stapleId) {
						return err(
							"manage_supply_staples",
							"invalid_input",
							"stapleId is required to delete a staple.",
						);
					}
					await deleteSupplyStaple(env.DB, ctx.organizationId, a.stapleId);
					return ok("manage_supply_staples", { deleted: true });
				}
				if (!a.name) {
					return err(
						"manage_supply_staples",
						"invalid_input",
						"name is required to upsert a staple.",
					);
				}
				const staple = await upsertSupplyStaple(env.DB, ctx.organizationId, {
					name: a.name,
					quantity: a.quantity ?? 1,
					unit: a.unit ?? "unit",
					domain: a.domain ?? "food",
				});
				return ok("manage_supply_staples", { staple });
			},
		}),
		defineSharedTool({
			name: "save_receipt_as_supply_list",
			description:
				"Save reviewed receipt lines as a saved Supply List. No extra credit.",
			inputSchema: z.object({
				scanRequestId: z.string().min(1),
				name: z.string().min(1).max(100),
				items: z
					.array(
						z.object({
							name: z.string().min(1),
							quantity: z.number().positive(),
							unit: z.string().describe(UNIT_FIELD_DESCRIPTION),
							domain: z.enum(["food", "household", "alcohol"]).optional(),
						}),
					)
					.min(1),
			}),
			scopes: ["mcp:supply:write"],
			rateLimitCategory: "mcp_write",
			audit: true,
			// #18: list only for callers who can use it.
			mcpListedWhen: (e) =>
				isFeatureEnabled(
					e,
					SUPPLY_MULTI_LISTS_FLAG,
					resolveAgentFlagContext(e, e.__mcp),
				),
			handler: async (ctx, a) => {
				const blocked = await requireSupplyLibrary(
					env,
					ctx,
					"save_receipt_as_supply_list",
				);
				if (blocked) return blocked;
				const list = await createSupplyListFromReceipt({
					env,
					organizationId: ctx.organizationId,
					scanRequestId: a.scanRequestId,
					name: a.name,
					items: a.items.map((item) => ({
						name: item.name,
						quantity: item.quantity,
						unit: item.unit,
						domain: item.domain ?? "food",
					})),
				});
				return ok("save_receipt_as_supply_list", {
					id: list?.id,
					name: list?.name,
				});
			},
		}),
	];
}

export function registerSupplyTools(server: McpServer, env: McpToolsEnv): void {
	for (const definition of createSupplyToolDefs(env)) {
		registerSharedMcpTool(server, env, definition);
	}
}
