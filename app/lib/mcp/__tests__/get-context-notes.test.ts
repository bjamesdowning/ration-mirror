/**
 * Carry-over item 8: get_context `nutritionNotes` named flag keys
 * (`nutrition-engine:`, `nutrition-cook-log-split`). Agent-facing text
 * says what the person can do instead.
 */
import { describe, expect, it } from "vitest";
import { buildNutritionCapabilityNotes } from "~/lib/agent/onboarding.server";

const FLAG_KEY =
	/nutrition-(engine|manifest|goals|cook-log-split)|cook-log-split/;

describe("get_context nutritionNotes (carry-over item 8)", () => {
	it("never names a flag key, for any mix of flags", () => {
		for (let mask = 0; mask < 16; mask++) {
			const notes = buildNutritionCapabilityNotes({
				engine: Boolean(mask & 1),
				manifest: Boolean(mask & 2),
				goals: Boolean(mask & 4),
				cookLogSplit: Boolean(mask & 8),
			});
			for (const note of notes) expect(note).not.toMatch(FLAG_KEY);
		}
	});

	it("keeps one note per enabled area", () => {
		expect(
			buildNutritionCapabilityNotes({
				engine: true,
				manifest: true,
				goals: true,
				cookLogSplit: true,
			}),
		).toHaveLength(4);
		expect(
			buildNutritionCapabilityNotes({
				engine: false,
				manifest: false,
				goals: false,
				cookLogSplit: false,
			}),
		).toEqual([]);
	});
});
