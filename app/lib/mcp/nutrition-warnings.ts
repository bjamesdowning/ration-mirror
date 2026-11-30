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
	| "high_portion_mass"
	| "per100g_energy_too_high"
	| "per100g_macros_over_100g"
	| "per100g_energy_macro_mismatch"
	| "low_confidence"
	| "no_nutrition"
	| "nutrition_pending"
	| "partial_micronutrients";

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
/**
 * Highest plausible kcal per 100 g. Pure fat is about 884-900 kcal per
 * 100 g, so anything above this is impossible for food.
 */
export const PER100G_KCAL_LIMIT = 900;
/** Protein + fat + carbs above this many grams per 100 g is impossible. */
export const PER100G_MACRO_LIMIT_G = 100;
/**
 * Stated kcal per 100 g against 4/4/9 kcal per gram of protein, carbs and
 * fat. Flagged only when both the ratio is outside this band and the gap is
 * larger than `ENERGY_MACRO_MIN_GAP_KCAL`, so fibre, alcohol, polyols and
 * rounding on labels do not trip it.
 */
const ENERGY_MACRO_RATIO_LOW = 0.6;
const ENERGY_MACRO_RATIO_HIGH = 1.5;
const ENERGY_MACRO_MIN_GAP_KCAL = 60;

/**
 * Ingredients with negligible calories: water, salt, raising agents, dried
 * spices and herbs, and similar. Coverage and unmatched-ingredient warnings
 * ignore them, because a missing match for them does not make the numbers
 * meaningfully wrong. Multi-word phrases are matched first.
 */
const NEGLIGIBLE_PHRASES = [
	"baking powder",
	"baking soda",
	"bicarbonate of soda",
	"bicarb soda",
	"cream of tartar",
	"black pepper",
	"white pepper",
	"pepper flakes",
	"chili flakes",
	"chilli flakes",
	"chili powder",
	"chilli powder",
	"curry powder",
	"garlic powder",
	"onion powder",
	"ginger powder",
	"ground ginger",
	"garam masala",
	"five spice",
	"mixed spice",
	"mixed herbs",
	"italian seasoning",
	"bay leaf",
	"bay leaves",
	"star anise",
	"fennel seeds",
	"mustard seeds",
	"cumin seeds",
	"coriander seeds",
	"vanilla extract",
	"food colouring",
	"food coloring",
	"lemon zest",
	"lime zest",
	"orange zest",
	"stock cube",
	"bouillon cube",
	"ice cubes",
	"salt and pepper",
	"peppercorns",
	"ground pepper",
	"cracked pepper",
	"pepper to taste",
	"sweet paprika",
	"water",
	"ice",
	"salt",
	"allspice",
	"basil",
	"cardamom",
	"cayenne",
	"chives",
	"cilantro",
	"cinnamon",
	"cloves",
	"coriander",
	"cumin",
	"dill",
	"mint",
	"nutmeg",
	"oregano",
	"paprika",
	"parsley",
	"rosemary",
	"saffron",
	"sage",
	"seasoning",
	"spice",
	"spices",
	"sumac",
	"tarragon",
	"thyme",
	"turmeric",
	"yeast",
	"za atar",
	"zaatar",
].sort((a, b) => b.length - a.length);

/**
 * Words allowed around a negligible phrase: "a pinch of sea salt", "fresh
 * basil leaves", "cold water". Colours and food words are not here, so
 * "red pepper" and "bell pepper" stay real ingredients.
 */
const NEGLIGIBLE_QUALIFIERS = new Set([
	"a",
	"and",
	"boiling",
	"chopped",
	"cold",
	"coarse",
	"crushed",
	"dash",
	"dried",
	"dry",
	"fine",
	"flaky",
	"fresh",
	"freshly",
	"ground",
	"handful",
	"hot",
	"iodised",
	"iodized",
	"kosher",
	"leaf",
	"leaves",
	"lukewarm",
	"minced",
	"of",
	"optional",
	"or",
	"pinch",
	"sea",
	"smoked",
	"sprig",
	"sprigs",
	"table",
	"tap",
	"taste",
	"to",
	"warm",
	"whole",
]);

/**
 * True when an ingredient line is water, salt, a raising agent, a spice, a
 * dried or fresh herb, or similar: every word is a negligible phrase or a
 * neutral qualifier, and at least one negligible phrase is present.
 */
