import { describe, expect, it } from "vitest";
import {
	applyUserOverrideToSnapshot,
	cargoNutritionBasisLabel,
	formatCoveragePercent,
	getDisplayNutrients,
	isMealNutritionSnapshot,
	kcalToKj,
	nutritionPanelBasisSuffix,
	provenanceLabel,
} from "../panel-helpers";
import type { MealNutritionSnapshot, NutritionSnapshot } from "../types";

const cargoSnap: NutritionSnapshot = {
	source: "usda",
	confidence: 1,
	verified: true,
	per100g: {
		energyKcal: 52,
		proteinG: 0.3,
		fatG: 0.2,
		carbG: 14,
		fiberG: 2.4,
		sugarG: 10,
		satFatG: 0,
		sodiumMg: 1,
		saltG: 0,
	},
	perServing: {
		energyKcal: 95,
		proteinG: 0.5,
		fatG: 0.3,
		carbG: 25,
		fiberG: 4,
		sugarG: 19,
		satFatG: 0,
		sodiumMg: 2,
		saltG: 0,
	},
	fdcId: 9003,
	description: "Apples, raw",
};

const mealSnap: MealNutritionSnapshot = {
	perServing: {
		energyKcal: 95,
		proteinG: 0.5,
		fatG: 0.3,
		carbG: 25,
		fiberG: 4,
		sugarG: 19,
		satFatG: 0,
		sodiumMg: 2,
		saltG: 0,
	},
	coverage: 0.85,
	attributions: [],
	computedAt: "2026-08-09T00:00:00.000Z",
};

describe("kcalToKj", () => {
	it("multiplies by 4.184", () => {
		expect(kcalToKj(100)).toBeCloseTo(418.4);
	});
});

describe("provenanceLabel", () => {
	it("maps sources and blank", () => {
		expect(provenanceLabel("usda", true)).toBe("USDA");
		expect(provenanceLabel("ai_estimate", true)).toBe("AI Estimate");
		expect(provenanceLabel("user_override", true)).toBe("Override");
		expect(provenanceLabel("usda", false)).toBe("Blank");
		expect(provenanceLabel(null, true)).toBe("Blank");
	});
});

describe("cargoNutritionBasisLabel", () => {
	it("prefers Per 100 g when density present", () => {
		expect(cargoNutritionBasisLabel(cargoSnap)).toBe("Per 100 g");
		expect(cargoNutritionBasisLabel({ ...cargoSnap, per100g: null })).toBe(
			"Per serving",
		);
		expect(cargoNutritionBasisLabel(null)).toBeNull();
	});
});

describe("nutritionPanelBasisSuffix", () => {
	it("labels meal vs cargo basis", () => {
		expect(nutritionPanelBasisSuffix(mealSnap, "meal")).toBe(
			"Per recipe serving",
		);
		expect(nutritionPanelBasisSuffix(cargoSnap, "cargo")).toBe("Per 100 g");
		expect(
			nutritionPanelBasisSuffix({ ...cargoSnap, per100g: null }, "cargo"),
		).toBe("Per serving");
	});
});

describe("formatCoveragePercent", () => {
	it("rounds and clamps", () => {
		expect(formatCoveragePercent(0.854)).toBe("85%");
		expect(formatCoveragePercent(1.2)).toBe("100%");
		expect(formatCoveragePercent(-0.1)).toBe("0%");
	});
});

describe("getDisplayNutrients", () => {
	it("uses meal perServing", () => {
		expect(getDisplayNutrients(mealSnap, "meal")?.energyKcal).toBe(95);
	});

	it("prefers cargo per100g then perServing", () => {
		expect(getDisplayNutrients(cargoSnap, "cargo")?.energyKcal).toBe(52);
		const perServingOnly: NutritionSnapshot = {
			...cargoSnap,
			per100g: null,
		};
		expect(getDisplayNutrients(perServingOnly, "cargo")?.energyKcal).toBe(95);
	});
});

describe("isMealNutritionSnapshot", () => {
	it("discriminates meal vs cargo shapes", () => {
		expect(isMealNutritionSnapshot(mealSnap)).toBe(true);
		expect(isMealNutritionSnapshot(cargoSnap)).toBe(false);
	});
});

describe("applyUserOverrideToSnapshot", () => {
	it("edits the displayed per-100 g block and keeps per100g (never package totals)", () => {
		const next = applyUserOverrideToSnapshot(cargoSnap, {
			energyKcal: 120,
			proteinG: 1,
		});
		expect(next.source).toBe("user_override");
		expect(next.verified).toBe(true);
		// Typed values are per 100 g (that is what the panel shows).
		expect(next.per100g?.energyKcal).toBe(120);
		expect(next.per100g?.proteinG).toBe(1);
		// Untouched fields keep the stored density, not the household portion.
		expect(next.per100g?.fatG).toBe(0.2);
		expect(next.per100g?.carbG).toBe(14);
		expect(next.fdcId).toBe(9003);
		// The stored portion's macros disagree on its gram weight, so it is dropped.
		expect(next.perServing).toBeNull();
	});

	it("keeps a consistent household portion's grams and rescales it", () => {
		const milk: NutritionSnapshot = {
			source: "usda",
			confidence: 0.95,
			verified: false,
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
			// One 229 g cup.
			perServing: {
				energyKcal: 137.4,
				proteinG: 7.328,
				fatG: 7.557,
				carbG: 10.763,
				fiberG: null,
				sugarG: null,
				satFatG: null,
				sodiumMg: null,
				saltG: null,
			},
			fdcId: 1,
			description: "Milk, whole",
		};
		const next = applyUserOverrideToSnapshot(milk, { energyKcal: 64 });
		expect(next.per100g?.energyKcal).toBe(64);
		expect(next.per100g?.proteinG).toBe(3.2);
		expect(next.perServing?.energyKcal).toBeCloseTo(146.56, 1);
	});

	it("without per100g edits the shown per-serving block", () => {
		const next = applyUserOverrideToSnapshot(
			{ ...cargoSnap, per100g: null },
			{ energyKcal: 120 },
		);
		expect(next.per100g).toBeNull();
		expect(next.perServing?.energyKcal).toBe(120);
		expect(next.perServing?.fatG).toBe(0.3);
	});
});
