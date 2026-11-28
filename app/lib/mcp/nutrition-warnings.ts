/**
 * Nutrition sanity warnings for agent reads (#16).
 *
 * These only add a `nutritionWarnings` list next to numbers that look wrong.
 * They never change a stored or computed value: the shared resolver, Galley
 * import, web and iOS are untouched. An engine fix is a separate, flagged
 * change. Agents are told to confirm flagged numbers with the person.
 */

import { convertIngredientAmountToGrams } from "../nutrition/scale-nutrients";
import { toSupportedUnit } from "../units";

export type NutritionWarningCode =
	| "low_coverage"
	| "unmatched_ingredients"
	| "servings_default_high_kcal"
	| "salt_without_sodium"
	| "per_serving_equals_stock"
	| "high_kcal_entry"
	| "high_portion_mass";

export type NutritionWarning = { code: NutritionWarningCode; message: string };

/** Coverage under this, with status `current`, is flagged. */
export const LOW_COVERAGE_THRESHOLD = 0.8;
/** kcal per serving above this is flagged when servings is the default 1. */
export const DEFAULT_SERVINGS_KCAL_LIMIT = 1500;
/** One Fuel entry above this many kcal per serving is flagged. */
export const ENTRY_KCAL_LIMIT = 1500;
/** One Fuel entry heavier than this (g or ml) is flagged. */
export const PORTION_MASS_LIMIT_G = 1500;
/** Cargo stock at or above this (g) whose per-serving equals the stock is flagged. */
export const STOCK_SERVING_MIN_G = 500;
/** Relative tolerance for "per serving equals the whole stock". */
const STOCK_SERVING_TOLERANCE = 0.02;
/** Ingredient names listed in an unmatched warning before "+N more". */
const UNMATCHED_NAMES_SHOWN = 3;

