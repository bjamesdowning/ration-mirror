/**
 * Name resolution for pantry search vs stock writes.
 *
 * Search keeps a wide recall floor and reports whether cook would accept the
 * hit. adjust_cargo_item and quick_eat_cargo resolve a name against the
 * kitchen's rows first, before any vector search: an exact match (after
 * `foldStockName` on both sides), then the same words with the last word
 * made singular (`stockNameSingular`), then a unique `stockNameKey`. Those
 * tiers read the database, so a line added a moment ago resolves even
 * before its vector is indexed. Only when no row matches locally may a
 * semantic hit apply, and only when it is at or above the cook threshold,
 * its name agrees lexically (`stockNamesAgree`), and no other agreeing hit
 * is within `STOCK_NAME_SCORE_GAP`. Anything else is returned for the
 * caller to confirm (#13). Cook deduction does not use this module.
 */

import { cargoMatchKey, cargoMatchOrdered, stemMatchToken } from "../matching";
import { SIMILARITY_THRESHOLDS } from "../vector.server";

/** Recall floor for search_ingredients and for collecting write-path candidates. */
export const NAME_SEARCH_RECALL_THRESHOLD = 0.6;

/** Cook, deduction, and stock-write floor. Same value as INGREDIENT_MATCH. */
export const STOCK_NAME_MATCH_THRESHOLD =
	SIMILARITY_THRESHOLDS.INGREDIENT_MATCH;

/**
 * Minimum lead the top semantic hit needs over the next hit whose name also
 * agrees with the query before a stock write applies it without asking.
 *
 * Vector scores for short pantry names sit close together. Live 1.11.47
 * scores: "egg" gave Eggs 0.989 and Honey 0.950; "butter" gave Butter
 * 0.993 and Peanut butter 0.954. The right food led the wrong one by about
 * 0.039 in both, so the old 0.1 gap asked every time. 0.03 lets those
 * winners through and still asks when two lines of the same food (for
 * example two milks for "milk") score within 0.03 of each other. Hits whose
 * name does not agree (Honey for "egg") never count as a runner-up: they
 * cannot be the food the caller meant.
 */
export const STOCK_NAME_SCORE_GAP = 0.03;

export type ScoredNameMatch = {
	itemId: string;
	score: number;
};

export type NameMatchDisambiguationReason =
	| "below_cook_threshold"
	| "close_scores"
	| "name_disagrees"
	| "same_name";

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
 * Matches are ranked by score, highest first, and the ranked list is what a
 * caller shows as candidates. When `agrees` is given, a top hit whose name
 * does not agree with the query must be confirmed (`name_disagrees`), and
 * only hits that agree count as a runner-up for the `scoreGap` check.
 * Without `agrees` the next hit is the runner-up.
 */
export function decideStockNameMatch(
	matches: readonly ScoredNameMatch[],
	scoreGap: number = STOCK_NAME_SCORE_GAP,
	cookThreshold: number = STOCK_NAME_MATCH_THRESHOLD,
	agrees?: (itemId: string) => boolean,
): NameMatchDecision {
	const ranked = sortByScoreDesc(
		matches.filter(
			(match) => match.itemId.length > 0 && Number.isFinite(match.score),
		),
	);
	const top = ranked[0];
	if (!top) return { kind: "none" };
	if (top.score < cookThreshold) {
		return {
			kind: "disambiguate",
			reason: "below_cook_threshold",
			matches: ranked,
		};
	}
	if (agrees && !agrees(top.itemId)) {
		return { kind: "disambiguate", reason: "name_disagrees", matches: ranked };
	}
	const runnerUp = ranked
		.slice(1)
		.find((match) => (agrees ? agrees(match.itemId) : true));
	if (runnerUp != null && top.score - runnerUp.score < scoreGap) {
		return { kind: "disambiguate", reason: "close_scores", matches: ranked };
	}
	return { kind: "use", itemId: top.itemId };
}

/** Highest score first; ties keep their input order. */
export function sortByScoreDesc<T extends { score: number }>(
	items: readonly T[],
): T[] {
	return items
		.map((item, index) => ({ item, index }))
		.sort((a, b) => b.item.score - a.item.score || a.index - b.index)
		.map(({ item }) => item);
}

export function cookMatchForScore(
	score: number,
	cookThreshold: number = STOCK_NAME_MATCH_THRESHOLD,
): boolean {
	return score >= cookThreshold;
}

/**
 * Note for a reply that returns candidates instead of writing. The wording
 * follows `candidateCount`: one candidate is "the only pantry match", more
 * are "N pantry items".
 */
