import { describe, expect, it } from "vitest";
import { SIMILARITY_THRESHOLDS } from "~/lib/vector.server";
import {
	containedNameScore,
	cookMatchForScore,
	decideStockNameMatch,
	foldStockName,
	NAME_SEARCH_RECALL_THRESHOLD,
	rankIngredientSearchHits,
	resolveStockNameInIndex,
	STOCK_NAME_MATCH_THRESHOLD,
	STOCK_NAME_SCORE_GAP,
	sortByScoreDesc,
	stockNameDisambiguationNote,
	stockNameKey,
	stockNameSingular,
	stockNamesAgree,
} from "../name-match";

const GAP = 0.1;

describe("decideStockNameMatch", () => {
	it("uses the cook threshold and a wider search recall floor", () => {
		expect(STOCK_NAME_MATCH_THRESHOLD).toBe(
			SIMILARITY_THRESHOLDS.INGREDIENT_MATCH,
		);
		expect(STOCK_NAME_MATCH_THRESHOLD).toBe(0.78);
		expect(NAME_SEARCH_RECALL_THRESHOLD).toBe(0.6);
		expect(NAME_SEARCH_RECALL_THRESHOLD).toBeLessThan(
			STOCK_NAME_MATCH_THRESHOLD,
		);
	});

	it("returns none when there is no usable hit", () => {
		expect(decideStockNameMatch([], GAP)).toEqual({ kind: "none" });
		expect(decideStockNameMatch([{ itemId: "", score: 0.99 }], GAP)).toEqual({
			kind: "none",
		});
	});

	it("asks instead of writing a lone hit below 0.78", () => {
		expect(
			decideStockNameMatch([{ itemId: "rice-flour", score: 0.62 }], GAP),
		).toEqual({
			kind: "disambiguate",
			reason: "below_cook_threshold",
			matches: [{ itemId: "rice-flour", score: 0.62 }],
		});
	});

	it("asks for a hit just under the cook threshold", () => {
		const decision = decideStockNameMatch(
			[{ itemId: "oil", score: STOCK_NAME_MATCH_THRESHOLD - 0.001 }],
			GAP,
		);
		expect(decision.kind).toBe("disambiguate");
		if (decision.kind !== "disambiguate") return;
		expect(decision.reason).toBe("below_cook_threshold");
	});

	it("uses a lone hit exactly at the cook threshold", () => {
		expect(
			decideStockNameMatch(
				[{ itemId: "oats", score: STOCK_NAME_MATCH_THRESHOLD }],
				GAP,
			),
		).toEqual({ kind: "use", itemId: "oats" });
	});

	it("uses a clear top hit and ignores a weak runner-up", () => {
		expect(
			decideStockNameMatch(
				[
					{ itemId: "weak", score: 0.62 },
					{ itemId: "grapes", score: 0.91 },
				],
				GAP,
			),
		).toEqual({ kind: "use", itemId: "grapes" });
	});

	it("asks when two strong hits are within the score gap", () => {
		expect(
			decideStockNameMatch(
				[
					{ itemId: "tuna-oil", score: 0.9 },
					{ itemId: "tuna-water", score: 0.85 },
				],
				GAP,
			),
		).toEqual({
			kind: "disambiguate",
			reason: "close_scores",
			matches: [
				{ itemId: "tuna-oil", score: 0.9 },
				{ itemId: "tuna-water", score: 0.85 },
			],
		});
	});

	it("marks cookMatch only at the cook threshold", () => {
		expect(cookMatchForScore(0.62)).toBe(false);
		expect(cookMatchForScore(STOCK_NAME_MATCH_THRESHOLD)).toBe(true);
		expect(cookMatchForScore(1)).toBe(true);
	});

	it("tells the caller that a weak match changed nothing", () => {
		const note = stockNameDisambiguationNote(
			"rice",
			"below_cook_threshold",
			"retry adjust_cargo_item with that itemId",
		);
		expect(note).toContain("0.78");
		expect(note).toContain("Nothing was changed");
		expect(note).toContain("retry adjust_cargo_item with that itemId");
	});
});