const SALT_WORD = /\bsalt\b/i;

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function finite(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function roundKcal(value: number): number {
	return Math.round(value);
}

export type MealWarningIngredient = {
	ingredientName: string;
	isOptional?: boolean | null;
	orderIndex?: number | null;
};

export type MealWarningInput = {
	nutrition: unknown;
	nutritionStatus?: string | null;
	servings?: number | null;
	/**
	 * Ingredient lines in the order nutrition was computed (orderIndex). Omit
	 * when the read does not load them; ingredient checks are then skipped.
	 */
	ingredients?: readonly MealWarningIngredient[] | null;
};

/**
 * Meal warnings. Coverage and ingredient checks run only on a `current`
 * snapshot, because a pending recompute may not match today's ingredients.
 */
export function mealNutritionWarnings(
	input: MealWarningInput,
): NutritionWarning[] {
	const nutrition = input.nutrition;
	if (!isRecord(nutrition)) return [];
	const perServing = isRecord(nutrition.perServing)
		? nutrition.perServing
		: null;
	const current = (input.nutritionStatus ?? "current") === "current";
	const warnings: NutritionWarning[] = [];

	const coverage = finite(nutrition.coverage);
	if (current && coverage != null && coverage < LOW_COVERAGE_THRESHOLD) {
		warnings.push({
			code: "low_coverage",
			message: `Only ${Math.round(coverage * 100)}% of the ingredient weight has nutrition data, so these numbers are likely too low.`,
		});
	}

	const ingredients = input.ingredients
		? [...input.ingredients].sort(
				(a, b) => (a.orderIndex ?? 0) - (b.orderIndex ?? 0),
			)
		: null;
	const attributions = Array.isArray(nutrition.attributions)
		? nutrition.attributions
		: null;
	if (current && ingredients && ingredients.length > 0 && attributions) {
		const matched = new Set(
			attributions.flatMap((row) => {
				const index = isRecord(row) ? finite(row.ingredientIndex) : null;
				return index == null ? [] : [index];
			}),
		);
		const outOfRange = [...matched].some(
			(index) => index < 0 || index >= ingredients.length,
		);
		if (!outOfRange) {
			const unmatched = ingredients.filter(
				(ingredient, index) =>
					ingredient.isOptional !== true && !matched.has(index),
			);
			if (unmatched.length > 0) {
				const shown = unmatched
					.slice(0, UNMATCHED_NAMES_SHOWN)
					.map((ingredient) => ingredient.ingredientName);
				const more = unmatched.length - shown.length;
				warnings.push({
					code: "unmatched_ingredients",
					message: `No nutrition match for ${shown.join(", ")}${more > 0 ? ` and ${more} more` : ""}; they add nothing to these numbers.`,
				});
			}
		}
	}

	const kcal = perServing ? finite(perServing.energyKcal) : null;
	const servings = input.servings ?? 1;
	if (servings === 1 && kcal != null && kcal > DEFAULT_SERVINGS_KCAL_LIMIT) {
		warnings.push({
			code: "servings_default_high_kcal",
			message: `${roundKcal(kcal)} kcal per serving with servings 1. This may be the whole batch; ask how many servings it makes.`,
		});
	}

	if (current && ingredients && perServing) {
		const salted = ingredients.some(
			(ingredient) =>
				ingredient.isOptional !== true &&
				SALT_WORD.test(ingredient.ingredientName),
		);
		const sodium = finite(perServing.sodiumMg);
		if (salted && (sodium == null || sodium <= 0)) {
			warnings.push({
				code: "salt_without_sodium",
				message: "The recipe has salt but sodium is missing or 0.",
			});
		}
	}

	return warnings;
}

export type CargoWarningInput = {
	name: string;
	quantity: number;
	unit: string;
	nutrition: unknown;
};

/**
 * Cargo warnings: per-serving nutrition that equals the whole stock (a
 * multi-serving pack whose serving was set to the pack), and salt with no
 * sodium.
 */
export function cargoNutritionWarnings(
	input: CargoWarningInput,
): NutritionWarning[] {
	const nutrition = input.nutrition;
	if (!isRecord(nutrition)) return [];
	const per100g = isRecord(nutrition.per100g) ? nutrition.per100g : null;
	const perServing = isRecord(nutrition.perServing)
		? nutrition.perServing
		: null;
	const warnings: NutritionWarning[] = [];

	const servingKcal = perServing ? finite(perServing.energyKcal) : null;
	const per100Kcal = per100g ? finite(per100g.energyKcal) : null;
	if (
		servingKcal != null &&
		servingKcal > 0 &&
		per100Kcal != null &&
		per100Kcal > 0
	) {
		const grams = convertIngredientAmountToGrams(
			input.quantity,
			toSupportedUnit(input.unit),
			input.name,
		);
		if (grams != null && grams >= STOCK_SERVING_MIN_G) {
			const stockKcal = (per100Kcal * grams) / 100;
			if (
				Math.abs(servingKcal - stockKcal) <=
				stockKcal * STOCK_SERVING_TOLERANCE
			) {
				warnings.push({
					code: "per_serving_equals_stock",
					message: `Per-serving nutrition (${roundKcal(servingKcal)} kcal) equals the whole stock of ${Math.round(grams)} g. The serving size is probably the pack.`,
				});
			}
		}
	}

	if (SALT_WORD.test(input.name) && per100g) {
		const sodium = finite(per100g.sodiumMg);
		if (sodium == null || sodium <= 0) {
			warnings.push({
				code: "salt_without_sodium",
				message: "Salt with sodium missing or 0.",
			});
		}
	}

	return warnings;
}

export type IntakeWarningInput = {
	energyKcal?: number | null;
	servings?: number | null;
	loggedAmount?: number | null;
	loggedUnit?: string | null;
};

const MASS_UNITS_IN_GRAMS: Record<string, number> = {
	g: 1,
	kg: 1000,
	ml: 1,
	l: 1000,
};

/** Fuel / intake row warnings: very large kcal or portion mass for one entry. */
export function intakeNutritionWarnings(
	input: IntakeWarningInput,
): NutritionWarning[] {
	const warnings: NutritionWarning[] = [];
	const kcal = finite(input.energyKcal);
	const servings = finite(input.servings);
	const perServing =
		kcal == null
			? null
			: servings != null && servings > 0
				? kcal / servings
				: kcal;
	if (perServing != null && perServing > ENTRY_KCAL_LIMIT) {
		warnings.push({
			code: "high_kcal_entry",
			message: `${roundKcal(perServing)} kcal per serving in one entry. Check the portion with the person.`,
		});
	}
	const amount = finite(input.loggedAmount);
	const factor = input.loggedUnit
		? MASS_UNITS_IN_GRAMS[input.loggedUnit.trim().toLowerCase()]
		: undefined;
	if (
		amount != null &&
		factor != null &&
		amount * factor > PORTION_MASS_LIMIT_G
	) {
		warnings.push({
			code: "high_portion_mass",
			message: `${Math.round(amount * factor)} g in one entry. Check the portion with the person.`,
		});
	}
	return warnings;
}

/** Spread helper: `{ nutritionWarnings }` only when there is at least one. */
export function withNutritionWarnings(warnings: readonly NutritionWarning[]): {
	nutritionWarnings?: NutritionWarning[];
} {
	return warnings.length > 0 ? { nutritionWarnings: [...warnings] } : {};
}
