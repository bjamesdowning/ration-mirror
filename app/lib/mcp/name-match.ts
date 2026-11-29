/**
 * Name resolution for pantry search vs stock writes.
 *
 * Search keeps a wide recall floor and reports whether cook would accept the
 * hit. adjust_cargo_item and quick_eat_cargo may apply a name only on an
 * exact match (after `foldStockName` on both sides), a unique `stockNameKey`
 * match, or a semantic hit at or above the cook threshold whose name also
 * agrees lexically (`stockNamesAgree`). Anything else is returned for the
 * caller to confirm (#13). Cook deduction does not use this module.
 */

import { cargoMatchKey, cargoMatchOrdered } from "../matching";
import { SIMILARITY_THRESHOLDS } from "../vector.server";

/** Recall floor for search_ingredients and for collecting write-path candidates. */
export const NAME_SEARCH_RECALL_THRESHOLD = 0.6;

/** Cook, deduction, and stock-write floor. Same value as INGREDIENT_MATCH. */
export const STOCK_NAME_MATCH_THRESHOLD =
	SIMILARITY_THRESHOLDS.INGREDIENT_MATCH;

export type ScoredNameMatch = {
	itemId: string;
	score: number;
};

export type NameMatchDisambiguationReason =
	| "below_cook_threshold"
	| "close_scores"
	| "name_disagrees";

export type NameMatchDecision =
	| { kind: "none" }
	| { kind: "use"; itemId: string }
	| {
			kind: "disambiguate";
			reason: NameMatchDisambiguationReason;
			matches: ScoredNameMatch[];
	  };

/**
 * Auto-pick only a clear top hit at or above the cook threshold.
 * Anything weaker, or a runner-up inside `scoreGap`, must be confirmed.
 * When `agrees` is given, a top hit whose name does not agree with the
 * query must be confirmed too, whatever its score.
 */
export function decideStockNameMatch(
	matches: readonly ScoredNameMatch[],
	scoreGap: number,
	cookThreshold: number = STOCK_NAME_MATCH_THRESHOLD,
	agrees?: (itemId: string) => boolean,
): NameMatchDecision {
	const ranked = matches
		.filter((match) => match.itemId.length > 0 && Number.isFinite(match.score))
		.slice()
		.sort((a, b) => b.score - a.score);
	const top = ranked[0];
	if (!top) return { kind: "none" };
	const runnerUp = ranked[1];
	if (top.score < cookThreshold) {
		return {
			kind: "disambiguate",
			reason: "below_cook_threshold",
			matches: ranked,
		};
	}
	if (runnerUp != null && top.score - runnerUp.score < scoreGap) {
		return { kind: "disambiguate", reason: "close_scores", matches: ranked };
	}
	if (agrees && !agrees(top.itemId)) {
		return { kind: "disambiguate", reason: "name_disagrees", matches: ranked };
	}
	return { kind: "use", itemId: top.itemId };
}

export function cookMatchForScore(
	score: number,
	cookThreshold: number = STOCK_NAME_MATCH_THRESHOLD,
): boolean {
	return score >= cookThreshold;
}

export function stockNameDisambiguationNote(
	query: string,
	reason: NameMatchDisambiguationReason,
	retry: string,
): string {
	if (reason === "below_cook_threshold") {
		return `No pantry match for "${query}" is strong enough to change stock (cook threshold ${STOCK_NAME_MATCH_THRESHOLD}). Ask which candidate, then ${retry}. Nothing was changed.`;
	}
	if (reason === "name_disagrees") {
		return `The closest pantry item does not have the same name as "${query}", so it may be a different food. Ask which candidate, then ${retry}. Nothing was changed.`;
	}
	return `Multiple pantry items matched "${query}". Ask which one, then ${retry}.`;
}

/**
 * Exact-name form for stock writes: Unicode NFKC with accents folded,
 * lowercase, trimmed, and inner whitespace collapsed. "  CRÈME  Fraîche "
 * and "creme fraiche" (composed or decomposed accents) fold the same.
 * SQLite `lower()` only folds ASCII, so the SQL exact lookup misses these.
 */
export function foldStockName(name: string): string {
	return name
		.normalize("NFKD")
		.replace(/\p{M}+/gu, "")
		.normalize("NFKC")
		.toLowerCase()
		.replace(/\s+/gu, " ")
		.trim();
}

/**
 * Pantry match key on the folded name: `cargoMatchKey` (synonyms, prep
 * words, plural, pack size, token order) after `foldStockName`. Names with
 * no Latin word characters (for example 豆腐) keep their folded form, so
 * they never share an empty key with each other.
 */
export function stockNameKey(name: string): string {
	const folded = foldStockName(name);
	return cargoMatchKey(folded) || folded;
}

function stockNameTokens(name: string): string[] {
	const folded = foldStockName(name);
	const ordered = cargoMatchOrdered(folded) || folded;
	return ordered.split(" ").filter((token) => token.length > 0);
}

/**
 * Lexical check a semantic hit must also pass before a stock write (#13).
 * True when both names have the same pantry key, or they share the head
 * noun (last word) and every word of the query is in the candidate:
 * "milk" agrees with "Whole milk" and "oats" with "Rolled oats". A
 * different food that only scores close is refused: "rice" vs "Rice
 * vinegar" and "chicken" vs "Chicken breast" (different head noun), and
 * "oat milk" vs "Milk" (the candidate is missing a query word).
 */
export function stockNamesAgree(query: string, candidateName: string): boolean {
	const queryTokens = stockNameTokens(query);
	const candidateTokens = stockNameTokens(candidateName);
	if (queryTokens.length === 0 || candidateTokens.length === 0) return false;
	if (stockNameKey(query) === stockNameKey(candidateName)) return true;
	const queryHead = queryTokens[queryTokens.length - 1];
	const candidateHead = candidateTokens[candidateTokens.length - 1];
	if (queryHead !== candidateHead) return false;
	const candidateSet = new Set(candidateTokens);
	return queryTokens.every((token) => candidateSet.has(token));
}

export type StockNameIndexResolution<T> =
	| { kind: "use"; row: T }
	| { kind: "ambiguous"; rows: T[] }
	| { kind: "none" };

/**
 * Resolve a name against the kitchen's Cargo rows without vectors: first a
 * folded exact name, then a unique `stockNameKey`. Two or more rows on the
 * same tier are returned for the caller to choose from.
 */
export function resolveStockNameInIndex<T extends { name: string }>(
	rows: readonly T[],
	query: string,
): StockNameIndexResolution<T> {
	const folded = foldStockName(query);
	if (!folded) return { kind: "none" };
	const exact = rows.filter((row) => foldStockName(row.name) === folded);
	if (exact.length === 1 && exact[0]) return { kind: "use", row: exact[0] };
	if (exact.length > 1) return { kind: "ambiguous", rows: exact };
	const key = stockNameKey(query);
	const keyed = rows.filter((row) => stockNameKey(row.name) === key);
	if (keyed.length === 1 && keyed[0]) return { kind: "use", row: keyed[0] };
	if (keyed.length > 1) return { kind: "ambiguous", rows: keyed };
	return { kind: "none" };
}
