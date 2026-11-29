/**
 * #33: perServing can never overwrite a known per100g. Covers the Chef case
 * (Whole milk 100 ml, per100g 60 vs perServing 137.4) and the payload older
 * web/iOS editors post ({ per100g: null, perServing: edited copy }).
 */
import { describe, expect, it } from "vitest";
import {
	resolveOverrideEditBasis,
	scaleCargoNutritionToPackage,
} from "../package-scale";
import type { NutrientValues, NutritionSnapshot } from "../types";

const values = (v: Partial<NutrientValues>): NutrientValues => ({
	energyKcal: 0,
	proteinG: 0,
	fatG: 0,
	carbG: 0,
	fiberG: null,
	sugarG: null,
	satFatG: null,
	sodiumMg: null,
	saltG: null,
	...v,
});

const MILK_100 = values({
	energyKcal: 60,
	proteinG: 3.2,
	fatG: 3.3,
	carbG: 4.7,
});
/** USDA household cup (229 g) stored on create. */
const MILK_CUP = values({
	energyKcal: 137.4,
	proteinG: 7.328,
	fatG: 7.557,
	carbG: 10.763,
});

const usdaMilk: NutritionSnapshot = {
	source: "usda",
	confidence: 0.95,
	verified: false,
	per100g: MILK_100,
	perServing: MILK_CUP,
	fdcId: 1,
	description: "Milk, whole",
};

describe("scaleCargoNutritionToPackage: per100g wins", () => {
	it("Chef case: override with per100g 60 and perServing 137.4 on 100 ml keeps 60 kcal/100 g", () => {
		const out = scaleCargoNutritionToPackage(
			{ ...usdaMilk, source: "user_override" },
			100,
			"ml",
			"Whole milk",
		);
		expect(out.per100g?.energyKcal).toBe(60);
		// Package total for 100 ml (milk ≈ 1.03 g/ml) comes from density, not the cup.
		expect(out.perServing?.energyKcal).toBeCloseTo(61.8, 1);
	});

	it("a size change keeps per100g for an override that carries it", () => {
		const out = scaleCargoNutritionToPackage(
			{ ...usdaMilk, source: "user_override" },
			2,
			"l",
			"Whole milk",
			{ previousQuantity: 1, previousUnit: "l" },
		);
		expect(out.per100g?.energyKcal).toBe(60);
	});

	it("an override with only package totals still derives density", () => {
		const out = scaleCargoNutritionToPackage(
			{
				...usdaMilk,
				source: "user_override",
				per100g: null,
				perServing: values({
					energyKcal: 600,
					proteinG: 32,
					fatG: 33,
					carbG: 47,
				}),
			},
			1,
			"l",
			"Whole milk",
		);
		// 600 kcal over 1 L of milk (≈ 1030 g).
		expect(out.per100g?.energyKcal).toBeCloseTo(58.25, 1);
	});
});

describe("resolveOverrideEditBasis (older web/iOS editor payloads)", () => {
	it("typed label value on a USDA item becomes per-100 g, not package totals", () => {
		// Client copied the cup block and typed 64 kcal into the "Per 100 g" field.
		const incoming: NutritionSnapshot = {
			...usdaMilk,
			source: "user_override",
			per100g: null,
			perServing: { ...MILK_CUP, energyKcal: 64 },
		};
		const resolved = resolveOverrideEditBasis(incoming, usdaMilk);
		expect(resolved.per100g).toEqual({ ...MILK_100, energyKcal: 64 });
		// The cup keeps its 229 g and follows the new density.
		expect(resolved.perServing?.energyKcal).toBeCloseTo(146.56, 1);
		const saved = scaleCargoNutritionToPackage(resolved, 1, "l", "Whole milk", {
			previousQuantity: 1,
			previousUnit: "l",
		});
		// Before #33 this was 6.4 kcal per 100 g (64 ÷ 1000 g × 100).
		expect(saved.per100g?.energyKcal).toBe(64);
	});

	it("density-only item: the copied block was per100g", () => {
		const stored = { ...usdaMilk, perServing: null };
		const resolved = resolveOverrideEditBasis(
			{
				...stored,
				source: "user_override",
				per100g: null,
				perServing: { ...MILK_100, proteinG: 3.4 },
			},
			stored,
		);
		expect(resolved.per100g).toEqual({ ...MILK_100, proteinG: 3.4 });
	});

	it("leaves payloads with per100g and items without density alone", () => {
		const withDensity: NutritionSnapshot = {
			...usdaMilk,
			source: "user_override",
		};
		expect(resolveOverrideEditBasis(withDensity, usdaMilk)).toBe(withDensity);
		const noDensity: NutritionSnapshot = {
			...usdaMilk,
			source: "user_override",
			per100g: null,
		};
		expect(
			resolveOverrideEditBasis(noDensity, { ...usdaMilk, per100g: null }),
		).toBe(noDensity);
	});
});
