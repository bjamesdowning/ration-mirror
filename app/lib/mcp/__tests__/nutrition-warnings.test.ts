import { describe, expect, it } from "vitest";
import {
	agentMealNutrition,
	cargoMissingNutritionWarnings,
	cargoNutritionWarnings,
	intakeNutritionWarnings,
	isNegligibleCalorieIngredient,
	mealNutritionWarnings,
	NUTRITION_PENDING_STALE_MS,
	withDockNutritionHints,
	withNutritionWarnings,
} from "../nutrition-warnings";
import { compactMealNutrition } from "../response-profile";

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
		// Optional coriander is not listed; salt has negligible calories.
		expect(warnings[1]?.message).toContain("for kidney beans;");
		expect(warnings[1]?.message).not.toContain("salt");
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
	it("does not flag typed per-100 g values the server scaled to the stock (Chef 1.12.0 item 8)", () => {
		expect(
			cargoNutritionWarnings({
				name: "Peanut butter",
				quantity: 1,
				unit: "kg",
				nutrition: {
					source: "user_override",
					per100g: { energyKcal: 588 },
					perServing: { energyKcal: 5880 },
				},
			}),
		).toEqual([]);
	});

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

describe("negligible-calorie ingredients (#16 follow-up)", () => {
	it.each([
		"water",
		"Cold water",
		"salt",
		"a pinch of sea salt",
		"salt and pepper",
		"black pepper",
		"freshly ground black pepper",
		"baking powder",
		"baking soda",
		"bicarbonate of soda",
		"ground cumin",
		"smoked paprika",
		"dried oregano",
		"fresh basil leaves",
		"bay leaves",
		"cream of tartar",
		"vanilla extract",
	])("treats %s as negligible", (name) => {
		expect(isNegligibleCalorieIngredient(name)).toBe(true);
	});

	it.each([
		"pepper",
		"red pepper",
		"bell peppers",
		"sweet pepper",
		"ice cream",
		"coconut water",
		"salted butter",
		"kidney beans",
		"garlic",
		"",
	])("does not treat %s as negligible", (name) => {
		expect(isNegligibleCalorieIngredient(name)).toBe(false);
	});

	it("does not flag coverage when only negligible lines are unmatched", () => {
		const warnings = mealNutritionWarnings({
			nutrition: {
				perServing: { energyKcal: 400, sodiumMg: 300 },
				coverage: 0.3,
				attributions: [{ ingredientIndex: 0, grams: 300 }],
			},
			nutritionStatus: "current",
			servings: 4,
			ingredients: [
				{ ingredientName: "red lentils", orderIndex: 0 },
				{ ingredientName: "water", quantity: 700, unit: "ml", orderIndex: 1 },
				{ ingredientName: "salt", quantity: 1, unit: "tsp", orderIndex: 2 },
				{
					ingredientName: "ground cumin",
					quantity: 1,
					unit: "tsp",
					orderIndex: 3,
				},
			],
		});
		expect(warnings).toEqual([]);
	});

	it("takes negligible weight out of coverage when a real line is missing", () => {
		// 300 g matched of 1300 g: 700 ml water, 300 g carrots unmatched.
		const warnings = mealNutritionWarnings({
			nutrition: {
				perServing: { energyKcal: 400, sodiumMg: 300 },
				coverage: 300 / 1300,
				attributions: [{ ingredientIndex: 0, grams: 300 }],
			},
			nutritionStatus: "current",
			servings: 4,
			ingredients: [
				{ ingredientName: "red lentils", orderIndex: 0 },
				{ ingredientName: "water", quantity: 700, unit: "ml", orderIndex: 1 },
				{ ingredientName: "carrots", quantity: 300, unit: "g", orderIndex: 2 },
			],
		});
		expect(codes(warnings)).toEqual(["low_coverage", "unmatched_ingredients"]);
		// 300 / (1300 - 700) = 50%, not 23%.
		expect(warnings[0]?.message).toContain("50%");
		expect(warnings[0]?.message).toContain("not counting water");
		expect(warnings[1]?.message).toBe(
			"No nutrition match for carrots; they add nothing to these numbers.",
		);
	});

	it("clears low coverage once negligible weight is out", () => {
		// 900 g matched of 2000 g; 1000 ml water and 100 g carrots unmatched.
		const warnings = mealNutritionWarnings({
			nutrition: {
				perServing: { energyKcal: 400, sodiumMg: 300 },
				coverage: 0.45,
				attributions: [{ ingredientIndex: 0, grams: 900 }],
			},
			nutritionStatus: "current",
			servings: 4,
			ingredients: [
				{ ingredientName: "chickpeas", orderIndex: 0 },
				{ ingredientName: "water", quantity: 1, unit: "l", orderIndex: 1 },
				{ ingredientName: "carrots", quantity: 100, unit: "g", orderIndex: 2 },
			],
		});
		expect(codes(warnings)).toEqual(["unmatched_ingredients"]);
	});

	it("keeps the stored coverage when matched grams are unknown", () => {
		const warnings = mealNutritionWarnings({
			nutrition: {
				perServing: { energyKcal: 400, sodiumMg: 300 },
				coverage: 0.4,
				attributions: [{ ingredientIndex: 0 }],
			},
			nutritionStatus: "current",
			servings: 4,
			ingredients: [
				{ ingredientName: "chickpeas", orderIndex: 0 },
				{ ingredientName: "water", quantity: 1, unit: "l", orderIndex: 1 },
				{ ingredientName: "carrots", quantity: 100, unit: "g", orderIndex: 2 },
			],
		});
		expect(codes(warnings)).toEqual(["low_coverage", "unmatched_ingredients"]);
		expect(warnings[0]?.message).toContain("40%");
		// Grams are unknown, so nothing was taken out and the message says so.
		expect(warnings[0]?.message).not.toContain("not counting");
	});
});

