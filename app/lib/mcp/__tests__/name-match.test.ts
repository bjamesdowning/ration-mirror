import { describe, expect, it } from "vitest";
import { SIMILARITY_THRESHOLDS } from "~/lib/vector.server";
import {
	cookMatchForScore,
	decideStockNameMatch,
	foldStockName,
	NAME_SEARCH_RECALL_THRESHOLD,
	resolveStockNameInIndex,
	STOCK_NAME_MATCH_THRESHOLD,
	stockNameDisambiguationNote,
	stockNameKey,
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