export function isNegligibleCalorieIngredient(name: string): boolean {
	let text = ` ${name
		.normalize("NFKD")
		.replace(/\p{M}+/gu, "")
		.toLowerCase()
		.replace(/[^a-z]+/g, " ")
		.trim()} `;
	if (text.trim().length === 0) return false;
	let found = false;
	for (const phrase of NEGLIGIBLE_PHRASES) {
		const needle = ` ${phrase} `;
		while (text.includes(needle)) {
			text = text.replace(needle, " ");
			found = true;
		}
	}
	if (!found) return false;
	return text
		.split(" ")
		.filter((word) => word.length > 0)
		.every((word) => NEGLIGIBLE_QUALIFIERS.has(word));
}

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
	quantity?: number | null;
	unit?: string | null;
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
 * Negligible-calorie lines (`isNegligibleCalorieIngredient`) are ignored by
 * the coverage and unmatched checks: when every unmatched required line is
 * negligible, coverage is not flagged; otherwise their weight is taken out
 * of the coverage denominator when it can be worked out.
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
	// A hand-set Meal override (update_meal nutritionOverride) has no
	// Ingredient attributions, so ingredient and coverage checks do not apply.
	const override = nutrition.source === "user_override";
	const warnings: NutritionWarning[] = [];

	const ingredients = input.ingredients
		? [...input.ingredients].sort(
				(a, b) => (a.orderIndex ?? 0) - (b.orderIndex ?? 0),
			)
		: null;
	const attributions = Array.isArray(nutrition.attributions)
		? nutrition.attributions
		: null;
	const lines =
		current && !override
			? classifyIngredientLines(ingredients, attributions)
			: null;

	const rawCoverage = finite(nutrition.coverage);
	const adjusted =
		rawCoverage != null && lines
			? coverageWithoutNegligible(rawCoverage, attributions ?? [], lines)
			: null;
	const coverage = adjusted ?? rawCoverage;
	if (
		current &&
		!override &&
		coverage != null &&
		coverage < LOW_COVERAGE_THRESHOLD
	) {
		const note =
			adjusted != null ? " (not counting water, salt, spices and herbs)" : "";
		warnings.push({
			code: "low_coverage",
			message: `Only ${Math.round(coverage * 100)}% of the ingredient weight${note} has nutrition data, so these numbers are likely too low.`,
		});
	}

	if (lines && lines.unmatched.length > 0) {
		const shown = lines.unmatched
			.slice(0, UNMATCHED_NAMES_SHOWN)
			.map((ingredient) => ingredient.ingredientName);
		const more = lines.unmatched.length - shown.length;
		warnings.push({
			code: "unmatched_ingredients",
			message: `No nutrition match for ${shown.join(", ")}${more > 0 ? ` and ${more} more` : ""}; they add nothing to these numbers.`,
		});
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

	const partial =
		current && !override && perServing && attributions
			? partialMicronutrients(perServing, attributions)
			: null;
	if (partial) warnings.push(partial);

	return warnings;
}

/** Optional nutrients a Meal total may sum from only some Ingredients. */
const PARTIAL_NUTRIENT_NAMES = {
	fiberG: "fibre",
	sugarG: "sugar",
	satFatG: "saturated fat",
	sodiumMg: "sodium",
	saltG: "salt",
} as const;

/**
 * Carry-over item 5: a Meal's fibre, sodium (and the other optional
 * nutrients) are summed from the Ingredients that know them, so the total
 * is too low when some matched Ingredients do not. Flag that instead of
 * passing a partial number off as complete. Agent replies only; the stored
 * total is unchanged.
 */
function partialMicronutrients(
	perServing: Record<string, unknown>,
	attributions: readonly unknown[],
): NutritionWarning | null {
	const contributions = attributions.map((row) =>
		isRecord(row) && isRecord(row.contribution) ? row.contribution : null,
	);
	if (contributions.length === 0) return null;
	const partial: string[] = [];
	for (const [key, label] of Object.entries(PARTIAL_NUTRIENT_NAMES)) {
		if (finite(perServing[key]) == null) continue;
		const missing = contributions.filter(
			(row) => !row || finite(row[key]) == null,
		).length;
		// None known means the snapshot carries no per-line detail for it.
		if (missing > 0 && missing < contributions.length) {
			partial.push(
				`${label} (${contributions.length - missing} of ${contributions.length})`,
			);
		}
	}
	if (partial.length === 0) return null;
	return {
		code: "partial_micronutrients",
		message: `Only some matched Ingredients have ${partial.join(" or ")}, so ${partial.length > 1 ? "those totals are" : "that total is"} likely too low.`,
	};
}

