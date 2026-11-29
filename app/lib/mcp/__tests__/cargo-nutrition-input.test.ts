import { describe, expect, it } from "vitest";
import {
	McpCargoNutritionField,
	mcpNutritionToSnapshot,
	parseMcpCargoNutrition,
	parseMcpMealNutritionOverride,
	readMcpCargoNutrition,
} from "../cargo-nutrition-input";

const milk = { energyKcal: 60, proteinG: 3.2, fatG: 3.3, carbsG: 4.7 };

describe("parseMcpCargoNutrition", () => {
	it("accepts the four required macros and defaults micros to null", () => {
		const parsed = parseMcpCargoNutrition(milk);
		expect(parsed).toEqual({
			kind: "set",
			per100g: {
				energyKcal: 60,
				proteinG: 3.2,
				fatG: 3.3,
				carbG: 4.7,
				fiberG: null,
				sugarG: null,
				satFatG: null,
				sodiumMg: null,
				saltG: null,
			},
			gramsPerUnit: null,
			aliasesUsed: [],
		});
	});

	it("maps calories / protein / fat / carbs / carbsG aliases", () => {
		const parsed = parseMcpCargoNutrition({
			calories: 389,
			protein: 16.9,
			fat: 6.9,
			carbs: 66.3,
		});
		expect(parsed.kind).toBe("set");
		if (parsed.kind !== "set") return;
		expect(parsed.per100g).toMatchObject({
			energyKcal: 389,
			proteinG: 16.9,
			fatG: 6.9,
			carbG: 66.3,
		});
		expect(parsed.aliasesUsed).toEqual(["calories", "protein", "fat", "carbs"]);
		const carbsG = parseMcpCargoNutrition({ ...milk, carbsG: 5 });
		expect(carbsG.kind === "set" && carbsG.per100g.carbG).toBe(5);
		expect(carbsG.kind === "set" && carbsG.aliasesUsed).toEqual([]);
	});

	it("publishes carbsG and still accepts carbG as an alias (Chef 1.12.0 item 9)", () => {
		const legacy = parseMcpCargoNutrition({
			energyKcal: 60,
			proteinG: 3.2,
			fatG: 3.3,
			carbG: 4.7,
		});
		expect(legacy.kind === "set" && legacy.per100g.carbG).toBe(4.7);
		expect(legacy.kind === "set" && legacy.aliasesUsed).toEqual(["carbG"]);
		expect(
			parseMcpCargoNutrition({ energyKcal: 60, proteinG: 3.2, fatG: 3.3 }),
		).toMatchObject({ kind: "invalid", field: "nutrition.carbsG" });
	});

	it("rejects perServing and names the field", () => {
		expect(
			parseMcpCargoNutrition({ ...milk, perServing: { energyKcal: 137.4 } }),
		).toMatchObject({ kind: "invalid", field: "nutrition.perServing" });
	});

	it("names a missing or invalid macro", () => {
		expect(
			parseMcpCargoNutrition({ energyKcal: 60, fatG: 1, carbG: 1 }),
		).toMatchObject({ kind: "invalid", field: "nutrition.proteinG" });
		expect(parseMcpCargoNutrition({ ...milk, proteinG: -1 })).toMatchObject({
			kind: "invalid",
			field: "nutrition.proteinG",
		});
		expect(parseMcpCargoNutrition({ ...milk, fiberG: "lots" })).toMatchObject({
			kind: "invalid",
			field: "nutrition.fiberG",
		});
		expect(parseMcpCargoNutrition({ ...milk, protien: 3 })).toMatchObject({
			kind: "invalid",
			field: "nutrition.protien",
		});
	});

	it("null clears; legacy nested per100g is flattened; server keys ignored", () => {
		expect(parseMcpCargoNutrition(null)).toEqual({ kind: "clear" });
		const legacy = parseMcpCargoNutrition({
			source: "user_override",
			verified: true,
			per100g: { ...milk, fiberG: null },
		});
		expect(legacy.kind === "set" && legacy.per100g.energyKcal).toBe(60);
	});

	it("gramsPerUnit builds the per-unit block from per100g", () => {
		const parsed = parseMcpCargoNutrition({ ...milk, gramsPerUnit: 50 });
		if (parsed.kind !== "set") throw new Error("expected set");
		const snapshot = mcpNutritionToSnapshot(parsed);
		expect(snapshot.per100g?.energyKcal).toBe(60);
		expect(snapshot.perServing?.energyKcal).toBe(30);
		expect(snapshot.source).toBe("user_override");
	});
});

describe("McpCargoNutritionField (SDK-facing)", () => {
	it("never fails validation so the handler can name the field", () => {
		const bad = McpCargoNutritionField.safeParse({ proteinG: "x" });
		expect(bad.success).toBe(true);
		expect(readMcpCargoNutrition(bad.data)).toMatchObject({
			kind: "invalid",
			field: "nutrition.energyKcal",
		});
		const cleared = McpCargoNutritionField.safeParse(null);
		expect(readMcpCargoNutrition(cleared.data)).toEqual({ kind: "clear" });
	});
});

describe("parseMcpMealNutritionOverride", () => {
	it("accepts flat per-serving values with aliases", () => {
		const out = parseMcpMealNutritionOverride({
			calories: 540,
			protein: 32,
			fatG: 18,
			carbsG: 61,
		});
		expect(out).toMatchObject({
			kind: "set",
			perServing: { energyKcal: 540, proteinG: 32, fatG: 18, carbG: 61 },
		});
	});

	it("refuses a quoted number and names the field (no silent coercion)", () => {
		const out = parseMcpMealNutritionOverride({
			energyKcal: "120",
			proteinG: 3,
			fatG: 1,
			carbG: 20,
		});
		expect(out).toMatchObject({
			kind: "invalid",
			field: "nutritionOverride.energyKcal",
		});
		expect((out as { message: string }).message).toContain(
			'not the string "120"',
		);
	});

	it("null clears", () => {
		expect(parseMcpMealNutritionOverride(null)).toEqual({ kind: "clear" });
	});

	it("names the bad field", () => {
		expect(
			parseMcpMealNutritionOverride({
				energyKcal: 540,
				proteinG: 32,
				fatG: -1,
				carbG: 61,
			}),
		).toMatchObject({ kind: "invalid", field: "nutritionOverride.fatG" });
		expect(
			parseMcpMealNutritionOverride({ energyKcal: 540, proteinG: 32, fatG: 1 }),
		).toMatchObject({ kind: "invalid", field: "nutritionOverride.carbsG" });
		expect(
			parseMcpMealNutritionOverride({
				energyKcal: 1,
				proteinG: 1,
				fatG: 1,
				carbG: 1,
				gramsPerUnit: 30,
			}),
		).toMatchObject({
			kind: "invalid",
			field: "nutritionOverride.gramsPerUnit",
		});
	});
});