describe("foldStockName (#13)", () => {
	it("folds case, accents (composed or decomposed) and spaces", () => {
		const forms = [
			"Crème fraîche",
			"Cre\u0300me frai\u0302che",
			"  CRÈME   FRAÎCHE ",
			"creme fraiche",
		];
		for (const form of forms) {
			expect(foldStockName(form)).toBe("creme fraiche");
		}
	});

	it("folds full-width letters and keeps non-Latin names", () => {
		expect(foldStockName("ＭＩＬＫ")).toBe("milk");
		expect(foldStockName(" 豆腐 ")).toBe("豆腐");
	});
});

describe("stockNameKey (#13)", () => {
	it("never gives two different non-Latin names the same key", () => {
		expect(stockNameKey("豆腐")).not.toBe(stockNameKey("味噌"));
		expect(stockNameKey("豆腐")).not.toBe("");
	});

	it("matches plural and word order", () => {
		expect(stockNameKey("Tomatoes")).toBe(stockNameKey("tomato"));
	});
});

describe("stockNamesAgree (#13)", () => {
	it.each([
		["milk", "Whole milk"],
		["oats", "Rolled oats"],
		["tomato", "Tomatoes"],
		["creme fraiche", "Crème fraîche"],
		["豆腐", "豆腐"],
	])("agrees: %s / %s", (query, candidate) => {
		expect(stockNamesAgree(query, candidate)).toBe(true);
	});

	it.each([
		["rice", "Rice vinegar"],
		["chicken", "Chicken breast"],
		["oat milk", "Whole milk"],
		["oat milk", "Milk"],
		["豆腐", "味噌"],
		["", "Milk"],
	])("refuses: %s / %s", (query, candidate) => {
		expect(stockNamesAgree(query, candidate)).toBe(false);
	});
});

describe("resolveStockNameInIndex (#13)", () => {
	const rows = [
		{ id: "a", name: "Whole milk" },
		{ id: "b", name: "Cre\u0300me frai\u0302che" },
		{ id: "c", name: "Tomatoes" },
		{ id: "d", name: "豆腐" },
	];

	it("uses a folded exact name", () => {
		expect(resolveStockNameInIndex(rows, "  WHOLE milk")).toEqual({
			kind: "use",
			row: rows[0],
		});
		expect(resolveStockNameInIndex(rows, "CRÈME FRAÎCHE")).toEqual({
			kind: "use",
			row: rows[1],
		});
	});

	it("uses a unique pantry key", () => {
		expect(resolveStockNameInIndex(rows, "tomato")).toEqual({
			kind: "use",
			row: rows[2],
		});
	});

	it("returns duplicates instead of picking one", () => {
		const doubled = [...rows, { id: "e", name: "whole  MILK" }];
		const result = resolveStockNameInIndex(doubled, "whole milk");
		expect(result.kind).toBe("ambiguous");
		if (result.kind === "ambiguous") {
			expect(result.rows.map((row) => row.id)).toEqual(["a", "e"]);
		}
	});

	it("does not match unrelated or non-Latin names to each other", () => {
		expect(resolveStockNameInIndex(rows, "味噌")).toEqual({ kind: "none" });
		expect(resolveStockNameInIndex(rows, "rice")).toEqual({ kind: "none" });
		expect(resolveStockNameInIndex(rows, "   ")).toEqual({ kind: "none" });
	});
});

describe("decideStockNameMatch name agreement (#13)", () => {
	it("asks when a clear high hit has a different name", () => {
		const decision = decideStockNameMatch(
			[{ itemId: "vinegar", score: 0.95 }],
			GAP,
			STOCK_NAME_MATCH_THRESHOLD,
			() => false,
		);
		expect(decision).toMatchObject({
			kind: "disambiguate",
			reason: "name_disagrees",
		});
	});

	it("uses a clear high hit whose name agrees", () => {
		expect(
			decideStockNameMatch(
				[{ itemId: "oats", score: 0.8 }],
				GAP,
				STOCK_NAME_MATCH_THRESHOLD,
				() => true,
			),
		).toEqual({ kind: "use", itemId: "oats" });
	});

	it("explains a name mismatch and that nothing changed", () => {
		const note = stockNameDisambiguationNote(
			"rice",
			"name_disagrees",
			"retry with itemId",
		);
		expect(note).toContain("different food");
		expect(note).toContain("Nothing was changed");
	});
});

