import { describe, expect, it } from "vitest";
import { pickUpdateMealNutritionOverride } from "../cargo-nutrition-input";
import { mealNutritionWarnings } from "../nutrition-warnings";

const override = { energyKcal: 410, proteinG: 12, fatG: 9, carbG: 68 };

/** 1.11.49 live-check gap 2: a nested meal.nutritionOverride was ignored. */
describe("pickUpdateMealNutritionOverride", () => {
	it("uses the top-level override", () => {
		expect(pickUpdateMealNutritionOverride(override, undefined)).toEqual({
			kind: "top",
			raw: override,
		});
	});

	it("uses meal.nutritionOverride when the top level is omitted", () => {
		expect(pickUpdateMealNutritionOverride(undefined, override)).toEqual({
			kind: "nested",
			raw: override,
		});
		expect(pickUpdateMealNutritionOverride(undefined, null)).toEqual({
			kind: "nested",
			raw: null,
		});
	});

	it("refuses both at once", () => {
		expect(pickUpdateMealNutritionOverride(override, null)).toEqual({
			kind: "conflict",
		});
	});

	it("is a no-op when neither is sent", () => {
		expect(pickUpdateMealNutritionOverride(undefined, undefined)).toEqual({
			kind: "none",
			raw: undefined,
		});
	});
});

/** 1.11.49 live-check gap 2: false unmatched_ingredients while overridden. */
describe("mealNutritionWarnings with a hand-set override", () => {
	const ingredients = [
		{ ingredientName: "rolled oats", isOptional: false, orderIndex: 0 },
		{ ingredientName: "kidney beans", isOptional: false, orderIndex: 1 },
	];

	it("does not report unmatched Ingredients or low coverage", () => {
		const warnings = mealNutritionWarnings({
			nutrition: {
				source: "user_override",
				perServing: { energyKcal: 410, sodiumMg: null },
				coverage: 0,
				attributions: [],
			},
			nutritionStatus: "current",
			servings: 2,
			ingredients,
		});
		const codes = warnings.map((w) => w.code);
		expect(codes).not.toContain("unmatched_ingredients");
		expect(codes).not.toContain("low_coverage");
	});

	it("still reports them for computed nutrition", () => {
		const warnings = mealNutritionWarnings({
			nutrition: {
				perServing: { energyKcal: 410, sodiumMg: null },
				coverage: 0,
				attributions: [],
			},
			nutritionStatus: "current",
			servings: 2,
			ingredients,
		});
		expect(warnings.map((w) => w.code)).toContain("unmatched_ingredients");
	});
});
