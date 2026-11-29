import { describe, expect, it } from "vitest";
import { computeMealNutrition } from "~/lib/nutrition/compute-meal-nutrition";
import type { NutrientValues } from "~/lib/nutrition/types";

const core = (energyKcal: number): NutrientValues => ({
	energyKcal,
	proteinG: 1,
	fatG: 1,
	carbG: 1,
	fiberG: null,
	sugarG: null,
	satFatG: null,
	sodiumMg: null,
	saltG: null,
});

/** 1.11.49 live-check gap 3: unknown nutrients became 0 at Meal level. */
describe("computeMealNutrition keeps unknown nutrients unknown", () => {
	it("leaves an optional nutrient null when no Ingredient knows it", () => {
		const result = computeMealNutrition(
			[
				{
					name: "flour",
					quantity: 100,
					unit: "g",
					nutrientsPer100g: core(364),
				},
				{ name: "sugar", quantity: 50, unit: "g", nutrientsPer100g: core(387) },
			],
			2,
		);
		expect(result.perServing.fiberG).toBeNull();
		expect(result.perServing.sugarG).toBeNull();
		expect(result.perServing.sodiumMg).toBeNull();
		expect(result.perServing.energyKcal).toBeCloseTo((364 + 387 / 2) / 2);
	});

	it("sums the known values when some Ingredients know a nutrient", () => {
		const result = computeMealNutrition(
			[
				{
					name: "oats",
					quantity: 100,
					unit: "g",
					nutrientsPer100g: { ...core(379), fiberG: 10 },
				},
				{
					name: "honey",
					quantity: 100,
					unit: "g",
					nutrientsPer100g: core(304),
				},
			],
			1,
		);
		expect(result.perServing.fiberG).toBe(10);
		expect(result.perServing.sugarG).toBeNull();
	});

	it("counts a known 0 as known", () => {
		const result = computeMealNutrition(
			[
				{
					name: "water",
					quantity: 100,
					unit: "g",
					nutrientsPer100g: { ...core(0), sodiumMg: 0 },
				},
			],
			1,
		);
		expect(result.perServing.sodiumMg).toBe(0);
		expect(result.perServing.saltG).toBeNull();
	});
});
