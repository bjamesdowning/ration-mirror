import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
	findCargoByExactName,
	getCargoByIds,
	getCargoItem,
	ingestCargoItems,
	jettisonItem,
	updateItem,
} from "../../cargo.server";
import { fetchOrgCargoIndex } from "../../cargo-index.server";
import {
	applyInventoryImport,
	importInventoryCsv,
	previewInventoryImport,
} from "../../inventory-import.server";
import {
	applyInventoryRemove,
	previewInventoryRemove,
} from "../../inventory-remove.server";
import { vectorHitDisagreesOnCut } from "../../matching";
import { UNIT_FIELD_DESCRIPTION, UuidSchema } from "../../schemas/uuid";
import { coerceToolUnit } from "../../units";
import { cargoVectorFloors, findSimilarCargoBatch } from "../../vector.server";
import { resolveAgentFlagContext } from "../agent-flag-context";
import {
	MCP_CARGO_NUTRITION_DESCRIPTION,
	McpCargoNutritionField,
	type McpNutritionParse,
	mcpNutritionToSnapshot,
	readMcpCargoNutrition,
} from "../cargo-nutrition-input";
import { err, ok, type ToolEnvelope } from "../envelope";
import {
	decideStockNameMatch,
	NAME_SEARCH_RECALL_THRESHOLD,
	type NameMatchDisambiguationReason,
	resolveStockNameInIndex,
	STOCK_NAME_MATCH_THRESHOLD,
	STOCK_NAME_SCORE_GAP,
	sortByScoreDesc,
	stockNameDisambiguationNote,
	stockNamesAgree,
} from "../name-match";
import {
	agentCargoNutrition,
	cargoMissingNutritionWarnings,
	cargoNutritionWarnings,
	withNutritionWarnings,
} from "../nutrition-warnings";
import {
	defineSharedTool,
	type McpToolsEnv,
	registerSharedMcpTool,
} from "../tool-runtime";
import { createNutritionMatchToolDefs } from "./nutrition-match";

const CARGO_QTY_MIN0 = z
	.number()
	.min(
		0,
		"Quantity cannot be negative. 0 means out of stock; the item stays in Cargo as a restock reminder. Use remove_cargo_item to delete.",
	);

/** Shared unit field description for inventory write tools. */
const UNIT_ARG_DESCRIPTION = UNIT_FIELD_DESCRIPTION;

type AdjustCargoItemData = {
	adjusted: boolean;
	requiresDisambiguation?: boolean;
	candidates?: Array<{
		id: string;
		name: string;
		quantity: number;
		unit: string;
		matchScore: number;
	}>;
	reason?: NameMatchDisambiguationReason;
	note?: string;
	id?: string;
	name?: string;
	quantity?: number;
	unit?: string;
	unitNormalizedFrom?: string;
	previousQuantity?: number;
	deltaRequested?: number;
	deltaApplied?: number;
};

function nutritionInputError(
	tool: string,
	input: Extract<McpNutritionParse, { kind: "invalid" }>,
) {
	return err(tool, "invalid_input", input.message, {
		details: { field: input.field },
		recoveryHint:
			"Send nutrition per 100 g: energyKcal, proteinG, fatG, carbG (numbers ≥ 0); optional fiberG, sugarG, satFatG, sodiumMg, saltG, gramsPerUnit. Use null to clear on update_cargo_item.",
	});
}

function aliasWarnings(input: McpNutritionParse | undefined): string[] {
	if (input?.kind !== "set" || input.aliasesUsed.length === 0) return [];
	return [
		`Nutrition aliases mapped to canonical fields: ${input.aliasesUsed.join(", ")}. Prefer energyKcal, proteinG, fatG, carbG.`,
	];
}