type IngredientLines = {
	/** Required, unmatched, not negligible. */
	unmatched: MealWarningIngredient[];
	/** Required, unmatched, negligible (water, salt, spices...). */
	negligibleUnmatched: MealWarningIngredient[];
};

/**
 * Split required unmatched lines into real and negligible ones. Null when
 * there are no lines, no attributions, or an attribution index is out of
 * range (the snapshot does not line up with these ingredients).
 */
function classifyIngredientLines(
	ingredients: readonly MealWarningIngredient[] | null,
	attributions: readonly unknown[] | null,
): IngredientLines | null {
	if (!ingredients || ingredients.length === 0 || !attributions) return null;
	const matched = new Set(
		attributions.flatMap((row) => {
			const index = isRecord(row) ? finite(row.ingredientIndex) : null;
			return index == null ? [] : [index];
		}),
	);
	if ([...matched].some((index) => index < 0 || index >= ingredients.length)) {
		return null;
	}
	const unmatched: MealWarningIngredient[] = [];
	const negligibleUnmatched: MealWarningIngredient[] = [];
	ingredients.forEach((ingredient, index) => {
		if (ingredient.isOptional === true || matched.has(index)) return;
		if (isNegligibleCalorieIngredient(ingredient.ingredientName)) {
			negligibleUnmatched.push(ingredient);
		} else {
			unmatched.push(ingredient);
		}
	});
	return { unmatched, negligibleUnmatched };
}

/**
 * Coverage is matched mass / total convertible mass. Take the mass of
 * negligible unmatched lines out of the total. When every unmatched line is
 * negligible, nothing that matters is missing, so coverage counts as full.
 * Null when nothing was taken out (no negligible lines, or the masses cannot
 * be worked out); the stored value is then used as is.
 */
function coverageWithoutNegligible(
	coverage: number,
	attributions: readonly unknown[],
	lines: IngredientLines,
): number | null {
	if (lines.negligibleUnmatched.length === 0) return null;
	if (lines.unmatched.length === 0) return 1;
	if (coverage <= 0) return null;
	let matchedMass = 0;
	for (const row of attributions) {
		const grams = isRecord(row) ? finite(row.grams) : null;
		if (grams == null) return null;
		matchedMass += grams;
	}
	if (matchedMass <= 0) return null;
	const totalMass = matchedMass / coverage;
	let negligibleMass = 0;
	for (const line of lines.negligibleUnmatched) {
		const quantity = finite(line.quantity);
		if (quantity == null || !line.unit) continue;
		const grams = convertIngredientAmountToGrams(
			quantity,
			toSupportedUnit(line.unit),
			line.ingredientName,
		);
		if (grams != null && grams > 0) negligibleMass += grams;
	}
	if (negligibleMass <= 0) return null;
	const rest = totalMass - negligibleMass;
	if (rest <= matchedMass) return 1;
	return matchedMass / rest;
}

export type CargoWarningInput = {
	name: string;
	quantity: number;
	unit: string;
	nutrition: unknown;
};

