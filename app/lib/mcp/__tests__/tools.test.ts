import { McpServer } from "@modelcontextprotocol/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MCP_TOOL_GROUPS } from "~/lib/agent-readiness";
import { createMockEnv } from "~/test/helpers/mock-env";
import { registerTools } from "../tools";

vi.mock("~/lib/cargo.server", () => ({
	getCargo: vi.fn(),
	getCargoByIds: vi.fn(),
	getCargoItem: vi.fn(),
	findCargoByExactName: vi.fn().mockResolvedValue(null),
	findCargoNameContainsCandidates: vi.fn().mockResolvedValue([]),
	getCargoPage: vi.fn(),
	getExpiringCargo: vi.fn().mockResolvedValue([]),
	getExpiredCargo: vi.fn().mockResolvedValue([]),
	getCargoStats: vi.fn().mockResolvedValue({
		totalItems: 0,
		expiringCount: 0,
		expiredCount: 0,
	}),
	ingestCargoItems: vi.fn(),
	jettisonItem: vi.fn(),
	updateItem: vi.fn(),
}));

vi.mock("~/lib/cargo-index.server", () => ({
	fetchOrgCargoIndex: vi.fn().mockResolvedValue([]),
}));

vi.mock("~/lib/tags.server", () => ({
	getTagsForCargoIds: vi.fn().mockResolvedValue(new Map()),
	getTagsForMealIds: vi.fn().mockResolvedValue(new Map()),
	tagsToSlugs: vi.fn((tags: { slug: string }[]) => tags.map((t) => t.slug)),
}));

vi.mock("~/lib/auth.server", () => ({
	getUserSettings: vi.fn().mockResolvedValue({}),
	patchUserSettings: vi.fn(),
}));

vi.mock("~/lib/inventory-import.server", () => ({
	previewInventoryImport: vi.fn(),
	applyInventoryImport: vi.fn(),
	importInventoryCsv: vi.fn(),
	getInventoryImportSchema: vi.fn(() => ({ maxRows: 500, fields: {} })),
}));

vi.mock("~/lib/inventory-remove.server", () => ({
	previewInventoryRemove: vi.fn(),
	applyInventoryRemove: vi.fn(),
}));

vi.mock("~/lib/meal-selection.server", () => ({
	clearMealSelections: vi.fn(),
	getActiveMealSelections: vi.fn().mockResolvedValue([]),
	upsertMealSelection: vi.fn(),
	validateMealOwnership: vi.fn().mockResolvedValue(true),
}));

vi.mock("~/lib/manifest.server", () => ({
	ensureMealPlan: vi.fn(),
	addEntry: vi.fn(),
	deleteEntry: vi.fn(),
	updateEntry: vi.fn(),
	getMealPlan: vi.fn(),
	getTodayISO: vi.fn(() => "2026-03-07"),
	getWeekEntries: vi.fn(),
	consumeManifestEntries: vi.fn(),
}));

vi.mock("~/lib/nutrition/persist.server", () => ({
	buildMinimalFlagContext: vi.fn((_env: unknown, userId?: string | null) => ({
		environment: "test",
		...(userId ? { userId } : {}),
	})),
	getNutritionSummary: vi.fn(),
	upsertNutritionGoal: vi.fn(),
	clearNutritionGoal: vi.fn(),
}));

vi.mock("~/lib/feature-flags/flags.server", () => ({
	isFeatureEnabled: vi.fn().mockResolvedValue(false),
}));

vi.mock("~/lib/matching.server", () => ({
	matchMeals: vi.fn(),
	MEAL_MATCH_CANDIDATE_CAP: 200,
}));

vi.mock("~/lib/meals.server", () => ({
	getMeals: vi.fn(),
	getMealsPage: vi.fn(),
	getMeal: vi.fn(),
	cookMeal: vi.fn(),
	updateMeal: vi.fn(),
	createMeal: vi.fn(),
	deleteMeal: vi.fn(),
}));

vi.mock("~/lib/galley-cook-manifest.server", () => ({
	cookMealFromGalley: vi.fn(),
}));

vi.mock("~/lib/nutrition/service.server", () => ({
	attachPersonalIntakeToEntries: vi.fn(
		async (_env: unknown, _p: unknown, _f: unknown, entries: unknown) =>
			entries,
	),
	getSummary: vi.fn(),
}));

vi.mock("~/lib/nutrition/persist.server", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("~/lib/nutrition/persist.server")>();
	return {
		...actual,
		buildMinimalFlagContext: vi.fn((_env: unknown, userId: string) => ({
			userId,
		})),
	};
});

vi.mock("~/lib/ledger.server", () => ({
	checkBalance: vi.fn(),
}));

vi.mock("~/lib/billing.server", () => ({
	getBillingAccountSummary: vi.fn(),
}));

vi.mock("~/lib/rate-limiter.server", () => ({
	checkRateLimit: vi.fn(),
}));

vi.mock("~/lib/supply-lists.server", () => ({
	archiveSupplyList: vi.fn(),
	createCatalogList: vi.fn(),
	createSupplyListFromReceipt: vi.fn(),
	deleteSupplyStaple: vi.fn(),
	duplicateSupplyList: vi.fn(),
	getSupplyCatalog: vi.fn(),
	listSupplyStaples: vi.fn(),
	transferSupplyItems: vi.fn(),
	upsertSupplyStaple: vi.fn(),
}));

vi.mock("~/lib/supply.server", () => ({
	getSupplyList: vi.fn(),
	getSupplyListById: vi.fn(),
	ensureSupplyList: vi.fn(),
	addSupplyItem: vi.fn(),
	updateSupplyItem: vi.fn(),
	deleteSupplyItem: vi.fn(),
	createSupplyListFromSelectedMeals: vi.fn(),
	completeSupplyList: vi.fn(),
}));

vi.mock("~/lib/vector.server", async (importOriginal) => {
	const actual = await importOriginal<typeof import("~/lib/vector.server")>();
	return {
		...actual,
		findSimilarCargoBatch: vi.fn(),
	};
});

vi.mock("~/lib/agent/kitchen-summary.server", () => ({
	buildKitchenSummary: vi.fn().mockResolvedValue({
		temporal: { todayUtc: "2026-07-13", expirationAlertDays: 7 },
		kitchen: { credits: 5 },
		cargo: { stats: {}, expiringSoon: [], expiredRecently: [] },
		mealPlan: { planId: null, entries: [] },
		supply: null,
	}),
}));

// D1 direct query in get_expiring_items — mock drizzle-orm/d1 chain
vi.mock("drizzle-orm/d1", () => ({
	drizzle: vi.fn(() => ({
		select: vi.fn().mockReturnThis(),
		from: vi.fn().mockReturnThis(),
		where: vi.fn().mockReturnThis(),
		orderBy: vi.fn().mockResolvedValue([]),
		limit: vi.fn().mockResolvedValue([]),
	})),
}));

const {
	findCargoByExactName,
	getCargoItem,
	getCargoPage,
	getCargoStats,
	getExpiredCargo,
	getExpiringCargo,
	ingestCargoItems,
	jettisonItem,
	updateItem,
} = await import("~/lib/cargo.server");
const { getUserSettings } = await import("~/lib/auth.server");
const { fetchOrgCargoIndex } = await import("~/lib/cargo-index.server");
const { buildKitchenSummary } = await import(
	"~/lib/agent/kitchen-summary.server"
);
const { checkBalance } = await import("~/lib/ledger.server");
const { getBillingAccountSummary } = await import("~/lib/billing.server");
const {
	ensureMealPlan,
	addEntry,
	deleteEntry,
	updateEntry,
	getMealPlan,
	getWeekEntries,
} = await import("~/lib/manifest.server");
const { matchMeals } = await import("~/lib/matching.server");
const { getMealsPage, updateMeal, createMeal, deleteMeal } = await import(
	"~/lib/meals.server"
);
const { cookMealFromGalley } = await import(
	"~/lib/galley-cook-manifest.server"
);
const { checkRateLimit } = await import("~/lib/rate-limiter.server");
const {
	getSupplyList,
	getSupplyListById,
	ensureSupplyList,
	addSupplyItem,
	updateSupplyItem,
	deleteSupplyItem,
	createSupplyListFromSelectedMeals,
	completeSupplyList,
} = await import("~/lib/supply.server");
const { drizzle } = await import("drizzle-orm/d1");
const { findSimilarCargoBatch } = await import("~/lib/vector.server");
const { isFeatureEnabled } = await import("~/lib/feature-flags/flags.server");
const { createCatalogList } = await import("~/lib/supply-lists.server");
const { applyInventoryImport } = await import("~/lib/inventory-import.server");

/**
 * Parses the MCP envelope from a tool response. Returns `data` on success,
 * throws on `ok: false` so tests can use `.toThrow()` for error paths.
 */
function parseOk(result: { content: Array<{ type: string; text: string }> }) {
	const text = result.content[0]?.text ?? "{}";
	const parsed = JSON.parse(text);
	if (parsed?.ok === false) {
		throw new Error(
			`Envelope ok=false: ${parsed.error?.code} ${parsed.error?.message}`,
		);
	}
	return parsed?.data;
}

function parseEnvelope(result: {
	content: Array<{ type: string; text: string }>;
}) {
	const text = result.content[0]?.text ?? "{}";
	return JSON.parse(text);
}

function getToolHandler(
	server: McpServer,
	name: string,
): (
	args: unknown,
	extra?: unknown,
) => Promise<{ content: Array<{ type: string; text: string }> }> {
	// Access internal _registeredTools for unit testing
	const s = server as unknown as {
		_registeredTools: Record<
			string,
			{ handler: (a: unknown, e?: unknown) => Promise<unknown> }
		>;
	};
	const tools = s._registeredTools;
	const tool = tools[name];
	if (!tool) throw new Error(`Tool ${name} not found`);
	return tool.handler as (
		args: unknown,
		extra?: unknown,
	) => Promise<{
		content: Array<{ type: string; text: string }>;
	}>;
}

/** Returns a fresh server with all tools registered */
function makeServer(orgId = "org-test-123", scopes: string[] = ["mcp"]) {
	const mockEnv = {
		...createMockEnv(),
		__mcp: {
			organizationId: orgId,
			apiKeyId: "key-test-123",
			userId: "user-test-123",
			keyName: "Test Key",
			keyPrefix: "ration_test",
			scopes,
		},
	};
	const server = new McpServer({ name: "test", version: "1.0.0" });
	registerTools(
		server,
		mockEnv as unknown as Parameters<typeof registerTools>[1],
	);
	return server;
}

const RATE_ALLOWED = {
	allowed: true,
	remaining: 10,
	resetAt: Date.now() + 60000,
};
const RATE_BLOCKED = {
	allowed: false,
	remaining: 0,
	resetAt: Date.now() + 30,
	retryAfter: 30,
};

