import { agreedGramsPerCountUnit } from "./override-scale";
import { emptyNutrients, scaleNutrientsPer100g } from "./scale-nutrients";
import type {
	MealNutritionSnapshot,
	NutrientValues,
	NutritionSnapshot,
	NutritionSource,
} from "./types";

/** Conversion factor: 1 kcal = 4.184 kJ. */
export const KJ_PER_KCAL = 4.184;

export type ProvenanceLabel = "USDA" | "AI Estimate" | "Override" | "Blank";

/** Which nutrient block Cargo is displaying (density / household serving — never package). */
export type CargoNutritionBasisLabel = "Per 100 g" | "Per serving";

export function kcalToKj(kcal: number): number {
	return kcal * KJ_PER_KCAL;
}

export function isMealNutritionSnapshot(
	nutrition: MealNutritionSnapshot | NutritionSnapshot,
): nutrition is MealNutritionSnapshot {
	return (
		"coverage" in nutrition &&
		"attributions" in nutrition &&
		"computedAt" in nutrition
	);
}

export function provenanceLabel(
	source: NutritionSource | null | undefined,
	hasValues: boolean,
): ProvenanceLabel {
	if (!hasValues || !source) return "Blank";
	switch (source) {
		case "usda":
			return "USDA";
		case "ai_estimate":
			return "AI Estimate";
		case "user_override":
			return "Override";
		default:
			return "Blank";
	}
}

/**
 * Cargo display basis: density first, then household serving — never package totals.
 * Matches {@link getDisplayNutrients} for mode `"cargo"`.
 */
export function cargoNutritionBasisLabel(
	nutrition: NutritionSnapshot | null | undefined,
): CargoNutritionBasisLabel | null {
	if (!nutrition) return null;
	if (nutrition.per100g != null) return "Per 100 g";
	if (nutrition.perServing != null) return "Per serving";
	return null;
}

/** Panel subtitle for meal vs cargo. */
export function nutritionPanelBasisSuffix(
	nutrition: MealNutritionSnapshot | NutritionSnapshot | null,
	mode: "meal" | "cargo",
): string | null {
	if (mode === "meal") return "Per recipe serving";
	if (nutrition && isMealNutritionSnapshot(nutrition)) {
		return "Per recipe serving";
	}
	return cargoNutritionBasisLabel(
		nutrition && !isMealNutritionSnapshot(nutrition) ? nutrition : null,
	);
}

export function formatCoveragePercent(coverage: number): string {
	const pct = Math.round(Math.max(0, Math.min(1, coverage)) * 100);
	return `${pct}%`;
}

/** Meal: per recipe serving. Cargo: density (per 100 g) first, then household serving. */
export function getDisplayNutrients(
	nutrition: MealNutritionSnapshot | NutritionSnapshot | null,
	mode: "meal" | "cargo",
): NutrientValues | null {
	if (!nutrition) return null;
	if (isMealNutritionSnapshot(nutrition)) {
		return nutrition.perServing;
	}
	if (mode === "meal") {
		return nutrition.perServing;
	}
	return nutrition.per100g ?? nutrition.perServing;
}

export type MacroPatch = Partial<
	Pick<NutrientValues, "energyKcal" | "proteinG" | "fatG" | "carbG">
>;

/**
 * Apply editable macro fields; always marks provenance as user_override + verified.
 *
 * Edits apply to the block the panel shows. When the item has `per100g`
 * (shown as "Per 100 g"), the typed values are per-100 g values: `per100g` is
 * kept and updated, and a household/per-unit `perServing` keeps its gram
 * weight. Without `per100g` the panel shows `perServing`, so the edit stays a
 * per-serving/package edit and the server derives density on save.
 */
export function applyUserOverrideToSnapshot(
	prev: NutritionSnapshot | null,
	patch: MacroPatch,
): NutritionSnapshot {
	const patchBlock = (base: NutrientValues): NutrientValues => ({
		...base,
		energyKcal: patch.energyKcal ?? base.energyKcal,
		proteinG: patch.proteinG ?? base.proteinG,
		fatG: patch.fatG ?? base.fatG,
		carbG: patch.carbG ?? base.carbG,
	});

	if (prev?.per100g) {
		const per100g = patchBlock(prev.per100g);
		const portionGrams = prev.perServing
			? agreedGramsPerCountUnit(prev.per100g, prev.perServing)
			: null;
		return {
			source: "user_override",
			confidence: 1,
			verified: true,
			per100g,
			perServing:
				portionGrams != null && portionGrams > 0
					? scaleNutrientsPer100g(per100g, portionGrams)
					: null,
			fdcId: prev.fdcId ?? null,
			description: prev.description ?? null,
		};
	}

	const base = prev?.perServing ?? emptyNutrients();
	return {
		source: "user_override",
		confidence: 1,
		verified: true,
		// No density yet: package totals re-derive per100g on save/scale.
		per100g: null,
		perServing: patchBlock(base),
		fdcId: prev?.fdcId ?? null,
		description: prev?.description ?? null,
	};
}

export function blankCargoNutritionSnapshot(): NutritionSnapshot {
	return {
		source: "user_override",
		confidence: 1,
		verified: true,
		per100g: null,
		perServing: emptyNutrients(),
		fdcId: null,
		description: null,
	};
}