/**
 * Cargo warnings: per-100 g values that are impossible or implausible
 * (energy above `PER100G_KCAL_LIMIT`, macros above `PER100G_MACRO_LIMIT_G`,
 * energy far from 4/4/9 kcal per gram of protein, carbs and fat),
 * per-serving nutrition that equals the whole stock (a multi-serving pack
 * whose serving was set to the pack), and salt with no sodium.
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
	const warnings: NutritionWarning[] = per100g ? per100gWarnings(per100g) : [];

	const servingKcal = perServing ? finite(perServing.energyKcal) : null;
	const per100Kcal = per100g ? finite(per100g.energyKcal) : null;
	// Chef 1.12.0 item 8: with typed per-100 g values the server itself sets
	// perServing to the whole stock (g/ml items), so it is not a mistake.
	const serverScaledTotal = nutrition.source === "user_override" && per100g;
	if (
		!serverScaledTotal &&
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

function per100gWarnings(per100g: UnknownRecord): NutritionWarning[] {
	const warnings: NutritionWarning[] = [];
	const kcal = finite(per100g.energyKcal);
	const protein = finite(per100g.proteinG);
	const fat = finite(per100g.fatG);
	const carbs = finite(per100g.carbG);
	if (kcal != null && kcal > PER100G_KCAL_LIMIT) {
		warnings.push({
			code: "per100g_energy_too_high",
			message: `${roundKcal(kcal)} kcal per 100 g is more than any food can have (pure fat is about ${PER100G_KCAL_LIMIT}). Check the label with the person.`,
		});
	}
	const macros = [protein, fat, carbs].filter(
		(value): value is number => value != null && value > 0,
	);
	const macroSum = macros.reduce((sum, value) => sum + value, 0);
	if (macroSum > PER100G_MACRO_LIMIT_G) {
		warnings.push({
			code: "per100g_macros_over_100g",
			message: `Protein, fat and carbs add up to ${Math.round(macroSum)} g per 100 g, which is impossible. Check the label with the person.`,
		});
	}
	if (
		kcal != null &&
		kcal > 0 &&
		protein != null &&
		fat != null &&
		carbs != null
	) {
		const estimate = 4 * protein + 4 * carbs + 9 * fat;
		const ratio = estimate / kcal;
		// All-zero macros usually mean "unknown" on older rows, not a clash.
		if (
			estimate > 0 &&
			Math.abs(estimate - kcal) > ENERGY_MACRO_MIN_GAP_KCAL &&
			(ratio < ENERGY_MACRO_RATIO_LOW || ratio > ENERGY_MACRO_RATIO_HIGH)
		) {
			warnings.push({
				code: "per100g_energy_macro_mismatch",
				message: `${roundKcal(kcal)} kcal per 100 g does not fit the macros, which give about ${roundKcal(estimate)} kcal. One of them is probably wrong.`,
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

/** Auto-resolve outcome shape (mirrors CargoNutritionOutcome; kept local to stay client-safe). */
export type CargoNutritionOutcomeInput =
	| {
			status: "matched" | "low_confidence";
			matchQuality: string | null;
			description: string | null;
	  }
	| { status: "no_nutrition"; description: string | null }
	| { status: "pending"; at?: number };

/** A pending lookup older than this is reported as not finished (F1/F2). */
export const NUTRITION_PENDING_STALE_MS = 120_000;

/**
 * Warnings for a Cargo item saved without nutrition after USDA auto-resolve.
 * low_confidence: a USDA candidate exists but is below the high-confidence bar
 * Meals use, so no numbers were attached. no_nutrition: no usable match.
 */
export function cargoMissingNutritionWarnings(
	outcome: CargoNutritionOutcomeInput | null | undefined,
	now: number = Date.now(),
): NutritionWarning[] {
	if (!outcome || outcome.status === "matched") return [];
	if (outcome.status === "pending") {
		const stale =
			typeof outcome.at === "number" &&
			now - outcome.at > NUTRITION_PENDING_STALE_MS;
		return [
			stale
				? {
						code: "no_nutrition",
						message:
							"No nutrition attached: the USDA lookup for this line did not finish. Call search_foods to look for a match and set_nutrition_match to attach it, or send nutrition per 100 g from the label.",
					}
				: {
						code: "nutrition_pending",
						message:
							"Nutrition is being looked up in the background. Read the item again with get_cargo_item in a few seconds; it then has nutrition or a no_nutrition / low_confidence warning.",
					},
		];
	}
	if (outcome.status === "low_confidence") {
		const candidate = outcome.description
			? ` The closest USDA food is "${outcome.description}" (${outcome.matchQuality ?? "medium"} match).`
			: "";
		return [
			{
				code: "low_confidence",
				message: `No nutrition attached: the USDA match was not confident enough.${candidate} Confirm with the person, then call set_nutrition_match (use search_foods to see candidates), or send nutrition per 100 g.`,
			},
		];
	}
	return [
		{
			code: "no_nutrition",
			message:
				"No nutrition attached: no usable USDA match for this name. Call search_foods to look for one and set_nutrition_match to attach it, or send nutrition per 100 g from the label.",
		},
	];
}