describe("cargo per-100 g plausibility (#16 follow-up)", () => {
	const item = (per100g: Record<string, number>) => ({
		name: "Mystery spread",
		quantity: 200,
		unit: "g",
		nutrition: { source: "user_override", per100g },
	});

	it("flags 5000 kcal and 90/90/90 g per 100 g", () => {
		const warnings = cargoNutritionWarnings(
			item({ energyKcal: 5000, proteinG: 90, fatG: 90, carbG: 90 }),
		);
		expect(codes(warnings)).toEqual([
			"per100g_energy_too_high",
			"per100g_macros_over_100g",
			"per100g_energy_macro_mismatch",
		]);
		expect(warnings[0]?.message).toContain("5000 kcal per 100 g");
		expect(warnings[1]?.message).toContain("270 g per 100 g");
	});

	it("accepts real foods at the edges", () => {
		// Olive oil, sugar, peanut butter, whey isolate, cucumber.
		for (const per100g of [
			{ energyKcal: 884, proteinG: 0, fatG: 100, carbG: 0 },
			{ energyKcal: 387, proteinG: 0, fatG: 0, carbG: 100 },
			{ energyKcal: 588, proteinG: 25, fatG: 50, carbG: 20 },
			{ energyKcal: 370, proteinG: 90, fatG: 1, carbG: 2 },
			{ energyKcal: 15, proteinG: 0.7, fatG: 0.1, carbG: 3.6 },
		]) {
			expect(cargoNutritionWarnings(item(per100g))).toEqual([]);
		}
	});

	it("flags kcal that does not fit the macros", () => {
		const warnings = cargoNutritionWarnings(
			item({ energyKcal: 50, proteinG: 20, fatG: 20, carbG: 20 }),
		);
		expect(codes(warnings)).toEqual(["per100g_energy_macro_mismatch"]);
	});

	it("skips the macro checks when macros are missing", () => {
		expect(cargoNutritionWarnings(item({ energyKcal: 500 }))).toEqual([]);
	});

	it("does not call all-zero macros a mismatch (unknown on older rows)", () => {
		expect(
			cargoNutritionWarnings(
				item({ energyKcal: 250, proteinG: 0, fatG: 0, carbG: 0 }),
			),
		).toEqual([]);
	});
});

describe("withDockNutritionHints (Chef 1.12.0 item 10)", () => {
	it("adds nutritionWarnings to new lines that got no nutrition", () => {
		const out = withDockNutritionHints({
			docked: 2,
			items: [
				{
					name: "QA120 rice",
					status: "created",
					matchedBy: null,
					nutritionOutcome: { status: "no_nutrition", description: null },
				},
				{ name: "Milk", status: "merged", matchedBy: "exact_name" },
			],
		});
		expect(out.items[0]).toMatchObject({
			nutritionWarnings: [expect.objectContaining({ code: "no_nutrition" })],
		});
		expect(out.items[1]).not.toHaveProperty("nutritionWarnings");
	});

	it("leaves matched lines alone", () => {
		const items = [
			{
				status: "created",
				nutritionOutcome: {
					status: "matched" as const,
					matchQuality: "high",
					description: "Rice",
				},
			},
		];
		expect(withDockNutritionHints({ items }).items[0]).not.toHaveProperty(
			"nutritionWarnings",
		);
	});
});

