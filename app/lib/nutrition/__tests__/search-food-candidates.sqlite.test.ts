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

/** Chef 1.12.0 item 7: every "whole milk" row scored 1.0 and dry forms led. */
describe("searchFoodCandidates ranking", () => {
	async function milkDb() {
		const { database, sqlite } = createSqliteD1();
		sqlite.exec(SCHEMA);
		sqlite.exec(`
			INSERT INTO food (fdc_id, description, data_type) VALUES
				(171265, 'Milk, whole, 3.25% milkfat, with added vitamin D', 'sr_legacy_food'),
				(171277, 'Milk, dry, whole, with added vitamin D', 'sr_legacy_food'),
				(170880, 'Milk, buttermilk, fluid, whole', 'sr_legacy_food'),
				(170882, 'Milk, powder, whole', 'sr_legacy_food');
			INSERT INTO food_nutrient (fdc_id, energy_kcal, protein_g, fat_g, carb_g) VALUES
				(171265, 61, 3.2, 3.3, 4.8),
				(171277, 496, 26, 27, 38),
				(170880, 62, 3.2, 3.3, 4.9),
				(170882, 496, 26, 27, 38);
			INSERT INTO food_fts(food_fts) VALUES ('rebuild');
		`);
		return { NUTRITION_DB: database } as unknown as Env;
	}

	it("puts fluid whole milk first and pushes dry, powder and buttermilk down", async () => {
		const candidates = await searchFoodCandidates(await milkDb(), "whole milk");
		expect(candidates[0]?.fdcId).toBe(171265);
		expect(
			candidates
				.map((c) => c.fdcId)
				.slice(1)
				.sort(),
		).toEqual([170880, 170882, 171277]);
		const [first, ...rest] = candidates;
		for (const other of rest) {
			expect(other.matchScore).toBeLessThan(first?.matchScore ?? 0);
		}
	});

	it("keeps a form the query asks for at the top", async () => {
		const candidates = await searchFoodCandidates(
			await milkDb(),
			"milk powder",
		);
		expect(candidates[0]?.fdcId).toBe(170882);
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