export function stockNameDisambiguationNote(
	query: string,
	reason: NameMatchDisambiguationReason,
	retry: string,
	candidateCount = 2,
): string {
	const one = candidateCount <= 1;
	const ask = one
		? `Ask whether it is the item they meant, then ${retry}.`
		: `Ask which candidate they meant, then ${retry}.`;
	const unchanged = "Nothing was changed.";
	if (reason === "below_cook_threshold") {
		const lead = one
			? `The only pantry match for "${query}" is`
			: `No pantry match for "${query}" is`;
		return `${lead} not strong enough to change stock (cook threshold ${STOCK_NAME_MATCH_THRESHOLD}). ${ask} ${unchanged}`;
	}
	if (reason === "name_disagrees") {
		const lead = one
			? `The only pantry match for "${query}" has a different name`
			: `The top pantry match for "${query}" has a different name`;
		return `${lead}, so it may be a different food. ${ask} ${unchanged}`;
	}
	if (reason === "same_name") {
		return `${candidateCount} pantry items have the same name as "${query}". ${ask} ${unchanged}`;
	}
	if (one) {
		return `One pantry item matched "${query}", but its score was too close to call. ${ask} ${unchanged}`;
	}
	return `${candidateCount} pantry items matched "${query}" with scores less than ${STOCK_NAME_SCORE_GAP} apart. ${ask} ${unchanged}`;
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

/**
 * Folded name with only the last word made singular, every other word kept:
 * "Eggs" and "eggs" give "egg", "Large eggs" gives "large egg". Sits between
 * the exact tier and the looser `stockNameKey` (which drops size and prep
 * words, so "Eggs" and "Large eggs" share a key).
 */
export function stockNameSingular(name: string): string {
	const tokens = foldStockName(name)
		.split(" ")
		.filter((token) => token.length > 0);
	const last = tokens.length - 1;
	if (last < 0) return "";
	tokens[last] = stemMatchToken(tokens[last] ?? "");
	return tokens.join(" ");
}

/**
 * Words that turn one food into another when put in front of it: "peanut
 * butter" is not butter, "oat milk" is not milk, "rice vinegar" is not rice.
 * A candidate with one of these that the query does not have never agrees.
 */
const FOOD_CHANGING_MODIFIERS = new Set([
	"almond",
	"apple",
	"cacao",
	"cashew",
	"cider",
	"cocoa",
	"coconut",
	"hazelnut",
	"macadamia",
	"oat",
	"peanut",
	"pistachio",
	"rice",
	"sesame",
	"soy",
	"soya",
	"sunflower",
	"walnut",
]);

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
 * vinegar" and "chicken" vs "Chicken breast" (different head noun), "oat
 * milk" vs "Milk" (the candidate is missing a query word), and "butter" vs
 * "Peanut butter" or "milk" vs "Oat milk" (the candidate adds a word from
 * `FOOD_CHANGING_MODIFIERS`).
 */
export function stockNamesAgree(query: string, candidateName: string): boolean {
	const queryTokens = stockNameTokens(query);
	const candidateTokens = stockNameTokens(candidateName);
	if (queryTokens.length === 0 || candidateTokens.length === 0) return false;
	if (stockNameKey(query) === stockNameKey(candidateName)) return true;
	const querySet = new Set(queryTokens);
	if (
		candidateTokens.some(
			(token) => FOOD_CHANGING_MODIFIERS.has(token) && !querySet.has(token),
		)
	) {
		return false;
	}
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
 * Resolve a name against the kitchen's Cargo rows without vectors, in this
 * order: folded exact name, `stockNameSingular`, then `stockNameKey`. The
 * first tier with exactly one row wins. Two or more rows on a tier are
 * returned (sorted by name) for the caller to choose from; a tier with no
 * rows falls through to the next.
 * Callers run this before any vector search.
 */
export function resolveStockNameInIndex<T extends { name: string }>(
	rows: readonly T[],
	query: string,
): StockNameIndexResolution<T> {
	const folded = foldStockName(query);
	if (!folded) return { kind: "none" };
	const exact = rows.filter((row) => foldStockName(row.name) === folded);
	if (exact.length === 1 && exact[0]) return { kind: "use", row: exact[0] };
	if (exact.length > 1) return { kind: "ambiguous", rows: byName(exact) };
	const singular = stockNameSingular(query);
	const singularRows = rows.filter(
		(row) => stockNameSingular(row.name) === singular,
	);
	if (singularRows.length === 1 && singularRows[0]) {
		return { kind: "use", row: singularRows[0] };
	}
	if (singularRows.length > 1) {
		return { kind: "ambiguous", rows: byName(singularRows) };
	}
	const key = stockNameKey(query);
	const keyed = rows.filter((row) => stockNameKey(row.name) === key);
	if (keyed.length === 1 && keyed[0]) return { kind: "use", row: keyed[0] };
	if (keyed.length > 1) return { kind: "ambiguous", rows: byName(keyed) };
	return { kind: "none" };
}

function byName<T extends { name: string }>(rows: readonly T[]): T[] {
	return rows
		.slice()
		.sort((a, b) => foldStockName(a.name).localeCompare(foldStockName(b.name)));
}

/**
 * Lexical score for a `contained_name` hit (Chef 1.12.1 F4): the cook
 * threshold plus the share of the row's words the query covers, so it is
 * never below a cook match and below an exact name (1). "milk" → "Whole
 * milk" covers 1 of 2 words: threshold + (1 - threshold) × 0.5.
 */
export function containedNameScore(
	query: string,
	rowName: string,
	cookThreshold: number = STOCK_NAME_MATCH_THRESHOLD,
): number {
	const queryTokens = new Set(stockNameTokens(query));
	const rowTokens = stockNameTokens(rowName);
	if (rowTokens.length === 0) return cookThreshold;
	const covered = rowTokens.filter((token) => queryTokens.has(token)).length;
	const coverage = Math.min(1, covered / rowTokens.length);
	const score = cookThreshold + (1 - cookThreshold) * coverage;
	return Math.min(0.99, Math.round(score * 1000) / 1000);
}

export type IngredientSearchReason =
	| "exact_name"
	| "contained_name"
	| "semantic_match"
	| "name_disagrees"
	| "below_cook_threshold";

type RankedHitBase<T> = T & {
	matchScore: number;
	cookMatch: boolean;
	/** Same as `matchType`; kept so older clients keep working. */
	reason: IngredientSearchReason;
};

export type RankedIngredientHit<T> = RankedHitBase<T> & {
	/** Why the hit is here (carry-over item 6: the canonical name). */
	matchType: IngredientSearchReason;
};

/**
 * Order search_ingredients results (#33): an exact Cargo name first, then
 * `contained` rows that agree by name (no vector needed), highest matchScore
 * first, then semantic hits by score (highest first). cookMatch needs both
 * the cook threshold and name agreement (`stockNamesAgree`), so "rice" never
 * reports "Rice vinegar" as a cook match. The reply keeps that order (v1.13.1
 * finding 2). Each hit carries `matchType` and its older alias `reason`.
 */
export function rankIngredientSearchHits<
	T extends { id: string; name: string },
>(
	query: string,
	exact: T | null | undefined,
	hits: ReadonlyArray<{ row: T; score: number }>,
	topK: number,
	cookThreshold: number = STOCK_NAME_MATCH_THRESHOLD,
	contained: ReadonlyArray<T> = [],
): Array<RankedIngredientHit<T>> {
	const out: Array<RankedHitBase<T>> = [];
	const taken = new Set<string>();
	if (exact) {
		out.push({
			...exact,
			matchScore: 1,
			cookMatch: true,
			reason: "exact_name",
		});
		taken.add(exact.id);
	}
	// Chef 1.12.0 item 2: rows whose name holds every query word and agrees
	// ("milk" → "Whole milk") rank next without needing a vector, so a missing
	// or stale embedding cannot hide them.
	const scoreById = new Map(hits.map((hit) => [hit.row.id, hit.score]));
	const containedHits: Array<RankedHitBase<T>> = [];
	for (const row of byName(contained)) {
		if (taken.has(row.id) || !stockNamesAgree(query, row.name)) continue;
		const score = scoreById.get(row.id);
		const semantic = score != null && Number.isFinite(score) ? score : 0;
		containedHits.push({
			...row,
			// Chef 1.12.1 F4: was the vector score or 0 (no vector), so a
			// cookMatch row could read matchScore 0.
			matchScore: Math.max(
				semantic,
				containedNameScore(query, row.name, cookThreshold),
			),
			cookMatch: true,
			reason: "contained_name",
		});
		taken.add(row.id);
	}
	// Within the class, highest matchScore first (ties keep name order).
	for (const { hit } of sortByScoreDesc(
		containedHits.map((hit) => ({ hit, score: hit.matchScore })),
	)) {
		out.push(hit);
	}
	const ranked = sortByScoreDesc(
		hits
			.filter((hit) => !taken.has(hit.row.id) && Number.isFinite(hit.score))
			.map((hit) => ({ ...hit })),
	);
	for (const hit of ranked) {
		const agrees = stockNamesAgree(query, hit.row.name);
		const reason: IngredientSearchReason =
			hit.score < cookThreshold
				? "below_cook_threshold"
				: agrees
					? "semantic_match"
					: "name_disagrees";
		out.push({
			...hit.row,
			matchScore: hit.score,
			cookMatch: reason === "semantic_match",
			reason,
		});
	}
	// v1.13.1 finding 2: class first (exact_name, contained_name, then vector
	// hits), score within a class. Vector scores are raw cosines from an
	// unprompted embedding and run high for short names (Honey 0.950 for
	// "egg"), so a name_disagrees hit could outscore a contained name; a
	// score is only comparable within its class.
	return out.slice(0, topK).map((hit) => ({ ...hit, matchType: hit.reason }));
}
