import { describe, expect, it } from "vitest";
import {
	mealHasRequiredIngredients,
	splitMealsNeedingIngredients,
} from "../meal-match-filter";

describe("mealHasRequiredIngredients (#14)", () => {
	it("is false for no ingredients or only optional ones", () => {
		expect(mealHasRequiredIngredients(undefined)).toBe(false);
		expect(mealHasRequiredIngredients(null)).toBe(false);
		expect(mealHasRequiredIngredients([])).toBe(false);
		expect(mealHasRequiredIngredients([{ isOptional: true }])).toBe(false);
	});

	it("is true when one ingredient is required", () => {
		expect(
			mealHasRequiredIngredients([{ isOptional: true }, { isOptional: false }]),
		).toBe(true);
		expect(mealHasRequiredIngredients([{ isOptional: null }])).toBe(true);
	});
});

describe("splitMealsNeedingIngredients (#14)", () => {
	it("keeps order on both sides", () => {
		const rows = [
			{ id: 1, meal: { ingredients: [] } },
			{ id: 2, meal: { ingredients: [{ isOptional: false }] } },
			{ id: 3, meal: { ingredients: [{ isOptional: true }] } },
			{ id: 4, meal: { ingredients: [{}] } },
		];
		const { ranked, needsIngredients } = splitMealsNeedingIngredients(rows);
		expect(ranked.map((row) => row.id)).toEqual([2, 4]);
		expect(needsIngredients.map((row) => row.id)).toEqual([1, 3]);
	});
});
