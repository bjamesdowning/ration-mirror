import { describe, expect, it } from "vitest";
import {
	cargoNutritionWarnings,
	intakeNutritionWarnings,
	mealNutritionWarnings,
	withNutritionWarnings,
} from "../nutrition-warnings";

const codes = (list: Array<{ code: string }>) => list.map((row) => row.code);

const ingredients = [
	{ ingredientName: "beef mince", isOptional: false, orderIndex: 0 },
	{ ingredientName: "kidney beans", isOptional: false, orderIndex: 1 },
	{ ingredientName: "salt", isOptional: false, orderIndex: 2 },
	{ ingredientName: "coriander", isOptional: true, orderIndex: 3 },
];

describe("mealNutritionWarnings (#16)", () => {
	it("flags low coverage, unmatched lines, servings 1, and salt", () => {
		const warnings = mealNutritionWarnings({
			nutrition: {
				perServing: { energyKcal: 2400, sodiumMg: null },
				coverage: 0.5,
				attributions: [{ ingredientIndex: 0 }],
			},
			nutritionStatus: "current",
			servings: 1,
			ingredients,
		});
		expect(codes(warnings)).toEqual([
			"low_coverage",
			"unmatched_ingredients",
			"servings_default_high_kcal",
			"salt_without_sodium",
		]);
		expect(warnings[0]?.message).toContain("50%");
		// Optional coriander is not listed.
		expect(warnings[1]?.message).toContain("kidney beans, salt;");
		expect(warnings[1]?.message).not.toContain("coriander");
	});

	it("lists only three unmatched names", () => {
		const many = ["a", "b", "c", "d", "e"].map((name, orderIndex) => ({
			ingredientName: name,
			orderIndex,
		}));
		const [warning] = mealNutritionWarnings({
			nutrition: { perServing: {}, coverage: 1, attributions: [] },
			servings: 4,
			ingredients: many,
		});
		expect(warning?.message).toContain("a, b, c and 2 more");
	});

	it("uses orderIndex, not array order, for attributions", () => {
		const warnings = mealNutritionWarnings({
			nutrition: {
				perServing: {},
				coverage: 1,
				attributions: [{ ingredientIndex: 0 }],
			},
			servings: 2,
			ingredients: [
				{ ingredientName: "second", orderIndex: 1 },
				{ ingredientName: "first", orderIndex: 0 },
			],
		});
		expect(warnings[0]?.message).toContain("No nutrition match for second");
	});

	it("skips coverage and ingredient checks while a recompute is pending", () => {
		const warnings = mealNutritionWarnings({
			nutrition: {
				perServing: { energyKcal: 2400, sodiumMg: 0 },
				coverage: 0.1,
				attributions: [],
			},
			nutritionStatus: "pending",
			servings: 1,
			ingredients,
		});
		expect(codes(warnings)).toEqual(["servings_default_high_kcal"]);
	});

	it("skips the unmatched check when an attribution is out of range", () => {
		const warnings = mealNutritionWarnings({
			nutrition: {
				perServing: { sodiumMg: 400 },
				coverage: 1,
				attributions: [{ ingredientIndex: 9 }],
			},
			servings: 2,
			ingredients,
		});
		expect(warnings).toEqual([]);
	});

	it("adds nothing for a Meal that looks right, or with no nutrition", () => {
		expect(
			mealNutritionWarnings({
				nutrition: {
					perServing: { energyKcal: 1400, sodiumMg: 900 },
					coverage: 0.85,
					attributions: [0, 1, 2].map((ingredientIndex) => ({
						ingredientIndex,
					})),
				},
				servings: 1,
				ingredients,
			}),
		).toEqual([]);
		expect(mealNutritionWarnings({ nutrition: null })).toEqual([]);
	});

	it("does not treat 'salted butter' as salt by substring, only the word", () => {
		const warnings = mealNutritionWarnings({
			nutrition: {
				perServing: { sodiumMg: 0 },
				coverage: 1,
				attributions: [{ ingredientIndex: 0 }],
			},
			servings: 2,
			ingredients: [{ ingredientName: "salted butter", orderIndex: 0 }],
		});
		expect(warnings).toEqual([]);
	});
});

describe("cargoNutritionWarnings (#16)", () => {
	it("flags a per-serving equal to the whole stock", () => {
		const warnings = cargoNutritionWarnings({
			name: "Peanut butter",
			quantity: 1,
			unit: "kg",
			nutrition: {
				per100g: { energyKcal: 588 },
				perServing: { energyKcal: 5900 },
			},
		});
		expect(codes(warnings)).toEqual(["per_serving_equals_stock"]);
		expect(warnings[0]?.message).toContain("1000 g");
	});

	it("ignores small packs and normal servings", () => {
		expect(
			cargoNutritionWarnings({
				name: "Peanut butter",
				quantity: 340,
				unit: "g",
				nutrition: {
					per100g: { energyKcal: 588 },
					perServing: { energyKcal: 1999 },
				},
			}),
		).toEqual([]);
		expect(
			cargoNutritionWarnings({
				name: "Peanut butter",
				quantity: 1,
				unit: "kg",
				nutrition: {
					per100g: { energyKcal: 588 },
					perServing: { energyKcal: 188 },
				},
			}),
		).toEqual([]);
	});

	it("flags salt with no sodium", () => {
		expect(
			codes(
				cargoNutritionWarnings({
					name: "Sea salt",
					quantity: 500,
					unit: "g",
					nutrition: { per100g: { energyKcal: 0, sodiumMg: 0 } },
				}),
			),
		).toEqual(["salt_without_sodium"]);
	});
});

describe("intakeNutritionWarnings (#16)", () => {
	it("flags kcal per serving and portion mass", () => {
		expect(
			codes(
				intakeNutritionWarnings({
					energyKcal: 1800,
					servings: 1,
					loggedAmount: 2,
					loggedUnit: "kg",
				}),
			),
		).toEqual(["high_kcal_entry", "high_portion_mass"]);
	});

	it("divides kcal by servings and ignores count units", () => {
		expect(
			intakeNutritionWarnings({
				energyKcal: 1800,
				servings: 2,
				loggedAmount: 3000,
				loggedUnit: "unit",
			}),
		).toEqual([]);
		expect(intakeNutritionWarnings({})).toEqual([]);
	});
});

describe("withNutritionWarnings", () => {
	it("adds the key only when there is a warning", () => {
		expect(withNutritionWarnings([])).toEqual({});
		expect(
			withNutritionWarnings([{ code: "low_coverage", message: "x" }]),
		).toEqual({ nutritionWarnings: [{ code: "low_coverage", message: "x" }] });
	});
});
