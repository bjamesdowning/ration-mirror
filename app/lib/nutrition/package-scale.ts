import type { SupportedUnit } from "~/lib/units";
import { gramsFromMassResolution } from "./mass-resolution";
import {
	agreedGramsPerCountUnit,
	nutrientsPer100gFromPackageTotals,
	withDerivedPer100g,
} from "./override-scale";
import { scaleNutrientsPer100g } from "./scale-nutrients";
import type { NutrientValues, NutritionSnapshot } from "./types";

const NUTRIENT_KEYS = [
	"energyKcal",
	"proteinG",
	"fatG",
	"carbG",
	"fiberG",
	"sugarG",
	"satFatG",
	"sodiumMg",
	"saltG",
] as const;

/** True when the block has at least one finite core macro (0 counts). */
export function hasCoreMacro(
	values: Partial<NutrientValues> | null | undefined,
): values is NutrientValues {
	if (!values) return false;
	return (["energyKcal", "proteinG", "fatG", "carbG"] as const).some((key) => {
		const value = values[key];
		return typeof value === "number" && Number.isFinite(value);
	});
}

function sameNutrient(
	a: number | null | undefined,
	b: number | null | undefined,
): boolean {
	if (a == null || b == null) return a == null && b == null;
	return Math.abs(a - b) <= Math.max(0.005, Math.abs(b) * 1e-6);
}

/**
 * Interpret a client override edit against the stored item so `perServing`
 * can never overwrite a known `per100g`.
 *
 * Web and iOS show `per100g` first ("Per 100 g") but older editors post the
 * edit as `{ per100g: null, perServing: <copy of perServing ?? per100g with the
 * typed fields> }`. The server used to divide that block by package grams,
 * so typing 60 kcal on a 1 L carton stored 6 kcal per 100 g.
 *
 * Rules (only for `user_override` with `per100g` missing and a stored
 * `per100g`):
 * - Fields that differ from the block the client copied were typed against
 *   the displayed per-100 g values, so they become the new per-100 g values.
 * - Untouched fields keep the stored per-100 g values.
 * - A stored household or per-unit `perServing` keeps its gram weight and is
 *   recomputed from the new density.
 *
 * Payloads that carry `per100g` are returned unchanged: `per100g` wins.
 */
export function resolveOverrideEditBasis(
	incoming: NutritionSnapshot,
	existing: NutritionSnapshot | null | undefined,
): NutritionSnapshot {
	if (incoming.source !== "user_override") return incoming;
	if (hasCoreMacro(incoming.per100g)) return incoming;
	const edited = incoming.perServing;
	if (!edited) return incoming;
	const storedDensity = existing?.per100g;
	if (!hasCoreMacro(storedDensity)) return incoming;

	const seed = existing?.perServing ?? storedDensity;
	const per100g = { ...storedDensity } as NutrientValues;
	for (const key of NUTRIENT_KEYS) {
		const next = edited[key];
		if (!sameNutrient(next, seed[key])) {
			(per100g as Record<string, number | null>)[key] = next ?? null;
		}
	}
	const portionGrams = existing?.perServing
		? agreedGramsPerCountUnit(storedDensity, existing.perServing)
		: null;
	return {
		...incoming,
		per100g,
		perServing:
			portionGrams != null && portionGrams > 0
				? scaleNutrientsPer100g(per100g, portionGrams)
				: null,
	};
}

export type ScaleCargoNutritionOptions = {
	/** Prior package size — used to backfill density from package totals. */
	previousQuantity?: number | null;
	previousUnit?: SupportedUnit | null;
};

/**
 * Package mass for nutrition scaling. Delegates to quality-aware mass resolver.
 * Volume units with unknown density use 1 g/ml (`assumed_1g_ml`) so liter/ml edits
 * still rescale package totals.
 */
export function gramsForNutritionPackage(
	quantity: number | null | undefined,
	unit: SupportedUnit | null | undefined,
	name: string,
): number | null {
	return gramsFromMassResolution(quantity, unit, name);
}

/**
 * Align cargo nutrition package totals (`perServing`) with the current qty/unit.
 *
 * - Whenever `per100g` is known (any source, including user overrides) it is
 *   authoritative: `perServing` is recomputed from it and can never replace it.
 * - User override without `per100g`: package totals are authoritative; derive
 *   density from the previous package when possible, otherwise keep totals and
 *   backfill density for the new size (e.g. correcting "1 unit" → "1 L").
 *
 * Pure / isomorphic — safe for Cargo edit and scan review clients.
 */
export function scaleCargoNutritionToPackage(
	snapshot: NutritionSnapshot,
	quantity: number | null | undefined,
	unit: SupportedUnit | null | undefined,
	name: string,
	opts?: ScaleCargoNutritionOptions,
): NutritionSnapshot {
	const newGrams = gramsForNutritionPackage(quantity, unit, name);

	const previousQuantity = opts?.previousQuantity;
	const previousUnit = opts?.previousUnit;
	const oldGrams = gramsForNutritionPackage(
		previousQuantity,
		previousUnit ?? null,
		name,
	);

	const isOverride = snapshot.source === "user_override";

	if (isOverride && snapshot.perServing && !hasCoreMacro(snapshot.per100g)) {
		if (oldGrams != null && oldGrams > 0) {
			const per100g = nutrientsPer100gFromPackageTotals(
				snapshot.perServing,
				oldGrams,
			);
			if (per100g && newGrams != null && newGrams > 0) {
				return {
					...snapshot,
					per100g,
					perServing: scaleNutrientsPer100g(per100g, newGrams),
				};
			}
			if (per100g) {
				return {
					...snapshot,
					per100g,
					perServing:
						newGrams != null && newGrams > 0
							? scaleNutrientsPer100g(per100g, newGrams)
							: null,
				};
			}
		}
		if (newGrams != null && newGrams > 0) {
			// Correcting package size without a prior mass — keep absolute totals.
			return withDerivedPer100g(
				{ ...snapshot, per100g: null },
				quantity,
				unit,
				name,
			);
		}
		return snapshot;
	}

	const per100g = snapshot.per100g;
	if (per100g && newGrams != null && newGrams > 0) {
		return {
			...snapshot,
			per100g,
			perServing: scaleNutrientsPer100g(per100g, newGrams),
		};
	}

	if (per100g && (newGrams == null || newGrams <= 0)) {
		// Count/can/pack packages have no mass. Keep an existing household
		// perServing (USDA cup/serving) when the prior package was also massless —
		// wiping it forces density-only cargo and breaks provision Eat macros.
		// Still clear when shrinking from a known mass package (e.g. 1 L → 1 unit)
		// so liter package totals are never treated as per-count nutrients.
		const priorMassUnknown = oldGrams == null || oldGrams <= 0;
		return {
			...snapshot,
			per100g,
			perServing: priorMassUnknown ? (snapshot.perServing ?? null) : null,
		};
	}

	return snapshot;
}

/**
 * True when quantity or unit actually changed enough to warrant rescale.
 */
export function cargoPackageSizeChanged(
	prevQuantity: number,
	prevUnit: string,
	nextQuantity: number,
	nextUnit: string,
): boolean {
	return prevQuantity !== nextQuantity || prevUnit !== nextUnit;
}