describe("bunched vector scores (#13 follow-up)", () => {
	// Live 1.11.47 scores reported by Ration Chef.
	const names: Record<string, string> = {
		eggs: "Free range eggs",
		honey: "Honey",
		butter: "Unsalted butter",
		pb: "Peanut butter",
		whole: "Whole milk",
		semi: "Semi-skimmed milk",
		oat: "Oat milk",
		basmati: "Basmati rice",
		vinegar: "Rice vinegar",
	};
	const decide = (
		query: string,
		matches: { itemId: string; score: number }[],
	) =>
		decideStockNameMatch(
			matches,
			STOCK_NAME_SCORE_GAP,
			STOCK_NAME_MATCH_THRESHOLD,
			(id) => stockNamesAgree(query, names[id] ?? ""),
		);

	it("documents a gap below the observed 0.039 lead", () => {
		expect(STOCK_NAME_SCORE_GAP).toBe(0.03);
		expect(0.989 - 0.95).toBeGreaterThan(STOCK_NAME_SCORE_GAP);
		expect(0.993 - 0.954).toBeGreaterThan(STOCK_NAME_SCORE_GAP);
	});

	it("applies eggs for egg when honey scores 0.950", () => {
		expect(
			decide("egg", [
				{ itemId: "honey", score: 0.95 },
				{ itemId: "eggs", score: 0.989 },
			]),
		).toEqual({ kind: "use", itemId: "eggs" });
	});

	it("applies butter for butter when peanut butter scores 0.954", () => {
		expect(
			decide("butter", [
				{ itemId: "pb", score: 0.954 },
				{ itemId: "butter", score: 0.993 },
			]),
		).toEqual({ kind: "use", itemId: "butter" });
	});

	it("never applies peanut butter for butter, even as the top hit", () => {
		const decision = decide("butter", [
			{ itemId: "pb", score: 0.993 },
			{ itemId: "butter", score: 0.954 },
		]);
		expect(decision).toMatchObject({
			kind: "disambiguate",
			reason: "name_disagrees",
		});
		if (decision.kind === "disambiguate") {
			expect(decision.matches.map((m) => m.itemId)).toEqual(["pb", "butter"]);
		}
	});

	it("never applies honey for egg", () => {
		expect(decide("egg", [{ itemId: "honey", score: 0.99 }])).toMatchObject({
			kind: "disambiguate",
			reason: "name_disagrees",
		});
	});

	it("asks when two agreeing hits are inside the gap", () => {
		const decision = decide("milk", [
			{ itemId: "semi", score: 0.95 },
			{ itemId: "whole", score: 0.97 },
		]);
		expect(decision).toMatchObject({
			kind: "disambiguate",
			reason: "close_scores",
		});
		if (decision.kind === "disambiguate") {
			expect(decision.matches.map((m) => m.itemId)).toEqual(["whole", "semi"]);
		}
	});

	it("keeps rice off Rice vinegar and oat milk off Whole milk", () => {
		expect(
			decide("rice", [
				{ itemId: "vinegar", score: 0.99 },
				{ itemId: "basmati", score: 0.9 },
			]),
		).toMatchObject({ kind: "disambiguate", reason: "name_disagrees" });
		expect(
			decide("oat milk", [{ itemId: "whole", score: 0.99 }]),
		).toMatchObject({ kind: "disambiguate", reason: "name_disagrees" });
		expect(decide("milk", [{ itemId: "oat", score: 0.99 }])).toMatchObject({
			kind: "disambiguate",
			reason: "name_disagrees",
		});
	});

	it("sorts by score, highest first, keeping ties in order", () => {
		expect(
			sortByScoreDesc([
				{ id: "a", score: 0.7 },
				{ id: "b", score: 0.9 },
				{ id: "c", score: 0.7 },
			]).map((row) => row.id),
		).toEqual(["b", "a", "c"]);
	});
});

describe("stockNamesAgree food-changing words (#13 follow-up)", () => {
	it.each([
		["butter", "Peanut butter"],
		["milk", "Oat milk"],
		["milk", "Coconut milk"],
		["flour", "Rice flour"],
		["oil", "Sesame oil"],
	])("refuses: %s / %s", (query, candidate) => {
		expect(stockNamesAgree(query, candidate)).toBe(false);
	});

	it.each([
		["butter", "Unsalted butter"],
		["egg", "Free range eggs"],
		["peanut butter", "Smooth peanut butter"],
		["oat milk", "Oat milk"],
		["rice", "Basmati rice"],
	])("agrees: %s / %s", (query, candidate) => {
		expect(stockNamesAgree(query, candidate)).toBe(true);
	});
});