/**
 * Dock reply (Chef 1.12.0 item 10): each new Cargo line keeps its
 * `nutritionOutcome` and, when no numbers were attached, gets the same
 * `nutritionWarnings` add_cargo_item returns, so the agent knows to call
 * search_foods / set_nutrition_match. Merged lines are unchanged.
 */
export function withDockNutritionHints<T extends object>(result: T): T {
	const items = (
		result as {
			items?: ReadonlyArray<{
				status: string;
				nutritionOutcome?: CargoNutritionOutcomeInput;
			}>;
		}
	).items;
	if (!items) return result;
	return {
		...result,
		items: items.map((item) => {
			if (item.status !== "created") return item;
			const warnings = cargoMissingNutritionWarnings(item.nutritionOutcome);
			return warnings.length > 0
				? { ...item, nutritionWarnings: warnings }
				: item;
		}),
	};
}

/**
 * How trustworthy the stored Cargo numbers are, for agents:
 * user (typed or confirmed), high / medium (USDA name match), estimate (AI).
 */
export function cargoNutritionMatchQuality(
	nutrition: unknown,
): "user" | "high" | "medium" | "estimate" | null {
	if (!isRecord(nutrition)) return null;
	switch (nutrition.source) {
		case "user_override":
			return "user";
		case "usda": {
			const confidence = finite(nutrition.confidence);
			return confidence != null && confidence >= 0.9 ? "high" : "medium";
		}
		case "ai_estimate":
			return "estimate";
		default:
			return null;
	}
}

/**
 * What a Cargo item's `perServing` block covers (1.11.49 live-check gap 6,
 * Chef 1.12.0 item 8).
 * - household_portion: a USDA household serving, e.g. 30 g (USDA match).
 * - one_unit: one counted unit, from gramsPerUnit typed with per-100 g values.
 * - package_total: the whole stock as entered. Typed per-100 g values on a
 *   g/ml item land here (perServing is the stock, `grams` its weight), as do
 *   items with no per-100 g values.
 * - per_100g (Chef 1.12.1 F7): a USDA match with no household portion.
 *   `grams` is 100. Agents get perServing filled from per100g for this
 *   basis (carry-over item 7); the stored snapshot is unchanged.
 * `per100g` is always the authoritative density; `grams` is the serving mass
 * when it is known. For ml / l stock, `grams` is the mass at the food's
 * density (1 l milk = 1030 g, matching per-100 g) and `ml` is the volume as
 * entered (Chef 1.12.1 F3).
 */
export type CargoServingBasis = {
	basis: "household_portion" | "one_unit" | "package_total" | "per_100g";
	grams: number | null;
	/** Volume as entered, for ml / l stock on a package_total serving. */
	ml?: number;
	description: string | null;
};

/** The stock volume in ml for ml / l Cargo, else null. */
function stockMl(stock: CargoStock | undefined): number | null {
	if (!stock || typeof stock.quantity !== "number") return null;
	const unit = toSupportedUnit(stock.unit ?? "");
	if (unit === "ml") return Math.round(stock.quantity * 100) / 100;
	if (unit === "l") return Math.round(stock.quantity * 1000 * 100) / 100;
	return null;
}

/** The Cargo line the nutrition belongs to, to tell a unit from the stock. */
export type CargoStock = {
	quantity?: number | null;
	unit?: string | null;
	name?: string | null;
};

const SERVING_RATIO_KEYS = ["energyKcal", "proteinG", "fatG", "carbG"] as const;

function servingGramsFromRatio(
	per100g: Record<string, unknown>,
	perServing: Record<string, unknown>,
): number | null {
	for (const key of SERVING_RATIO_KEYS) {
		const base = finite(per100g[key]);
		const serving = finite(perServing[key]);
		if (base != null && base > 0 && serving != null) {
			return Math.round((serving / base) * 100 * 10) / 10;
		}
	}
	return null;
}

const MASS_OR_VOLUME_UNITS = new Set(["g", "kg", "ml", "l"]);

function stockGrams(stock: CargoStock | undefined): number | null {
	if (!stock || typeof stock.quantity !== "number") return null;
	return convertIngredientAmountToGrams(
		stock.quantity,
		toSupportedUnit(stock.unit ?? ""),
		stock.name ?? "",
	);
}

