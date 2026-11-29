/**
 * #33 area 2.4: a Cargo nutrition change must reach every Meal that uses it.
 * Before: an unordered 500-row sample of unlinked Ingredients plus a 50-Meal
 * cap silently skipped Meals in larger Galleys.
 */
import { afterEach, describe, expect, it } from "vitest";
import { createSqliteD1 } from "~/test/helpers/sqlite-d1";
import {
	findMealsAffectedByCargoNutrition,
	MAX_MEALS_RECOMPUTE_ON_CARGO_NUTRITION,
} from "../persist.server";

const open: Array<ReturnType<typeof createSqliteD1>["sqlite"]> = [];
afterEach(() => {
	for (const db of open.splice(0)) db.close();
});

function setup() {
	const { database, sqlite } = createSqliteD1();
	open.push(sqlite);
	sqlite.exec(`
CREATE TABLE meal (id TEXT PRIMARY KEY, organization_id TEXT NOT NULL);
CREATE TABLE meal_ingredient (
  id TEXT PRIMARY KEY,
  meal_id TEXT NOT NULL,
  cargo_id TEXT,
  ingredient_name TEXT NOT NULL
);`);
	let n = 0;
	const addMeal = (
		id: string,
		org: string,
		ingredients: Array<{ name: string; cargoId?: string }>,
	) => {
		sqlite.prepare("INSERT INTO meal VALUES (?, ?)").run(id, org);
		for (const ing of ingredients) {
			n += 1;
			sqlite
				.prepare("INSERT INTO meal_ingredient VALUES (?, ?, ?, ?)")
				.run(`mi-${n}`, id, ing.cargoId ?? null, ing.name);
		}
	};
	return { database, addMeal };
}

describe("findMealsAffectedByCargoNutrition", () => {
	it("finds linked, same-name and identity-key Meals; ignores other Galleys", async () => {
		const { database, addMeal } = setup();
		addMeal("m-linked", "org-1", [{ name: "Milk", cargoId: "cargo-milk" }]);
		addMeal("m-name", "org-1", [{ name: "whole milk" }]);
		addMeal("m-other", "org-1", [{ name: "Oat milk" }]);
		addMeal("m-foreign", "org-2", [{ name: "Whole milk" }]);
		const out = await findMealsAffectedByCargoNutrition(
			database,
			"org-1",
			"cargo-milk",
			"Whole Milk",
		);
		expect(out.mealIds).toEqual(["m-linked", "m-name"]);
		expect(out.truncated).toBe(false);
	});

	it("is not limited by a row sample: an identity-key match after 600 unrelated rows is found", async () => {
		const { database, addMeal } = setup();
		for (let i = 0; i < 600; i += 1) {
			addMeal(`m-${String(i).padStart(4, "0")}`, "org-1", [
				{ name: `Spice ${i}` },
			]);
		}
		addMeal("z-late", "org-1", [{ name: "Zucchini" }]);
		const out = await findMealsAffectedByCargoNutrition(
			database,
			"org-1",
			"cargo-z",
			"Courgette",
		);
		expect(out.mealIds).toEqual(["z-late"]);
	});

	it("queues more than 50 Meals and reports truncation past the cap", async () => {
		const { database, addMeal } = setup();
		const total = MAX_MEALS_RECOMPUTE_ON_CARGO_NUTRITION + 5;
		for (let i = 0; i < total; i += 1) {
			addMeal(`m-${String(i).padStart(4, "0")}`, "org-1", [{ name: "Eggs" }]);
		}
		const out = await findMealsAffectedByCargoNutrition(
			database,
			"org-1",
			"cargo-eggs",
			"Eggs",
		);
		expect(out.mealIds.length).toBe(MAX_MEALS_RECOMPUTE_ON_CARGO_NUTRITION);
		expect(out.mealIds.length).toBeGreaterThan(50);
		expect(out.truncated).toBe(true);
	});
});
