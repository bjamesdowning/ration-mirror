/**
 * #33 area 2.6: search_ingredients puts the exact pantry name first, sorts
 * the rest by score, explains each hit, and only reports cookMatch when the
 * name agrees. Before: rows came back in database order and cookMatch was
 * score-only ("rice" → "Rice vinegar" at 0.8 was a cook match).
 */
import { describe, expect, it } from "vitest";
import { rankIngredientSearchHits } from "../name-match";

const row = (id: string, name: string) => ({ id, name });

describe("rankIngredientSearchHits", () => {
	it("puts the exact name first even when a semantic hit scores higher", () => {
		const out = rankIngredientSearchHits(
			"milk",
			row("exact", "Milk"),
			[
				{ row: row("oat", "Oat milk"), score: 0.95 },
				{ row: row("exact", "Milk"), score: 0.9 },
			],
			5,
		);
		expect(out.map((r) => r.id)).toEqual(["exact", "oat"]);
		expect(out[0]).toMatchObject({ reason: "exact_name", cookMatch: true });
		expect(out[1]).toMatchObject({
			reason: "name_disagrees",
			cookMatch: false,
		});
	});

	it("sorts semantic hits by score, highest first", () => {
		const out = rankIngredientSearchHits(
			"rice",
			null,
			[
				{ row: row("a", "Rice flour"), score: 0.62 },
				{ row: row("b", "Rice"), score: 0.91 },
				{ row: row("c", "Brown rice"), score: 0.85 },
			],
			5,
		);
		expect(out.map((r) => r.matchScore)).toEqual([0.91, 0.85, 0.62]);
	});

	it("never reports a disagreeing name as a cook match", () => {
		const [hit] = rankIngredientSearchHits(
			"rice",
			null,
			[{ row: row("v", "Rice vinegar"), score: 0.9 }],
			5,
		);
		expect(hit).toMatchObject({ cookMatch: false, reason: "name_disagrees" });
	});

	it("explains below-threshold hits and respects topK", () => {
		const out = rankIngredientSearchHits(
			"eggs",
			null,
			[
				{ row: row("1", "Eggs"), score: 0.99 },
				{ row: row("2", "Egg noodles"), score: 0.61 },
			],
			1,
		);
		expect(out).toHaveLength(1);
		const [, low] = rankIngredientSearchHits(
			"eggs",
			null,
			[
				{ row: row("1", "Eggs"), score: 0.99 },
				{ row: row("2", "Egg noodles"), score: 0.61 },
			],
			5,
		);
		expect(low).toMatchObject({
			reason: "below_cook_threshold",
			cookMatch: false,
		});
	});
});

describe("search_ingredients order and naming (v1.13.1 finding 2)", () => {
	it("ranks by class first: a contained name beats a higher-scoring vector hit", () => {
		// Chef's v1.13.0 audit: "milk" put a name_disagrees vector hit at
		// 0.93 above the contained_name "Whole milk" at 0.89.
		const out = rankIngredientSearchHits(
			"milk",
			null,
			[
				{ row: row("coconut", "Coconut water"), score: 0.93 },
				{ row: row("fresh", "Fresh milk"), score: 0.92 },
				{ row: row("whole", "Whole milk"), score: 0.5 },
			],
			5,
			undefined,
			[row("whole", "Whole milk")],
		);
		expect(out.map((hit) => [hit.id, hit.matchType])).toEqual([
			["whole", "contained_name"],
			["coconut", "name_disagrees"],
			["fresh", "semantic_match"],
		]);
	});

	it("puts exact first, then contained names by score, then vector hits by score", () => {
		const out = rankIngredientSearchHits(
			"milk",
			row("exact", "Milk"),
			[
				{ row: row("v1", "Milk chocolate"), score: 0.9 },
				{ row: row("v2", "Milk powder"), score: 0.95 },
				{ row: row("skim", "Skimmed milk"), score: 0.97 },
			],
			10,
			undefined,
			[row("whole", "Whole milk"), row("skim", "Skimmed milk")],
		);
		const types = out.map((hit) => hit.matchType);
		expect(types[0]).toBe("exact_name");
		const contained = out.filter((hit) => hit.matchType === "contained_name");
		const vector = out.slice(1 + contained.length);
		expect(
			types.slice(1, 1 + contained.length).every((t) => t === "contained_name"),
		).toBe(true);
		expect(vector.every((hit) => hit.matchType !== "contained_name")).toBe(
			true,
		);
		for (const group of [contained, vector]) {
			const scores = group.map((hit) => hit.matchScore);
			expect(scores).toEqual([...scores].sort((x, y) => y - x));
		}
		expect(contained.map((hit) => hit.id)).toEqual(["skim", "whole"]);
		expect(vector.map((hit) => hit.id)).toEqual(["v2", "v1"]);
	});

	it("still keeps a contained-name row inside topK", () => {
		const out = rankIngredientSearchHits(
			"milk",
			null,
			[
				{ row: row("p1", "Milk powder"), score: 0.95 },
				{ row: row("p2", "Milk chocolate"), score: 0.94 },
			],
			1,
			undefined,
			[row("whole", "Whole milk")],
		);
		expect(out.map((hit) => hit.id)).toEqual(["whole"]);
	});

	it("names each hit's matchType and keeps reason as the same value", () => {
		const out = rankIngredientSearchHits(
			"rice",
			row("exact", "Rice"),
			[{ row: row("v", "Rice vinegar"), score: 0.8 }],
			5,
		);
		expect(out.map((hit) => [hit.matchType, hit.reason])).toEqual([
			["exact_name", "exact_name"],
			["name_disagrees", "name_disagrees"],
		]);
	});
});