export function cargoServingBasis(
	nutrition: unknown,
	stock?: CargoStock,
): CargoServingBasis | null {
	if (!isRecord(nutrition)) return null;
	if (!isRecord(nutrition.perServing)) {
		// F7: a USDA match without a household portion still says what to use.
		return nutrition.source === "usda" && isRecord(nutrition.per100g)
			? { basis: "per_100g", grams: 100, description: null }
			: null;
	}
	const per100g = isRecord(nutrition.per100g) ? nutrition.per100g : null;
	const mass = isRecord(nutrition.mass) ? nutrition.mass : null;
	const grams =
		finite(mass?.grams) ??
		(per100g ? servingGramsFromRatio(per100g, nutrition.perServing) : null);
	const description =
		typeof mass?.portionDescription === "string"
			? mass.portionDescription
			: null;
	if (nutrition.source === "usda") {
		return { basis: "household_portion", grams, description };
	}
	if (per100g) {
		const unit = toSupportedUnit(stock?.unit ?? "");
		const whole = stockGrams(stock);
		const isWholeStock =
			(unit != null && MASS_OR_VOLUME_UNITS.has(unit)) ||
			(whole != null &&
				grams != null &&
				Math.abs(grams - whole) <= Math.max(1, whole * 0.02));
		if (isWholeStock) {
			const ml = stockMl(stock);
			return {
				basis: "package_total",
				grams: whole ?? grams,
				...(ml != null ? { ml } : {}),
				description: null,
			};
		}
		return { basis: "one_unit", grams, description: null };
	}
	const ml = stockMl(stock);
	return {
		basis: "package_total",
		grams: null,
		...(ml != null ? { ml } : {}),
		description: null,
	};
}

/**
 * Cargo nutrition as returned to agents: the stored snapshot plus matchQuality
 * and `serving` saying what perServing covers. On the per_100g basis the
 * serving is 100 g, so perServing is the per100g values (carry-over item 7).
 */
export function agentCargoNutrition(
	nutrition: unknown,
	stock?: CargoStock,
): unknown {
	if (!isRecord(nutrition)) return nutrition;
	const matchQuality = cargoNutritionMatchQuality(nutrition);
	const serving = cargoServingBasis(nutrition, stock);
	const perServingFrom100g =
		serving?.basis === "per_100g" &&
		!isRecord(nutrition.perServing) &&
		isRecord(nutrition.per100g)
			? { perServing: { ...nutrition.per100g } }
			: {};
	return {
		...nutrition,
		...perServingFrom100g,
		...(matchQuality ? { matchQuality } : {}),
		...(serving ? { serving } : {}),
	};
}

/** Where a Meal's per-serving numbers came from, for agents (Chef 1.12.0 item 6). */
export type AgentMealNutritionSource = "computed" | "meal_override";

/**
 * Meal nutrition as returned to agents (Chef 1.12.0 item 6). The stored
 * snapshot only marks a hand-set Meal override (`source: user_override`);
 * computed totals have no source, and each attribution reuses the Cargo
 * snapshot's `user_override` for values someone typed on a Cargo item. Both
 * read as "override" to an agent. The reply always carries
 * `source: computed | meal_override`, and an attribution built from typed
 * Cargo values says `cargo_user_values`. Stored data is unchanged.
 */
/**
 * v1.13.1 finding 7: name the units. `contribution` is what the Ingredient
 * adds to one serving and `grams` is its mass in the whole recipe, so the
 * reply says contributionPerServing and gramsInRecipe. Warnings still read
 * the stored row.
 */
function agentAttribution(row: unknown): unknown {
	if (!isRecord(row)) return row;
	const { contribution, grams, ...rest } = row;
	return {
		...rest,
		...(rest.source === "user_override" ? { source: "cargo_user_values" } : {}),
		...(grams !== undefined ? { gramsInRecipe: grams } : {}),
		...(contribution !== undefined
			? { contributionPerServing: contribution }
			: {}),
	};
}

export function agentMealNutrition(nutrition: unknown): unknown {
	if (!isRecord(nutrition)) return nutrition;
	const source: AgentMealNutritionSource =
		nutrition.source === "user_override" ? "meal_override" : "computed";
	const attributions = Array.isArray(nutrition.attributions)
		? nutrition.attributions.map(agentAttribution)
		: nutrition.attributions;
	return {
		...nutrition,
		source,
		...(attributions !== undefined ? { attributions } : {}),
	};
}