describe("MCP tools", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.mocked(checkRateLimit).mockResolvedValue(RATE_ALLOWED);
		vi.mocked(isFeatureEnabled).mockResolvedValue(false);
		vi.mocked(findCargoByExactName).mockResolvedValue(null);
	});

	// ── Existing Read Tools ──────────────────────────────────────────────────

	describe("search_ingredients", () => {
		it("returns rate limit message when rate limited", async () => {
			vi.mocked(checkRateLimit).mockResolvedValueOnce(RATE_BLOCKED);
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"search_ingredients",
			)({ query: "chicken" });
			expect(result.content[0]?.text).toContain("Rate limit exceeded");
			expect(findSimilarCargoBatch).not.toHaveBeenCalled();
		});

		it("returns empty matches when no Vectorize matches", async () => {
			vi.mocked(findSimilarCargoBatch).mockResolvedValue(new Map());
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"search_ingredients",
			)({ query: "unicorn dust" });
			const data = parseOk(result);
			expect(data.matches).toEqual([]);
			expect(findCargoByExactName).toHaveBeenCalled();
		});

		it("returns an exact name hit when the vector map is empty", async () => {
			vi.mocked(findSimilarCargoBatch).mockResolvedValue(new Map());
			vi.mocked(findCargoByExactName).mockResolvedValueOnce({
				id: "cargo-exact",
				name: "oats",
				quantity: 1,
				unit: "unit",
				domain: "food",
				createdAt: new Date("2020-01-01T00:00:00.000Z"),
			} as never);
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"search_ingredients",
			)({ query: "Oats" });
			const env = parseEnvelope(result);
			expect(env.data.matches).toHaveLength(1);
			expect(env.data.matches[0].id).toBe("cargo-exact");
			expect(env.data.matches[0].matchScore).toBe(1);
			expect(env.data.matches[0].cookMatch).toBe(true);
			expect(env.warnings ?? []).toEqual([]);
			expect(env.meta?.embeddingMayBePending).toBeUndefined();
		});

		it("marks cookMatch only when the score meets the cook threshold", async () => {
			vi.mocked(findSimilarCargoBatch).mockResolvedValueOnce(
				new Map([
					[
						"rice",
						[
							{ itemId: "weak", score: 0.62 },
							{ itemId: "strong", score: 0.78 },
						],
					],
				]) as never,
			);
			const { getCargoByIds } = await import("~/lib/cargo.server");
			vi.mocked(getCargoByIds).mockResolvedValueOnce([
				{ id: "weak", name: "rice flour" },
				{ id: "strong", name: "rice" },
			] as never);
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"search_ingredients",
			)({ query: "rice" });
			const data = parseOk(result);
			const byId = new Map(
				(data.matches as Array<{ id: string; cookMatch: boolean }>).map(
					(row) => [row.id, row.cookMatch],
				),
			);
			expect(byId.get("weak")).toBe(false);
			expect(byId.get("strong")).toBe(true);
			expect(findSimilarCargoBatch).toHaveBeenCalledWith(
				expect.anything(),
				"org-test-123",
				["rice"],
				{ topK: 15, threshold: 0.6, floor: "recall" },
			);
		});

		it("finds a Cargo line by contained name when its vector is missing or a deleted line outranks it (Chef 1.12.0 item 2)", async () => {
			// Vectorize still returns a deleted line (ghost) and nothing for the
			// live "QA120 Whole milk"; the lexical tier must still find it.
			vi.mocked(findSimilarCargoBatch).mockResolvedValueOnce(
				new Map([
					["QA120 milk", [{ itemId: "ghost-deleted", score: 0.97 }]],
				]) as never,
			);
			const { getCargoByIds, findCargoNameContainsCandidates } = await import(
				"~/lib/cargo.server"
			);
			vi.mocked(getCargoByIds).mockResolvedValueOnce([] as never);
			vi.mocked(findCargoNameContainsCandidates).mockResolvedValueOnce([
				{ id: "whole-milk", name: "QA120 Whole milk", quantity: 1, unit: "l" },
				{ id: "oat-milk", name: "QA120 Oat milk", quantity: 1, unit: "l" },
			] as never);
			const server = makeServer();
			const data = parseOk(
				await getToolHandler(
					server,
					"search_ingredients",
				)({ query: "QA120 milk" }),
			);
			expect(data.matches).toEqual([
				expect.objectContaining({
					id: "whole-milk",
					reason: "contained_name",
					cookMatch: true,
				}),
			]);
			// Chef 1.12.1 F4: a contained_name hit with no vector score is not 0.
			expect(data.matches[0].matchScore).toBeGreaterThanOrEqual(0.78);
			expect(data.matches[0].matchScore).toBeLessThan(1);
		});

		it("does not claim cargo customFields and states the plan window", async () => {
			const { createReadToolDefs } = await import("~/lib/mcp/tools/read");
			const defs = createReadToolDefs({} as never);
			const cargo = defs.find((def) => def.name === "get_cargo_item");
			const plan = defs.find((def) => def.name === "get_meal_plan");
			const search = defs.find((def) => def.name === "search_ingredients");
			expect(cargo?.description).not.toContain("customFields");
			expect(cargo?.description).toContain("expiresAt");
			expect(plan?.description).toContain("defaults to 7");
			expect(plan?.description).toContain("today UTC");
			expect(plan?.description).toContain("loggedByYou");
			expect(plan?.description).toContain("Cooking is not eating");
			expect(plan?.description).not.toContain("eaten");
			expect(search?.description).toContain("cookMatch");
			expect(search?.description).toContain("0.6");
		});
	});

	describe("list_inventory", () => {
		it("returns envelope with items and nextCursor=null for small page", async () => {
			vi.mocked(getCargoPage).mockResolvedValueOnce({
				items: [
					{
						id: "c1",
						name: "flour",
						quantity: 500,
						unit: "g",
						domain: "food",
						tags: [],
						status: "stable",
						expiresAt: null,
						organizationId: "org-test-123",
						createdAt: new Date(),
						updatedAt: new Date(),
					},
				],
				nextCursor: null,
			} as never);
			const server = makeServer();
			const result = await getToolHandler(server, "list_inventory")({});
			const env = parseEnvelope(result);
			expect(env.ok).toBe(true);
			expect(env.data).toHaveLength(1);
			expect(env.data[0]).toMatchObject({
				id: "c1",
				name: "flour",
				quantity: 500,
				unit: "g",
			});
			expect(env.meta?.nextCursor).toBeNull();
		});

		it("returns nextCursor when more pages remain", async () => {
			vi.mocked(getCargoPage).mockResolvedValueOnce({
				items: Array.from({ length: 100 }, (_, i) => ({
					id: `c${i}`,
					name: `item-${i}`,
					quantity: 1,
					unit: "pc",
					domain: "food",
					tags: [],
					status: "stable",
					expiresAt: null,
					organizationId: "org-test-123",
					createdAt: new Date(),
					updatedAt: new Date(),
				})),
				nextCursor: {
					sortBy: "createdAt",
					createdAt: new Date("2026-01-01"),
					id: "c99",
				},
			} as never);
			const server = makeServer();
			const result = await getToolHandler(server, "list_inventory")({});
			const env = parseEnvelope(result);
			expect(env.ok).toBe(true);
			expect(env.data).toHaveLength(100);
			expect(env.meta?.nextCursor).toBeTruthy();
		});

		const milkRow = {
			id: "c-milk",
			name: "whole milk",
			quantity: 1,
			unit: "l",
			domain: "food",
			status: "stable",
			expiresAt: new Date("2026-11-27T00:00:00.000Z"),
			organizationId: "org-test-123",
			createdAt: new Date("2026-11-20T08:00:00.000Z"),
			updatedAt: new Date("2026-11-20T08:00:00.000Z"),
			nutrition: { perServing: { energyKcal: 64 } },
		};

		it("returns expiresAt as an ISO string and no kitchen id", async () => {
			vi.mocked(getCargoPage).mockResolvedValueOnce({
				items: [milkRow],
				nextCursor: null,
			} as never);
			const server = makeServer();
			const result = await getToolHandler(server, "list_inventory")({});
			const env = parseEnvelope(result);
			expect(env.data[0].expiresAt).toBe("2026-11-27T00:00:00.000Z");
			expect(result.content[0]?.text).not.toContain("organizationId");
		});

		it("includes the serving block, as get_cargo_item does (carry-over item 4)", async () => {
			vi.mocked(getCargoPage).mockResolvedValueOnce({
				items: [
					{
						...milkRow,
						id: "c-oats",
						name: "rolled oats",
						quantity: 500,
						unit: "g",
						nutrition: {
							source: "usda",
							per100g: { energyKcal: 380, proteinG: 13, fatG: 7, carbG: 68 },
							perServing: null,
						},
					},
				],
				nextCursor: null,
			} as never);
			const server = makeServer();
			const env = parseEnvelope(
				await getToolHandler(server, "list_inventory")({}),
			);
			expect(env.data[0].nutrition).toMatchObject({
				serving: { basis: "per_100g", grams: 100 },
				perServing: { energyKcal: 380, proteinG: 13, fatG: 7 },
			});
		});

		it("rejects a cursor whose date cannot be read", async () => {
			const server = makeServer();
			const cursor = btoa(
				JSON.stringify({ sortBy: "expiresAt", expiresAt: "never", id: "c1" }),
			);
			const env = parseEnvelope(
				await getToolHandler(
					server,
					"list_inventory",
				)({
					cursor,
					sortBy: "expiresAt",
				}),
			);
			expect(env.ok).toBe(false);
			expect(env.error.code).toBe("invalid_input");
			expect(getCargoPage).not.toHaveBeenCalled();
		});

		it("rejects tampered createdAt cursors on list_meals and get_supply_list", async () => {
			const server = makeServer();
			const cursor = btoa(JSON.stringify({ createdAt: "soon", id: "x1" }));
			for (const tool of ["list_meals", "get_supply_list"]) {
				const env = parseEnvelope(
					await getToolHandler(server, tool)({ cursor }),
				);
				expect(env.ok, tool).toBe(false);
				expect(env.error.code, tool).toBe("invalid_input");
			}
			expect(getMealsPage).not.toHaveBeenCalled();
		});

		it("passes nameContains and tag to getCargoPage", async () => {
			vi.mocked(getCargoPage).mockResolvedValueOnce({
				items: [],
				nextCursor: null,
			} as never);
			const server = makeServer();
			await getToolHandler(
				server,
				"list_inventory",
			)({
				nameContains: "milk",
				tag: "dairy",
			});
			expect(getCargoPage).toHaveBeenLastCalledWith(
				expect.anything(),
				"org-test-123",
				expect.objectContaining({ nameContains: "milk", tag: "dairy" }),
			);
		});

		it("omits nutrition when includeNutrition is false", async () => {
			vi.mocked(getCargoPage).mockResolvedValue({
				items: [milkRow],
				nextCursor: null,
			} as never);
			const server = makeServer();
			const withNutrition = parseEnvelope(
				await getToolHandler(server, "list_inventory")({}),
			);
			const without = parseEnvelope(
				await getToolHandler(
					server,
					"list_inventory",
				)({
					includeNutrition: false,
				}),
			);
			expect(withNutrition.data[0].nutrition).toBeTruthy();
			expect(without.data[0]).not.toHaveProperty("nutrition");
		});
	});

	describe("apply_inventory_import", () => {
		it("returns the created and updated Cargo ids", async () => {
			vi.mocked(applyInventoryImport).mockResolvedValueOnce({
				imported: 1,
				updated: 1,
				createdIds: ["c-new"],
				updatedIds: ["c-old"],
				errors: [],
			});
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"apply_inventory_import",
			)({
				previewToken: "preview-token-1",
				idempotencyKey: "idem-key-0001",
				confirm: true,
			});
			const data = parseOk(result);
			expect(data).toMatchObject({
				imported: 1,
				updated: 1,
				createdIds: ["c-new"],
				updatedIds: ["c-old"],
			});
		});
	});

	describe("get_supply_list", () => {
		it("returns null data when getSupplyList returns null", async () => {
			vi.mocked(getSupplyList).mockResolvedValueOnce(null);
			const server = makeServer();
			const result = await getToolHandler(server, "get_supply_list")({});
			const env = parseEnvelope(result);
			expect(env.ok).toBe(true);
			expect(env.data).toBeNull();
			expect(getSupplyListById).not.toHaveBeenCalled();
		});

		it("lists each row's sourceCargoId (Chef 1.12.1 F5)", async () => {
			vi.mocked(getSupplyList).mockResolvedValueOnce({ id: "list-1" } as never);
			vi.mocked(getSupplyListById).mockResolvedValueOnce({
				id: "list-1",
				name: "Live",
				items: [
					{
						id: "s1",
						name: "QA150 milk",
						quantity: 1,
						unit: "l",
						domain: "food",
						isPurchased: false,
						sourceCargoId: "cargo-1",
						createdAt: new Date("2026-11-29T10:00:00Z"),
					},
					{
						id: "s2",
						name: "QA150 bread",
						quantity: 1,
						unit: "unit",
						domain: "food",
						isPurchased: false,
						sourceCargoId: null,
						createdAt: new Date("2026-11-29T10:00:01Z"),
					},
				],
			} as never);
			const server = makeServer();
			const data = parseOk(await getToolHandler(server, "get_supply_list")({}));
			expect(data.items).toEqual([
				expect.objectContaining({ id: "s1", sourceCargoId: "cargo-1" }),
				expect.objectContaining({ id: "s2", sourceCargoId: null }),
			]);
		});
	});

	describe("get_meal_plan", () => {
		it("blocks when rate limited", async () => {
			vi.mocked(checkRateLimit).mockResolvedValueOnce(RATE_BLOCKED);
			const server = makeServer();
			const result = await getToolHandler(server, "get_meal_plan")({});
			expect(result.content[0]?.text).toContain("Rate limit exceeded");
			expect(getMealPlan).not.toHaveBeenCalled();
		});

		it("returns null data when getMealPlan returns null", async () => {
			vi.mocked(getMealPlan).mockResolvedValueOnce(null);
			const server = makeServer();
			const result = await getToolHandler(server, "get_meal_plan")({});
			const env = parseEnvelope(result);
			expect(env.ok).toBe(true);
			expect(env.data).toBeNull();
			expect(getWeekEntries).not.toHaveBeenCalled();
		});

		it("gives gramsPerServing and per-serving kcal per entry (v1.13.1 finding 6)", async () => {
			vi.mocked(getMealPlan).mockResolvedValueOnce({
				id: "plan-1",
				name: "Meal Plan",
				organizationId: "org-test-123",
			} as never);
			vi.mocked(getWeekEntries).mockResolvedValueOnce([
				{
					id: "entry-1",
					planId: "plan-1",
					mealId: "meal-1",
					date: "2026-03-07",
					slotType: "dinner",
					orderIndex: 0,
					servingsOverride: 4,
					notes: null,
					consumedAt: null,
					createdAt: new Date(),
					mealName: "Soup",
					mealServings: 3,
					mealType: "recipe",
					// recipeMassG 800 ÷ 3 Meal servings, as getWeekEntries derives it.
					gramsPerServing: 800 / 3,
					mealEnergyKcalPerServing: 412.4,
				},
			] as never);
			const data = parseOk(
				await getToolHandler(makeServer(), "get_meal_plan")({}),
			);
			expect(data.entries[0]).toMatchObject({
				servings: 4,
				gramsPerServing: 266.7,
				energyKcalPerServing: 412,
			});
		});

		it("returns plan and entries when plan exists", async () => {
			const mockPlan = {
				id: "plan-1",
				name: "Meal Plan",
				organizationId: "org-test-123",
			};
			const mockEntries = [
				{
					id: "entry-1",
					planId: "plan-1",
					mealId: "meal-1",
					date: "2026-03-07",
					slotType: "breakfast",
					orderIndex: 0,
					servingsOverride: null,
					notes: null,
					consumedAt: null,
					createdAt: new Date(),
					mealName: "Oatmeal",
					mealServings: 2,
					mealType: "recipe",
					mealPrepTime: null,
					mealCookTime: null,
				},
			];
			vi.mocked(getMealPlan).mockResolvedValueOnce(mockPlan as never);
			vi.mocked(getWeekEntries).mockResolvedValueOnce(mockEntries as never);

			const server = makeServer();
			const result = await getToolHandler(server, "get_meal_plan")({});
			const data = parseOk(result);
			expect(data.planId).toBe("plan-1");
			expect(data.planName).toBe("Meal Plan");
			expect(data.entries).toHaveLength(1);
			expect(data.entries[0]).toMatchObject({
				mealName: "Oatmeal",
				slotType: "breakfast",
				servings: 2,
				gramsPerServing: null,
				status: "planned",
			});
			expect(data.entries[0]).not.toHaveProperty("loggedByYou");
			expect(getWeekEntries).toHaveBeenCalledWith(
				expect.anything(),
				"plan-1",
				expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
				expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
			);
			const [, , start, end] = vi.mocked(getWeekEntries).mock.calls[0];
			expect(start).toMatch(/^\d{4}-\d{2}-\d{2}$/);
			expect(end >= start).toBe(true);
		});

		it("respects startDate and days parameters", async () => {
			const mockPlan = { id: "plan-1", name: "Meal Plan" };
			vi.mocked(getMealPlan).mockResolvedValueOnce(mockPlan as never);
			vi.mocked(getWeekEntries).mockResolvedValueOnce([] as never);

			const server = makeServer();
			await getToolHandler(
				server,
				"get_meal_plan",
			)({
				startDate: "2026-03-10",
				days: 3,
			});
			expect(getWeekEntries).toHaveBeenCalledWith(
				expect.anything(),
				"plan-1",
				"2026-03-10",
				"2026-03-12",
			);
		});

		it("reports cooked without loggedByYou when the key lacks nutrition read", async () => {
			const { attachPersonalIntakeToEntries } = await import(
				"~/lib/nutrition/service.server"
			);
			vi.mocked(isFeatureEnabled).mockResolvedValue(true);
			vi.mocked(getMealPlan).mockResolvedValueOnce({
				id: "plan-1",
				name: "Meal Plan",
			} as never);
			vi.mocked(getWeekEntries).mockResolvedValueOnce([
				{
					id: "entry-cooked",
					mealId: "meal-1",
					date: "2026-07-13",
					slotType: "dinner",
					servingsOverride: null,
					mealServings: 2,
					mealName: "Pasta",
					notes: null,
					gramsPerServing: null,
					cookedAt: new Date("2026-07-13T18:00:00.000Z"),
					consumedAt: new Date("2026-07-13T18:00:00.000Z"),
				},
			] as never);

			const server = makeServer();
			const data = parseOk(await getToolHandler(server, "get_meal_plan")({}));
			expect(data.entries[0]).toMatchObject({
				status: "cooked",
				cookedAt: "2026-07-13T18:00:00.000Z",
				consumedAt: "2026-07-13T18:00:00.000Z",
			});
			expect(data.entries[0]).not.toHaveProperty("loggedByYou");
			expect(attachPersonalIntakeToEntries).not.toHaveBeenCalled();
		});

		it("keeps status cooked and sets loggedByYou only after the caller logs intake", async () => {
			const { attachPersonalIntakeToEntries } = await import(
				"~/lib/nutrition/service.server"
			);
			vi.mocked(isFeatureEnabled).mockImplementation(
				async (_env, key) => key === "nutrition-manifest",
			);
			const cooked = {
				id: "entry-cooked",
				mealId: "meal-1",
				date: "2026-07-13",
				slotType: "dinner",
				servingsOverride: null,
				mealServings: 2,
				mealName: "Pasta",
				notes: null,
				gramsPerServing: null,
				cookedAt: new Date("2026-07-13T18:00:00.000Z"),
				consumedAt: new Date("2026-07-13T18:00:00.000Z"),
			};
			vi.mocked(getMealPlan)
				.mockResolvedValueOnce({
					id: "plan-1",
					name: "Meal Plan",
				} as never)
				.mockResolvedValueOnce({
					id: "plan-1",
					name: "Meal Plan",
				} as never);
			vi.mocked(getWeekEntries)
				.mockResolvedValueOnce([cooked] as never)
				.mockResolvedValueOnce([cooked] as never);
			vi.mocked(attachPersonalIntakeToEntries).mockImplementationOnce(
				async (_env, _principal, _flags, entries) =>
					entries.map((entry) => ({
						...entry,
						personalIntake: null,
					})),
			);

			const server = makeServer("org-test-123", [
				"mcp:read",
				"mcp:nutrition:read",
			]);
			const before = parseOk(await getToolHandler(server, "get_meal_plan")({}));
			expect(before.entries[0]).toMatchObject({
				status: "cooked",
				loggedByYou: false,
				personalIntake: null,
			});

			vi.mocked(attachPersonalIntakeToEntries).mockImplementationOnce(
				async (_env, _principal, _flags, entries) =>
					entries.map((entry) => ({
						...entry,
						personalIntake: {
							id: "intake-1",
							servings: 1,
							energyKcal: 400,
							proteinG: 20,
							carbsG: 40,
							fatG: 10,
							occurredAt: "2026-07-13T19:00:00.000Z",
						},
					})),
			);
			const after = parseOk(await getToolHandler(server, "get_meal_plan")({}));
			expect(after.entries[0]).toMatchObject({
				status: "cooked",
				loggedByYou: true,
			});
			expect(after.entries[0].personalIntake.id).toBe("intake-1");
		});

		it("omits loggedByYou when intake consent is missing", async () => {
			const { attachPersonalIntakeToEntries } = await import(
				"~/lib/nutrition/service.server"
			);
			vi.mocked(isFeatureEnabled).mockImplementation(
				async (_env, key) => key === "nutrition-manifest",
			);
			vi.mocked(attachPersonalIntakeToEntries).mockRejectedValueOnce(
				Object.assign(new Error("Consent required"), {
					code: "nutrition_consent_required",
				}),
			);
			vi.mocked(getMealPlan).mockResolvedValueOnce({
				id: "plan-1",
				name: "Meal Plan",
			} as never);
			vi.mocked(getWeekEntries).mockResolvedValueOnce([
				{
					id: "entry-cooked",
					mealId: "meal-1",
					date: "2026-07-13",
					slotType: "dinner",
					servingsOverride: null,
					mealServings: 2,
					mealName: "Pasta",
					notes: null,
					cookedAt: new Date("2026-07-13T18:00:00.000Z"),
					consumedAt: new Date("2026-07-13T18:00:00.000Z"),
				},
			] as never);

			const server = makeServer("org-test-123", [
				"mcp:read",
				"mcp:nutrition:read",
			]);
			const data = parseOk(await getToolHandler(server, "get_meal_plan")({}));
			expect(data.entries[0].status).toBe("cooked");
			expect(data.entries[0]).not.toHaveProperty("loggedByYou");
			expect(data.entries[0]).not.toHaveProperty("personalIntake");
		});
	});

	describe("list_meals", () => {
		it("returns empty array when no meals", async () => {
			vi.mocked(getMealsPage).mockResolvedValueOnce({
				items: [],
				nextCursor: null,
			} as never);
			const server = makeServer();
			const result = await getToolHandler(server, "list_meals")({});
			const data = parseOk(result);
			expect(data).toEqual([]);
		});

		it("returns an index without ingredients or directions by default", async () => {
			const mockMeals = [
				{
					id: "meal-1",
					name: "pancakes",
					domain: "food",
					type: "recipe",
					description: "Fluffy pancakes",
					directions: "Mix and cook.",
					equipment: ["pan"],
					servings: 4,
					prepTime: 5,
					cookTime: 10,
					customFields: {},
					tags: ["breakfast"],
					ingredients: [
						{
							ingredientName: "flour",
							quantity: 200,
							unit: "g",
							cargoId: null,
							isOptional: false,
							orderIndex: 0,
							mealId: "meal-1",
						},
					],
				},
			];
			vi.mocked(getMealsPage).mockResolvedValueOnce({
				items: mockMeals,
				nextCursor: null,
			} as never);
			const server = makeServer();
			const result = await getToolHandler(server, "list_meals")({});
			const env = parseEnvelope(result);
			expect(env.data).toHaveLength(1);
			expect(env.data[0]).toMatchObject({
				id: "meal-1",
				name: "pancakes",
				domain: "food",
				type: "recipe",
				servings: 4,
				tags: ["breakfast"],
			});
			expect(env.data[0].ingredients).toBeUndefined();
			expect(env.data[0].directions).toBeUndefined();
			expect(env.data[0].attributions).toBeUndefined();
			expect(env.meta.ingredients).toBe("omitted");
			// Lines are loaded for nutritionWarnings (#16), not returned.
			expect(getMealsPage).toHaveBeenCalledWith(
				expect.anything(),
				"org-test-123",
				expect.objectContaining({ includeIngredients: true }),
			);
		});

		it("includes ingredients when includeIngredients is true", async () => {
			vi.mocked(getMealsPage).mockResolvedValueOnce({
				items: [
					{
						id: "meal-1",
						name: "pancakes",
						domain: "food",
						type: "recipe",
						servings: 4,
						tags: [{ slug: "breakfast", name: "Breakfast" }],
						ingredients: [
							{
								ingredientName: "flour",
								quantity: 200,
								unit: "g",
								cargoId: null,
								isOptional: false,
								orderIndex: 0,
							},
						],
					},
				],
				nextCursor: null,
			} as never);
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"list_meals",
			)({ includeIngredients: true });
			const data = parseOk(result);
			expect(data[0].ingredients[0]).toMatchObject({
				ingredientName: "flour",
				quantity: 200,
				unit: "g",
			});
		});
	});

	// ── New Write Tools ──────────────────────────────────────────────────────

	describe("add_supply_item", () => {
		it("blocks when rate limited", async () => {
			vi.mocked(checkRateLimit).mockResolvedValueOnce(RATE_BLOCKED);
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"add_supply_item",
			)({ name: "milk" });
			expect(result.content[0]?.text).toContain("Rate limit exceeded");
			expect(addSupplyItem).not.toHaveBeenCalled();
		});

		it("adds item to supply list and returns details", async () => {
			const mockList = { id: "list-1" };
			const mockItem = {
				id: "item-1",
				name: "milk",
				quantity: 2,
				unit: "l",
				isPurchased: false,
			};
			vi.mocked(ensureSupplyList).mockResolvedValueOnce(mockList as never);
			vi.mocked(addSupplyItem).mockResolvedValueOnce(mockItem as never);

			const server = makeServer();
			const result = await getToolHandler(
				server,
				"add_supply_item",
			)({ name: "milk", quantity: 2, unit: "l" });
			const data = parseOk(result);
			expect(data).toMatchObject({
				id: "item-1",
				name: "milk",
				quantity: 2,
				unit: "l",
			});
			expect(addSupplyItem).toHaveBeenCalledWith(
				expect.anything(),
				"org-test-123",
				"list-1",
				expect.objectContaining({ name: "milk", quantity: 2, unit: "l" }),
			);
		});

		it("returns error when ensureSupplyList returns null", async () => {
			vi.mocked(ensureSupplyList).mockResolvedValueOnce(null as never);
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"add_supply_item",
			)({ name: "milk" });
			expect(result.content[0]?.text).toContain(
				"Could not locate or create supply list",
			);
		});

		it("links the line to a Cargo item in the same kitchen (Chef 1.12.0 item 1)", async () => {
			const cargoId = "11111111-1111-4111-8111-111111111111";
			const { getCargoByIds } = await import("~/lib/cargo.server");
			vi.mocked(getCargoByIds).mockResolvedValueOnce([
				{ id: cargoId, name: "Whole milk" },
			] as never);
			vi.mocked(ensureSupplyList).mockResolvedValueOnce({
				id: "list-1",
			} as never);
			vi.mocked(addSupplyItem).mockResolvedValueOnce({
				id: "item-1",
				name: "milk",
				quantity: 1,
				unit: "l",
				sourceCargoId: cargoId,
			} as never);
			const server = makeServer();
			const data = parseOk(
				await getToolHandler(
					server,
					"add_supply_item",
				)({ name: "milk", quantity: 1, unit: "l", cargoId }),
			);
			expect(getCargoByIds).toHaveBeenCalledWith(
				expect.anything(),
				"org-test-123",
				[cargoId],
			);
			expect(addSupplyItem).toHaveBeenCalledWith(
				expect.anything(),
				"org-test-123",
				"list-1",
				expect.objectContaining({ sourceCargoId: cargoId }),
			);
			expect(data.sourceCargoId).toBe(cargoId);
		});

		it("refuses a cargoId from another kitchen and changes nothing (Chef 1.12.0 item 1)", async () => {
			const { getCargoByIds } = await import("~/lib/cargo.server");
			vi.mocked(getCargoByIds).mockResolvedValueOnce([] as never);
			const server = makeServer();
			const env = parseEnvelope(
				await getToolHandler(
					server,
					"add_supply_item",
				)({
					name: "milk",
					cargoId: "22222222-2222-4222-8222-222222222222",
				}),
			);
			expect(env.ok).toBe(false);
			expect(env.error.code).toBe("not_found");
			expect(env.error.details).toEqual({ field: "cargoId" });
			expect(addSupplyItem).not.toHaveBeenCalled();
		});
	});

	describe("complete_supply_list (Chef 1.12.0 items 4, 10, 12)", () => {
		it("passes itemIds through and adds nutrition hints to new lines", async () => {
			const itemId = "33333333-3333-4333-8333-333333333333";
			vi.mocked(ensureSupplyList).mockResolvedValueOnce({
				id: "list-1",
			} as never);
			vi.mocked(completeSupplyList).mockResolvedValueOnce({
				docked: 1,
				items: [
					{
						name: "QA120 rice",
						quantity: 1,
						unit: "kg",
						status: "created",
						matchedBy: null,
						created: { id: "c1", name: "QA120 rice" },
						nutritionOutcome: { status: "no_nutrition", description: null },
					},
				],
				skippedItemIds: [],
			} as never);
			const server = makeServer();
			const data = parseOk(
				await getToolHandler(
					server,
					"complete_supply_list",
				)({ confirm: true, itemIds: [itemId] }),
			);
			expect(completeSupplyList).toHaveBeenCalledWith(
				expect.anything(),
				"org-test-123",
				"list-1",
				expect.anything(),
				expect.objectContaining({
					itemIds: [itemId],
					// Chef 1.12.1 F1: a key derived from itemIds when none is sent.
					operationKey: expect.stringMatching(
						/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
					),
				}),
			);
			expect(data.items[0]).toMatchObject({
				matchedBy: null,
				nutritionWarnings: [expect.objectContaining({ code: "no_nutrition" })],
			});
		});
	});

	describe("list_supply_lists", () => {
		it("returns feature_disabled when the library flag is off", async () => {
			const server = makeServer();
			const result = await getToolHandler(server, "list_supply_lists")({});
			const env = parseEnvelope(result);
			expect(env.ok).toBe(false);
			expect(env.error.code).toBe("feature_disabled");
			expect(env.error.message).toContain("No MCP tool can turn it on");
			expect(env.error.details).toMatchObject({ code: "FEATURE_DISABLED" });
		});
	});

	describe("create_supply_list", () => {
		it("returns the library hint and writes nothing when the flag is off", async () => {
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"create_supply_list",
			)({
				name: "Costco",
			});
			const env = parseEnvelope(result);
			expect(env.ok).toBe(false);
			expect(env.error.code).toBe("feature_disabled");
			expect(env.error.message).toBe(
				"This kitchen has a single Live Supply list. Separate Saved lists are behind the supply list library, which is off. No MCP tool can turn it on.",
			);
			expect(env.error.recoveryHint).toBe(env.error.message);
			expect(createCatalogList).not.toHaveBeenCalled();
		});

		it("creates a list when the flag is on", async () => {
			vi.mocked(isFeatureEnabled).mockImplementation(
				async (_env, flag) => flag === "supply-multi-lists",
			);
			vi.mocked(createCatalogList).mockResolvedValueOnce({
				id: "list-new",
				name: "Costco",
				kind: "saved",
			} as never);
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"create_supply_list",
			)({
				name: "Costco",
			});
			const data = parseOk(result);
			expect(data).toMatchObject({
				id: "list-new",
				name: "Costco",
				kind: "saved",
			});
			expect(createCatalogList).toHaveBeenCalled();
		});
	});

	describe("update_supply_item", () => {
		it("blocks when rate limited", async () => {
			vi.mocked(checkRateLimit).mockResolvedValueOnce(RATE_BLOCKED);
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"update_supply_item",
			)({
				itemId: "00000000-0000-0000-0000-000000000001",
				quantity: 3,
			});
			expect(result.content[0]?.text).toContain("Rate limit exceeded");
			expect(updateSupplyItem).not.toHaveBeenCalled();
		});

		it("returns not-found message when item missing", async () => {
			const mockList = { id: "list-1" };
			vi.mocked(ensureSupplyList).mockResolvedValueOnce(mockList as never);
			vi.mocked(updateSupplyItem).mockResolvedValueOnce(null as never);
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"update_supply_item",
			)({
				itemId: "00000000-0000-0000-0000-000000000001",
				quantity: 3,
			});
			expect(result.content[0]?.text).toContain("not found on supply list");
		});
	});

	describe("remove_supply_item", () => {
		it("blocks when rate limited", async () => {
			vi.mocked(checkRateLimit).mockResolvedValueOnce(RATE_BLOCKED);
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"remove_supply_item",
			)({
				itemId: "00000000-0000-0000-0000-000000000001",
			});
			expect(result.content[0]?.text).toContain("Rate limit exceeded");
			expect(deleteSupplyItem).not.toHaveBeenCalled();
		});

		it("removes item and returns confirmation", async () => {
			const mockList = { id: "list-1" };
			vi.mocked(ensureSupplyList).mockResolvedValueOnce(mockList as never);
			vi.mocked(deleteSupplyItem).mockResolvedValueOnce(undefined as never);
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"remove_supply_item",
			)({
				itemId: "00000000-0000-0000-0000-000000000001",
				confirm: true,
			});
			const data = parseOk(result);
			expect(data.removed).toBe(true);
		});

		it("needs confirm:true (v1.13.1 finding 3)", async () => {
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"remove_supply_item",
			)({
				itemId: "00000000-0000-0000-0000-000000000001",
			});
			const env = parseEnvelope(result);
			expect(env.ok).toBe(false);
			expect(env.error.code).toBe("confirmation_required");
			expect(deleteSupplyItem).not.toHaveBeenCalled();
		});
	});

	describe("mark_supply_purchased_bulk", () => {
		it("blocks when rate limited", async () => {
			vi.mocked(checkRateLimit).mockResolvedValueOnce(RATE_BLOCKED);
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"mark_supply_purchased_bulk",
			)({
				itemIds: ["00000000-0000-0000-0000-000000000001"],
				purchased: true,
			});
			expect(result.content[0]?.text).toContain("Rate limit exceeded");
			expect(updateSupplyItem).not.toHaveBeenCalled();
		});

		it("marks items as purchased", async () => {
			const mockList = { id: "list-1" };
			const mockItem = { id: "item-1", name: "eggs", isPurchased: true };
			vi.mocked(ensureSupplyList).mockResolvedValueOnce(mockList as never);
			vi.mocked(updateSupplyItem).mockResolvedValueOnce(mockItem as never);
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"mark_supply_purchased_bulk",
			)({
				itemIds: ["00000000-0000-0000-0000-000000000001"],
				purchased: true,
			});
			const data = parseOk(result);
			expect(data.updated).toBe(1);
			expect(data.isPurchased).toBe(true);
		});
	});

	describe("add_cargo_item", () => {
		it("blocks when rate limited", async () => {
			vi.mocked(checkRateLimit).mockResolvedValueOnce(RATE_BLOCKED);
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"add_cargo_item",
			)({ name: "milk", quantity: 2, unit: "l" });
			expect(result.content[0]?.text).toContain("Rate limit exceeded");
			expect(ingestCargoItems).not.toHaveBeenCalled();
		});

		it("creates item with skipVectorPhase and returns status", async () => {
			vi.mocked(ingestCargoItems).mockResolvedValueOnce([
				{
					status: "created",
					item: { id: "c99", name: "oat milk", quantity: 1, unit: "l" },
					id: "c99",
					name: "oat milk",
				} as never,
			]);
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"add_cargo_item",
			)({ name: "oat milk", quantity: 1, unit: "l" });
			const data = parseOk(result);
			expect(data.status).toBe("created");
			expect(data.item?.name).toBe("oat milk");
			expect(ingestCargoItems).toHaveBeenCalledWith(
				expect.anything(),
				"org-test-123",
				expect.any(Array),
				expect.objectContaining({ skipVectorPhase: true }),
			);
		});

		it("saves implausible nutrition but flags it (#16 follow-up)", async () => {
			const nutrition = {
				source: "user_override",
				per100g: { energyKcal: 5000, proteinG: 90, fatG: 90, carbG: 90 },
			};
			vi.mocked(ingestCargoItems).mockResolvedValueOnce([
				{
					status: "created",
					item: {
						id: "c98",
						name: "Mystery bar",
						quantity: 100,
						unit: "g",
						nutrition,
					},
				} as never,
			]);
			const server = makeServer();
			const data = parseOk(
				await getToolHandler(
					server,
					"add_cargo_item",
				)({
					name: "Mystery bar",
					quantity: 100,
					unit: "g",
					nutrition: {
						per100g: { energyKcal: 5000, proteinG: 90, fatG: 90, carbG: 90 },
					},
				}),
			);
			expect(data.status).toBe("created");
			expect(
				data.item.nutritionWarnings.map((w: { code: string }) => w.code),
			).toEqual([
				"per100g_energy_too_high",
				"per100g_macros_over_100g",
				"per100g_energy_macro_mismatch",
			]);
			expect(data.item.nutrition.per100g.energyKcal).toBe(5000);
		});

		it("normalizes litres alias to l before ingest (onboarding case)", async () => {
			vi.mocked(ingestCargoItems).mockResolvedValueOnce([
				{
					status: "created",
					item: { id: "c-milk", name: "milk", quantity: 2, unit: "l" },
					id: "c-milk",
					name: "milk",
				} as never,
			]);
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"add_cargo_item",
			)({ name: "milk", quantity: 2, unit: "litres" });
			const envelope = parseEnvelope(result);
			expect(envelope.ok).toBe(true);
			expect(envelope.data.status).toBe("created");
			expect(envelope.data.unitNormalizedFrom).toBe("litres");
			expect(envelope.meta?.embeddingPending).toBe(true);
			expect(envelope.warnings).toEqual([
				"Semantic search may not find this item until embeddings finish backfilling.",
			]);
			expect(ingestCargoItems).toHaveBeenCalledWith(
				expect.anything(),
				"org-test-123",
				[
					expect.objectContaining({
						name: "milk",
						quantity: 2,
						unit: "l",
					}),
				],
				expect.objectContaining({ skipVectorPhase: true }),
			);
		});

		it("warns when an unrecognized unit falls back to count unit", async () => {
			vi.mocked(ingestCargoItems).mockResolvedValueOnce([
				{
					status: "created",
					item: { id: "c1", name: "x", quantity: 1, unit: "unit" },
					id: "c1",
					name: "x",
				} as never,
			]);
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"add_cargo_item",
			)({ name: "x", quantity: 1, unit: "stone" });
			const envelope = parseEnvelope(result);
			expect(envelope.ok).toBe(true);
			expect(envelope.data.unitNormalizedFrom).toBeUndefined();
			expect(envelope.warnings?.[0]).toContain("Unrecognized unit");
			expect(ingestCargoItems).toHaveBeenCalledWith(
				expect.anything(),
				"org-test-123",
				[expect.objectContaining({ unit: "unit" })],
				expect.objectContaining({ skipVectorPhase: true }),
			);
		});
	});

	describe("remove_cargo_item", () => {
		it("blocks when rate limited", async () => {
			vi.mocked(checkRateLimit).mockResolvedValueOnce(RATE_BLOCKED);
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"remove_cargo_item",
			)({
				itemId: "00000000-0000-0000-0000-000000000001",
			});
			expect(result.content[0]?.text).toContain("Rate limit exceeded");
			expect(jettisonItem).not.toHaveBeenCalled();
		});

		it("requires confirm:true to actually delete", async () => {
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"remove_cargo_item",
			)({
				itemId: "00000000-0000-0000-0000-000000000001",
			});
			const env = parseEnvelope(result);
			expect(env.ok).toBe(false);
			expect(env.error.code).toBe("confirmation_required");
			expect(env.error.details).toEqual({ field: "confirm" });
			expect(env.outcome).toBe("no_effect");
			expect(jettisonItem).not.toHaveBeenCalled();
		});

		it("removes item and returns confirmation when confirm:true", async () => {
			vi.mocked(getCargoItem).mockResolvedValueOnce({
				id: "00000000-0000-0000-0000-000000000001",
				name: "tuna",
			} as never);
			vi.mocked(jettisonItem).mockResolvedValueOnce(undefined as never);
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"remove_cargo_item",
			)({
				itemId: "00000000-0000-0000-0000-000000000001",
				confirm: true,
			});
			const data = parseOk(result);
			expect(data.removed).toBe(true);
			expect(jettisonItem).toHaveBeenCalled();
		});

		it("returns not_found when item missing", async () => {
			vi.mocked(getCargoItem).mockResolvedValueOnce(null as never);
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"remove_cargo_item",
			)({
				itemId: "00000000-0000-0000-0000-000000000001",
				confirm: true,
			});
			const env = parseEnvelope(result);
			expect(env.ok).toBe(false);
			expect(env.error.code).toBe("not_found");
			expect(jettisonItem).not.toHaveBeenCalled();
		});
	});

	describe("consume_meal", () => {
		it("blocks when rate limited", async () => {
			vi.mocked(checkRateLimit).mockResolvedValueOnce(RATE_BLOCKED);
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"consume_meal",
			)({
				mealId: "00000000-0000-0000-0000-000000000001",
			});
			expect(result.content[0]?.text).toContain("Rate limit exceeded");
			expect(cookMealFromGalley).not.toHaveBeenCalled();
		});

		it("cooks meal and returns success", async () => {
			vi.mocked(cookMealFromGalley).mockResolvedValueOnce({
				cooked: true,
				deductions: [{ cargoId: "c1", quantity: 1 }],
				servings: 2,
				ingredientsDeducted: 1,
				bridgedToManifest: false,
				offerPersonalLog: false,
				autoCreated: false,
			});
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"consume_meal",
			)({
				mealId: "00000000-0000-0000-0000-000000000001",
			});
			const data = parseOk(result);
			expect(data.consumed).toBe(true);
			expect(data.note).toContain("deducted");
		});

		it("returns partial cook note when some ingredients are skipped", async () => {
			vi.mocked(cookMealFromGalley).mockResolvedValueOnce({
				cooked: true,
				deductions: [{ cargoId: "c1", quantity: 100 }],
				servings: 2,
				ingredientsDeducted: 1,
				partialCook: true,
				skippedIngredients: [
					{ name: "eggs", required: 4, available: 0, unit: "count" },
				],
				bridgedToManifest: false,
				offerPersonalLog: false,
				autoCreated: false,
			});
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"consume_meal",
			)({
				mealId: "00000000-0000-0000-0000-000000000001",
				confirmInsufficient: true,
			});
			const data = parseOk(result);
			expect(data.partialCook).toBe(true);
			expect(data.skippedIngredients).toHaveLength(1);
			expect(data.note).toContain("eggs");
			expect(data.note).toContain("Skipped");
		});

		it("returns requiresConfirmation when cargo is insufficient", async () => {
			vi.mocked(cookMealFromGalley).mockResolvedValueOnce({
				cooked: false,
				deductions: [],
				requiresConfirmation: true,
				missingIngredients: [
					{ name: "potatoes", required: 2, available: 0, unit: "lb" },
				],
				bridgedToManifest: false,
				offerPersonalLog: false,
				autoCreated: false,
			});
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"consume_meal",
			)({
				mealId: "00000000-0000-0000-0000-000000000001",
			});
			const data = parseOk(result);
			expect(data.consumed).toBe(false);
			expect(data.requiresConfirmation).toBe(true);
			expect(data.missingIngredients?.[0]?.name).toBe("potatoes");
		});
	});

	describe("add_meal_plan_entry", () => {
		it("blocks when rate limited", async () => {
			vi.mocked(checkRateLimit).mockResolvedValueOnce(RATE_BLOCKED);
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"add_meal_plan_entry",
			)({
				mealId: "00000000-0000-0000-0000-000000000001",
				date: "2026-03-10",
				slotType: "dinner",
			});
			expect(result.content[0]?.text).toContain("Rate limit exceeded");
			expect(addEntry).not.toHaveBeenCalled();
		});

		it("adds entry and returns confirmation", async () => {
			const mockPlan = { id: "plan-1" };
			const mockEntry = {
				id: "entry-1",
				mealName: "Beef Burritos",
				date: "2026-03-10",
				slotType: "dinner",
				mealServings: 2,
				servingsOverride: null,
			};
			vi.mocked(ensureMealPlan).mockResolvedValueOnce(mockPlan as never);
			vi.mocked(addEntry).mockResolvedValueOnce(mockEntry as never);

			const server = makeServer();
			const result = await getToolHandler(
				server,
				"add_meal_plan_entry",
			)({
				mealId: "00000000-0000-0000-0000-000000000001",
				date: "2026-03-10",
				slotType: "dinner",
			});
			const data = parseOk(result);
			expect(data.entryId).toBe("entry-1");
			expect(data.mealName).toBe("Beef Burritos");
			expect(data.date).toBe("2026-03-10");
		});
	});

	describe("remove_meal_plan_entry", () => {
		it("blocks when rate limited", async () => {
			vi.mocked(checkRateLimit).mockResolvedValueOnce(RATE_BLOCKED);
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"remove_meal_plan_entry",
			)({
				entryId: "00000000-0000-0000-0000-000000000001",
			});
			expect(result.content[0]?.text).toContain("Rate limit exceeded");
			expect(deleteEntry).not.toHaveBeenCalled();
		});

		it("returns removed true when deleteEntry succeeds", async () => {
			vi.mocked(ensureMealPlan).mockResolvedValueOnce({
				id: "plan-1",
			} as never);
			vi.mocked(deleteEntry).mockResolvedValueOnce(true);
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"remove_meal_plan_entry",
			)({
				entryId: "00000000-0000-0000-0000-000000000001",
				confirm: true,
			});
			const data = parseOk(result);
			expect(data.removed).toBe(true);
			expect(deleteEntry).toHaveBeenCalledWith(
				expect.anything(),
				"org-test-123",
				"plan-1",
				"00000000-0000-0000-0000-000000000001",
			);
		});

		it("returns not_found error when entry missing", async () => {
			vi.mocked(ensureMealPlan).mockResolvedValueOnce({
				id: "plan-1",
			} as never);
			vi.mocked(deleteEntry).mockResolvedValueOnce(false);
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"remove_meal_plan_entry",
			)({
				entryId: "00000000-0000-0000-0000-000000000001",
				confirm: true,
			});
			const env = parseEnvelope(result);
			expect(env.ok).toBe(false);
			expect(env.error.code).toBe("not_found");
		});

		it("needs confirm:true (v1.13.1 finding 3)", async () => {
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"remove_meal_plan_entry",
			)({
				entryId: "00000000-0000-0000-0000-000000000001",
			});
			const env = parseEnvelope(result);
			expect(env.ok).toBe(false);
			expect(env.error.code).toBe("confirmation_required");
			expect(deleteEntry).not.toHaveBeenCalled();
		});
	});

	describe("update_meal_plan_entry", () => {
		it("blocks when rate limited", async () => {
			vi.mocked(checkRateLimit).mockResolvedValueOnce(RATE_BLOCKED);
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"update_meal_plan_entry",
			)({
				entryId: "00000000-0000-0000-0000-000000000001",
				date: "2026-03-12",
			});
			expect(result.content[0]?.text).toContain("Rate limit exceeded");
			expect(updateEntry).not.toHaveBeenCalled();
		});

		it("requires at least one patch field", async () => {
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"update_meal_plan_entry",
			)({
				entryId: "00000000-0000-0000-0000-000000000001",
			});
			expect(result.content[0]?.text).toContain("Provide at least one");
		});

		it("returns not_found error when no matching entry", async () => {
			vi.mocked(ensureMealPlan).mockResolvedValueOnce({
				id: "plan-1",
			} as never);
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"update_meal_plan_entry",
			)({
				entryId: "00000000-0000-0000-0000-000000000001",
				date: "2026-03-12",
			});
			const env = parseEnvelope(result);
			expect(env.ok).toBe(false);
			expect(env.error.code).toBe("not_found");
		});

		it("returns conflict when entry is already consumed", async () => {
			vi.mocked(ensureMealPlan).mockResolvedValueOnce({
				id: "plan-1",
			} as never);
			vi.mocked(drizzle).mockImplementationOnce(
				() =>
					({
						select: vi.fn().mockReturnThis(),
						from: vi.fn().mockReturnThis(),
						where: vi.fn().mockReturnThis(),
						limit: vi.fn().mockResolvedValue([{ consumedAt: new Date() }]),
					}) as never,
			);
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"update_meal_plan_entry",
			)({
				entryId: "00000000-0000-0000-0000-000000000001",
				date: "2026-03-12",
			});
			const env = parseEnvelope(result);
			expect(env.ok).toBe(false);
			expect(env.error.code).toBe("conflict");
			expect(updateEntry).not.toHaveBeenCalled();
		});

		it("updates when entry exists", async () => {
			vi.mocked(ensureMealPlan).mockResolvedValueOnce({
				id: "plan-1",
			} as never);
			vi.mocked(drizzle).mockImplementationOnce(
				() =>
					({
						select: vi.fn().mockReturnThis(),
						from: vi.fn().mockReturnThis(),
						where: vi.fn().mockReturnThis(),
						limit: vi.fn().mockResolvedValue([{ consumedAt: null }]),
					}) as never,
			);
			vi.mocked(updateEntry).mockResolvedValueOnce({
				id: "entry-1",
				date: "2026-03-12",
				slotType: "lunch",
				mealName: "salad",
				servingsOverride: null,
				mealServings: 2,
				notes: null,
				orderIndex: 0,
			} as never);
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"update_meal_plan_entry",
			)({
				entryId: "00000000-0000-0000-0000-000000000001",
				date: "2026-03-12",
			});
			const data = parseOk(result);
			expect(data.entryId).toBe("entry-1");
			expect(updateEntry).toHaveBeenCalled();
		});
	});

	describe("sync_supply_from_selected_meals", () => {
		it("blocks when rate limited", async () => {
			vi.mocked(checkRateLimit).mockResolvedValueOnce(RATE_BLOCKED);
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"sync_supply_from_selected_meals",
			)({});
			expect(result.content[0]?.text).toContain("Rate limit exceeded");
			expect(createSupplyListFromSelectedMeals).not.toHaveBeenCalled();
		});

		it("returns summary and item count", async () => {
			vi.mocked(createSupplyListFromSelectedMeals).mockResolvedValueOnce({
				list: { id: "l1" },
				summary: {
					addedItems: 3,
					newLines: 3,
					removedLines: 1,
					changedLines: 2,
					coveredByCargo: 4,
					skippedItems: 1,
					mealsProcessed: 2,
					totalIngredients: 10,
				},
			} as never);
			vi.mocked(getSupplyListById).mockResolvedValueOnce({
				id: "l1",
				items: [{}, {}, {}],
			} as never);
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"sync_supply_from_selected_meals",
			)({ unitMode: "metric" });
			const data = parseOk(result);
			expect(data.summary.addedItems).toBe(3);
			expect(data.summary.newLines).toBe(3);
			expect(data.summary.removedLines).toBe(1);
			expect(data.summary.changedLines).toBe(2);
			expect(data.message).toBe("3 new, 1 removed, 2 changed");
			expect(data.itemCount).toBe(3);
			expect(createSupplyListFromSelectedMeals).toHaveBeenCalledWith(
				expect.anything(),
				"org-test-123",
				undefined,
				expect.objectContaining({ trigger: "mcp_sync_supply" }),
				"metric",
				"user-test-123",
				false,
			);
		});

		it("passes cargo plan lines when plan-fuel-actions is on", async () => {
			vi.mocked(isFeatureEnabled).mockImplementation(async (_env, flag) => {
				return (
					flag === "nutrition-fast-log" ||
					flag === "nutrition-fuel-page" ||
					flag === "plan-fuel-actions"
				);
			});
			vi.mocked(createSupplyListFromSelectedMeals).mockResolvedValueOnce({
				list: { id: "l1" },
				summary: {
					addedItems: 1,
					newLines: 1,
					removedLines: 0,
					changedLines: 0,
					coveredByCargo: 0,
					skippedItems: 0,
					mealsProcessed: 0,
					totalIngredients: 0,
				},
			} as never);
			vi.mocked(getSupplyListById).mockResolvedValueOnce({
				id: "l1",
				items: [{}],
			} as never);
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"sync_supply_from_selected_meals",
			)({});
			expect(parseOk(result).itemCount).toBe(1);
			expect(createSupplyListFromSelectedMeals).toHaveBeenCalledWith(
				expect.anything(),
				"org-test-123",
				undefined,
				expect.objectContaining({ trigger: "mcp_sync_supply" }),
				"metric",
				"user-test-123",
				true,
			);
		});
	});

	describe("create_meal", () => {
		const partialNutrition = {
			perServing: {
				energyKcal: 300,
				proteinG: 10,
				fatG: 5,
				carbsG: 40,
				fiberG: 4,
			},
			coverage: 1,
			attributions: [
				{
					ingredientName: "flour",
					grams: 250,
					contribution: { energyKcal: 200, fiberG: 4 },
				},
				{
					ingredientName: "blueberries",
					grams: 100,
					contribution: { energyKcal: 100, fiberG: null },
				},
			],
		};

		it("returns nutritionWarnings like get_meal (v1.13.1 finding 5)", async () => {
			vi.mocked(createMeal).mockResolvedValueOnce({
				id: "new-meal-id",
				name: "Pancakes",
				servings: 2,
				ingredients: [
					{ ingredientName: "flour", quantity: 250, unit: "g", orderIndex: 0 },
					{
						ingredientName: "blueberries",
						quantity: 100,
						unit: "g",
						orderIndex: 1,
					},
				],
				tags: [],
				nutrition: partialNutrition,
				nutritionStatus: "current",
			} as never);
			const server = makeServer();
			const data = parseOk(
				await getToolHandler(
					server,
					"create_meal",
				)({
					meal: {
						name: "Pancakes",
						servings: 2,
						ingredients: [
							{ ingredientName: "flour", quantity: 250, unit: "g" },
							{ ingredientName: "blueberries", quantity: 100, unit: "g" },
						],
					},
				}),
			);
			const codes = (data.nutritionWarnings as Array<{ code: string }>).map(
				(w) => w.code,
			);
			expect(codes).toContain("partial_micronutrients");
		});

		it("blocks when rate limited", async () => {
			vi.mocked(checkRateLimit).mockResolvedValueOnce(RATE_BLOCKED);
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"create_meal",
			)({
				meal: {
					name: "toast",
					servings: 1,
					ingredients: [
						{ ingredientName: "bread", quantity: 1, unit: "slice" },
					],
				},
			});
			expect(result.content[0]?.text).toContain("Rate limit exceeded");
			expect(createMeal).not.toHaveBeenCalled();
		});

		it("creates meal and returns the typed name", async () => {
			vi.mocked(createMeal).mockResolvedValueOnce({
				id: "new-meal-id",
				name: "BBQ Chicken",
				servings: 1,
				ingredients: [{ ingredientName: "bread", quantity: 1, unit: "slice" }],
				tags: [],
			} as never);
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"create_meal",
			)({
				meal: {
					name: "  BBQ Chicken  ",
					servings: 1,
					ingredients: [
						{ ingredientName: "bread", quantity: 1, unit: "slice" },
					],
				},
			});
			const envelope = parseEnvelope(result);
			const data = parseOk(result);
			expect(data.id).toBe("new-meal-id");
			expect(data.name).toBe("BBQ Chicken");
			expect(data.submittedName).toBeUndefined();
			expect(envelope.warnings).toBeUndefined();
			expect(createMeal).toHaveBeenCalledWith(
				expect.anything(),
				"org-test-123",
				expect.objectContaining({ name: "BBQ Chicken", servings: 1 }),
				expect.objectContaining({
					userId: "user-test-123",
					env: expect.anything(),
				}),
			);
		});
	});

	// ── New Read Tools ───────────────────────────────────────────────────────

	describe("match_meals", () => {
		it("blocks when rate limited", async () => {
			vi.mocked(checkRateLimit).mockResolvedValueOnce(RATE_BLOCKED);
			const server = makeServer();
			const result = await getToolHandler(server, "match_meals")({});
			expect(result.content[0]?.text).toContain("Rate limit exceeded");
			expect(matchMeals).not.toHaveBeenCalled();
		});

		it("returns matched meals", async () => {
			vi.mocked(matchMeals).mockResolvedValueOnce([
				{
					meal: {
						id: "m1",
						name: "Bacon Skillet",
						ingredients: [{ ingredientName: "bacon", isOptional: false }],
					} as never,
					matchPercentage: 100,
					canMake: true,
					missingIngredients: [],
				},
			] as never);
			const server = makeServer();
			const result = await getToolHandler(server, "match_meals")({});
			const data = parseOk(result);
			expect(data).toHaveLength(1);
			expect(data[0]?.mealName).toBe("Bacon Skillet");
			expect(data[0]?.canMake).toBe(true);
			expect(matchMeals).toHaveBeenCalledWith(
				expect.anything(),
				"org-test-123",
				// Every candidate, so Meals with no ingredients cannot take slots.
				expect.objectContaining({ limit: 200, preLimit: 200 }),
			);
		});

		it("includes compact per-serving nutrition", async () => {
			vi.mocked(matchMeals).mockResolvedValueOnce([
				{
					meal: {
						id: "m1",
						name: "Salad",
						servings: 2,
						ingredients: [{ ingredientName: "lettuce", isOptional: false }],
						nutritionStatus: "current",
						nutrition: {
							perServing: {
								energyKcal: 420,
								proteinG: 18,
								carbG: 40,
								fatG: 12,
								fiberG: 8,
							},
							coverage: 0.9,
						},
					},
					matchPercentage: 100,
					canMake: true,
					missingIngredients: [],
				},
			] as never);
			const server = makeServer();
			const result = await getToolHandler(server, "match_meals")({});
			const data = parseOk(result);
			expect(data[0]?.servings).toBe(2);
			expect(data[0]?.nutritionStatus).toBe("current");
			expect(data[0]?.nutrition).toEqual({
				perServing: {
					energyKcal: 420,
					proteinG: 18,
					carbsG: 40,
					fatG: 12,
					fiberG: 8,
				},
				coverage: 0.9,
			});
		});

		it("excludes known over-cap kcal but keeps unknown nutrition", async () => {
			vi.mocked(matchMeals).mockResolvedValueOnce([
				{
					meal: {
						id: "heavy",
						name: "Heavy",
						ingredients: [{ ingredientName: "rice", isOptional: false }],
						nutritionStatus: "current",
						nutrition: {
							perServing: {
								energyKcal: 900,
								proteinG: 20,
								carbG: 80,
								fatG: 40,
							},
						},
					},
					matchPercentage: 100,
					canMake: true,
					missingIngredients: [],
				},
				{
					meal: {
						id: "fit",
						name: "Fit",
						ingredients: [{ ingredientName: "rice", isOptional: false }],
						nutritionStatus: "current",
						nutrition: {
							perServing: {
								energyKcal: 400,
								proteinG: 20,
								carbG: 30,
								fatG: 10,
							},
						},
					},
					matchPercentage: 100,
					canMake: true,
					missingIngredients: [],
				},
				{
					meal: {
						id: "unknown",
						name: "Unknown",
						ingredients: [{ ingredientName: "rice", isOptional: false }],
						nutritionStatus: "pending",
						nutrition: null,
					},
					matchPercentage: 100,
					canMake: true,
					missingIngredients: [],
				},
			] as never);
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"match_meals",
			)({ maxEnergyKcal: 500 });
			const data = parseOk(result);
			expect(data.map((row: { mealId: string }) => row.mealId)).toEqual([
				"fit",
				"unknown",
			]);
		});

		it("returns empty array when no strict matches", async () => {
			vi.mocked(matchMeals).mockResolvedValueOnce([] as never);
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"match_meals",
			)({ mode: "strict" });
			const data = parseOk(result);
			expect(data).toEqual([]);
		});

		// #14: the shared matcher scores a Meal with no required ingredients 100.
		const emptyMeal = {
			meal: { id: "empty", name: "Empty", ingredients: [] },
			matchPercentage: 100,
			canMake: true,
			missingIngredients: [],
		};
		const optionalOnly = {
			meal: {
				id: "optional",
				name: "Optional only",
				ingredients: [{ ingredientName: "chives", isOptional: true }],
			},
			matchPercentage: 100,
			canMake: true,
			missingIngredients: [],
		};
		const realMeal = (id: string, matchPercentage: number) => ({
			meal: {
				id,
				name: id,
				ingredients: [{ ingredientName: "rice", isOptional: false }],
			},
			matchPercentage,
			canMake: matchPercentage === 100,
			missingIngredients: [],
		});

		it("never lists a Meal with no required ingredients in strict mode", async () => {
			vi.mocked(matchMeals).mockResolvedValueOnce([
				emptyMeal,
				optionalOnly,
				realMeal("risotto", 100),
			] as never);
			const server = makeServer();
			const data = parseOk(
				await getToolHandler(server, "match_meals")({ mode: "strict" }),
			);
			expect(data.map((row: { mealId: string }) => row.mealId)).toEqual([
				"risotto",
			]);
		});

		it("keeps the order of real matches and lists empty Meals last in delta", async () => {
			vi.mocked(matchMeals).mockResolvedValueOnce([
				emptyMeal,
				realMeal("risotto", 100),
				realMeal("paella", 60),
			] as never);
			const server = makeServer();
			const data = parseOk(
				await getToolHandler(server, "match_meals")({ mode: "delta" }),
			);
			expect(data.map((row: { mealId: string }) => row.mealId)).toEqual([
				"risotto",
				"paella",
				"empty",
			]);
			expect(data[0]).not.toHaveProperty("needsIngredients");
			expect(data[2]).toMatchObject({
				needsIngredients: true,
				canMake: false,
				matchPercentage: 0,
			});
		});

		it("does not let empty Meals use up the limit", async () => {
			vi.mocked(matchMeals).mockResolvedValueOnce([
				emptyMeal,
				optionalOnly,
				realMeal("risotto", 100),
				realMeal("paella", 100),
			] as never);
			const server = makeServer();
			const data = parseOk(
				await getToolHandler(
					server,
					"match_meals",
				)({
					mode: "strict",
					limit: 2,
				}),
			);
			expect(data.map((row: { mealId: string }) => row.mealId)).toEqual([
				"risotto",
				"paella",
			]);
		});

		it("adds nutritionWarnings to a Meal whose numbers look wrong (#16)", async () => {
			vi.mocked(matchMeals).mockResolvedValueOnce([
				{
					meal: {
						id: "chili",
						name: "Imported chili",
						servings: 1,
						nutritionStatus: "current",
						ingredients: [
							{
								ingredientName: "beef mince",
								isOptional: false,
								orderIndex: 0,
							},
							{ ingredientName: "salt", isOptional: false, orderIndex: 1 },
							{
								ingredientName: "kidney beans",
								isOptional: false,
								orderIndex: 2,
							},
						],
						nutrition: {
							perServing: { energyKcal: 2400, proteinG: 150, sodiumMg: null },
							coverage: 0.5,
							attributions: [{ ingredientIndex: 0 }],
						},
					},
					matchPercentage: 100,
					canMake: true,
					missingIngredients: [],
				},
				realMeal("risotto", 100),
			] as never);
			const server = makeServer();
			const data = parseOk(await getToolHandler(server, "match_meals")({}));
			expect(
				data[0].nutritionWarnings.map((w: { code: string }) => w.code),
			).toEqual([
				"low_coverage",
				"unmatched_ingredients",
				"servings_default_high_kcal",
				"salt_without_sodium",
			]);
			expect(data[1]).not.toHaveProperty("nutritionWarnings");
		});
	});

	describe("nutritionWarnings on reads (#16)", () => {
		const chili = {
			id: "55555555-5555-4555-8555-555555555555",
			name: "Imported chili",
			domain: "food",
			type: "recipe",
			servings: 1,
			tags: [],
			nutritionStatus: "current",
			nutrition: {
				perServing: { energyKcal: 2400, proteinG: 150, sodiumMg: 0 },
				coverage: 0.5,
				attributions: [{ ingredientIndex: 0 }],
			},
			ingredients: [
				{
					ingredientName: "beef mince",
					quantity: 500,
					unit: "g",
					isOptional: false,
					orderIndex: 0,
				},
				{
					ingredientName: "kidney beans",
					quantity: 400,
					unit: "g",
					isOptional: false,
					orderIndex: 1,
				},
				{
					ingredientName: "sea salt",
					quantity: 1,
					unit: "tsp",
					isOptional: false,
					orderIndex: 2,
				},
			],
		};
		const codes = (data: { nutritionWarnings?: Array<{ code: string }> }) =>
			(data.nutritionWarnings ?? []).map((warning) => warning.code);

		it("get_meal flags low coverage, unmatched lines, servings 1, and salt", async () => {
			const { getMeal } = await import("~/lib/meals.server");
			vi.mocked(getMeal).mockResolvedValueOnce(chili as never);
			const server = makeServer();
			const data = parseOk(
				await getToolHandler(server, "get_meal")({ mealId: chili.id }),
			);
			expect(codes(data)).toEqual([
				"low_coverage",
				"unmatched_ingredients",
				"servings_default_high_kcal",
				"salt_without_sodium",
			]);
			// Sea salt has negligible calories, so it is not "unmatched".
			expect(data.nutritionWarnings[1].message).toContain(
				"No nutrition match for kidney beans;",
			);
			expect(data.nutritionWarnings[1].message).not.toContain("salt");
			// The numbers themselves are unchanged.
			expect(data.nutrition.perServing.energyKcal).toBe(2400);
		});

		it("get_meal adds nothing for a Meal that looks right", async () => {
			const { getMeal } = await import("~/lib/meals.server");
			vi.mocked(getMeal).mockResolvedValueOnce({
				...chili,
				servings: 4,
				nutrition: {
					perServing: { energyKcal: 600, sodiumMg: 800 },
					coverage: 0.95,
					attributions: [0, 1, 2].map((ingredientIndex) => ({
						ingredientIndex,
					})),
				},
			} as never);
			const server = makeServer();
			const data = parseOk(
				await getToolHandler(server, "get_meal")({ mealId: chili.id }),
			);
			expect(data).not.toHaveProperty("nutritionWarnings");
		});

		it("list_meals loads lines for the checks but does not return them", async () => {
			vi.mocked(getMealsPage).mockResolvedValueOnce({
				items: [chili],
				nextCursor: null,
			} as never);
			const server = makeServer();
			const data = parseOk(await getToolHandler(server, "list_meals")({}));
			expect(codes(data[0])).toEqual([
				"low_coverage",
				"unmatched_ingredients",
				"servings_default_high_kcal",
				"salt_without_sodium",
			]);
			expect(data[0]).not.toHaveProperty("ingredients");
			expect(getMealsPage).toHaveBeenCalledWith(
				expect.anything(),
				"org-test-123",
				expect.objectContaining({ includeIngredients: true }),
			);
		});

		it("ignores water, salt and spices for coverage and unmatched (#16)", async () => {
			const { getMeal } = await import("~/lib/meals.server");
			vi.mocked(getMeal).mockResolvedValueOnce({
				...chili,
				servings: 4,
				nutrition: {
					perServing: { energyKcal: 500, sodiumMg: 400 },
					// 500 g matched of 1600 g: the rest is water and spices.
					coverage: 0.3125,
					attributions: [{ ingredientIndex: 0, grams: 500 }],
				},
				ingredients: [
					{ ...chili.ingredients[0], orderIndex: 0 },
					{
						ingredientName: "water",
						quantity: 1000,
						unit: "ml",
						isOptional: false,
						orderIndex: 1,
					},
					{
						ingredientName: "baking powder",
						quantity: 1,
						unit: "tsp",
						isOptional: false,
						orderIndex: 2,
					},
					{
						ingredientName: "ground cumin",
						quantity: 2,
						unit: "tsp",
						isOptional: false,
						orderIndex: 3,
					},
				],
			} as never);
			const server = makeServer();
			const data = parseOk(
				await getToolHandler(server, "get_meal")({ mealId: chili.id }),
			);
			expect(data).not.toHaveProperty("nutritionWarnings");
		});

		it("get_cargo_item flags a per-serving that equals the whole stock", async () => {
			vi.mocked(getCargoItem).mockResolvedValueOnce({
				id: "66666666-6666-4666-8666-666666666666",
				name: "Peanut butter",
				quantity: 1,
				unit: "kg",
				domain: "food",
				expiresAt: null,
				nutrition: {
					source: "user_override",
					per100g: { energyKcal: 588 },
					perServing: { energyKcal: 5880 },
				},
			} as never);
			const server = makeServer();
			const data = parseOk(
				await getToolHandler(
					server,
					"get_cargo_item",
				)({
					itemId: "66666666-6666-4666-8666-666666666666",
				}),
			);
			// Chef 1.12.0 item 8: typed per-100 g values on a kg item are scaled
			// to the whole stock by the server; that is not a mistake to flag.
			expect(codes(data)).toEqual([]);
			expect(data.nutrition.perServing.energyKcal).toBe(5880);
			expect(data.nutrition.serving).toEqual({
				basis: "package_total",
				grams: 1000,
				description: null,
			});
		});
	});

	describe("propose_manifest_plan (#14)", () => {
		it("never proposes a Meal with no required ingredients", async () => {
			vi.mocked(matchMeals).mockResolvedValueOnce([
				{
					meal: { id: "empty", name: "Empty", ingredients: [] },
					matchPercentage: 100,
					canMake: true,
					missingIngredients: [],
				},
				{
					meal: {
						id: "soup",
						name: "Soup",
						ingredients: [{ ingredientName: "lentils", isOptional: false }],
					},
					matchPercentage: 80,
					canMake: false,
					missingIngredients: [],
				},
			] as never);
			const server = makeServer();
			const data = parseOk(
				await getToolHandler(
					server,
					"propose_manifest_plan",
				)({
					daysAhead: 3,
				}),
			);
			expect(
				data.proposed.map((row: { mealName: string }) => row.mealName),
			).toEqual(["Soup"]);
			expect(data.skippedNoIngredients).toEqual(["Empty"]);
			expect(data.skippedNoIngredientsCount).toBe(1);
			// Names only, never the meal id ("empty").
			expect(data.skippedNoIngredients).not.toContain("empty");
			expect(matchMeals).toHaveBeenCalledWith(
				expect.anything(),
				"org-test-123",
				expect.objectContaining({ mode: "delta", limit: 200 }),
			);
		});
	});

	describe("get_expiring_items", () => {
		it("blocks when rate limited", async () => {
			vi.mocked(checkRateLimit).mockResolvedValueOnce(RATE_BLOCKED);
			const server = makeServer();
			const result = await getToolHandler(server, "get_expiring_items")({});
			expect(result.content[0]?.text).toContain("Rate limit exceeded");
		});

		it("returns empty array when no expiring items", async () => {
			vi.mocked(getExpiringCargo).mockResolvedValueOnce([]);
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"get_expiring_items",
			)({ days: 7 });
			const data = parseOk(result);
			expect(data).toEqual([]);
			expect(getExpiringCargo).toHaveBeenCalledWith(
				expect.anything(),
				"org-test-123",
				7,
				200,
				undefined,
				expect.any(Date),
			);
		});
	});

	describe("get_expired_items", () => {
		it("returns all expired items when daysBack is omitted", async () => {
			vi.mocked(getExpiredCargo).mockResolvedValueOnce([]);
			vi.mocked(getCargoStats).mockResolvedValueOnce({
				totalItems: 3,
				expiringCount: 0,
				expiredCount: 2,
			});
			const server = makeServer();
			const result = await getToolHandler(server, "get_expired_items")({});
			const envelope = parseEnvelope(result);
			expect(envelope.ok).toBe(true);
			expect(envelope.data).toEqual([]);
			expect(envelope.meta).toEqual({
				expiredTotal: 2,
				daysBack: null,
				total: 0,
			});
			expect(getExpiredCargo).toHaveBeenCalledWith(
				expect.anything(),
				"org-test-123",
				null,
				200,
				undefined,
				expect.any(Date),
			);
		});

		it("passes an explicit daysBack window", async () => {
			vi.mocked(getExpiredCargo).mockResolvedValueOnce([]);
			vi.mocked(getCargoStats).mockResolvedValueOnce({
				totalItems: 3,
				expiringCount: 0,
				expiredCount: 2,
			});
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"get_expired_items",
			)({
				daysBack: 30,
			});
			const envelope = parseEnvelope(result);
			expect(envelope.meta.daysBack).toBe(30);
			expect(getExpiredCargo).toHaveBeenCalledWith(
				expect.anything(),
				"org-test-123",
				30,
				200,
				undefined,
				expect.any(Date),
			);
		});
	});

	describe("get_kitchen_summary", () => {
		it("returns aggregated kitchen snapshot", async () => {
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"get_kitchen_summary",
			)({
				manifestDays: 1,
			});
			const data = parseOk(result);
			expect(data.kitchen.credits).toBe(5);
			expect(data.personalNutritionToday).toBeUndefined();
			expect(buildKitchenSummary).toHaveBeenCalledWith(
				expect.anything(),
				"org-test-123",
				"user-test-123",
				{ manifestDays: 1 },
			);
		});

		it("attaches personalNutritionToday when nutrition read is granted", async () => {
			const { isFeatureEnabled } = await import(
				"~/lib/feature-flags/flags.server"
			);
			vi.mocked(isFeatureEnabled).mockResolvedValue(true);
			const { getSummary } = await import("~/lib/nutrition/service.server");
			vi.mocked(getSummary).mockResolvedValue({
				from: "2026-08-13",
				to: "2026-08-13",
				totals: {
					energyKcal: 500,
					proteinG: 20,
					carbsG: 40,
					fatG: 10,
				},
				days: [
					{
						date: "2026-08-13",
						energyKcal: 500,
						proteinG: 20,
						carbsG: 40,
						fatG: 10,
						coverageAvg: 1,
						entryCount: 1,
					},
				],
				goal: {
					dailyEnergyKcal: 2000,
					proteinG: 100,
					carbsG: 250,
					fatG: 70,
					fiberG: null,
					effectiveFrom: "2026-08-01",
					effectiveTo: null,
				},
			});

			const server = makeServer("org-test-123", [
				"mcp:read",
				"mcp:nutrition:read",
			]);
			const result = await getToolHandler(
				server,
				"get_kitchen_summary",
			)({
				manifestDays: 1,
			});
			const data = parseOk(result);
			expect(data.personalNutritionToday.vsGoal.energyKcal.remaining).toBe(
				1500,
			);
			expect(data.personalNutritionToday.consumed.energyKcal).toBe(500);
		});

		it("omits personalNutritionToday on consent_required", async () => {
			const { isFeatureEnabled } = await import(
				"~/lib/feature-flags/flags.server"
			);
			vi.mocked(isFeatureEnabled).mockResolvedValue(true);
			const { getSummary } = await import("~/lib/nutrition/service.server");
			vi.mocked(getSummary).mockRejectedValue(
				Object.assign(new Error("Consent required"), {
					code: "nutrition_consent_required",
				}),
			);

			const server = makeServer("org-test-123", [
				"mcp:read",
				"mcp:nutrition:read",
			]);
			const result = await getToolHandler(
				server,
				"get_kitchen_summary",
			)({
				manifestDays: 1,
			});
			const data = parseOk(result);
			expect(data.kitchen.credits).toBe(5);
			expect(data.personalNutritionToday).toBeUndefined();
		});

		it("omits personalNutritionToday on reconsent_required", async () => {
			const { isFeatureEnabled } = await import(
				"~/lib/feature-flags/flags.server"
			);
			vi.mocked(isFeatureEnabled).mockResolvedValue(true);
			const { getSummary } = await import("~/lib/nutrition/service.server");
			vi.mocked(getSummary).mockRejectedValue(
				Object.assign(new Error("Reconsent required"), {
					code: "nutrition_reconsent_required",
				}),
			);

			const server = makeServer("org-test-123", [
				"mcp:read",
				"mcp:nutrition:read",
			]);
			const result = await getToolHandler(
				server,
				"get_kitchen_summary",
			)({
				manifestDays: 1,
			});
			const data = parseOk(result);
			expect(data.kitchen.credits).toBe(5);
			expect(data.personalNutritionToday).toBeUndefined();
		});

		it("does not request loggedByYou when nutrition-manifest is off", async () => {
			const server = makeServer("org-test-123", [
				"mcp:read",
				"mcp:nutrition:read",
			]);
			await getToolHandler(
				server,
				"get_kitchen_summary",
			)({
				manifestDays: 1,
			});
			expect(buildKitchenSummary).toHaveBeenCalledWith(
				expect.anything(),
				"org-test-123",
				"user-test-123",
				{ manifestDays: 1 },
			);
		});

		it("does not request loggedByYou without the nutrition scope", async () => {
			vi.mocked(isFeatureEnabled).mockResolvedValue(true);
			const server = makeServer();
			await getToolHandler(
				server,
				"get_kitchen_summary",
			)({
				manifestDays: 1,
			});
			expect(buildKitchenSummary).toHaveBeenCalledWith(
				expect.anything(),
				"org-test-123",
				"user-test-123",
				{ manifestDays: 1 },
			);
		});

		it("requests loggedByYou when nutrition read and nutrition-manifest are on", async () => {
			vi.mocked(isFeatureEnabled).mockImplementation(
				async (_env, key) => key === "nutrition-manifest",
			);
			const server = makeServer("org-test-123", [
				"mcp:read",
				"mcp:nutrition:read",
			]);
			await getToolHandler(
				server,
				"get_kitchen_summary",
			)({
				manifestDays: 1,
			});
			const options = vi.mocked(buildKitchenSummary).mock.calls.at(-1)?.[3] as
				| { loggedByYouForEntries?: unknown }
				| undefined;
			expect(typeof options?.loggedByYouForEntries).toBe("function");
		});
	});

	describe("get_billing_summary", () => {
		it("returns live billing snapshot scoped to the authenticated user", async () => {
			vi.mocked(getBillingAccountSummary).mockResolvedValueOnce({
				account: {
					tier: "free",
					tierExpired: false,
					renewsOrEndsAt: null,
					cancelAtPeriodEnd: false,
					crewSubscribedAt: null,
				},
				organization: {
					id: "org-test-123",
					name: "Test Org",
					credits: 7,
					effectiveTier: "free",
					effectiveTierExpired: false,
					userRole: "owner",
				},
				subscription: {
					active: false,
					store: null,
					managementUrl: null,
					canPurchaseOnWeb: true,
					purchaseBlockReason: null,
					billingUnavailable: false,
				},
				actions: {
					pricingUrl: "https://ration.mayutic.com/hub/pricing",
					settingsUrl: "https://ration.mayutic.com/hub/settings",
					portalAvailable: false,
				},
				copilot: {
					freeConversationsRemaining: 0,
					creditBalance: 7,
					autoDeductConsent: false,
					tokensPerCredit: 20_000,
					sessionMaxTokens: 128_000,
				},
			});

			const server = makeServer();
			const result = await getToolHandler(server, "get_billing_summary")({});
			const data = parseOk(result);

			expect(data.organization.credits).toBe(7);
			// The agent reply never carries the kitchen id (#15).
			expect(data.organization).not.toHaveProperty("id");
			expect(data.organization).toMatchObject({
				name: "Test Org",
				userRole: "owner",
				effectiveTier: "free",
			});
			expect(data.copilot.sessionMaxTokens).toBe(128_000);
			expect(result.content[0]?.text).not.toContain("org-test-123");
			expect(getBillingAccountSummary).toHaveBeenCalledWith(expect.anything(), {
				userId: "user-test-123",
				organizationId: "org-test-123",
			});
			expect(JSON.stringify(data).toLowerCase()).not.toContain(
				"stripecustomerid",
			);
		});
	});

	describe("match_meals allergens", () => {
		it("flags allergens from user preferences", async () => {
			vi.mocked(getUserSettings).mockResolvedValueOnce({
				allergens: ["peanuts"],
			} as never);
			vi.mocked(matchMeals).mockResolvedValueOnce([
				{
					meal: {
						id: "meal-1",
						name: "PB Sandwich",
						ingredients: [{ ingredientName: "peanut butter" }],
					},
					matchPercentage: 90,
					canMake: true,
					missingIngredients: [],
					availableIngredients: [],
				},
			] as never);
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"match_meals",
			)({
				allergenPolicy: "flag",
			});
			const data = parseOk(result);
			expect(data[0]?.allergenSafe).toBe(false);
			expect(data[0]?.allergenFlags).toContain("peanuts");
		});
	});

	// get_credit_balance was intentionally removed: MCP must not surface
	// UI-only credit/AI features. See plan Phase 1 (defects) and Phase 7.
	describe("get_credit_balance (removed)", () => {
		it("is no longer registered as an MCP tool", () => {
			const server = makeServer();
			const s = server as unknown as {
				_registeredTools: Record<string, unknown>;
			};
			expect(s._registeredTools.get_credit_balance).toBeUndefined();
		});
	});

	describe("update_cargo_item", () => {
		it("blocks when rate limited", async () => {
			vi.mocked(checkRateLimit).mockResolvedValueOnce(RATE_BLOCKED);
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"update_cargo_item",
			)({
				itemId: "00000000-0000-0000-0000-000000000001",
				quantity: 0.4,
			});
			expect(result.content[0]?.text).toContain("Rate limit exceeded");
			expect(updateItem).not.toHaveBeenCalled();
		});

		it("flags implausible nutrition on update without rejecting it", async () => {
			vi.mocked(updateItem).mockResolvedValueOnce({
				id: "c1",
				name: "Butter",
				quantity: 250,
				unit: "g",
				domain: "food",
				expiresAt: null,
				nutrition: {
					source: "user_override",
					per100g: { energyKcal: 1200, proteinG: 1, fatG: 81, carbG: 1 },
				},
			} as never);
			const server = makeServer();
			const data = parseOk(
				await getToolHandler(
					server,
					"update_cargo_item",
				)({
					itemId: "00000000-0000-0000-0000-000000000001",
					nutrition: {
						per100g: { energyKcal: 1200, proteinG: 1, fatG: 81, carbG: 1 },
					},
				}),
			);
			expect(
				data.nutritionWarnings.map((w: { code: string }) => w.code),
			).toEqual(["per100g_energy_too_high"]);
		});

		it("adds no nutritionWarnings for plausible nutrition", async () => {
			vi.mocked(updateItem).mockResolvedValueOnce({
				id: "c1",
				name: "Butter",
				quantity: 250,
				unit: "g",
				domain: "food",
				expiresAt: null,
				nutrition: {
					source: "user_override",
					per100g: { energyKcal: 717, proteinG: 0.9, fatG: 81, carbG: 0.1 },
				},
			} as never);
			const server = makeServer();
			const data = parseOk(
				await getToolHandler(
					server,
					"update_cargo_item",
				)({ itemId: "00000000-0000-0000-0000-000000000001", quantity: 250 }),
			);
			expect(data).not.toHaveProperty("nutritionWarnings");
		});

		it("updates item and returns new state", async () => {
			const mockItem = {
				id: "c1",
				name: "oat milk",
				quantity: 0.4,
				unit: "l",
				domain: "food",
				expiresAt: null,
			};
			vi.mocked(updateItem).mockResolvedValueOnce(mockItem as never);
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"update_cargo_item",
			)({
				itemId: "00000000-0000-0000-0000-000000000001",
				quantity: 0.4,
				unit: "l",
			});
			const data = parseOk(result);
			expect(data).toMatchObject({
				id: "c1",
				quantity: 0.4,
				unit: "l",
			});
			expect(updateItem).toHaveBeenCalledWith(
				expect.anything(),
				"org-test-123",
				"00000000-0000-0000-0000-000000000001",
				expect.objectContaining({ quantity: 0.4 }),
				expect.objectContaining({ userId: "user-test-123" }),
			);
		});

		it("returns not_found error when updateItem returns null", async () => {
			vi.mocked(updateItem).mockResolvedValueOnce(null as never);
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"update_cargo_item",
			)({
				itemId: "00000000-0000-0000-0000-000000000001",
				quantity: 1,
			});
			const env = parseEnvelope(result);
			expect(env.ok).toBe(false);
			expect(env.error.code).toBe("not_found");
		});

		it("allows quantity 0 and keeps the row (does not jettison)", async () => {
			const itemId = "11111111-1111-4111-8111-111111111111";
			const mockItem = {
				id: itemId,
				name: "tuna",
				quantity: 0,
				unit: "can",
				domain: "food",
				expiresAt: null,
			};
			vi.mocked(updateItem).mockResolvedValueOnce(mockItem as never);
			const server = makeServer();
			const defs = (
				await import("~/lib/mcp/tools/inventory")
			).createInventoryToolDefs({
				...createMockEnv(),
				__mcp: {
					organizationId: "org-test-123",
					apiKeyId: "key-test-123",
					userId: "user-test-123",
					keyName: "Test Key",
					keyPrefix: "ration_test",
					scopes: ["mcp"],
				},
			} as never);
			const updateDef = defs.find((d) => d.name === "update_cargo_item");
			expect(
				updateDef?.inputSchema.safeParse({
					itemId,
					quantity: 0,
				}).success,
			).toBe(true);
			expect(
				updateDef?.inputSchema.safeParse({
					itemId,
					quantity: -1,
				}).success,
			).toBe(false);

			const result = await getToolHandler(
				server,
				"update_cargo_item",
			)({
				itemId,
				quantity: 0,
			});
			const data = parseOk(result);
			expect(data).toMatchObject({ id: itemId, quantity: 0, name: "tuna" });
			expect(updateItem).toHaveBeenCalledWith(
				expect.anything(),
				"org-test-123",
				itemId,
				expect.objectContaining({ quantity: 0 }),
				expect.objectContaining({ userId: "user-test-123" }),
			);
			expect(jettisonItem).not.toHaveBeenCalled();
		});
	});

	describe("adjust_cargo_item", () => {
		it("applies negative delta and floors at 0 with warning", async () => {
			vi.mocked(getCargoItem).mockResolvedValueOnce({
				id: "00000000-0000-0000-0000-000000000001",
				name: "tuna",
				quantity: 2,
				unit: "can",
			} as never);
			vi.mocked(updateItem).mockResolvedValueOnce({
				id: "00000000-0000-0000-0000-000000000001",
				name: "tuna",
				quantity: 0,
				unit: "can",
			} as never);
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"adjust_cargo_item",
			)({
				itemId: "00000000-0000-0000-0000-000000000001",
				delta: -5,
			});
			const envelope = parseEnvelope(result);
			expect(envelope.ok).toBe(true);
			expect(envelope.data).toMatchObject({
				adjusted: true,
				quantity: 0,
				previousQuantity: 2,
				deltaRequested: -5,
				deltaApplied: -2,
			});
			expect(envelope.warnings?.[0]).toContain("Clamped to 0");
			expect(jettisonItem).not.toHaveBeenCalled();
		});

		it("returns invalid_input when neither itemId nor name provided", async () => {
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"adjust_cargo_item",
			)({
				delta: -1,
			});
			const env = parseEnvelope(result);
			expect(env.ok).toBe(false);
			expect(env.error.code).toBe("invalid_input");
			expect(env.error.recoveryHint).toBeTruthy();
		});

		it("asks for disambiguation when name matches are close", async () => {
			const { getCargoByIds } = await import("~/lib/cargo.server");
			vi.mocked(findSimilarCargoBatch).mockResolvedValueOnce(
				new Map([
					[
						"tuna",
						[
							{ itemId: "11111111-1111-4111-8111-111111111111", score: 0.82 },
							{ itemId: "22222222-2222-4222-8222-222222222222", score: 0.8 },
						],
					],
				]) as never,
			);
			vi.mocked(getCargoByIds).mockResolvedValueOnce([
				{
					id: "11111111-1111-4111-8111-111111111111",
					name: "tuna in oil",
					quantity: 2,
					unit: "can",
				},
				{
					id: "22222222-2222-4222-8222-222222222222",
					name: "tuna in water",
					quantity: 1,
					unit: "can",
				},
			] as never);
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"adjust_cargo_item",
			)({
				name: "tuna",
				delta: -1,
			});
			const envelope = parseEnvelope(result);
			expect(envelope.ok).toBe(true);
			expect(envelope.data).toMatchObject({
				adjusted: false,
				requiresDisambiguation: true,
			});
			expect(envelope.data.candidates).toHaveLength(2);
			expect(updateItem).not.toHaveBeenCalled();
		});

		it("adjusts an exact name without semantic search", async () => {
			vi.mocked(findCargoByExactName).mockResolvedValueOnce({
				id: "00000000-0000-0000-0000-000000000001",
				name: "oats",
				quantity: 3,
				unit: "unit",
			} as never);
			vi.mocked(getCargoItem).mockResolvedValueOnce({
				id: "00000000-0000-0000-0000-000000000001",
				name: "oats",
				quantity: 3,
				unit: "unit",
			} as never);
			vi.mocked(updateItem).mockResolvedValueOnce({
				id: "00000000-0000-0000-0000-000000000001",
				name: "oats",
				quantity: 2,
				unit: "unit",
			} as never);
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"adjust_cargo_item",
			)({
				name: "Oats",
				delta: -1,
			});
			const envelope = parseEnvelope(result);
			expect(envelope.ok).toBe(true);
			expect(envelope.data).toMatchObject({
				adjusted: true,
				id: "00000000-0000-0000-0000-000000000001",
				quantity: 2,
			});
			expect(findSimilarCargoBatch).not.toHaveBeenCalled();
		});

		it("does not write a lone semantic hit below 0.78", async () => {
			vi.mocked(findSimilarCargoBatch).mockResolvedValueOnce(
				new Map([
					[
						"rice",
						[{ itemId: "11111111-1111-4111-8111-111111111111", score: 0.62 }],
					],
				]) as never,
			);
			const { getCargoByIds } = await import("~/lib/cargo.server");
			vi.mocked(getCargoByIds).mockResolvedValueOnce([
				{
					id: "11111111-1111-4111-8111-111111111111",
					name: "rice flour",
					quantity: 1,
					unit: "kg",
				},
			] as never);
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"adjust_cargo_item",
			)({
				name: "rice",
				delta: -1,
			});
			const envelope = parseEnvelope(result);
			expect(envelope.ok).toBe(true);
			expect(envelope.data).toMatchObject({
				adjusted: false,
				requiresDisambiguation: true,
			});
			expect(envelope.data.candidates).toEqual([
				expect.objectContaining({
					id: "11111111-1111-4111-8111-111111111111",
					name: "rice flour",
					matchScore: 0.62,
				}),
			]);
			expect(envelope.data.note).toContain("Nothing was changed");
			expect(updateItem).not.toHaveBeenCalled();
			expect(findSimilarCargoBatch).toHaveBeenCalledWith(
				expect.anything(),
				"org-test-123",
				["rice"],
				{ topK: 3, threshold: 0.6, floor: "recall" },
			);
		});

		it("writes a lone semantic hit at the cook threshold", async () => {
			vi.mocked(fetchOrgCargoIndex).mockResolvedValueOnce([
				{
					id: "33333333-3333-4333-8333-333333333333",
					name: "rolled oats",
					quantity: 4,
					unit: "unit",
				},
			] as never);
			vi.mocked(findSimilarCargoBatch).mockResolvedValueOnce(
				new Map([
					[
						"oats",
						[{ itemId: "33333333-3333-4333-8333-333333333333", score: 0.78 }],
					],
				]) as never,
			);
			vi.mocked(getCargoItem).mockResolvedValueOnce({
				id: "33333333-3333-4333-8333-333333333333",
				name: "rolled oats",
				quantity: 4,
				unit: "unit",
			} as never);
			vi.mocked(updateItem).mockResolvedValueOnce({
				id: "33333333-3333-4333-8333-333333333333",
				name: "rolled oats",
				quantity: 3,
				unit: "unit",
			} as never);
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"adjust_cargo_item",
			)({
				name: "oats",
				delta: -1,
			});
			const envelope = parseEnvelope(result);
			expect(envelope.data).toMatchObject({
				adjusted: true,
				id: "33333333-3333-4333-8333-333333333333",
				quantity: 3,
			});
		});

		// #13: exact names that SQLite lower() misses, and unrelated hits.
		const MILK_ID = "44444444-4444-4444-8444-444444444444";
		const CREME_ID = "55555555-5555-4555-8555-555555555555";
		const pantry = [
			{ id: MILK_ID, name: "Whole milk", quantity: 800, unit: "ml" },
			// Decomposed accents and a trailing space, as an import can store it.
			{
				id: CREME_ID,
				name: "Cre\u0300me frai\u0302che ",
				quantity: 200,
				unit: "g",
			},
		];

		it.each([
			["lowercase with extra spaces", "  whole   MILK ", MILK_ID],
			["accents typed composed", "CRÈME FRAÎCHE", CREME_ID],
			["accents left out", "creme fraiche", CREME_ID],
		])("applies an exact name: %s", async (_label, name, id) => {
			vi.mocked(fetchOrgCargoIndex).mockResolvedValueOnce(pantry as never);
			const row = pantry.find((item) => item.id === id);
			vi.mocked(getCargoItem).mockResolvedValueOnce(row as never);
			vi.mocked(updateItem).mockResolvedValueOnce({
				...row,
				quantity: (row?.quantity ?? 0) - 1,
			} as never);
			const server = makeServer();
			const envelope = parseEnvelope(
				await getToolHandler(server, "adjust_cargo_item")({ name, delta: -1 }),
			);
			expect(envelope.data).toMatchObject({ adjusted: true, id });
			expect(updateItem).toHaveBeenCalledWith(
				expect.anything(),
				"org-test-123",
				id,
				expect.objectContaining({ quantity: (row?.quantity ?? 0) - 1 }),
				expect.anything(),
			);
			expect(findSimilarCargoBatch).not.toHaveBeenCalled();
		});

		it("applies a single line with the same food name (plural, order)", async () => {
			vi.mocked(fetchOrgCargoIndex).mockResolvedValueOnce([
				{ id: MILK_ID, name: "Tomatoes", quantity: 6, unit: "unit" },
			] as never);
			vi.mocked(getCargoItem).mockResolvedValueOnce({
				id: MILK_ID,
				name: "Tomatoes",
				quantity: 6,
				unit: "unit",
			} as never);
			vi.mocked(updateItem).mockResolvedValueOnce({
				id: MILK_ID,
				name: "Tomatoes",
				quantity: 5,
				unit: "unit",
			} as never);
			const server = makeServer();
			const envelope = parseEnvelope(
				await getToolHandler(
					server,
					"adjust_cargo_item",
				)({
					name: "tomato",
					delta: -1,
				}),
			);
			expect(envelope.data).toMatchObject({ adjusted: true, id: MILK_ID });
			expect(findSimilarCargoBatch).not.toHaveBeenCalled();
		});

		it("asks when two lines fold to the same name", async () => {
			const { getCargoByIds } = await import("~/lib/cargo.server");
			vi.mocked(fetchOrgCargoIndex).mockResolvedValueOnce([
				{ id: MILK_ID, name: "Whole milk", quantity: 800, unit: "ml" },
				{ id: CREME_ID, name: "WHOLE  MILK", quantity: 1, unit: "l" },
			] as never);
			const server = makeServer();
			const envelope = parseEnvelope(
				await getToolHandler(
					server,
					"adjust_cargo_item",
				)({
					name: "whole milk",
					delta: -1,
				}),
			);
			expect(envelope.data).toMatchObject({
				adjusted: false,
				requiresDisambiguation: true,
			});
			expect(envelope.data.candidates).toHaveLength(2);
			expect(updateItem).not.toHaveBeenCalled();
			expect(getCargoByIds).not.toHaveBeenCalled();
		});

		it.each([
			["rice", "Rice vinegar", 0.93],
			["oat milk", "Whole milk", 0.86],
			["chicken", "Chicken breast", 0.9],
		])(
			"refuses an unrelated food that only scores high: %s vs %s",
			async (name, candidate, score) => {
				const { getCargoByIds } = await import("~/lib/cargo.server");
				vi.mocked(fetchOrgCargoIndex).mockResolvedValueOnce([
					{ id: MILK_ID, name: candidate, quantity: 3, unit: "unit" },
				] as never);
				vi.mocked(findSimilarCargoBatch).mockResolvedValueOnce(
					new Map([[name, [{ itemId: MILK_ID, score }]]]) as never,
				);
				vi.mocked(getCargoByIds).mockResolvedValueOnce([
					{ id: MILK_ID, name: candidate, quantity: 3, unit: "unit" },
				] as never);
				const server = makeServer();
				const envelope = parseEnvelope(
					await getToolHandler(
						server,
						"adjust_cargo_item",
					)({
						name,
						delta: -1,
					}),
				);
				expect(envelope.data).toMatchObject({
					adjusted: false,
					requiresDisambiguation: true,
					candidates: [
						expect.objectContaining({ id: MILK_ID, matchScore: score }),
					],
				});
				expect(envelope.data.note).toContain("Nothing was changed");
				expect(updateItem).not.toHaveBeenCalled();
			},
		);
	});

	describe("update_meal", () => {
		const partialNutrition = {
			perServing: {
				energyKcal: 300,
				proteinG: 10,
				fatG: 5,
				carbsG: 40,
				fiberG: 4,
			},
			coverage: 1,
			attributions: [
				{
					ingredientName: "flour",
					grams: 250,
					contribution: { energyKcal: 200, fiberG: 4 },
				},
				{
					ingredientName: "blueberries",
					grams: 100,
					contribution: { energyKcal: 100, fiberG: null },
				},
			],
		};

		it("returns nutritionWarnings like get_meal (v1.13.1 finding 5)", async () => {
			const mealId = "550e8400-e29b-41d4-a716-446655440009";
			vi.mocked(updateMeal).mockResolvedValueOnce({
				id: mealId,
				name: "pancakes",
				domain: "food",
				description: null,
				servings: 2,
				ingredients: [
					{ ingredientName: "flour", quantity: 250, unit: "g", orderIndex: 0 },
					{
						ingredientName: "blueberries",
						quantity: 100,
						unit: "g",
						orderIndex: 1,
					},
				],
				tags: [],
				nutrition: partialNutrition,
				nutritionStatus: "current",
			} as never);
			const server = makeServer();
			const data = parseOk(
				await getToolHandler(
					server,
					"update_meal",
				)({
					meal: {
						id: mealId,
						name: "pancakes",
						domain: "food",
						ingredients: [
							{ ingredientName: "flour", quantity: 250, unit: "g" },
							{ ingredientName: "blueberries", quantity: 100, unit: "g" },
						],
						tags: [],
					},
				}),
			);
			const codes = (data.nutritionWarnings as Array<{ code: string }>).map(
				(w) => w.code,
			);
			expect(codes).toContain("partial_micronutrients");
		});

		it("blocks when rate limited", async () => {
			vi.mocked(checkRateLimit).mockResolvedValueOnce(RATE_BLOCKED);
			const server = makeServer();
			const mealPayload = {
				id: "00000000-0000-0000-0000-000000000001",
				name: "pancakes",
				domain: "food",
				ingredients: [
					{
						ingredientName: "flour",
						quantity: 250,
						unit: "g",
					},
				],
				tags: [],
			};
			const result = await getToolHandler(
				server,
				"update_meal",
			)({
				meal: mealPayload,
			});
			expect(result.content[0]?.text).toContain("Rate limit exceeded");
			expect(updateMeal).not.toHaveBeenCalled();
		});

		it("returns meal-not-found when updateMeal returns null", async () => {
			vi.mocked(updateMeal).mockResolvedValueOnce(null as never);
			const server = makeServer();
			const mealPayload = {
				id: "550e8400-e29b-41d4-a716-446655440000",
				name: "pancakes",
				domain: "food",
				ingredients: [
					{
						ingredientName: "flour",
						quantity: 250,
						unit: "g",
					},
				],
				tags: [],
			};
			const result = await getToolHandler(
				server,
				"update_meal",
			)({
				meal: mealPayload,
			});
			expect(result.content[0]?.text).toContain("Meal not found");
		});

		it("updates meal and returns confirmation", async () => {
			const mealId = "550e8400-e29b-41d4-a716-446655440001";
			const mockUpdated = {
				id: mealId,
				name: "pancakes",
				domain: "food",
				description: null,
				servings: 4,
				ingredients: [
					{
						ingredientName: "flour",
						quantity: 250,
						unit: "g",
						isOptional: false,
					},
					{
						ingredientName: "blueberries",
						quantity: 100,
						unit: "g",
						isOptional: true,
					},
				],
				tags: ["breakfast"],
			};
			vi.mocked(updateMeal).mockResolvedValueOnce(mockUpdated as never);
			const server = makeServer();
			const mealPayload = {
				id: mealId,
				name: "pancakes",
				domain: "food",
				ingredients: [
					{
						ingredientName: "flour",
						quantity: 250,
						unit: "g",
					},
				],
				tags: ["breakfast"],
			};
			const result = await getToolHandler(
				server,
				"update_meal",
			)({
				meal: mealPayload,
			});
			const data = parseOk(result);
			expect(data).toMatchObject({
				id: mealId,
				name: "pancakes",
				servings: 4,
			});
			expect(data.ingredients[0]).toMatchObject({
				ingredientName: "flour",
				quantity: 250,
				isOptional: false,
			});
			expect(data.ingredients[1]).toMatchObject({
				ingredientName: "blueberries",
				isOptional: true,
			});
			expect(updateMeal).toHaveBeenCalledWith(
				expect.anything(),
				"org-test-123",
				mealId,
				expect.objectContaining({
					name: "pancakes",
					ingredients: expect.any(Array),
				}),
				expect.objectContaining({ userId: "user-test-123" }),
			);
		});
	});

	describe("delete_meal", () => {
		const mealId = "550e8400-e29b-41d4-a716-446655440099";

		it("requires confirm:true", async () => {
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"delete_meal",
			)({
				mealId,
				confirm: false,
			});
			expect(result.content[0]?.text).toContain("confirm:true");
			expect(deleteMeal).not.toHaveBeenCalled();
		});

		it("returns not_found when meal is not owned", async () => {
			vi.mocked(deleteMeal).mockResolvedValueOnce({
				deleted: false,
				deletedPlanEntryCount: 0,
			});
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"delete_meal",
			)({
				mealId,
				confirm: true,
			});
			expect(result.content[0]?.text).toContain("Meal not found");
		});

		it("returns deletedPlanEntryCount on success", async () => {
			vi.mocked(deleteMeal).mockResolvedValueOnce({
				deleted: true,
				deletedPlanEntryCount: 3,
			});
			const server = makeServer();
			const result = await getToolHandler(
				server,
				"delete_meal",
			)({
				mealId,
				confirm: true,
			});
			const data = parseOk(result);
			expect(data).toMatchObject({
				deleted: true,
				mealId,
				deletedPlanEntryCount: 3,
			});
			expect(deleteMeal).toHaveBeenCalledWith(
				expect.anything(),
				"org-test-123",
				mealId,
			);
		});
	});

	// ── Credit boundary ──────────────────────────────────────────────────────
	// MCP tools are credit-free. Billed AI workflows remain Copilot/web-only.
	// Camera OCR scan_receipt is still not registered.
	describe("credit boundary", () => {
		it("does not register credit, camera, or billed AI workflow tools", () => {
			const server = makeServer();
			const s = server as unknown as {
				_registeredTools: Record<string, unknown>;
			};
			const banned = [
				"get_credit_balance",
				"scan_receipt",
				"generate_meals",
				"ai_meal_generate",
				"start_plan_week",
				"start_generate_meal",
			];
			for (const name of banned) {
				expect(s._registeredTools[name]).toBeUndefined();
			}
			expect(s._registeredTools.propose_manifest_plan).toBeDefined();
			expect(s._registeredTools.commit_manifest_plan).toBeDefined();
		});

		it("checkBalance is never invoked from any registered tool path", async () => {
			vi.mocked(checkBalance).mockClear();
			const server = makeServer();
			const tools = (
				server as unknown as {
					_registeredTools: Record<string, { handler: unknown }>;
				}
			)._registeredTools;
			expect(Object.keys(tools).length).toBeGreaterThan(0);
			expect(checkBalance).not.toHaveBeenCalled();
		});

		it("registered tools exactly match MCP_TOOL_GROUPS with every feature on (no drift)", async () => {
			const flags = await import("~/lib/feature-flags/flags.server");
			vi.mocked(flags.isFeatureEnabled).mockResolvedValue(true);
			const server = new McpServer({ name: "test", version: "1.0.0" });
			try {
				await registerTools(server, {
					...createMockEnv(),
					__mcp: {},
				} as unknown as Parameters<typeof registerTools>[1]);
			} finally {
				vi.mocked(flags.isFeatureEnabled).mockResolvedValue(false);
			}
			const registered = Object.keys(
				(
					server as unknown as {
						_registeredTools: Record<string, unknown>;
					}
				)._registeredTools,
			).sort();
			const advertised = MCP_TOOL_GROUPS.flatMap((g) => [...g.tools]).sort();
			// Drift is bidirectional: agents should not see ghost tools, and
			// real tools (including feature-gated ones, Chef 1.12.0 item 5)
			// should be discoverable via /.well-known.
			expect(registered).toEqual(advertised);
		});

		it("add_cargo_item passes skipVectorPhase:true to ingestCargoItems", async () => {
			vi.mocked(ingestCargoItems).mockResolvedValueOnce([
				{
					status: "created",
					item: { id: "c1", name: "x", quantity: 1, unit: "pc" },
				} as never,
			]);
			const server = makeServer();
			await getToolHandler(
				server,
				"add_cargo_item",
			)({ name: "x", quantity: 1, unit: "pc" });
			expect(ingestCargoItems).toHaveBeenCalledWith(
				expect.anything(),
				"org-test-123",
				expect.any(Array),
				expect.objectContaining({ skipVectorPhase: true }),
			);
		});
	});
});
