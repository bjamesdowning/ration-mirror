/**
 * Chef 1.12.1 F6: "QA150 rice" got no_nutrition. Every FTS word must match
 * and "qa150" is in no USDA name (prod NUTRITION_DB: `"qa150" "rice"` → 0
 * rows, `"rice"` → 450; the curated alias `rice` exists). The resolver now
 * retries once with test markers and pack sizes removed, high-confidence only.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
	coreFoodName,
	resolveFoodName,
} from "~/lib/nutrition/resolve-food.server";
import { createSqliteD1 } from "~/test/helpers/sqlite-d1";

const SCHEMA = readFileSync("nutrition-db/schema.sql", "utf8");

function riceDb(): Env {
	const { database, sqlite } = createSqliteD1();
	sqlite.exec(SCHEMA);
	sqlite.exec(`
		INSERT INTO food (fdc_id, description, data_type) VALUES
			(168877, 'Rice, white, long-grain, regular, raw, enriched', 'sr_legacy_food'),
			(171021, 'Vinegar, rice', 'sr_legacy_food');
		INSERT INTO food_nutrient (fdc_id, energy_kcal, protein_g, fat_g, carb_g) VALUES
			(168877, 365, 7.1, 0.7, 80),
			(171021, 18, 0, 0, 0.04);
		INSERT INTO food_alias (normalized_name, fdc_id, created_at) VALUES
			('rice', 168877, 0);
		INSERT INTO food_fts(food_fts) VALUES ('rebuild');
	`);
	return { NUTRITION_DB: database } as unknown as Env;
}

describe("coreFoodName (Chef 1.12.1 F6)", () => {
	it.each([
		["QA150 rice", "rice"],
		["qa150 Whole milk", "whole milk"],
		["rice 2kg", "rice"],
		["E2E test3 oats", "oats"],
	])("%s → %s", (name, core) => {
		expect(coreFoodName(name)).toBe(core);
	});

	it.each([["v8 juice"], ["7up"], ["Basmati rice"]])(
		"leaves %s alone",
		(name) => {
			const core = coreFoodName(name);
			expect(core === null || core === name.toLowerCase()).toBe(true);
		},
	);

	it("is null when only markers are left", () => {
		expect(coreFoodName("QA150 500g")).toBeNull();
	});
});

describe("resolveFoodName with a test marker (Chef 1.12.1 F6)", () => {
	it("matches QA150 rice to rice", async () => {
		const resolved = await resolveFoodName(riceDb(), "QA150 rice");
		expect(resolved?.fdcId).toBe(168877);
	});

	it("does not invent a match for an unknown word", async () => {
		expect(await resolveFoodName(riceDb(), "QA150 Zorbleflax")).toBeNull();
	});

	it("never turns rice vinegar into rice", async () => {
		const resolved = await resolveFoodName(riceDb(), "QA150 rice vinegar");
		expect(resolved?.fdcId).not.toBe(168877);
	});
});
