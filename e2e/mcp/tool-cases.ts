/**
 * MCP e2e tool cases. Each case is one real `tools/call` against the local
 * worker. The runner (mcp-tools.mcp-e2e.ts) applies the shared checks to
 * every case: ok envelope, text and structured copies agree, no internal ids
 * at any depth, timestamps are ISO strings, and the reply fits `maxBytes`.
 * `check` adds the tool-specific assertions.
 *
 * To cover a new tool, append a case. Cases run in order and can read the
 * data of earlier cases through `ctx.data(caseId)`.
 */

import { expect } from "vitest";
import type { SEED_IDS } from "./seed";

export type CaseContext = {
	ids: typeof SEED_IDS;
	today: string;
	/** `data` from an earlier case's envelope, by case id. */
	data: (caseId: string) => unknown;
	/** Reply size in bytes of an earlier case, by case id. */
	bytes: (caseId: string) => number;
};

export type ToolCase = {
	id: string;
	tool: string;
	args: (ctx: CaseContext) => Record<string, unknown>;
	/**
	 * Size budget for the whole tools/call result (JSON bytes). Set from the
	 * size table the run prints, with about 1.5x headroom.
	 */
	maxBytes: number;
	/** The envelope must fail with this error code (the scans still run). */
	expectError?: string;
	/**
	 * Wait until 61 s after the previous call first, so every per-minute rate
	 * window (mcp_write 15, mcp_list 30, mcp_search 20) starts empty. Set it on
	 * the first case of a block that would push a category over its limit.
	 */
	freshRateWindow?: boolean;
	check?: (data: unknown, ctx: CaseContext, envelope: Envelope) => void;
};

export type Envelope = {
	ok: boolean;
	tool: string;
	outcome?: string;
	data?: unknown;
	meta?: Record<string, unknown>;
	warnings?: string[];
	error?: { code: string; message: string };
};

type Row = Record<string, unknown>;

const rows = (data: unknown): Row[] => data as Row[];
const record = (data: unknown): Row => data as Row;
const names = (data: unknown) => rows(data).map((row) => row.name);