describe("resolveStockNameInIndex singular/plural tier (#13 follow-up)", () => {
	it("makes only the last word singular", () => {
		expect(stockNameSingular("Eggs")).toBe("egg");
		expect(stockNameSingular("  Large  EGGS ")).toBe("large egg");
		expect(stockNameSingular("Cherry tomatoes")).toBe("cherry tomato");
	});

	it("picks Eggs over Large eggs for egg", () => {
		const rows = [
			{ id: "large", name: "Large eggs" },
			{ id: "eggs", name: "Eggs" },
			{ id: "honey", name: "Honey" },
		];
		expect(resolveStockNameInIndex(rows, "egg")).toEqual({
			kind: "use",
			row: rows[1],
		});
		expect(resolveStockNameInIndex(rows, "large egg")).toEqual({
			kind: "use",
			row: rows[0],
		});
	});

	it("picks Butter over Peanut butter for butter", () => {
		const rows = [
			{ id: "pb", name: "Peanut butter" },
			{ id: "butter", name: "Butter" },
		];
		expect(resolveStockNameInIndex(rows, "BUTTER")).toEqual({
			kind: "use",
			row: rows[1],
		});
	});

	it("returns same-key rows sorted by name when no stricter tier decides", () => {
		const rows = [
			{ id: "m", name: "Medium eggs" },
			{ id: "l", name: "Large eggs" },
		];
		const result = resolveStockNameInIndex(rows, "eggs");
		expect(result.kind).toBe("ambiguous");
		if (result.kind === "ambiguous") {
			expect(result.rows.map((row) => row.name)).toEqual([
				"Large eggs",
				"Medium eggs",
			]);
		}
	});
});

describe("stockNameDisambiguationNote counts (#13 follow-up)", () => {
	const retry = "retry with itemId";

	it("never says Multiple for one candidate", () => {
		for (const reason of [
			"below_cook_threshold",
			"name_disagrees",
			"close_scores",
		] as const) {
			const note = stockNameDisambiguationNote("egg", reason, retry, 1);
			expect(note).not.toMatch(/multiple|\bitems\b|which candidate/i);
			expect(note).toContain("Nothing was changed");
		}
		expect(
			stockNameDisambiguationNote("egg", "name_disagrees", retry, 1),
		).toContain("The only pantry match");
	});

	it("counts several candidates", () => {
		expect(
			stockNameDisambiguationNote("milk", "close_scores", retry, 2),
		).toContain("2 pantry items matched");
		expect(
			stockNameDisambiguationNote("milk", "close_scores", retry, 2),
		).toContain(String(STOCK_NAME_SCORE_GAP));
		expect(
			stockNameDisambiguationNote("eggs", "same_name", retry, 3),
		).toContain("3 pantry items have the same name");
		expect(
			stockNameDisambiguationNote("butter", "name_disagrees", retry, 2),
		).toContain("The top pantry match");
	});
});

describe("contained_name matchScore (Chef 1.12.1 F4)", () => {
	it("scores a contained hit at or above the cook threshold, below exact", () => {
		const ranked = rankIngredientSearchHits("milk", null, [], 5, 0.78, [
			{ id: "whole", name: "Whole milk" },
		]);
		expect(ranked[0]).toMatchObject({
			reason: "contained_name",
			cookMatch: true,
			matchScore: 0.89,
		});
	});

	it("keeps a higher vector score and grows with word coverage", () => {
		const row = { id: "whole", name: "Whole milk" };
		const ranked = rankIngredientSearchHits(
			"milk",
			null,
			[{ row, score: 0.95 }],
			5,
			0.78,
			[row],
		);
		expect(ranked[0]?.matchScore).toBe(0.95);
		expect(
			containedNameScore("whole milk", "Organic whole milk"),
		).toBeGreaterThan(containedNameScore("milk", "Organic whole milk"));
		expect(
			containedNameScore("milk", "Organic whole milk"),
		).toBeGreaterThanOrEqual(0.78);
	});
});
