import { describe, expect, it } from "vitest";
import { agentCargoNutrition, cargoServingBasis } from "../nutrition-warnings";

const per100g = { energyKcal: 400, proteinG: 10, fatG: 20, carbG: 45 };

/** 1.11.49 live-check gap 6: perServing meant different things per source. */
describe("cargoServingBasis", () => {
	it("names a USDA household portion and its grams", () => {
		expect(
			cargoServingBasis({
				source: "usda",
				per100g,
				perServing: { energyKcal: 120, proteinG: 3, fatG: 6, carbG: 13.5 },
			}),
		).toEqual({ basis: "household_portion", grams: 30, description: null });
	});

	it("prefers the stored portion mass and description", () => {
		expect(
			cargoServingBasis({
				source: "usda",
				per100g,
				perServing: { energyKcal: 120 },
				mass: { grams: 30, portionDescription: "1 oz" },
			}),
		).toEqual({ basis: "household_portion", grams: 30, description: "1 oz" });
	});

	it("names one counted unit for typed per-100 g values with gramsPerUnit", () => {
		expect(
			cargoServingBasis({
				source: "user_override",
				per100g,
				perServing: { energyKcal: 1360, proteinG: 34, fatG: 68, carbG: 153 },
			}),
		).toEqual({ basis: "one_unit", grams: 340, description: null });
	});

	it("names a package total when there are no per-100 g values", () => {
		expect(
			cargoServingBasis({
				source: "user_override",
				per100g: null,
				perServing: { energyKcal: 5880 },
			}),
		).toEqual({ basis: "package_total", grams: null, description: null });
	});

	it("is null without perServing", () => {
		expect(
			cargoServingBasis({ source: "usda", per100g, perServing: null }),
		).toBeNull();
	});

	it("is added to the agent reply", () => {
		expect(
			agentCargoNutrition({
				source: "usda",
				confidence: 0.95,
				per100g,
				perServing: { energyKcal: 120 },
			}),
		).toMatchObject({
			matchQuality: "high",
			serving: { basis: "household_portion", grams: 30 },
		});
	});
});