/** Stable per-run UUIDs for idempotency/operation keys. */
const key = (n: number) =>
	`e2e10000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** The UTC day `days` before `today` (the seeded Fuel zone is UTC). */
const daysBefore = (today: string, days: number) =>
	new Date(Date.parse(`${today}T00:00:00.000Z`) - days * 86_400_000)
		.toISOString()
		.slice(0, 10);
const dayBefore = (today: string) => daysBefore(today, 1);

type Warning = { code: string; message: string };

/**
 * v1.13.1 finding 2: search_ingredients hits come in class order (exact,
 * contained name, then vector hits), highest matchScore first in a class.
 */
const matchClass = (row: Row) =>
	row.matchType === "exact_name"
		? 0
		: row.matchType === "contained_name"
			? 1
			: 2;
const expectClassOrder = (matches: Row[]) => {
	const classes = matches.map(matchClass);
	expect(classes).toEqual([...classes].sort((a, b) => a - b));
	for (const cls of [0, 1, 2]) {
		const scores = matches
			.filter((row) => matchClass(row) === cls)
			.map((row) => Number(row.matchScore));
		expect(scores).toEqual([...scores].sort((a, b) => b - a));
	}
};
const warningCodes = (row: Row | undefined) =>
	((row?.nutritionWarnings as Warning[] | undefined) ?? []).map(
		(warning) => warning.code,
	);

/** All three per-100 g codes, in the order cargoNutritionWarnings adds them. */
const PER100G_CODES = [
	"per100g_energy_too_high",
	"per100g_macros_over_100g",
	"per100g_energy_macro_mismatch",
];

type SummaryDay = { date: string; energyKcal: number };
const summaryDay = (data: unknown, date: string) =>
	(record(data).days as SummaryDay[]).find((day) => day.date === date);

/** Quick Eat of 200 ml milk, logged on yesterday's Fuel day (#10). */
const quickEatYesterday = (ctx: CaseContext) => ({
	cargoId: ctx.ids.cargoMilkId,
	quantity: 200,
	unit: "ml",
	date: dayBefore(ctx.today),
	notes: "e2e after the run",
	operationKey: key(10),
});

export const TOOL_CASES: ToolCase[] = [
	{
		id: "get_context",
		tool: "get_context",
		args: () => ({}),
		maxBytes: 8_000,
		check: (data) => {
			const context = record(data);
			expect(context).not.toHaveProperty("keyPrefix");
			// A readable key name survives; opaque ones are dropped.
			expect(context.keyName).toBe("MCP e2e");
			// Gap 1, v1.13.1 finding 1: the build-time tools/list hash.
			expect(String(record(context.versions).toolsList)).toMatch(
				/^[0-9a-f]{16}$/,
			);
			// Carry-over item 8: notes say what to do, never a flag key.
			const notes = context.nutritionNotes as string[];
			expect(notes.length).toBeGreaterThan(0);
			for (const note of notes) {
				expect(note).not.toMatch(
					/nutrition-(engine|manifest|goals|cook-log-split)/,
				);
			}
		},
	},
	{
		id: "get_billing_summary",
		tool: "get_billing_summary",
		args: () => ({}),
		maxBytes: 4_000,
		check: (data) => {
			const summary = record(data);
			const organization = record(summary.organization);
			// F1: the kitchen id is not in the agent reply; the rest is.
			expect(organization).not.toHaveProperty("id");
			expect(organization).toMatchObject({
				name: "E2E Kitchen",
				userRole: "owner",
			});
			expect(typeof organization.credits).toBe("number");
			expect(summary).toHaveProperty("account");
			expect(summary).toHaveProperty("subscription");
		},
	},
	{
		id: "list_inventory",
		tool: "list_inventory",
		args: () => ({}),
		// 8973 B on 1.11.48: the seeded Honey row adds a full snapshot and
		// three per-100 g warnings (about 1.9 KB).
		maxBytes: 10_000,
		check: (data, ctx) => {
			expect(rows(data)).toHaveLength(9);
			const milk = rows(data).find((row) => row.id === ctx.ids.cargoMilkId);
			expect(typeof milk?.expiresAt).toBe("string");
			expect(milk?.nutrition).toBeTruthy();
			expect(milk?.tags).toEqual(["dairy"]);
			const honey = rows(data).find((row) => row.id === ctx.ids.cargoHoneyId);
			expect(warningCodes(record(honey))).toEqual(PER100G_CODES);
			const carrots = rows(data).find(
				(row) => row.id === ctx.ids.cargoCarrotsId,
			);
			expect(carrots?.expiresAt).toBeNull();
		},
	},
	{
		id: "list_inventory:nameContains",
		tool: "list_inventory",
		args: () => ({ nameContains: "MILK" }),
		maxBytes: 2_500,
		check: (data) => {
			expect(names(data)).toEqual(["Whole milk"]);
		},
	},
	{
		id: "list_inventory:tag",
		tool: "list_inventory",
		args: () => ({ tag: "dairy" }),
		maxBytes: 3_000,
		check: (data) => {
			expect(names(data).sort()).toEqual(["Mature cheddar", "Whole milk"]);
		},
	},
	{
		id: "list_inventory:no-nutrition",
		tool: "list_inventory",
		args: () => ({ includeNutrition: false }),
		maxBytes: 4_000,
		check: (data, ctx) => {
			expect(rows(data)).toHaveLength(9);
			for (const row of rows(data)) expect(row).not.toHaveProperty("nutrition");
			expect(ctx.bytes("list_inventory:no-nutrition")).toBeLessThan(
				ctx.bytes("list_inventory"),
			);
		},
	},
	{
		id: "list_inventory:expiry-page-1",
		tool: "list_inventory",
		args: () => ({ sortBy: "expiresAt", limit: 1, includeNutrition: false }),
		maxBytes: 1_500,
		check: (data, _ctx, envelope) => {
			expect(names(data)).toEqual(["Whole milk"]);
			expect(typeof envelope.meta?.nextCursor).toBe("string");
		},
	},
	{
		id: "get_cargo_item",
		tool: "get_cargo_item",
		args: (ctx) => ({ itemId: ctx.ids.cargoMilkId }),
		maxBytes: 2_000,
		check: (data) => {
			const item = record(data);
			expect(item.name).toBe("Whole milk");
			expect(typeof item.expiresAt).toBe("string");
		},
	},
	{
		id: "get_expiring_items",
		tool: "get_expiring_items",
		args: () => ({ days: 7 }),
		maxBytes: 1_500,
		check: (data) => {
			expect(JSON.stringify(data)).toContain("Whole milk");
		},
	},
	{
		id: "preview_inventory_import",
		tool: "preview_inventory_import",
		args: (ctx) => ({
			items: [
				{ name: "Rolled oats", quantity: 500, unit: "g" },
				{
					id: ctx.ids.cargoCheddarId,
					name: "Mature cheddar",
					quantity: 400,
					unit: "g",
				},
			],
		}),
		maxBytes: 2_500,
		check: (data) => {
			expect(typeof record(data).previewToken).toBe("string");
		},
	},
	{
		id: "apply_inventory_import",
		tool: "apply_inventory_import",
		// The modern-client file runs first and its destructive calls use the
		// same mcp_write window; start the first write window fresh (v1.13.1).
		freshRateWindow: true,
		args: (ctx) => ({
			previewToken: record(ctx.data("preview_inventory_import")).previewToken,
			idempotencyKey: key(1),
			confirm: true,
		}),
		maxBytes: 1_500,
		check: (data, ctx) => {
			const result = record(data);
			expect(result.imported).toBe(1);
			expect(result.updated).toBe(1);
			expect(result.createdIds).toHaveLength(1);
			expect(result.updatedIds).toEqual([ctx.ids.cargoCheddarId]);
		},
	},
	{
		id: "get_cargo_item:imported",
		tool: "get_cargo_item",
		args: (ctx) => ({
			itemId: (
				record(ctx.data("apply_inventory_import")).createdIds as string[]
			)[0],
		}),
		maxBytes: 1_000,
		check: (data) => {
			expect(record(data).name).toBe("Rolled oats");
		},
	},
	{
		id: "update_meal",
		tool: "update_meal",
		args: (ctx) => ({
			meal: {
				id: ctx.ids.mealPancakesId,
				name: "E2E pancakes",
				domain: "food",
				servings: 4,
				ingredients: [
					{ ingredientName: "flour", quantity: 250, unit: "g" },
					{ ingredientName: "whole milk", quantity: 300, unit: "ml" },
					{
						ingredientName: "blueberries",
						quantity: 100,
						unit: "g",
						isOptional: true,
					},
				],
				tags: [],
			},
		}),
		maxBytes: 2_500,
		check: (data) => {
			const byName = new Map(
				(record(data).ingredients as Row[]).map((row) => [
					row.ingredientName,
					row.isOptional,
				]),
			);
			expect(byName.get("blueberries")).toBe(true);
			expect(byName.get("flour")).toBe(false);
		},
	},
	{
		id: "list_meals",
		tool: "list_meals",
		args: () => ({}),
		maxBytes: 5_000,
	},
	{
		id: "get_meal",
		tool: "get_meal",
		args: (ctx) => ({ mealId: ctx.ids.mealSoupId }),
		maxBytes: 4_500,
		check: (data) => {
			// The seeded snapshot attributes only red lentils (#16).
			const meal = record(data);
			expect(warningCodes(meal)).toEqual(["unmatched_ingredients"]);
			expect((meal.nutritionWarnings as Warning[])[0]?.message).toContain(
				"carrots",
			);
			// v1.13.1 finding 7: attribution units are named.
			const [lentils] = record(meal.nutrition).attributions as Row[];
			expect(lentils).toMatchObject({
				ingredientName: "red lentils",
				gramsInRecipe: 200,
				contributionPerServing: { energyKcal: 420 },
			});
			expect(lentils).not.toHaveProperty("contribution");
			expect(lentils).not.toHaveProperty("grams");
		},
	},
	{
		id: "get_meal_plan",
		tool: "get_meal_plan",
		args: (ctx) => ({ startDate: ctx.today, days: 1 }),
		maxBytes: 2_500,
		check: (data) => {
			expect(JSON.stringify(data)).toContain("E2E lentil soup");
			// v1.13.1 finding 6: seeded recipeMassG 800 ÷ 2 servings, and the
			// seeded per-serving kcal (420).
			const soup = (record(data).entries as Row[]).find(
				(entry) => entry.mealName === "E2E lentil soup",
			);
			expect(soup?.gramsPerServing).toBe(400);
			expect(soup?.energyKcalPerServing).toBe(420);
		},
	},
	{
		id: "set_nutrition_goal",
		tool: "set_nutrition_goal",
		args: (ctx) => ({
			dailyEnergyKcal: 2000,
			proteinG: 120,
			effectiveFrom: ctx.today,
			operationKey: key(2),
		}),
		maxBytes: 2_000,
	},
	{
		id: "log_manifest_intake",
		tool: "log_manifest_intake",
		args: (ctx) => ({
			operationKey: key(3),
			portions: [
				{
					entryId: ctx.ids.entryCookedId,
					servings: 1,
					idempotencyKey: key(4),
				},
			],
		}),
		maxBytes: 3_000,
		check: (data, ctx) => {
			const result = record(data);
			expect(result.logged).toBe(1);
			const [item] = result.items as Row[];
			expect(item).toMatchObject({
				entryId: ctx.ids.entryCookedId,
				servings: 1,
				amount: 1,
				unit: "serving",
				energyKcal: 420,
				replayed: false,
			});
			expect(typeof item?.intakeId).toBe("string");
			// The raw intake row is gone.
			expect(item).not.toHaveProperty("intake");
			expect(JSON.stringify(data)).not.toContain("nutrientsJson");
		},
	},
	{
		id: "get_nutrition_summary",
		tool: "get_nutrition_summary",
		args: (ctx) => ({ from: ctx.today, to: ctx.today }),
		maxBytes: 6_000,
		check: (data, ctx) => {
			const summary = record(data);
			expect(summary).not.toHaveProperty("nutritionV2");
			const [day] = summary.days as Row[];
			expect(day?.date).toBe(ctx.today);
			expect(day?.vsGoal).toMatchObject({
				energyKcal: { consumed: 420, target: 2000, remaining: 1580 },
			});
		},
	},
	{
		id: "list_nutrition_intakes",
		tool: "list_nutrition_intakes",
		args: (ctx) => ({ from: ctx.today, to: ctx.today }),
		maxBytes: 2_500,
		check: (data) => {
			expect(record(data).items as Row[]).toHaveLength(1);
		},
	},
	{
		id: "get_kitchen_summary",
		tool: "get_kitchen_summary",
		args: () => ({}),
		maxBytes: 9_000,
	},
	{
		id: "clear_manifest_intake",
		tool: "clear_manifest_intake",
		args: (ctx) => ({
			entryIds: [ctx.ids.entryCookedId],
			confirm: true,
			operationKey: key(5),
		}),
		maxBytes: 2_500,
		check: (data) => {
			expect(record(data).clearedCount).toBe(1);
		},
	},
	// Phase 2 (#10): Quick Eat respects date, notes, logIntake, and replays.
	{
		id: "quick_eat_cargo:fuel-yesterday",
		tool: "quick_eat_cargo",
		args: quickEatYesterday,
		maxBytes: 1_000,
		check: (data, ctx, envelope) => {
			const eaten = record(data);
			expect(eaten).toMatchObject({
				eaten: true,
				created: false,
				fuelLogged: true,
				deducted: 200,
				fuelDate: dayBefore(ctx.today),
			});
			expect(typeof eaten.intakeId).toBe("string");
			expect(envelope.outcome).toBe("committed");
		},
	},
	{
		id: "quick_eat_cargo:replay",
		tool: "quick_eat_cargo",
		args: quickEatYesterday,
		maxBytes: 1_000,
		check: (data, ctx, envelope) => {
			expect(data).toEqual(ctx.data("quick_eat_cargo:fuel-yesterday"));
			expect(envelope.outcome).toBe("replayed");
		},
	},
	{
		id: "get_cargo_item:milk-deducted-once",
		tool: "get_cargo_item",
		args: (ctx) => ({ itemId: ctx.ids.cargoMilkId }),
		maxBytes: 2_000,
		check: (data) => {
			expect(record(data).quantity).toBe(800);
		},
	},
	{
		id: "get_nutrition_summary:fuel-yesterday",
		tool: "get_nutrition_summary",
		args: (ctx) => ({ from: dayBefore(ctx.today), to: ctx.today }),
		maxBytes: 6_000,
		check: (data, ctx) => {
			const day = summaryDay(data, dayBefore(ctx.today));
			expect(day?.energyKcal ?? 0).toBeGreaterThan(0);
			// Not also on today (the Manifest intake was cleared).
			expect(summaryDay(data, ctx.today)?.energyKcal ?? 0).toBe(0);
		},
	},
	// Live 1.11.45: the reply and the Fuel day said yesterday, but the stored
	// Manifest day was today. list_nutrition_intakes reads by Manifest day, so
	// these two cases read where the entry was stored, not the reply.
	{
		id: "list_nutrition_intakes:quick-eat-on-chosen-day",
		tool: "list_nutrition_intakes",
		args: (ctx) => ({ from: dayBefore(ctx.today), to: dayBefore(ctx.today) }),
		maxBytes: 2_500,
		check: (data, ctx) => {
			const items = record(data).items as Row[];
			expect(items).toHaveLength(1);
			expect(items[0]).toMatchObject({
				mealName: "Whole milk",
				manifestDate: dayBefore(ctx.today),
			});
		},
	},
	{
		id: "list_nutrition_intakes:quick-eat-not-today",
		tool: "list_nutrition_intakes",
		args: (ctx) => ({ from: ctx.today, to: ctx.today }),
		maxBytes: 1_500,
		check: (data) => {
			expect(record(data).items as Row[]).toEqual([]);
		},
	},
	{
		id: "quick_eat_cargo:cargo-only",
		tool: "quick_eat_cargo",
		args: (ctx) => ({
			cargoId: ctx.ids.cargoRiceId,
			quantity: 100,
			unit: "g",
			logIntake: false,
			operationKey: key(11),
		}),
		maxBytes: 800,
		check: (data) => {
			expect(data).toEqual({
				eaten: true,
				created: false,
				fuelLogged: false,
				deducted: 100,
			});
		},
	},
	{
		id: "get_cargo_item:rice-deducted",
		tool: "get_cargo_item",
		args: (ctx) => ({ itemId: ctx.ids.cargoRiceId }),
		maxBytes: 2_000,
		check: (data) => {
			expect(record(data).quantity).toBe(900);
		},
	},
	{
		id: "quick_eat_cargo:bad-date",
		tool: "quick_eat_cargo",
		args: (ctx) => ({
			cargoId: ctx.ids.cargoRiceId,
			quantity: 1,
			unit: "g",
			date: "2026-02-31",
			operationKey: key(12),
		}),
		maxBytes: 900,
		expectError: "invalid_input",
	},
	// Phase 2 (#11): move a Fuel entry to another day.
	{
		id: "update_diary_food:move-to-today",
		tool: "update_diary_food",
		args: (ctx) => ({
			intakeId: record(ctx.data("quick_eat_cargo:fuel-yesterday")).intakeId,
			name: "Whole milk",
			energyKcal: 128,
			proteinG: 6.6,
			carbsG: 9.6,
			fatG: 7.2,
			fuelDate: ctx.today,
			idempotencyKey: key(13),
			operationKey: key(14),
		}),
		maxBytes: 1_500,
		check: (data, ctx) => {
			const moved = record(data);
			const original = record(ctx.data("quick_eat_cargo:fuel-yesterday"));
			expect(moved.previousIntakeId).toBe(original.intakeId);
			expect(typeof moved.intakeId).toBe("string");
			expect(moved.intakeId).not.toBe(original.intakeId);
			expect(moved.fuelDate).toBe(ctx.today);
			expect(moved.replayed).toBe(false);
		},
	},
	{
		id: "get_nutrition_summary:after-move",
		tool: "get_nutrition_summary",
		args: (ctx) => ({ from: dayBefore(ctx.today), to: ctx.today }),
		maxBytes: 6_000,
		check: (data, ctx) => {
			// Gone from yesterday, on today (the Manifest intake was cleared).
			expect(summaryDay(data, dayBefore(ctx.today))?.energyKcal ?? 0).toBe(0);
			expect(summaryDay(data, ctx.today)?.energyKcal).toBeCloseTo(128);
		},
	},
	{
		id: "update_diary_food:bad-date",
		tool: "update_diary_food",
		args: (ctx) => ({
			intakeId: record(ctx.data("update_diary_food:move-to-today")).intakeId,
			name: "Whole milk",
			energyKcal: 128,
			proteinG: 6.6,
			carbsG: 9.6,
			fatG: 7.2,
			fuelDate: "2026-02-31",
			idempotencyKey: key(15),
			operationKey: key(16),
		}),
		maxBytes: 900,
		expectError: "invalid_input",
	},
	{
		id: "update_diary_food:unknown-id",
		tool: "update_diary_food",
		args: (ctx) => ({
			intakeId: key(99),
			name: "Whole milk",
			energyKcal: 128,
			proteinG: 6.6,
			carbsG: 9.6,
			fatG: 7.2,
			fuelDate: ctx.today,
			idempotencyKey: key(17),
			operationKey: key(18),
		}),
		maxBytes: 1_000,
		expectError: "not_found",
	},
	// Phase 3 (#13): stock writes match exact names whatever the case,
	// accents, or spacing, and never apply an unrelated name. Milk is 800 ml
	// after Phase 2.
	{
		id: "adjust_cargo_item:case-and-spacing",
		tool: "adjust_cargo_item",
		args: () => ({ name: "  whole   MILK ", delta: -100 }),
		maxBytes: 1_200,
		freshRateWindow: true,
		check: (data, ctx) => {
			expect(data).toMatchObject({
				adjusted: true,
				id: ctx.ids.cargoMilkId,
				previousQuantity: 800,
				quantity: 700,
			});
		},
	},
	{
		id: "adjust_cargo_item:accents",
		tool: "adjust_cargo_item",
		// Composed accents; the row is stored decomposed.
		args: () => ({ name: "CRÈME FRAÎCHE", delta: -50 }),
		maxBytes: 1_200,
		check: (data, ctx) => {
			expect(data).toMatchObject({
				adjusted: true,
				id: ctx.ids.cargoCremeId,
				quantity: 150,
			});
		},
	},
	{
		id: "adjust_cargo_item:different-food",
		tool: "adjust_cargo_item",
		args: () => ({ name: "oat milk", delta: -1 }),
		maxBytes: 1_000,
		expectError: "not_found",
	},
	{
		id: "get_cargo_item:milk-after-adjust",
		tool: "get_cargo_item",
		args: (ctx) => ({ itemId: ctx.ids.cargoMilkId }),
		maxBytes: 2_000,
		check: (data) => {
			// Only the exact-name adjust changed it; "oat milk" did not.
			expect(record(data).quantity).toBe(700);
		},
	},
	// #13 follow-up: names resolve against the pantry before vectors, and a
	// clear winner applies even when scores are bunched. The Vectorize stub
	// (vector-stub.ts) returns the live 1.11.47 scores for these names.
	{
		id: "adjust_cargo_item:egg-not-honey",
		tool: "adjust_cargo_item",
		// Honey 0.950, Free range eggs 0.989: the old 0.1 gap asked here.
		args: () => ({ name: "egg", delta: -1 }),
		maxBytes: 1_200,
		check: (data, ctx) => {
			expect(data).toMatchObject({
				adjusted: true,
				id: ctx.ids.cargoEggsId,
				previousQuantity: 12,
				quantity: 11,
			});
		},
	},
	{
		id: "adjust_cargo_item:butter-not-peanut-butter",
		tool: "adjust_cargo_item",
		// E2E peanut butter 0.954, Unsalted butter 0.993.
		args: () => ({ name: "butter", delta: -50 }),
		maxBytes: 1_200,
		check: (data, ctx) => {
			expect(data).toMatchObject({
				adjusted: true,
				id: ctx.ids.cargoButterId,
				previousQuantity: 250,
				quantity: 200,
			});
		},
	},
	{
		id: "adjust_cargo_item:asks-sorted-with-reason",
		tool: "adjust_cargo_item",
		// Unsalted butter 0.96 is top but is not peanut butter, so ask. The
		// index returns the rows lowest score first.
		args: () => ({ name: "peanut butter", delta: -10 }),
		maxBytes: 1_800,
		check: (data, ctx) => {
			const reply = record(data);
			expect(reply).toMatchObject({
				adjusted: false,
				requiresDisambiguation: true,
				reason: "name_disagrees",
			});
			const candidates = reply.candidates as Row[];
			expect(candidates.map((row) => row.id)).toEqual([
				ctx.ids.cargoButterId,
				ctx.ids.cargoPeanutButterId,
			]);
			expect(candidates.map((row) => row.matchScore)).toEqual([0.96, 0.95]);
			expect(reply.note).toContain("The top pantry match");
			expect(reply.note).not.toContain("Multiple");
		},
	},
	{
		id: "add_cargo_item:kimchi",
		tool: "add_cargo_item",
		// Impossible label values are saved but flagged.
		args: () => ({
			name: "E2E kimchi",
			quantity: 300,
			unit: "g",
		}),
		maxBytes: 3_000,
		check: (data) => {
			const item = record(record(data).item);
			expect(item.name).toBe("E2E kimchi");
			expect(item.quantity).toBe(300);
			// nutrition-engine is off here, so no snapshot and no warnings.
			// The per-100 g warnings are checked on the seeded Honey row.
			expect(item).not.toHaveProperty("nutritionWarnings");
		},
	},
	{
		id: "adjust_cargo_item:just-added-exact-name",
		tool: "adjust_cargo_item",
		// The new line is never indexed in this suite, and the stub returns
		// Honey 0.95 for this name. The pantry lookup runs first and wins.
		args: () => ({ name: "e2e KIMCHI", delta: -100 }),
		maxBytes: 1_200,
		check: (data, ctx) => {
			const added = record(record(ctx.data("add_cargo_item:kimchi")).item);
			expect(data).toMatchObject({
				adjusted: true,
				id: added.id,
				previousQuantity: 300,
				quantity: 200,
			});
		},
	},
	{
		id: "get_cargo_item:honey-untouched",
		tool: "get_cargo_item",
		args: (ctx) => ({ itemId: ctx.ids.cargoHoneyId }),
		// 2418 B: snapshot plus three per-100 g warnings.
		maxBytes: 3_000,
		check: (data) => {
			const honey = record(data);
			expect(honey.quantity).toBe(340);
			expect(warningCodes(honey)).toEqual(PER100G_CODES);
		},
	},
	// Phase 3 (#14): a Meal with no ingredients is not "100% cookable".
	{
		id: "match_meals:strict-skips-empty",
		tool: "match_meals",
		args: () => ({ mode: "strict" }),
		maxBytes: 1_500,
		check: (data, ctx) => {
			const ids = rows(data).map((row) => row.mealId);
			expect(ids).not.toContain(ctx.ids.mealEmptyId);
		},
	},
	{
		id: "match_meals:delta-empty-last",
		tool: "match_meals",
		args: () => ({ mode: "delta", minMatch: 0, limit: 10 }),
		maxBytes: 9_000,
		check: (data, ctx) => {
			const list = rows(data);
			const last = list[list.length - 1];
			expect(last).toMatchObject({
				mealId: ctx.ids.mealEmptyId,
				needsIngredients: true,
				canMake: false,
				matchPercentage: 0,
			});
			for (const row of list.slice(0, -1)) {
				expect(row).not.toHaveProperty("needsIngredients");
			}
			// #16 on the same read: the imported chili is flagged.
			const chili = list.find((row) => row.mealId === ctx.ids.mealChiliId);
			expect(warningCodes(chili)).toEqual([
				"low_coverage",
				"unmatched_ingredients",
				"servings_default_high_kcal",
				"salt_without_sodium",
			]);
		},
	},
	{
		id: "propose_manifest_plan:no-empty-meals",
		tool: "propose_manifest_plan",
		args: () => ({ daysAhead: 7, minMatch: 0 }),
		maxBytes: 4_000,
		check: (data, ctx) => {
			const plan = record(data);
			const proposed = plan.proposed as Row[];
			expect(proposed.length).toBeGreaterThan(0);
			expect(proposed.map((row) => row.mealId)).not.toContain(
				ctx.ids.mealEmptyId,
			);
			// Names, not ids (#14 follow-up).
			expect(plan.skippedNoIngredients).toEqual(["E2E empty meal"]);
			expect(plan.skippedNoIngredientsCount).toBe(1);
		},
	},
	// Phase 3 (#16): reads flag numbers that look wrong, values unchanged.
	{
		id: "get_meal:nutrition-warnings",
		tool: "get_meal",
		args: (ctx) => ({ mealId: ctx.ids.mealChiliId }),
		maxBytes: 6_500,
		check: (data) => {
			const meal = record(data);
			expect(warningCodes(meal)).toEqual([
				"low_coverage",
				"unmatched_ingredients",
				"servings_default_high_kcal",
				"salt_without_sodium",
			]);
			const [, unmatched] = meal.nutritionWarnings as Warning[];
			// Salt has negligible calories, so only the beans are listed.
			expect(unmatched?.message).toBe(
				"No nutrition match for kidney beans; they add nothing to these numbers.",
			);
			expect(record(record(meal.nutrition).perServing).energyKcal).toBe(2400);
		},
	},
	{
		id: "get_meal:no-warnings",
		tool: "get_meal",
		// Pancakes have no nutrition snapshot, so there is nothing to flag.
		args: (ctx) => ({ mealId: ctx.ids.mealPancakesId }),
		maxBytes: 4_500,
		check: (data) => {
			expect(record(data)).not.toHaveProperty("nutritionWarnings");
		},
	},
	{
		id: "list_meals:nutrition-warnings",
		tool: "list_meals",
		args: () => ({}),
		maxBytes: 5_000,
		check: (data, ctx) => {
			const chili = rows(data).find((row) => row.id === ctx.ids.mealChiliId);
			// The lines are read for the checks even though they are not returned.
			expect(chili).not.toHaveProperty("ingredients");
			expect(warningCodes(chili)).toEqual([
				"low_coverage",
				"unmatched_ingredients",
				"servings_default_high_kcal",
				"salt_without_sodium",
			]);
		},
	},
	{
		id: "get_cargo_item:serving-is-whole-jar",
		tool: "get_cargo_item",
		args: (ctx) => ({ itemId: ctx.ids.cargoPeanutButterId }),
		maxBytes: 3_000,
		check: (data) => {
			const item = record(data);
			// Chef 1.12.0 item 8: typed per-100 g values on a kg item, so the
			// server itself set perServing to the whole jar. That is not a
			// mistake to flag, and the reply says perServing is the package.
			expect(warningCodes(item)).toEqual([]);
			expect(record(record(item.nutrition).perServing).energyKcal).toBe(5880);
			expect(record(item.nutrition).serving).toMatchObject({
				basis: "package_total",
				grams: 1000,
			});
			// "butter" and "peanut butter" above did not touch the jar.
			expect(item.quantity).toBe(1);
		},
	},
	{
		id: "list_inventory:serving",
		tool: "list_inventory",
		args: () => ({ nameContains: "peanut butter" }),
		maxBytes: 2_500,
		check: (data, ctx) => {
			// Carry-over item 4: the same serving block get_cargo_item returns.
			const jar = rows(data).find(
				(row) => row.id === ctx.ids.cargoPeanutButterId,
			);
			const fromItem = record(
				record(ctx.data("get_cargo_item:serving-is-whole-jar")).nutrition,
			);
			expect(fromItem.serving).toBeTruthy();
			expect(record(jar?.nutrition).serving).toEqual(fromItem.serving);
			// Carry-over item 7: a per_100g basis always has perServing.
			for (const row of rows(ctx.data("list_inventory"))) {
				const nutrition = row.nutrition as Row | undefined;
				if (record(nutrition?.serving ?? {}).basis === "per_100g") {
					expect(nutrition?.perServing, String(row.name)).toBeTruthy();
				}
			}
		},
	},
	{
		id: "log_diary_food:big-entry",
		tool: "log_diary_food",
		args: (ctx) => ({
			name: "E2E whole tray bake",
			energyKcal: 1800,
			proteinG: 90,
			carbsG: 150,
			fatG: 80,
			amount: 2000,
			unit: "g",
			manifestDate: daysBefore(ctx.today, 2),
			fuelDate: daysBefore(ctx.today, 2),
			idempotencyKey: key(30),
			operationKey: key(31),
		}),
		maxBytes: 1_500,
	},
	{
		id: "list_nutrition_intakes:nutrition-warnings",
		tool: "list_nutrition_intakes",
		args: (ctx) => ({
			from: daysBefore(ctx.today, 2),
			to: daysBefore(ctx.today, 2),
		}),
		maxBytes: 3_200,
		check: (data) => {
			const items = record(data).items as Row[];
			expect(items).toHaveLength(1);
			expect(items[0]).toMatchObject({
				mealName: "E2E whole tray bake",
				energyKcal: 1800,
			});
			expect(warningCodes(items[0])).toEqual([
				"high_kcal_entry",
				"high_portion_mass",
			]);
		},
	},
	// #33: nutrition accuracy. nutrition-engine is off in this suite, so these
	// cases cover validation, reply shape and ordering; the numbers themselves
	// are covered by unit tests.
	{
		id: "search_ingredients:sorted-with-reason",
		tool: "search_ingredients",
		freshRateWindow: true,
		// Stub: E2E peanut butter 0.95, Unsalted butter 0.96 (index order).
		args: () => ({ query: "peanut butter" }),
		maxBytes: 4_000,
		check: (data, ctx) => {
			const matches = record(data).matches as Row[];
			expectClassOrder(matches);
			// v1.13.1 finding 2: class first. The contained-name line leads and
			// is the only cookMatch, though the butter vector hit (0.96)
			// outscores it: that score disagrees by name.
			expect(matches.map((row) => row.id)).toEqual([
				ctx.ids.cargoPeanutButterId,
				ctx.ids.cargoButterId,
			]);
			expect(matches[0]).toMatchObject({
				cookMatch: true,
				matchType: "contained_name",
				reason: "contained_name",
			});
			expect(matches[1]).toMatchObject({
				matchScore: 0.96,
				cookMatch: false,
				matchType: "name_disagrees",
				reason: "name_disagrees",
			});
		},
	},
	{
		id: "search_ingredients:exact-first",
		tool: "search_ingredients",
		// Stub returns Honey 0.95 for this name; the pantry's exact name leads.
		args: () => ({ query: "e2e KIMCHI" }),
		maxBytes: 4_000,
		check: (data, ctx) => {
			const matches = record(data).matches as Row[];
			const added = record(record(ctx.data("add_cargo_item:kimchi")).item);
			expect(matches[0]).toMatchObject({
				id: added.id,
				matchScore: 1,
				cookMatch: true,
				reason: "exact_name",
			});
			expect(matches[1]).toMatchObject({
				id: ctx.ids.cargoHoneyId,
				cookMatch: false,
				reason: "name_disagrees",
			});
		},
	},
	{
		id: "add_cargo_item:flat-nutrition-aliases",
		tool: "add_cargo_item",
		// Label values per 100 ml, two of them under aliases.
		args: (ctx) => ({
			name: "E2E oat drink",
			quantity: 1,
			unit: "l",
			expiresAt: daysBefore(ctx.today, -10),
			nutrition: { calories: 46, protein: 1, fatG: 1.5, carbsG: 6.7 },
		}),
		maxBytes: 2_000,
		check: (data, ctx, envelope) => {
			const item = record(record(data).item);
			expect(item.name).toBe("E2E oat drink");
			expect(String(item.expiresAt)).toContain(daysBefore(ctx.today, -10));
			expect(
				(envelope.warnings ?? []).some((w) => w.includes("calories")),
			).toBe(true);
		},
	},
	{
		id: "add_cargo_item:per-serving-rejected",
		tool: "add_cargo_item",
		args: () => ({
			name: "E2E oat drink 2",
			quantity: 1,
			unit: "l",
			nutrition: {
				perServing: { energyKcal: 115, proteinG: 2.5, fatG: 3.8, carbG: 17 },
			},
		}),
		expectError: "invalid_input",
		maxBytes: 1_500,
		check: (_data, _ctx, envelope) => {
			expect(envelope.error?.message).toContain("perServing");
			expect(
				(envelope.error as { details?: { field?: string } }).details?.field,
			).toBe("nutrition.perServing");
		},
	},
	{
		id: "add_cargo_item:missing-macro-named",
		tool: "add_cargo_item",
		args: () => ({
			name: "E2E oat drink 3",
			quantity: 1,
			unit: "l",
			nutrition: { energyKcal: 46, proteinG: 1, fatG: 1.5 },
		}),
		expectError: "invalid_input",
		maxBytes: 1_500,
		check: (_data, _ctx, envelope) => {
			expect(
				(envelope.error as { details?: { field?: string } }).details?.field,
			).toBe("nutrition.carbsG");
		},
	},
	{
		id: "update_cargo_item:nutrition-null-clears",
		tool: "update_cargo_item",
		args: (ctx) => ({
			itemId: record(
				record(ctx.data("add_cargo_item:flat-nutrition-aliases")).item,
			).id,
			nutrition: null,
		}),
		maxBytes: 1_500,
		check: (data) => {
			expect(record(data)).not.toHaveProperty("nutrition");
		},
	},
	{
		id: "update_cargo_item:bad-expiry-named",
		tool: "update_cargo_item",
		args: (ctx) => ({
			itemId: record(
				record(ctx.data("add_cargo_item:flat-nutrition-aliases")).item,
			).id,
			expiresAt: "next tuesday",
		}),
		expectError: "invalid_input",
		maxBytes: 1_500,
		check: (_data, _ctx, envelope) => {
			expect(
				(envelope.error as { details?: { field?: string } }).details?.field,
			).toBe("expiresAt");
		},
	},
	{
		id: "search_foods:shape",
		tool: "search_foods",
		args: () => ({ query: "whole milk" }),
		maxBytes: 4_000,
		check: (data) => {
			const candidates = record(data).candidates as Row[];
			expect(Array.isArray(candidates)).toBe(true);
			for (const candidate of candidates) {
				expect(candidate).toHaveProperty("fdcId");
				expect(candidate).toHaveProperty("complete");
			}
		},
	},
	{
		id: "set_nutrition_match:unknown-fdc",
		tool: "set_nutrition_match",
		args: (ctx) => ({
			itemId: record(
				record(ctx.data("add_cargo_item:flat-nutrition-aliases")).item,
			).id,
			fdcId: 999_999_999,
		}),
		expectError: "not_found",
		maxBytes: 1_500,
		check: (_data, _ctx, envelope) => {
			expect(
				(envelope.error as { details?: { field?: string } }).details?.field,
			).toBe("fdcId");
		},
	},
	{
		id: "update_meal:nutrition-override",
		tool: "update_meal",
		args: (ctx) => ({
			meal: {
				id: ctx.ids.mealPancakesId,
				name: "E2E pancakes",
				domain: "food",
				servings: 4,
				ingredients: [
					{ ingredientName: "flour", quantity: 250, unit: "g" },
					{ ingredientName: "whole milk", quantity: 300, unit: "ml" },
				],
				tags: [],
			},
			nutritionOverride: { energyKcal: 410, proteinG: 12, fatG: 9, carbsG: 68 },
		}),
		maxBytes: 3_000,
		check: (data) => {
			const nutrition = record(record(data).nutrition);
			expect(nutrition.source).toBe("meal_override");
			expect(record(nutrition.perServing).energyKcal).toBe(410);
		},
	},
	{
		id: "update_meal:nutrition-override-cleared",
		tool: "update_meal",
		args: (ctx) => ({
			meal: {
				id: ctx.ids.mealPancakesId,
				name: "E2E pancakes",
				domain: "food",
				servings: 4,
				ingredients: [
					{ ingredientName: "flour", quantity: 250, unit: "g" },
					{ ingredientName: "whole milk", quantity: 300, unit: "ml" },
				],
				tags: [],
			},
			nutritionOverride: null,
		}),
		maxBytes: 3_000,
		check: (data) => {
			const nutrition = record(data).nutrition as Row | undefined;
			expect(nutrition?.source).not.toBe("meal_override");
		},
	},
	{
		id: "update_meal:nutrition-override-bad-field",
		tool: "update_meal",
		args: (ctx) => ({
			meal: {
				id: ctx.ids.mealPancakesId,
				name: "E2E pancakes",
				domain: "food",
				servings: 4,
				ingredients: [],
				tags: [],
			},
			nutritionOverride: { energyKcal: 410, proteinG: 12, fatG: -1, carbG: 68 },
		}),
		expectError: "invalid_input",
		maxBytes: 1_500,
		check: (_data, _ctx, envelope) => {
			expect(
				(envelope.error as { details?: { field?: string } }).details?.field,
			).toBe("nutritionOverride.fatG");
		},
	},
	// 1.11.49 live-check gap 2: nutritionOverride inside `meal` was ignored.
	{
		id: "update_meal:nested-override",
		tool: "update_meal",
		freshRateWindow: true,
		args: (ctx) => ({
			meal: {
				id: ctx.ids.mealPancakesId,
				name: "E2E pancakes",
				domain: "food",
				servings: 4,
				ingredients: [
					{ ingredientName: "flour", quantity: 250, unit: "g" },
					{ ingredientName: "whole milk", quantity: 300, unit: "ml" },
				],
				tags: [],
				nutritionOverride: {
					energyKcal: 390,
					proteinG: 11,
					fatG: 8,
					carbsG: 66,
				},
			},
		}),
		maxBytes: 3_000,
		check: (data) => {
			const nutrition = record(record(data).nutrition);
			expect(nutrition.source).toBe("meal_override");
			expect(record(nutrition.perServing).energyKcal).toBe(390);
		},
	},
	{
		id: "update_meal:override-in-both-places",
		tool: "update_meal",
		args: (ctx) => ({
			meal: {
				id: ctx.ids.mealPancakesId,
				name: "E2E pancakes",
				domain: "food",
				servings: 4,
				ingredients: [
					{ ingredientName: "flour", quantity: 250, unit: "g" },
					{ ingredientName: "whole milk", quantity: 300, unit: "ml" },
				],
				tags: [],
				nutritionOverride: null,
			},
			nutritionOverride: { energyKcal: 390, proteinG: 11, fatG: 8, carbsG: 66 },
		}),
		expectError: "invalid_input",
		maxBytes: 1_500,
		check: (_data, _ctx, envelope) => {
			expect(
				(envelope.error as { details?: { field?: string } }).details?.field,
			).toBe("meal.nutritionOverride");
		},
	},
	{
		id: "update_meal:nested-override-cleared",
		tool: "update_meal",
		args: (ctx) => ({
			meal: {
				id: ctx.ids.mealPancakesId,
				name: "E2E pancakes",
				domain: "food",
				servings: 4,
				ingredients: [
					{ ingredientName: "flour", quantity: 250, unit: "g" },
					{ ingredientName: "whole milk", quantity: 300, unit: "ml" },
				],
				tags: [],
				nutritionOverride: null,
			},
		}),
		maxBytes: 3_000,
		check: (data) => {
			// The clear reply always carries the nutrition block. nutrition-engine
			// is off in this suite, so the recomputed value is null here.
			expect(record(data)).toHaveProperty("nutrition");
			const nutrition = record(data).nutrition as Row | null;
			expect(nutrition?.source).not.toBe("meal_override");
		},
	},
	// v1.13.1 finding 5: update_meal returns the warnings get_meal would.
	{
		id: "update_meal:nutrition-warnings",
		tool: "update_meal",
		freshRateWindow: true,
		args: (ctx) => ({
			meal: {
				id: ctx.ids.mealPancakesId,
				name: "E2E pancakes",
				domain: "food",
				servings: 1,
				ingredients: [
					{ ingredientName: "flour", quantity: 250, unit: "g" },
					{ ingredientName: "whole milk", quantity: 300, unit: "ml" },
				],
				tags: [],
			},
			nutritionOverride: {
				energyKcal: 2400,
				proteinG: 60,
				fatG: 80,
				carbsG: 360,
			},
		}),
		maxBytes: 3_000,
		check: (data) => {
			expect(warningCodes(record(data))).toContain(
				"servings_default_high_kcal",
			);
		},
	},
	{
		id: "update_meal:nutrition-warnings-reset",
		tool: "update_meal",
		args: (ctx) => ({
			meal: {
				id: ctx.ids.mealPancakesId,
				name: "E2E pancakes",
				domain: "food",
				servings: 4,
				ingredients: [
					{ ingredientName: "flour", quantity: 250, unit: "g" },
					{ ingredientName: "whole milk", quantity: 300, unit: "ml" },
				],
				tags: [],
			},
			nutritionOverride: null,
		}),
		maxBytes: 3_000,
		check: (data) => {
			expect(warningCodes(record(data))).not.toContain(
				"servings_default_high_kcal",
			);
		},
	},
	// 1.11.49 live-check gap 4: "120" was silently coerced to 120.
	{
		id: "add_cargo_item:quoted-number-named",
		tool: "add_cargo_item",
		args: () => ({
			name: "E2E oat drink 4",
			quantity: 1,
			unit: "l",
			nutrition: { energyKcal: "46", proteinG: 1, fatG: 1.5, carbG: 6.7 },
		}),
		expectError: "invalid_input",
		maxBytes: 1_500,
		check: (_data, _ctx, envelope) => {
			expect(
				(envelope.error as { details?: { field?: string } }).details?.field,
			).toBe("nutrition.energyKcal");
			expect(envelope.error?.message).toContain('not the string "46"');
		},
	},
	// Phase 4 (#9): shared Supply docking. Vectorize never runs here, so this
	// covers the exact-name merge, a new line, and the per-item reply. The
	// linked-item and similar-name rules are covered by the SQLite tests.
	{
		id: "add_supply_item:dock-kimchi",
		tool: "add_supply_item",
		args: () => ({ name: "e2e kimchi", quantity: 100, unit: "g" }),
		maxBytes: 1_000,
	},
	{
		id: "add_supply_item:dock-new-line",
		tool: "add_supply_item",
		args: () => ({ name: "E2E rye flakes", quantity: 500, unit: "g" }),
		maxBytes: 1_000,
	},
	{
		id: "mark_supply_purchased_bulk:dock",
		tool: "mark_supply_purchased_bulk",
		args: (ctx) => ({
			itemIds: [
				record(ctx.data("add_supply_item:dock-kimchi")).id,
				record(ctx.data("add_supply_item:dock-new-line")).id,
			],
		}),
		maxBytes: 1_500,
		check: (data) => {
			expect(record(data).updated).toBe(2);
		},
	},
	{
		id: "complete_supply_list:dock",
		tool: "complete_supply_list",
		args: () => ({ confirm: true }),
		maxBytes: 3_000,
		check: (data, ctx) => {
			const reply = record(data);
			expect(reply.summary).toEqual({ updated: 1, created: 1 });
			const items = reply.items as Row[];
			const kimchi = record(record(ctx.data("add_cargo_item:kimchi")).item);
			expect(items).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						name: "e2e kimchi",
						status: "merged",
						matchedBy: "exact_name",
						mergedInto: { id: kimchi.id, name: "E2E kimchi" },
					}),
					expect.objectContaining({
						name: "E2E rye flakes",
						status: "created",
					}),
				]),
			);
		},
	},
	{
		id: "get_cargo_item:kimchi-after-dock",
		tool: "get_cargo_item",
		args: (ctx) => ({
			itemId: record(record(ctx.data("add_cargo_item:kimchi")).item).id,
		}),
		maxBytes: 3_000,
		check: (data) => {
			// 300 g added, 100 g used by adjust_cargo_item, 100 g docked.
			expect(record(data).quantity).toBe(300);
		},
	},
	// Phase 5 / Chef 1.12.0 live check.
	{
		id: "add_supply_item:linked-milk",
		tool: "add_supply_item",
		freshRateWindow: true,
		args: (ctx) => ({
			name: "Milk refill",
			quantity: 500,
			unit: "ml",
			cargoId: ctx.ids.cargoMilkId,
		}),
		maxBytes: 1_000,
		check: (data, ctx) => {
			// Item 1: the line carries the Cargo link.
			expect(record(data).sourceCargoId).toBe(ctx.ids.cargoMilkId);
		},
	},
	{
		id: "add_supply_item:foreign-cargo",
		tool: "add_supply_item",
		args: () => ({ name: "Milk", cargoId: key(98) }),
		expectError: "not_found",
		maxBytes: 1_200,
		check: (_data, _ctx, envelope) => {
			expect(
				(envelope.error as { details?: { field?: string } }).details?.field,
			).toBe("cargoId");
		},
	},
	{
		id: "add_supply_item:contained-milk",
		tool: "add_supply_item",
		args: () => ({ name: "milk", quantity: 1, unit: "l" }),
		maxBytes: 1_000,
	},
	{
		id: "add_supply_item:rice-vinegar",
		tool: "add_supply_item",
		args: () => ({ name: "E2E rice vinegar", quantity: 250, unit: "ml" }),
		maxBytes: 1_000,
	},
	{
		id: "add_supply_item:left-on-list",
		tool: "add_supply_item",
		args: () => ({ name: "E2E saffron", quantity: 1, unit: "g" }),
		maxBytes: 1_000,
	},
	{
		id: "mark_supply_purchased_bulk:phase5",
		tool: "mark_supply_purchased_bulk",
		args: (ctx) => ({
			itemIds: [
				record(ctx.data("add_supply_item:linked-milk")).id,
				record(ctx.data("add_supply_item:contained-milk")).id,
				record(ctx.data("add_supply_item:rice-vinegar")).id,
				record(ctx.data("add_supply_item:left-on-list")).id,
			],
		}),
		maxBytes: 1_500,
		check: (data) => {
			expect(record(data).updated).toBe(4);
		},
	},
	{
		id: "complete_supply_list:item-ids",
		tool: "complete_supply_list",
		args: (ctx) => ({
			confirm: true,
			// Item 12: only these; E2E saffron stays on the list.
			itemIds: [
				record(ctx.data("add_supply_item:linked-milk")).id,
				record(ctx.data("add_supply_item:contained-milk")).id,
				record(ctx.data("add_supply_item:rice-vinegar")).id,
			],
		}),
		maxBytes: 4_000,
		check: (data, ctx) => {
			const reply = record(data);
			expect(reply.docked).toBe(3);
			expect(reply.skippedItemIds).toEqual([]);
			const items = reply.items as Row[];
			const milk = { id: ctx.ids.cargoMilkId, name: "Whole milk" };
			expect(items).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						name: "Milk refill",
						matchedBy: "linked_item",
						mergedInto: milk,
					}),
					// Item 2: no vectors run here; the lexical tier docks it.
					expect.objectContaining({
						name: "milk",
						matchedBy: "contained_name",
						mergedInto: milk,
					}),
					// Items 3 and 4: Basmati rice is stocked, but this stays new,
					// and a created line says matchedBy: null.
					expect.objectContaining({
						name: "E2E rice vinegar",
						status: "created",
						matchedBy: null,
					}),
				]),
			);
		},
	},
	{
		id: "get_supply_list:saffron-left",
		tool: "get_supply_list",
		args: () => ({}),
		maxBytes: 8_000,
		check: (data) => {
			expect(JSON.stringify(data)).toContain("E2E saffron");
			expect(JSON.stringify(data)).not.toContain("E2E rice vinegar");
		},
	},
	{
		id: "search_ingredients:contained-milk",
		tool: "search_ingredients",
		args: () => ({ query: "milk" }),
		maxBytes: 3_000,
		check: (data, ctx) => {
			// Item 2: found by name even with no vector for it.
			const matches = record(data).matches as Row[];
			expect(matches[0]).toMatchObject({
				id: ctx.ids.cargoMilkId,
				reason: "contained_name",
				cookMatch: true,
			});
			expectClassOrder(matches);
			// Chef 1.12.1 F4: a contained_name hit is never scored 0.
			const score = Number(matches[0]?.matchScore);
			expect(score).toBeGreaterThanOrEqual(0.78);
			expect(score).toBeLessThan(1);
		},
	},
	{
		id: "list_nutrition_matches:shape",
		tool: "list_nutrition_matches",
		args: () => ({}),
		maxBytes: 3_000,
		check: (data) => {
			expect(Array.isArray(record(data).matches)).toBe(true);
		},
	},
	{
		id: "clear_nutrition_match:needs-confirm",
		tool: "clear_nutrition_match",
		args: () => ({ name: "Whole milk" }),
		expectError: "confirmation_required",
		maxBytes: 1_200,
	},
	// v1.13.1 finding 3: the two remove tools now take the confirm contract.
	{
		id: "remove_supply_item:needs-confirm",
		tool: "remove_supply_item",
		args: () => ({ itemId: key(90) }),
		expectError: "confirmation_required",
		maxBytes: 1_200,
	},
	{
		id: "remove_meal_plan_entry:needs-confirm",
		tool: "remove_meal_plan_entry",
		args: () => ({ entryId: key(91) }),
		expectError: "confirmation_required",
		maxBytes: 1_200,
	},
	{
		id: "remove_meal_plan_entry:confirmed",
		tool: "remove_meal_plan_entry",
		// Ran: no such entry, so not_found rather than the confirm reply.
		args: () => ({ entryId: key(91), confirm: true }),
		expectError: "not_found",
		maxBytes: 1_200,
	},
	{
		id: "update_diary_food:follow-old-id",
		tool: "update_diary_food",
		args: (ctx) => ({
			// #20: the first intakeId, replaced by the move above.
			intakeId: record(ctx.data("quick_eat_cargo:fuel-yesterday")).intakeId,
			name: "Whole milk",
			energyKcal: 130,
			proteinG: 6.6,
			carbsG: 9.6,
			fatG: 7.2,
			idempotencyKey: key(40),
			operationKey: key(41),
		}),
		maxBytes: 1_500,
		check: (data, ctx) => {
			const moved = record(ctx.data("update_diary_food:move-to-today"));
			const reply = record(data);
			expect(reply.fuelEntryId).toBe(moved.fuelEntryId);
			expect(reply.previousIntakeId).toBe(moved.intakeId);
			expect(reply.replayed).toBe(false);
		},
	},
	// Chef 1.12.1 live check (1.12.2 fix-up). nutrition-engine is off in this
	// suite, so nutrition hints (F2) are covered by the SQLite tests.
	{
		id: "add_supply_item:f1-zorbleflax",
		tool: "add_supply_item",
		freshRateWindow: true,
		args: () => ({ name: "E2E QA150 Zorbleflax", quantity: 1, unit: "unit" }),
		maxBytes: 1_000,
	},
	{
		id: "mark_supply_purchased_bulk:f1",
		tool: "mark_supply_purchased_bulk",
		args: (ctx) => ({
			itemIds: [record(ctx.data("add_supply_item:f1-zorbleflax")).id],
		}),
		maxBytes: 1_500,
	},
	{
		id: "complete_supply_list:f1-operation-key",
		tool: "complete_supply_list",
		args: (ctx) => ({
			confirm: true,
			itemIds: [record(ctx.data("add_supply_item:f1-zorbleflax")).id],
			operationKey: key(42),
		}),
		maxBytes: 3_000,
		check: (data) => {
			// F1: the key comes back, and this first dock is not a replay.
			const reply = record(data);
			expect(reply.operationKey).toBe(key(42));
			expect(reply.docked).toBe(1);
			expect(reply.replayed).toBeUndefined();
			expect((reply.items as Row[])[0]).toMatchObject({
				name: "E2E QA150 Zorbleflax",
				status: "created",
			});
		},
	},
	{
		id: "complete_supply_list:f1-replay",
		tool: "complete_supply_list",
		args: (ctx) => ({
			confirm: true,
			itemIds: [record(ctx.data("add_supply_item:f1-zorbleflax")).id],
			operationKey: key(42),
		}),
		maxBytes: 3_000,
		check: (data, ctx) => {
			// F1: a retry with the same key returns the first reply, docks nothing.
			const first = record(ctx.data("complete_supply_list:f1-operation-key"));
			const reply = record(data);
			expect(reply.replayed).toBe(true);
			expect(reply.operationKey).toBe(key(42));
			// Carry-over item 2: the first reply exactly, plus replayed.
			expect(reply).toEqual({ ...first, replayed: true });
		},
	},
	{
		id: "search_ingredients:f1-docked-once",
		tool: "search_ingredients",
		args: () => ({ query: "E2E QA150 Zorbleflax" }),
		maxBytes: 3_000,
		check: (data, ctx) => {
			const created = record(
				(
					record(ctx.data("complete_supply_list:f1-operation-key"))
						.items as Row[]
				)[0]?.created,
			);
			const matches = (record(data).matches as Row[]).filter(
				(row) => row.name === "E2E QA150 Zorbleflax",
			);
			expect(matches.map((row) => row.id)).toEqual([created.id]);
		},
	},
	{
		id: "get_supply_list:f5-source-cargo-id",
		tool: "get_supply_list",
		args: () => ({}),
		maxBytes: 8_000,
		check: (data) => {
			// F5: every row says which Cargo line it came from (or null).
			const items = record(data).items as Row[];
			expect(items.length).toBeGreaterThan(0);
			for (const item of items) {
				expect(item).toHaveProperty("sourceCargoId");
			}
		},
	},
];
