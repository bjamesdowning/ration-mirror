/**
 * #33 area 2.5: a hand-set Meal nutrition override (update_meal
 * nutritionOverride) survives recompute until it is cleared.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSqliteD1 } from "~/test/helpers/sqlite-d1";

vi.mock("~/lib/feature-flags/flags.server", () => ({
	isFeatureEnabled: vi.fn(async () => true),
}));
const schedule = vi.fn(async (..._args: unknown[]) => ({
	mode: "async" as const,
}));
vi.mock("../recompute-outbox.server", () => ({
	scheduleMealNutritionRecompute: (...args: unknown[]) => schedule(...args),
}));

const { recomputeAndStoreMealNutrition, setMealNutritionOverride } =
	await import("../persist.server");

const open: Array<ReturnType<typeof createSqliteD1>["sqlite"]> = [];
afterEach(() => {
	for (const db of open.splice(0)) db.close();
	schedule.mockClear();
});

const PER_SERVING = {
	energyKcal: 540,
	proteinG: 32,
	fatG: 18,
	carbG: 61,
	fiberG: 7,
	sugarG: null,
	satFatG: null,
	sodiumMg: null,
	saltG: null,
};

function setup() {
	const { database, sqlite } = createSqliteD1();
	open.push(sqlite);
	sqlite.exec(`
CREATE TABLE meal (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  servings INTEGER DEFAULT 1,
  nutrition TEXT,
  nutrition_revision INTEGER NOT NULL DEFAULT 0,
  nutrition_computed_revision INTEGER NOT NULL DEFAULT 0,
  nutrition_status TEXT NOT NULL DEFAULT 'current',
  nutrition_updated_at INTEGER
);
CREATE TABLE meal_ingredient (
  id TEXT PRIMARY KEY, meal_id TEXT NOT NULL, cargo_id TEXT,
  ingredient_name TEXT NOT NULL, quantity REAL, unit TEXT, order_index INTEGER
);
INSERT INTO meal (id, organization_id, nutrition_revision) VALUES ('m1', 'org-1', 3);
`);
	const row = () =>
		sqlite
			.prepare(
				"SELECT nutrition, nutrition_status, nutrition_computed_revision FROM meal WHERE id = 'm1'",
			)
			.get() as {
			nutrition: string | null;
			nutrition_status: string;
			nutrition_computed_revision: number;
		};
	return { database, row };
}

const env = {} as Env;

describe("Meal nutrition override", () => {
	it("stores the per-serving values with source user_override", async () => {
		const { database, row } = setup();
		const stored = await setMealNutritionOverride(
			env,
			database,
			"m1",
			"org-1",
			PER_SERVING,
			{},
		);
		expect(stored?.source).toBe("user_override");
		const r = row();
		expect(JSON.parse(r.nutrition ?? "null").perServing.energyKcal).toBe(540);
		expect(r.nutrition_status).toBe("current");
		expect(r.nutrition_computed_revision).toBe(3);
	});

	it("recompute keeps the override instead of re-totalling Ingredients", async () => {
		const { database, row } = setup();
		await setMealNutritionOverride(
			env,
			database,
			"m1",
			"org-1",
			PER_SERVING,
			{},
		);
		const out = await recomputeAndStoreMealNutrition(
			env,
			database,
			"m1",
			"org-1",
			{},
		);
		expect(out?.source).toBe("user_override");
		expect(JSON.parse(row().nutrition ?? "null").perServing.energyKcal).toBe(
			540,
		);
	});

	it("null clears the override and queues a recompute", async () => {
		const { database, row } = setup();
		await setMealNutritionOverride(
			env,
			database,
			"m1",
			"org-1",
			PER_SERVING,
			{},
		);
		const out = await setMealNutritionOverride(
			env,
			database,
			"m1",
			"org-1",
			null,
			{},
		);
		expect(out).toBeNull();
		expect(row().nutrition).toBeNull();
		expect(schedule).toHaveBeenCalledTimes(1);
	});

	it("clearing a computed snapshot is a no-op", async () => {
		const { database } = setup();
		const out = await setMealNutritionOverride(
			env,
			database,
			"m1",
			"org-1",
			null,
			{},
		);
		expect(out).toBeNull();
		expect(schedule).not.toHaveBeenCalled();
	});

	it("rejects another Galley's Meal", async () => {
		const { database } = setup();
		await expect(
			setMealNutritionOverride(env, database, "m1", "org-2", PER_SERVING, {}),
		).rejects.toThrow("not_found");
	});
});
