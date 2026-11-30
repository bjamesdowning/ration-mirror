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

	it("names the whole stock for typed values on a g or ml item (Chef 1.12.0 item 8)", () => {
		// 1 l of milk: the server scaled perServing to the whole litre, so it
		// is not "one unit" and grams is the stock weight.
		expect(
			cargoServingBasis(
				{
					source: "user_override",
					per100g: { energyKcal: 61, proteinG: 3.2, fatG: 3.3, carbG: 4.8 },
					perServing: { energyKcal: 629, proteinG: 33, fatG: 34, carbG: 49 },
				},
				{ quantity: 1, unit: "l", name: "Whole milk" },
			),
		).toEqual({
			basis: "package_total",
			// Chef 1.12.1 F3: mass at milk density (1.03), plus the volume.
			grams: 1030,
			ml: 1000,
			description: null,
		});
		expect(
			cargoServingBasis(
				{
					source: "user_override",
					per100g,
					perServing: { energyKcal: 2000 },
				},
				{ quantity: 500, unit: "g", name: "Granola" },
			),
		).toEqual({ basis: "package_total", grams: 500, description: null });
	});

	it("keeps one_unit for counted items (Chef 1.12.0 item 8)", () => {
		expect(
			cargoServingBasis(
				{
					source: "user_override",
					per100g,
					perServing: { energyKcal: 1360, proteinG: 34, fatG: 68, carbG: 153 },
				},
				{ quantity: 3, unit: "unit", name: "Peanut butter jar" },
			),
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

	it("names per_100g for a USDA match with no household portion (Chef 1.12.1 F7)", () => {
		expect(
			cargoServingBasis({ source: "usda", per100g, perServing: null }),
		).toEqual({ basis: "per_100g", grams: 100, description: null });
		// Carry-over item 7: perServing is filled for this basis (100 g).
		expect(
			agentCargoNutrition({ source: "usda", per100g, perServing: null }),
		).toMatchObject({
			perServing: per100g,
			per100g,
			serving: { basis: "per_100g", grams: 100 },
		});
	});

	it("leaves a stored perServing alone on other bases (carry-over item 7)", () => {
		const perServing = { energyKcal: 120, proteinG: 3, fatG: 6, carbG: 13.5 };
		expect(
			agentCargoNutrition({ source: "usda", per100g, perServing }),
		).toMatchObject({ perServing, serving: { basis: "household_portion" } });
	});

	it("is null without perServing for typed values", () => {
		expect(
			cargoServingBasis({ source: "user_override", per100g, perServing: null }),
		).toBeNull();
	});

	it("reports ml for ml stock and none for g stock (Chef 1.12.1 F3)", () => {
		expect(
			cargoServingBasis(
				{ source: "user_override", per100g, perServing: { energyKcal: 1 } },
				{ quantity: 250, unit: "ml", name: "Oat milk" },
			),
		).toMatchObject({ basis: "package_total", ml: 250 });
		expect(
			cargoServingBasis(
				{ source: "user_override", per100g, perServing: { energyKcal: 1 } },
				{ quantity: 500, unit: "g", name: "Granola" },
			),
		).not.toHaveProperty("ml");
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
