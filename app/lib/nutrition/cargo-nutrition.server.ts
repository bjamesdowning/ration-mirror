import type { SupportedUnit } from "~/lib/units";
import { upgradeNutritionSnapshotToV2 } from "./adapters";
import { estimateNutritionWithAi } from "./ai-estimate.server";
import { resolveHouseholdServingGrams } from "./fdc-portion.server";
import { resolveFoodName } from "./resolve-food.server";
import {
	projectNullableValuesToLegacy,
	scaleNullableNutrientValues,
} from "./scale-nutrients";
import type {
	NullableNutrientValues,
	NutritionSnapshot,
	NutritionSnapshotV2,
} from "./types";
import { isUsdaNutrientProfileUsable } from "./usda-profile-quality";

export type ResolveCargoNutritionOptions = {
	quantity?: number | null;
	unit?: SupportedUnit | null;
	/**
	 * When true (caller already checked nutrition-ai-estimate), attempt AI fill
	 * on USDA miss. Default false — manual/CSV/API paths must never AI-estimate.
	 */
	allowAiEstimate?: boolean;
	organizationId?: string;
	userId?: string;
	/**
	 * Attach a medium-quality USDA match. Only scan review (a person checks the
	 * numbers before saving) sets this. Every other Cargo path uses the same
	 * high-confidence bar as Meals and reports `low_confidence` instead.
	 */
	acceptMediumMatch?: boolean;
	/** Receives why nutrition was or wasn't attached (for agent warnings). */
	onOutcome?: (outcome: CargoNutritionOutcome) => void;
};

/** Why Cargo nutrition was or wasn't attached on auto-resolve. */
export type CargoNutritionOutcome =
	| {
			status: "matched";
			matchQuality: string | null;
			description: string | null;
	  }
	| {
			status: "low_confidence";
			matchQuality: string | null;
			description: string | null;
	  }
	| { status: "no_nutrition"; description: string | null }
	/** Chef 1.12.1 F1: USDA lookup deferred until after the dock commits. */
	| { status: "pending" };

/** All four core macros known. A missing macro is unknown, never 0. */
export function hasAllCoreMacros(values: NullableNutrientValues): boolean {
	return (["energyKcal", "proteinG", "fatG", "carbG"] as const).every(
		(key) => values[key] != null && Number.isFinite(values[key]),
	);
}

/**
 * Resolve nutrition for a cargo item name against USDA seed DB.
 * Cargo stores **density** (`per100g`) as authoritative; `perServing` is an
 * optional household portion (cup/serving), never the cargo package total.
 * Automated USDA name matches are never marked `verified` (user/barcode only).
 *
 * Incomplete or Atwater-inconsistent USDA energy profiles are treated as misses
 * so scan review can fall through to AI estimate when allowed.
 */
export async function resolveAndBuildCargoNutrition(
	env: Env,
	name: string,
	opts?: ResolveCargoNutritionOptions,
): Promise<NutritionSnapshot | null> {
	const resolved = await resolveFoodName(env, name, {
		organizationId: opts?.organizationId,
		userId: opts?.userId,
	});
	const usable =
		resolved != null &&
		isUsdaNutrientProfileUsable(resolved.nutrientsPer100g) &&
		hasAllCoreMacros(resolved.nutrientsPer100g);
	const confident =
		resolved != null &&
		(resolved.autoAccept !== false || opts?.acceptMediumMatch === true);
	if (resolved && usable && !confident) {
		opts?.onOutcome?.({
			status: "low_confidence",
			matchQuality: resolved.matchQuality ?? null,
			description: resolved.description ?? null,
		});
	} else if (resolved && !usable) {
		opts?.onOutcome?.({
			status: "no_nutrition",
			description: resolved.description ?? null,
		});
	}
	if (resolved && usable && confident) {
		opts?.onOutcome?.({
			status: "matched",
			matchQuality: resolved.matchQuality ?? null,
			description: resolved.description ?? null,
		});
		let householdPerServing = null;
		if (resolved.fdcId != null) {
			const household = await resolveHouseholdServingGrams(env, resolved.fdcId);
			if (household.grams != null && household.grams > 0) {
				householdPerServing = projectNullableValuesToLegacy(
					scaleNullableNutrientValues(
						resolved.nutrientsPer100g,
						household.grams / 100,
					),
				);
			}
		}

		return {
			source: "usda",
			confidence: resolved.autoAccept ? 0.95 : 0.7,
			verified: false,
			per100g: projectNullableValuesToLegacy(resolved.nutrientsPer100g),
			perServing: householdPerServing,
			fdcId: resolved.fdcId,
			description: resolved.description,
		};
	}

	if (opts?.allowAiEstimate) {
		return estimateNutritionWithAi(env, name, {
			quantity: opts.quantity,
			unit: opts.unit,
			organizationId: opts.organizationId,
			userId: opts.userId,
		});
	}

	if (!resolved) {
		opts?.onOutcome?.({ status: "no_nutrition", description: null });
	}
	return null;
}

/** Same as {@link resolveAndBuildCargoNutrition} with v2 provenance / match / mass. */
export async function resolveAndBuildCargoNutritionV2(
	env: Env,
	name: string,
	opts?: ResolveCargoNutritionOptions,
): Promise<NutritionSnapshotV2 | null> {
	const resolved = await resolveFoodName(env, name, {
		organizationId: opts?.organizationId,
		userId: opts?.userId,
	});
	if (!resolved || !isUsdaNutrientProfileUsable(resolved.nutrientsPer100g)) {
		const legacy = opts?.allowAiEstimate
			? await estimateNutritionWithAi(env, name, {
					quantity: opts.quantity,
					unit: opts.unit,
					organizationId: opts.organizationId,
					userId: opts.userId,
				})
			: null;
		return legacy ? upgradeNutritionSnapshotToV2(legacy) : null;
	}

	let householdGrams: number | null = null;
	let portionId: number | null = null;
	let portionDescription: string | null = null;
	if (resolved.fdcId != null) {
		const household = await resolveHouseholdServingGrams(env, resolved.fdcId);
		householdGrams = household.grams;
		portionId = household.portion?.id ?? null;
		portionDescription =
			household.portion?.portionDescription ??
			household.portion?.measureUnit ??
			null;
	}

	const perServingNullable =
		householdGrams != null && householdGrams > 0
			? scaleNullableNutrientValues(
					resolved.nutrientsPer100g,
					householdGrams / 100,
				)
			: null;

	const legacy: NutritionSnapshot = {
		source: "usda",
		confidence: resolved.autoAccept ? 0.95 : 0.7,
		verified: false,
		per100g: projectNullableValuesToLegacy(resolved.nutrientsPer100g),
		perServing: perServingNullable
			? projectNullableValuesToLegacy(perServingNullable)
			: null,
		fdcId: resolved.fdcId,
		description: resolved.description,
	};

	const v2 = upgradeNutritionSnapshotToV2(legacy);
	return {
		...v2,
		per100g: resolved.nutrientsPer100g,
		perServing: perServingNullable,
		matchQuality: resolved.matchQuality ?? "high",
		verified: false,
		provenance: resolved.provenance ?? null,
		match: resolved.match ?? null,
		mass: {
			grams: householdGrams,
			method: householdGrams != null ? "fdc_portion" : "unknown",
			confidence: householdGrams != null ? 0.85 : 0,
			portionId,
			portionDescription,
		},
	};
}
