import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
	hasAnyCoreNutrient,
	searchFoodCandidates,
} from "~/lib/nutrition/resolve-food.server";
import { createSqliteD1 } from "~/test/helpers/sqlite-d1";

const SCHEMA = readFileSync("nutrition-db/schema.sql", "utf8");

async function nutritionDb() {
	const { database, sqlite } = createSqliteD1();
	sqlite.exec(SCHEMA);
	sqlite.exec(`
		INSERT INTO food (fdc_id, description, data_type) VALUES
			(1, 'Milk, whole, 3.25% milkfat', 'sr_legacy_food'),
			(2, 'Milk, whole', 'branded_food'),
			(3, 'Milk, whole, 3.25% milkfat, with added vitamin D', 'sr_legacy_food');
		INSERT INTO food_nutrient (fdc_id, energy_kcal, protein_g, fat_g, carb_g) VALUES
			(1, 61, 3.2, 3.3, 4.8),
			(2, NULL, NULL, NULL, NULL),
			(3, 61, NULL, 3.3, NULL);
		INSERT INTO food_fts(food_fts) VALUES ('rebuild');
	`);
	return database;
}

/** 1.11.49 live-check gap 5: all-null candidates were offered with matchScore 1. */
describe("searchFoodCandidates", () => {
	it("leaves out foods with no core macro at all", async () => {
		const env = { NUTRITION_DB: await nutritionDb() } as unknown as Env;
		const candidates = await searchFoodCandidates(env, "whole milk");
		const ids = candidates.map((c) => c.fdcId);
		expect(ids).not.toContain(2);
		expect(ids).toContain(1);
		// A partial food (some macros known) stays, so the caller can see it.
		expect(ids).toContain(3);
		for (const candidate of candidates) {
			expect(hasAnyCoreNutrient(candidate.per100g)).toBe(true);
		}
	});

	it("keeps the limit after dropping empty foods", async () => {
		const env = { NUTRITION_DB: await nutritionDb() } as unknown as Env;
		const candidates = await searchFoodCandidates(env, "whole milk", 1);
		expect(candidates).toHaveLength(1);
		expect(candidates[0]?.fdcId).not.toBe(2);
	});
});

describe("hasAnyCoreNutrient", () => {
	it("is false only when all four core macros are unknown", () => {
		const empty = {
			energyKcal: null,
			proteinG: null,
			fatG: null,
			carbG: null,
			fiberG: null,
			sugarG: null,
			satFatG: null,
			sodiumMg: null,
			saltG: null,
		};
		expect(hasAnyCoreNutrient(empty)).toBe(false);
		expect(hasAnyCoreNutrient({ ...empty, fiberG: 2 })).toBe(false);
		expect(hasAnyCoreNutrient({ ...empty, proteinG: 0 })).toBe(true);
	});
});