export function createInventoryToolDefs(env: McpToolsEnv) {
	return [
		defineSharedTool({
			name: "add_cargo_item",
			description:
				"Add a single Cargo item. Skips fuzzy Vectorize merge (no Ration credits). Exact-name merge still applies. For 2+ items or a receipt/list, use preview_inventory_import → apply_inventory_import instead. Quantity must be greater than 0. Optional nutrition is per 100 g (or 100 ml): energyKcal, proteinG, fatG, carbG required; fiberG, sugarG, satFatG, sodiumMg, saltG optional; gramsPerUnit for counted items. Never send per-serving or package totals. When nutrition is omitted, USDA is matched from the name; only a high-confidence match with all four core macros attaches numbers. Otherwise the item is saved without nutrition and item.nutritionWarnings has low_confidence (a weaker USDA candidate exists; its description is in the message) or no_nutrition; fix it with search_foods → set_nutrition_match, or send nutrition per 100 g. Implausible nutrition is saved as given and flagged in item.nutritionWarnings; confirm those numbers with the person. A bad field returns invalid_input naming it.",
			inputSchema: z.object({
				name: z.string().min(1),
				quantity: z
					.number()
					.positive("Quantity must be greater than 0 when adding stock."),
				unit: z.string().min(1).describe(UNIT_ARG_DESCRIPTION),
				domain: z
					.enum(["food", "household", "alcohol"])
					.optional()
					.default("food"),
				tags: z.array(z.string()).optional().default([]),
				expiresAt: z.string().optional(),
				nutrition: McpCargoNutritionField.optional().describe(
					MCP_CARGO_NUTRITION_DESCRIPTION,
				),
			}),
			scopes: ["mcp:inventory:write"],
			rateLimitCategory: "mcp_write",
			audit: true,
			handler: async (ctx, a) => {
				const nutritionInput = readMcpCargoNutrition(a.nutrition);
				if (nutritionInput?.kind === "invalid") {
					return nutritionInputError("add_cargo_item", nutritionInput);
				}
				const coerced = coerceToolUnit(a.unit);
				const results = await ingestCargoItems(
					env,
					ctx.organizationId,
					[
						{
							name: a.name,
							quantity: a.quantity,
							unit: coerced.unit,
							domain: a.domain ?? "food",
							tags: a.tags ?? [],
							expiresAt: a.expiresAt ? new Date(a.expiresAt) : undefined,
							nutrition:
								nutritionInput?.kind === "set"
									? mcpNutritionToSnapshot(nutritionInput)
									: undefined,
						},
					],
					{
						skipVectorPhase: true,
						waitUntil: ctx.waitUntil,
						userId: ctx.userId,
						flagContext: resolveAgentFlagContext(env, ctx),
					},
				);
				const result = results[0];
				if (!result || result.status === "error") {
					return err(
						"add_cargo_item",
						"internal_error",
						result?.error ?? "Unknown ingest error",
					);
				}
				if (result.status === "capacity_exceeded") {
					return err(
						"add_cargo_item",
						"capacity_exceeded",
						"Tier limit reached. Upgrade or remove items.",
						{
							recoveryHint:
								"Call get_billing_summary for upgrade options, or remove_cargo_item to free capacity.",
						},
					);
				}
				const warnings = [
					...(coerced.warning ? [coerced.warning] : []),
					...aliasWarnings(nutritionInput),
					"Semantic search may not find this item until embeddings finish backfilling.",
				];
				return ok(
					"add_cargo_item",
					{
						status: result.status,
						item: result.item
							? {
									id: result.item.id,
									name: result.item.name,
									quantity: result.item.quantity,
									unit: result.item.unit,
									expiresAt: result.item.expiresAt ?? null,
									...(result.item.nutrition
										? {
												nutrition: agentCargoNutrition(result.item.nutrition),
												...withNutritionWarnings(
													cargoNutritionWarnings(result.item),
												),
											}
										: withNutritionWarnings(
												cargoMissingNutritionWarnings(result.nutritionOutcome),
											)),
								}
							: undefined,
						mergedInto: result.mergedInto,
						...(coerced.normalizedFrom
							? { unitNormalizedFrom: coerced.normalizedFrom }
							: {}),
					},
					{
						warnings,
						meta: {
							embeddingPending: true,
						},
					},
				);
			},
		}),
		defineSharedTool({
			name: "update_cargo_item",
			description:
				"Set absolute fields on a pantry item (name, quantity, unit, expiry, domain, tags, optional nutrition). Quantity may be 0 (out of stock; item remains as a restock reminder). expiresAt is an ISO date; null (or empty string) clears it; omit it to leave it unchanged. nutrition is per 100 g as printed on the label (never per package); null clears it. When nutrition is omitted and the name changes, USDA may re-match. When nutrition changes, Meals that use this item are re-totalled in the background and mealsQueued says how many. Use remove_cargo_item only when the user wants the line deleted. For relative changes like 'ate 2', prefer adjust_cargo_item. Implausible nutrition is saved as given, and nutritionWarnings (only when present) flags it; confirm those numbers with the person.",
			inputSchema: z.object({
				itemId: UuidSchema,
				name: z.string().min(1).optional(),
				quantity: CARGO_QTY_MIN0.optional(),
				unit: z.string().optional().describe(UNIT_ARG_DESCRIPTION),
				domain: z.enum(["food", "household", "alcohol"]).optional(),
				tags: z.array(z.string()).optional(),
				expiresAt: z.string().nullable().optional(),
				nutrition: McpCargoNutritionField.optional().describe(
					`${MCP_CARGO_NUTRITION_DESCRIPTION} Pass null to clear the item's nutrition. Omit to leave it unchanged (a rename re-matches USDA).`,
				),
			}),
			scopes: ["mcp:inventory:write"],
			rateLimitCategory: "mcp_write",
			audit: true,
			handler: async (ctx, a) => {
				const nutritionInput = readMcpCargoNutrition(a.nutrition);
				if (nutritionInput?.kind === "invalid") {
					return nutritionInputError("update_cargo_item", nutritionInput);
				}
				const coerced = a.unit ? coerceToolUnit(a.unit) : undefined;
				const expiresAt =
					a.expiresAt === undefined
						? undefined
						: a.expiresAt === null || a.expiresAt === ""
							? null
							: new Date(a.expiresAt);
				if (expiresAt && Number.isNaN(expiresAt.getTime())) {
					return err(
						"update_cargo_item",
						"invalid_input",
						`expiresAt "${a.expiresAt}" is not a date.`,
						{
							details: { field: "expiresAt" },
							recoveryHint:
								"Send an ISO date like 2026-12-31, null to clear, or omit it.",
						},
					);
				}
				let mealsQueued: number | undefined;
				const updated = await updateItem(
					env,
					ctx.organizationId,
					a.itemId,
					{
						name: a.name,
						quantity: a.quantity,
						unit: coerced?.unit,
						domain: a.domain,
						tags: a.tags,
						expiresAt,
						nutrition:
							nutritionInput?.kind === "set"
								? mcpNutritionToSnapshot(nutritionInput)
								: nutritionInput?.kind === "clear"
									? null
									: undefined,
					},
					{
						userId: ctx.userId,
						flagContext: resolveAgentFlagContext(env, ctx),
						onMealsQueued: (count) => {
							mealsQueued = count;
						},
					},
				);
				if (!updated) {
					return err(
						"update_cargo_item",
						"not_found",
						`Cargo item ${a.itemId} not found.`,
						{
							recoveryHint:
								"Call search_ingredients or list_inventory to find a valid itemId.",
						},
					);
				}
				const warningList = [
					...(coerced?.warning ? [coerced.warning] : []),
					...aliasWarnings(nutritionInput),
				];
				const warnings = warningList.length > 0 ? warningList : undefined;
				return ok(
					"update_cargo_item",
					{
						id: updated.id,
						name: updated.name,
						quantity: updated.quantity,
						unit: updated.unit,
						domain: updated.domain,
						expiresAt: updated.expiresAt,
						...(updated.nutrition
							? {
									nutrition: agentCargoNutrition(updated.nutrition),
									...withNutritionWarnings(cargoNutritionWarnings(updated)),
								}
							: {}),
						...(coerced?.normalizedFrom
							? { unitNormalizedFrom: coerced.normalizedFrom }
							: {}),
						...(mealsQueued ? { mealsQueued } : {}),
					},
					warnings ? { warnings } : undefined,
				);
			},
		}),
		defineSharedTool({
			name: "adjust_cargo_item",
			description: `Change pantry quantity by a relative delta (e.g. delta:-2 when stock was used or wasted). Floors at 0; the item stays in Cargo. For personal eating / 'I just ate X', use quick_eat_cargo instead (creates a missing line, Manifest snack, optional intake). Provide itemId, or name. Names are checked against the pantry before any semantic search, so a line added a moment ago is found: an exact name (case, accents and extra spaces ignored), then the same words in singular or plural, then a single pantry line with the same food name (word order, prep words). A semantic match is applied only at or above the cook threshold (${STOCK_NAME_MATCH_THRESHOLD}), only when its name agrees with yours ('milk' can be 'Whole milk'; 'rice' is never 'Rice vinegar'; 'butter' is never 'Peanut butter'), and only when no other agreeing match scores within ${STOCK_NAME_SCORE_GAP}; anything else returns candidates (highest score first) with a reason and does not change quantity. For absolute set (including 0), use update_cargo_item. For bulk add, use preview_inventory_import.`,
			inputSchema: z.object({
				itemId: UuidSchema.optional(),
				name: z
					.string()
					.min(1)
					.optional()
					.describe(
						`Used when itemId is unknown. An exact name wins (case, accents and spacing ignored). Semantic matches below ${STOCK_NAME_MATCH_THRESHOLD}, or whose name does not agree, are not applied.`,
					),
				delta: z
					.number()
					.refine((d) => d !== 0, { message: "delta must be non-zero" })
					.describe(
						"Relative change; negative to consume, positive to add stock.",
					),
				unit: z.string().optional().describe(UNIT_ARG_DESCRIPTION),
			}),
			scopes: ["mcp:inventory:write"],
			rateLimitCategory: "mcp_write",
			audit: true,
			handler: async (ctx, a): Promise<ToolEnvelope<AdjustCargoItemData>> => {
				if (!a.itemId && !a.name) {
					return err(
						"adjust_cargo_item",
						"invalid_input",
						"Provide itemId or name.",
						{
							recoveryHint:
								"Call search_ingredients or list_inventory, then retry with itemId.",
						},
					);
				}

				let itemId = a.itemId;
				if (!itemId && a.name) {
					const exact = await findCargoByExactName(
						env.DB,
						ctx.organizationId,
						a.name,
					);
					if (exact) {
						itemId = exact.id;
					} else {
						// SQLite lower() folds ASCII only. Fold accents, width and
						// spacing on both sides, then try the pantry key (#13).
						const index = await fetchOrgCargoIndex(env.DB, ctx.organizationId);
						const local = resolveStockNameInIndex(index, a.name);
						if (local.kind === "ambiguous") {
							return ok("adjust_cargo_item", {
								adjusted: false,
								requiresDisambiguation: true,
								candidates: local.rows.map((row) => ({
									id: row.id,
									name: row.name,
									quantity: row.quantity,
									unit: row.unit,
									matchScore: 1,
								})),
								reason: "same_name",
								note: stockNameDisambiguationNote(
									a.name,
									"same_name",
									"retry adjust_cargo_item with that itemId",
									local.rows.length,
								),
							});
						}
						if (local.kind === "use") {
							itemId = local.row.id;
						} else {
							const nameById = new Map(index.map((row) => [row.id, row.name]));
							const results = await findSimilarCargoBatch(
								env,
								ctx.organizationId,
								[a.name],
								{
									topK: 3,
									threshold: NAME_SEARCH_RECALL_THRESHOLD,
									floor: "recall",
								},
							);
							const matches = (results.get(a.name) ?? []).filter(
								(match) =>
									typeof match.itemName !== "string" ||
									!vectorHitDisagreesOnCut(a.name ?? "", match.itemName),
							);
							const floors = await cargoVectorFloors(
								env,
								ctx.organizationId,
								resolveAgentFlagContext(env, ctx),
							);
							const query = a.name;
							const decision = decideStockNameMatch(
								matches,
								STOCK_NAME_SCORE_GAP,
								floors.ingredient,
								(id) => {
									const candidate =
										nameById.get(id) ??
										matches.find((match) => match.itemId === id)?.itemName;
									return (
										typeof candidate === "string" &&
										stockNamesAgree(query, candidate)
									);
								},
							);
							if (decision.kind === "disambiguate") {
								const rows = await getCargoByIds(
									env.DB,
									ctx.organizationId,
									decision.matches.map((match) => match.itemId),
								);
								if (rows.length === 0) {
									return err(
										"adjust_cargo_item",
										"not_found",
										`No pantry item matched "${a.name}".`,
										{
											recoveryHint:
												"Call search_ingredients with a broader query, or list_inventory.",
										},
									);
								}
								const scoreById = new Map(
									decision.matches.map(
										(match) => [match.itemId, match.score] as const,
									),
								);
								const candidates = sortByScoreDesc(
									rows.map((row) => ({
										id: row.id,
										name: row.name,
										quantity: row.quantity,
										unit: row.unit,
										score: scoreById.get(row.id) ?? 0,
									})),
								).map(({ score, ...row }) => ({ ...row, matchScore: score }));
								return ok("adjust_cargo_item", {
									adjusted: false,
									requiresDisambiguation: true,
									candidates,
									reason: decision.reason,
									note: stockNameDisambiguationNote(
										a.name,
										decision.reason,
										"retry adjust_cargo_item with that itemId",
										candidates.length,
									),
								});
							}
							if (decision.kind === "none") {
								return err(
									"adjust_cargo_item",
									"not_found",
									`No pantry item matched "${a.name}".`,
									{
										recoveryHint:
											"Call search_ingredients with a broader query, or list_inventory.",
									},
								);
							}
							itemId = decision.itemId;
						}
					}
				}
				if (!itemId) {
					return err(
						"adjust_cargo_item",
						"not_found",
						"Could not resolve cargo item.",
						{
							recoveryHint:
								"Call search_ingredients or list_inventory for a valid itemId.",
						},
					);
				}

				const existing = await getCargoItem(env.DB, ctx.organizationId, itemId);
				if (!existing) {
					return err(
						"adjust_cargo_item",
						"not_found",
						`Cargo item ${itemId} not found.`,
						{
							recoveryHint:
								"Call search_ingredients or list_inventory to find a valid itemId.",
						},
					);
				}

				const previousQuantity = existing.quantity;
				let nextQuantity = previousQuantity + a.delta;
				const warnings: string[] = [];
				if (nextQuantity < 0) {
					warnings.push(
						`Requested delta ${a.delta} would go below 0 (had ${previousQuantity}). Clamped to 0; item kept as a restock reminder.`,
					);
					nextQuantity = 0;
				}

				const coerced = a.unit ? coerceToolUnit(a.unit) : undefined;
				if (coerced?.warning) warnings.push(coerced.warning);
				const updated = await updateItem(
					env,
					ctx.organizationId,
					itemId,
					{
						quantity: nextQuantity,
						unit: coerced?.unit,
					},
					{ flagContext: resolveAgentFlagContext(env, ctx) },
				);
				if (!updated) {
					return err(
						"adjust_cargo_item",
						"not_found",
						`Cargo item ${itemId} not found.`,
						{
							recoveryHint:
								"Call search_ingredients or list_inventory to find a valid itemId.",
						},
					);
				}

				const deltaApplied = nextQuantity - previousQuantity;
				return ok(
					"adjust_cargo_item",
					{
						adjusted: true,
						id: updated.id,
						name: updated.name,
						quantity: updated.quantity,
						unit: updated.unit,
						previousQuantity,
						deltaRequested: a.delta,
						deltaApplied,
						...(coerced?.normalizedFrom
							? { unitNormalizedFrom: coerced.normalizedFrom }
							: {}),
					},
					warnings.length > 0 ? { warnings } : undefined,
				);
			},
		}),
		defineSharedTool({
			name: "remove_cargo_item",
			description:
				"Permanently delete a pantry line. Destructive — pass confirm:true. Prefer update_cargo_item or adjust_cargo_item to quantity 0 when the user still wants a restock reminder. Use itemId from list_inventory or search_ingredients.",
			inputSchema: z.object({
				itemId: UuidSchema,
				confirm: z.boolean().describe("Set true to confirm permanent removal."),
			}),
			scopes: ["mcp:inventory:write"],
			rateLimitCategory: "mcp_write",
			audit: true,
			needsApproval: true,
			destructiveHint: true,
			handler: async (ctx, a) => {
				if (!a.confirm) {
					return err(
						"remove_cargo_item",
						"invalid_input",
						"Pass confirm:true to permanently remove this cargo item.",
						{
							recoveryHint:
								"Retry with confirm:true after the user explicitly agrees to delete, or use update_cargo_item with quantity:0 to keep a restock reminder.",
						},
					);
				}
				const existing = await getCargoItem(
					env.DB,
					ctx.organizationId,
					a.itemId,
				);
				if (!existing) {
					return err(
						"remove_cargo_item",
						"not_found",
						`Cargo item ${a.itemId} not found.`,
						{
							recoveryHint:
								"Call search_ingredients or list_inventory to find a valid itemId.",
						},
					);
				}
				await jettisonItem(env, ctx.organizationId, a.itemId);
				return ok("remove_cargo_item", { removed: true, itemId: a.itemId });
			},
		}),
		defineSharedTool({
			name: "preview_inventory_remove",
			description:
				"Dry-run bulk permanent Cargo deletes (2+ items). Returns previewToken, totals, a sample of rows, and warnings. No DB writes. Pass previewToken to apply_inventory_remove within 15 minutes after the user confirms in chat. For a single delete, prefer remove_cargo_item.",
			inputSchema: z.object({
				itemIds: z.array(UuidSchema).min(1).max(100),
			}),
			scopes: ["mcp:inventory:write"],
			rateLimitCategory: "mcp_write",
			audit: true,
			handler: async (ctx, a) => {
				const result = await previewInventoryRemove(
					env,
					ctx.organizationId,
					a.itemIds,
				);
				return ok("preview_inventory_remove", result);
			},
		}),
		defineSharedTool({
			name: "apply_inventory_remove",
			description:
				"Commit a previously-previewed bulk Cargo delete. Pass the previewToken from preview_inventory_remove (valid 15 minutes). Only call after the user has seen the preview; hosts that support approval ask the user to approve. Permanently deletes the previewed rows. Idempotent via idempotencyKey.",
			inputSchema: z.object({
				previewToken: z
					.string()
					.min(8)
					.describe("Token from preview_inventory_remove."),
				idempotencyKey: z
					.string()
					.min(8)
					.max(128)
					.describe("Stable client key (e.g. UUID) for safe retries."),
			}),
			scopes: ["mcp:inventory:write"],
			rateLimitCategory: "mcp_write",
			audit: true,
			destructiveHint: true,
			// Safe to retry with the same idempotencyKey.
			idempotentHint: true,
			handler: async (ctx, a) => {
				try {
					const result = await applyInventoryRemove(env, ctx.organizationId, {
						previewToken: a.previewToken,
						idempotencyKey: a.idempotencyKey,
					});
					return ok("apply_inventory_remove", result, {
						meta: result.replayed ? { replayed: true } : undefined,
					});
				} catch (e) {
					const message = e instanceof Error ? e.message : String(e);
					if (/preview|token|expired|not found/i.test(message)) {
						return err(
							"apply_inventory_remove",
							"invalid_input",
							"Preview token is missing or expired. Call preview_inventory_remove again, then retry apply within 15 minutes.",
							{
								recoveryHint:
									"Call preview_inventory_remove to get a fresh previewToken, then apply_inventory_remove with a new or unused idempotencyKey.",
							},
						);
					}
					throw e;
				}
			},
		}),
		defineSharedTool({
			name: "preview_inventory_import",
			description:
				"Dry-run a bulk inventory import (e.g. from a parsed receipt or multi-item list). Returns previewToken, totals, a sample of classified rows (rowsOmitted counts the rest), and warnings. No DB writes. Pass previewToken to apply_inventory_import within 15 minutes. For a single item, prefer add_cargo_item. Item shape: see ration://schemas/inventory-import.",
			inputSchema: z.object({
				items: z
					.array(
						z.object({
							id: UuidSchema.optional(),
							name: z.string().min(1),
							quantity: z
								.number()
								.positive("Each import row quantity must be greater than 0."),
							unit: z.string(),
							domain: z
								.enum(["food", "household", "alcohol"])
								.optional()
								.default("food"),
							tags: z.array(z.string()).optional().default([]),
							expiresAt: z.string().optional(),
						}),
					)
					.min(1)
					.max(500),
			}),
			scopes: ["mcp:inventory:write"],
			rateLimitCategory: "mcp_write",
			audit: true,
			handler: async (ctx, a) => {
				const result = await previewInventoryImport(
					env,
					ctx.organizationId,
					a.items,
				);
				return ok("preview_inventory_import", result);
			},
		}),
		defineSharedTool({
			name: "apply_inventory_import",
			description:
				"Commit a previously-previewed inventory import. Pass the previewToken from preview_inventory_import (valid 15 minutes). Only call after the user has seen the preview; hosts that support approval ask the user to approve. May merge into or overwrite existing Cargo rows. Idempotent via idempotencyKey. Returns createdIds and updatedIds (Cargo ids) so you can call get_cargo_item or update_cargo_item without listing the pantry again.",
			inputSchema: z.object({
				previewToken: z
					.string()
					.min(8)
					.describe("Token from preview_inventory_import."),
				idempotencyKey: z
					.string()
					.min(8)
					.max(128)
					.describe("Stable client key (e.g. UUID) for safe retries."),
			}),
			scopes: ["mcp:inventory:write"],
			rateLimitCategory: "mcp_write",
			audit: true,
			destructiveHint: true,
			// Safe to retry with the same idempotencyKey.
			idempotentHint: true,
			handler: async (ctx, a) => {
				try {
					const result = await applyInventoryImport(env, ctx.organizationId, {
						previewToken: a.previewToken,
						idempotencyKey: a.idempotencyKey,
						apiKeyId: ctx.apiKeyId,
						waitUntil: ctx.waitUntil,
					});
					return ok("apply_inventory_import", result, {
						meta: {
							...(result.replayed ? { replayed: true } : {}),
							...(result.imported > 0 || result.updated > 0
								? { embeddingPending: true }
								: {}),
						},
						...(result.imported > 0 || result.updated > 0
							? {
									warnings: [
										"Semantic search may lag until embeddings finish backfilling; prefer list_inventory / get_cargo_item.",
									],
								}
							: {}),
					});
				} catch (e) {
					const message = e instanceof Error ? e.message : String(e);
					if (/preview|token|expired|not found/i.test(message)) {
						return err(
							"apply_inventory_import",
							"invalid_input",
							"Preview token is missing or expired. Call preview_inventory_import again, then retry apply within 15 minutes.",
							{
								recoveryHint:
									"Call preview_inventory_import to get a fresh previewToken, then apply_inventory_import with a new or unused idempotencyKey.",
							},
						);
					}
					throw e;
				}
			},
		}),
		defineSharedTool({
			name: "import_inventory_csv",
			description:
				"Import inventory from a raw CSV string (max 1 MB). Convenience wrapper that parses the CSV and applies the result in one call. For large or untrusted inputs, prefer preview_inventory_import + apply_inventory_import. Destructive (adds or overwrites Cargo) — pass confirm:true.",
			inputSchema: z.object({
				csv: z
					.string()
					.min(1)
					.max(1024 * 1024),
				idempotencyKey: z.string().min(8).max(128),
				confirm: z
					.boolean()
					.describe("Set true to confirm the import after the user agrees."),
			}),
			scopes: ["mcp:inventory:write"],
			rateLimitCategory: "mcp_write",
			audit: true,
			needsApproval: true,
			destructiveHint: true,
			handler: async (ctx, a) => {
				if (!a.confirm) {
					return err(
						"import_inventory_csv",
						"invalid_input",
						"Pass confirm:true to import this CSV into Cargo.",
						{
							recoveryHint:
								"Retry with confirm:true after the user explicitly agrees, or use preview_inventory_import to show the changes first.",
						},
					);
				}
				const result = await importInventoryCsv(env, ctx.organizationId, {
					csv: a.csv,
					idempotencyKey: a.idempotencyKey,
					apiKeyId: ctx.apiKeyId,
					waitUntil: ctx.waitUntil,
				});
				const embeddingPending =
					result.imported > 0 || result.updated > 0
						? { embeddingPending: true as const }
						: {};
				const warnings = [
					...(result.warnings ?? []),
					...(result.imported > 0 || result.updated > 0
						? [
								"Semantic search may lag until embeddings finish backfilling; prefer list_inventory / get_cargo_item.",
							]
						: []),
				];
				const meta = {
					...(result.replayed ? { replayed: true } : {}),
					...embeddingPending,
				};
				return ok("import_inventory_csv", result, {
					...(Object.keys(meta).length > 0 ? { meta } : {}),
					...(warnings.length > 0 ? { warnings } : {}),
				});
			},
		}),
		...createNutritionMatchToolDefs(env),
	];
}

export function registerInventoryTools(
	server: McpServer,
	env: McpToolsEnv,
): void {
	for (const definition of createInventoryToolDefs(env)) {
		registerSharedMcpTool(server, env, definition);
	}
}
