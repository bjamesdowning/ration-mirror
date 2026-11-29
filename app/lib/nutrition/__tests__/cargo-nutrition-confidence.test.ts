/**
 * #33 area 2.3 (Billy: drop weak matches' values and warn). A medium-
 * confidence or incomplete USDA name match is not attached to Cargo; the
 * item is saved without nutrition and the caller gets low_confidence /
 * no_nutrition. Before: medium matches attached (confidence 0.7) and missing
 * macros were stored as 0.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { cargoMissingNutritionWarnings } from "~/lib/mcp/nutrition-warnings";
import type { ResolvedFood } from "../types";

vi.mock("../resolve-food.server", () => ({ resolveFoodName: vi.fn() }));
vi.mock("../ai-estimate.server", () => ({ estimateNutritionWithAi: vi.fn() }));
vi.mock("../fdc-portion.server", () => ({
	resolveHouseholdServingGrams: vi
		.fn()
		.mockResolvedValue({ grams: null, portion: null }),
}));

import {
	type CargoNutritionOutcome,
	resolveAndBuildCargoNutrition,
} from "../cargo-nutrition.server";
import { resolveFoodName } from "../resolve-food.server";

const env = {} as Env;
const MILK = {
	energyKcal: 61,
	proteinG: 3.2,
	fatG: 3.3,
	carbG: 4.8,
	fiberG: null,
	sugarG: null,
	satFatG: null,
	sodiumMg: null,
	saltG: null,
};

function hit(overrides: Partial<ResolvedFood>): ResolvedFood {
	return {
		fdcId: 746782,
		description: "Milk, whole, 3.25% milkfat",
		nutrientsPer100g: MILK,
		autoAccept: true,
		matchQuality: "high",
		...overrides,
	};
}

async function run(food: ResolvedFood | null, acceptMediumMatch?: boolean) {
	vi.mocked(resolveFoodName).mockResolvedValueOnce(food);
	let outcome: CargoNutritionOutcome | undefined;
	const snapshot = await resolveAndBuildCargoNutrition(env, "milk", {
		acceptMediumMatch,
		onOutcome: (o) => {
			outcome = o;
		},
	});
	return { snapshot, outcome };
}

beforeEach(() => vi.mocked(resolveFoodName).mockReset());

describe("Cargo USDA confidence gate", () => {
	it("attaches a high-confidence complete match", async () => {
		const { snapshot, outcome } = await run(hit({}));
		expect(snapshot?.per100g?.energyKcal).toBe(61);
		expect(outcome?.status).toBe("matched");
	});

	it("saves a medium-confidence match without nutrition and reports low_confidence", async () => {
		const { snapshot, outcome } = await run(
			hit({ autoAccept: false, matchQuality: "medium" }),
		);
		expect(snapshot).toBeNull();
		expect(outcome).toEqual({
			status: "low_confidence",
			matchQuality: "medium",
			description: "Milk, whole, 3.25% milkfat",
		});
		const [warning] = cargoMissingNutritionWarnings(outcome);
		expect(warning?.code).toBe("low_confidence");
		expect(warning?.message).toContain("Milk, whole, 3.25% milkfat");
	});

	it("never stores a missing core macro as 0", async () => {
		const { snapshot, outcome } = await run(
			hit({ nutrientsPer100g: { ...MILK, carbG: null } }),
		);
		expect(snapshot).toBeNull();
		expect(outcome?.status).toBe("no_nutrition");
		expect(cargoMissingNutritionWarnings(outcome)[0]?.code).toBe(
			"no_nutrition",
		);
	});

	it("scan review (a person checks the numbers) may keep a medium match", async () => {
		const { snapshot } = await run(
			hit({ autoAccept: false, matchQuality: "medium" }),
			true,
		);
		expect(snapshot?.per100g?.energyKcal).toBe(61);
		expect(snapshot?.confidence).toBe(0.7);
	});

	it("reports no_nutrition when USDA has nothing", async () => {
		const { snapshot, outcome } = await run(null);
		expect(snapshot).toBeNull();
		expect(outcome?.status).toBe("no_nutrition");
	});
});
