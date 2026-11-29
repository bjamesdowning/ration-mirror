/**
 * Supply dock merge rules (#9). Pure: no D1, Vectorize, or Workers APIs.
 *
 * Docking a Supply List adds each purchased Supply Item to Cargo. The item
 * merges into an existing Cargo line only when it is clearly the same food:
 *
 * 1. `linked_item` — the Supply Item's `sourceCargoId` (the Cargo line it
 *    was planned from), when that line still exists in the same domain and
 *    the units convert.
 * 2. `exact_name` — the same normalised name (`normalizeForCargoKey`: case,
 *    punctuation, prep words, plural) in the same domain.
 * 3. `similar_name` — a semantic (vector) hit, only when the names agree
 *    lexically (`stockNamesAgree`: same head noun, no food-changing word
 *    such as "oat" in "Oat milk") **and** the units are in the same family
 *    (mass with mass, volume with volume, count with count). A fuzzy hit
 *    never converts litres to grams through an ingredient density.
 *
 * 4. `contained_name` — no vectors needed (Chef 1.12.0 item 2): every word
 *    of the Supply Item's name is in exactly one Cargo line's name, in the
 *    same domain and unit family, and `stockNamesAgree` passes. "milk" docks
 *    into "Whole milk"; "rice" never docks into "Rice vinegar". Two or more
 *    such lines is ambiguous and falls through to the vector tier.
 *
 * Anything else becomes a new Cargo line (`matchedBy: null` in replies). Web, iOS, MCP and Copilot all dock
 * through `completeSupplyList` → `dockSupplyItems`, so they share these rules.
 */

import { stockNamesAgree } from "./mcp/name-match";
import { getUnitMultiplier, toSupportedUnit } from "./units";

export type DockMatchedBy =
	| "linked_item"
	| "exact_name"
	| "contained_name"
	| "similar_name";

export type DockFuzzyRefusal = "name_disagrees" | "unit_family";

/** True when `a` converts to `b` without an ingredient density. */
export function dockUnitsSameFamily(a: string, b: string): boolean {
	return getUnitMultiplier(toSupportedUnit(a), toSupportedUnit(b)) !== null;
}

/**
 * Whether a semantic hit may take a docked item. `null` means it may;
 * otherwise the reason it may not (the item becomes a new Cargo line).
 */
export function refuseDockFuzzyMerge(
	incoming: { name: string; unit: string },
	target: { name: string; unit: string },
): DockFuzzyRefusal | null {
	if (!stockNamesAgree(incoming.name, target.name)) return "name_disagrees";
	if (!dockUnitsSameFamily(incoming.unit, target.unit)) return "unit_family";
	return null;
}

/** Fuzzy-hit quantity in the target's unit (no density), or null. */
export function convertDockQuantitySameFamily(
	quantity: number,
	from: string,
	to: string,
): number | null {
	const multiplier = getUnitMultiplier(
		toSupportedUnit(from),
		toSupportedUnit(to),
	);
	if (multiplier === null) return null;
	return quantity * multiplier;
}

/**
 * The single Cargo line whose name contains every word of the incoming name
 * (same domain, same unit family, names agree), or null when none or more
 * than one qualify. Pure lexical tier that runs before any vector search.
 */
export function findDockContainedMatch<
	T extends { name: string; unit: string; domain?: string | null },
>(
	incoming: { name: string; unit: string; domain?: string | null },
	rows: readonly T[],
): T | null {
	let found: T | null = null;
	for (const row of rows) {
		if ((row.domain ?? "food") !== (incoming.domain ?? "food")) continue;
		if (refuseDockFuzzyMerge(incoming, row) !== null) continue;
		if (found) return null;
		found = row;
	}
	return found;
}