describe("agentMealNutrition (Chef 1.12.0 item 6)", () => {
	const computed = {
		perServing: { energyKcal: 300 },
		coverage: 1,
		computedAt: "2026-11-29T15:00:00.000Z",
		attributions: [
			{ ingredientName: "Whole milk", source: "user_override", fdcId: null },
			{ ingredientName: "Oats", source: "usda", fdcId: 173904 },
		],
	};

	it("labels computed totals and Cargo-typed values apart from a Meal override", () => {
		expect(agentMealNutrition(computed)).toMatchObject({
			source: "computed",
			attributions: [
				{ ingredientName: "Whole milk", source: "cargo_user_values" },
				{ ingredientName: "Oats", source: "usda" },
			],
		});
	});

	it("names attribution units: contributionPerServing and gramsInRecipe (v1.13.1 finding 7)", () => {
		const out = agentMealNutrition({
			...computed,
			attributions: [
				{
					ingredientName: "Oats",
					source: "usda",
					grams: 200,
					contribution: { energyKcal: 380 },
				},
			],
		}) as { attributions: Array<Record<string, unknown>> };
		expect(out.attributions[0]).toEqual({
			ingredientName: "Oats",
			source: "usda",
			gramsInRecipe: 200,
			contributionPerServing: { energyKcal: 380 },
		});
	});

	it("labels a hand-set Meal override meal_override", () => {
		expect(
			agentMealNutrition({
				perServing: { energyKcal: 500 },
				coverage: 1,
				attributions: [],
				computedAt: "2026-11-29T15:00:00.000Z",
				source: "user_override",
			}),
		).toMatchObject({ source: "meal_override" });
	});

	it("is used by the compact Galley rows too", () => {
		expect(compactMealNutrition(computed)?.source).toBe("computed");
		expect(
			compactMealNutrition({ ...computed, source: "user_override" })?.source,
		).toBe("meal_override");
	});
});

describe("pending dock nutrition (Chef 1.12.1 F1/F2)", () => {
	it("a pending lookup warns nutrition_pending, then reads as no_nutrition once stale", () => {
		const now = 1_000_000;
		expect(
			cargoMissingNutritionWarnings(
				{ status: "pending", at: now - 1_000 },
				now,
			),
		).toEqual([expect.objectContaining({ code: "nutrition_pending" })]);
		expect(
			cargoMissingNutritionWarnings(
				{ status: "pending", at: now - NUTRITION_PENDING_STALE_MS - 1 },
				now,
			),
		).toEqual([expect.objectContaining({ code: "no_nutrition" })]);
	});

	it("the dock reply warns on a pending new line", () => {
		const reply = withDockNutritionHints({
			items: [{ status: "created", nutritionOutcome: { status: "pending" } }],
		});
		expect(reply.items[0]).toMatchObject({
			nutritionWarnings: [
				expect.objectContaining({ code: "nutrition_pending" }),
			],
		});
	});
});

describe("partial micronutrient totals (carry-over item 5)", () => {
	const attribution = (contribution: Record<string, number | null>) => ({
		ingredientIndex: 0,
		ingredientName: "x",
		fdcId: null,
		source: "usda",
		grams: 100,
		contribution,
	});

	it("flags fibre and sodium summed from only some Ingredients", () => {
		const warnings = mealNutritionWarnings({
			nutrition: {
				perServing: { energyKcal: 300, fiberG: 4, sodiumMg: 200 },
				coverage: 1,
				attributions: [
					attribution({ energyKcal: 100, fiberG: 4, sodiumMg: 200 }),
					attribution({ energyKcal: 100, fiberG: null, sodiumMg: null }),
					attribution({ energyKcal: 100, fiberG: 0, sodiumMg: null }),
				],
			},
			nutritionStatus: "current",
			servings: 2,
		});
		const partial = warnings.find((w) => w.code === "partial_micronutrients");
		expect(partial?.message).toBe(
			"Only some matched Ingredients have fibre (2 of 3) or sodium (1 of 3), so those totals are likely too low.",
		);
	});

	it("says nothing when every Ingredient knows them, or none does", () => {
		for (const attributions of [
			[
				attribution({ fiberG: 1, sodiumMg: 5 }),
				attribution({ fiberG: 2, sodiumMg: 0 }),
			],
			[attribution({ fiberG: null }), attribution({ fiberG: null })],
		]) {
			const warnings = mealNutritionWarnings({
				nutrition: {
					perServing: {
						energyKcal: 300,
						fiberG: attributions[0]?.contribution.fiberG ? 3 : null,
					},
					coverage: 1,
					attributions,
				},
				nutritionStatus: "current",
				servings: 2,
			});
			expect(warnings.map((w) => w.code)).not.toContain(
				"partial_micronutrients",
			);
		}
	});

	it("skips a hand-set Meal override and a stale snapshot", () => {
		const nutrition = {
			perServing: { energyKcal: 300, fiberG: 4 },
			coverage: 1,
			attributions: [attribution({ fiberG: 4 }), attribution({ fiberG: null })],
		};
		for (const input of [
			{ nutrition: { ...nutrition, source: "user_override" } },
			{ nutrition, nutritionStatus: "pending" },
		]) {
			expect(
				mealNutritionWarnings({ ...input, servings: 2 }).map((w) => w.code),
			).not.toContain("partial_micronutrients");
		}
	});
});
