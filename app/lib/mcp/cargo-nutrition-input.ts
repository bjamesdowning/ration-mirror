import { z } from "zod";
import type { NutrientValues, NutritionSnapshot } from "../nutrition/types";

/**
 * MCP Cargo nutrition input (add_cargo_item / update_cargo_item).
 *
 * The published schema is flat and ChatGPT-safe: no `$ref`, `$defs`,
 * `definitions`, `allOf` or object `anyOf`. Values are per 100 g (or 100 ml).
 * Validation happens here rather than in the SDK, so a bad value comes back as
 * an `invalid_input` envelope that names the field (#17) instead of a generic
 * transport error.
 */

export const MCP_NUTRITION_REQUIRED_FIELDS = [
	"energyKcal",
	"proteinG",
	"fatG",
	"carbG",
] as const;

export const MCP_NUTRITION_OPTIONAL_FIELDS = [
	"fiberG",
	"sugarG",
	"satFatG",
	"sodiumMg",
	"saltG",
] as const;

/** Accepted alias → canonical field. */
export const MCP_NUTRITION_ALIASES: Readonly<Record<string, string>> = {
	calories: "energyKcal",
	protein: "proteinG",
	fat: "fatG",
	carbs: "carbG",
	carbsG: "carbG",
};

/** Legacy override keys that are accepted and ignored (the server sets them). */
const IGNORED_KEYS = new Set([
	"source",
	"confidence",
	"verified",
	"fdcId",
	"description",
]);

const MAX_NUTRIENT = 100_000;
const MAX_GRAMS_PER_UNIT = 5_000;

export type McpNutritionParse =
	| {
			kind: "set";
			per100g: NutrientValues;
			gramsPerUnit: number | null;
			aliasesUsed: string[];
	  }
	| { kind: "clear" }
	| { kind: "invalid"; field: string; message: string };

const PARSED_KEY = "__parsed";

function invalid(field: string, message: string): McpNutritionParse {
	return { kind: "invalid", field, message };
}

function toNumber(value: unknown): number | undefined {
	if (typeof value === "number") return value;
	return Number.NaN;
}

/**
 * A quoted number ("120") is refused, not coerced (#9 live-check gap 4):
 * the caller learns to send JSON numbers instead of having a value silently
 * reinterpreted.
 */
function quotedNumberMessage(field: string, value: unknown): string | null {
	if (typeof value !== "string") return null;
	const shown = value.length > 20 ? `${value.slice(0, 20)}…` : value;
	return `${field} must be a JSON number, not the string "${shown}". Send it without quotes (for example 120, not "120").`;
}

type NutrientFieldsResult =
	| { kind: "ok"; out: NutrientValues; aliasesUsed: string[] }
	| { kind: "invalid"; field: string; message: string };

/**
 * Validate flat nutrient values (aliases folded, unknown keys rejected,
 * required macros present, 0..100000). `extraKeys` are allowed and left to the
 * caller.
 */
function parseNutrientFields(
	input: Record<string, unknown>,
	prefix: string,
	basis: string,
	extraKeys: readonly string[],
): NutrientFieldsResult {
	const values = { ...input };
	const aliasesUsed: string[] = [];
	for (const [alias, canonical] of Object.entries(MCP_NUTRITION_ALIASES)) {
		if (!(alias in values)) continue;
		if (values[canonical] === undefined) {
			values[canonical] = values[alias];
			aliasesUsed.push(alias);
		}
		delete values[alias];
	}

	const allowed = new Set<string>([
		...MCP_NUTRITION_REQUIRED_FIELDS,
		...MCP_NUTRITION_OPTIONAL_FIELDS,
		...extraKeys,
	]);
	for (const key of Object.keys(values)) {
		if (!allowed.has(key)) {
			return {
				kind: "invalid",
				field: `${prefix}.${key}`,
				message: `Unknown nutrition field "${key}". Use ${[...allowed].join(", ")} (${basis}).`,
			};
		}
	}

	const out: Record<string, number | null> = {};
	for (const field of MCP_NUTRITION_REQUIRED_FIELDS) {
		const value = values[field];
		if (value === undefined || value === null) {
			return {
				kind: "invalid",
				field: `${prefix}.${field}`,
				message: `${prefix}.${field} is required (${basis}). Send ${MCP_NUTRITION_REQUIRED_FIELDS.join(", ")}.`,
			};
		}
		const quoted = quotedNumberMessage(`${prefix}.${field}`, value);
		if (quoted) {
			return { kind: "invalid", field: `${prefix}.${field}`, message: quoted };
		}
		const n = toNumber(value);
		if (n === undefined || !Number.isFinite(n) || n < 0 || n > MAX_NUTRIENT) {
			return {
				kind: "invalid",
				field: `${prefix}.${field}`,
				message: `${prefix}.${field} must be a number from 0 to ${MAX_NUTRIENT} (${basis}).`,
			};
		}
		out[field] = n;
	}
	for (const field of MCP_NUTRITION_OPTIONAL_FIELDS) {
		const value = values[field];
		if (value === undefined || value === null) {
			out[field] = null;
			continue;
		}
		const quotedOptional = quotedNumberMessage(`${prefix}.${field}`, value);
		if (quotedOptional) {
			return {
				kind: "invalid",
				field: `${prefix}.${field}`,
				message: quotedOptional,
			};
		}
		const n = toNumber(value);
		if (n === undefined || !Number.isFinite(n) || n < 0 || n > MAX_NUTRIENT) {
			return {
				kind: "invalid",
				field: `${prefix}.${field}`,
				message: `${prefix}.${field} must be a number from 0 to ${MAX_NUTRIENT}, or null when unknown.`,
			};
		}
		out[field] = n;
	}
	for (const key of extraKeys) {
		if (values[key] !== undefined) out[key] = values[key] as number | null;
	}
	return {
		kind: "ok",
		out: out as unknown as NutrientValues,
		aliasesUsed,
	};
}

/** Parse one raw MCP nutrition value. `null` clears. */
export function parseMcpCargoNutrition(raw: unknown): McpNutritionParse {
	if (raw === null) return { kind: "clear" };
	if (typeof raw !== "object" || Array.isArray(raw)) {
		return invalid(
			"nutrition",
			"nutrition must be an object of per-100 g values, or null to clear.",
		);
	}
	const input = raw as Record<string, unknown>;
	if ("perServing" in input) {
		return invalid(
			"nutrition.perServing",
			"perServing is not accepted. Send per-100 g values (energyKcal, proteinG, fatG, carbG per 100 g or 100 ml) and, for items counted in units, gramsPerUnit.",
		);
	}

	let values: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(input)) {
		if (key === "per100g") continue;
		if (IGNORED_KEYS.has(key)) continue;
		values[key] = value;
	}
	// Legacy nested shape { per100g: {...} } is flattened.
	if (input.per100g != null) {
		if (typeof input.per100g !== "object" || Array.isArray(input.per100g)) {
			return invalid("nutrition.per100g", "per100g must be an object.");
		}
		values = { ...(input.per100g as Record<string, unknown>), ...values };
	}

	const fields = parseNutrientFields(values, "nutrition", "per 100 g", [
		"gramsPerUnit",
	]);
	if (fields.kind === "invalid") return fields;
	const { out, aliasesUsed } = fields;

	let gramsPerUnit: number | null = null;
	if (values.gramsPerUnit !== undefined && values.gramsPerUnit !== null) {
		const quoted = quotedNumberMessage(
			"nutrition.gramsPerUnit",
			values.gramsPerUnit,
		);
		if (quoted) return invalid("nutrition.gramsPerUnit", quoted);
		const n = toNumber(values.gramsPerUnit);
		if (
			n === undefined ||
			!Number.isFinite(n) ||
			n <= 0 ||
			n > MAX_GRAMS_PER_UNIT
		) {
			return invalid(
				"nutrition.gramsPerUnit",
				`nutrition.gramsPerUnit must be greater than 0 and at most ${MAX_GRAMS_PER_UNIT}.`,
			);
		}
		gramsPerUnit = n;
	}

	return {
		kind: "set",
		per100g: stripExtra(out),
		gramsPerUnit,
		aliasesUsed,
	};
}

function stripExtra(values: NutrientValues): NutrientValues {
	const out: Record<string, number | null> = {};
	for (const field of MCP_NUTRITION_REQUIRED_FIELDS) out[field] = values[field];
	for (const field of MCP_NUTRITION_OPTIONAL_FIELDS) out[field] = values[field];
	return out as unknown as NutrientValues;
}

export type McpMealNutritionOverrideParse =
	| { kind: "set"; perServing: NutrientValues; aliasesUsed: string[] }
	| { kind: "clear" }
	| { kind: "invalid"; field: string; message: string };

/** Parse update_meal's nutritionOverride: flat per-serving values, null clears. */
export function parseMcpMealNutritionOverride(
	raw: unknown,
): McpMealNutritionOverrideParse {
	if (raw === null) return { kind: "clear" };
	if (typeof raw !== "object" || Array.isArray(raw)) {
		return {
			kind: "invalid",
			field: "nutritionOverride",
			message:
				"nutritionOverride must be an object of per-serving values, or null to go back to the computed totals.",
		};
	}
	const values: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
		if (IGNORED_KEYS.has(key)) continue;
		values[key] = value;
	}
	const fields = parseNutrientFields(
		values,
		"nutritionOverride",
		"per serving",
		[],
	);
	if (fields.kind === "invalid") return fields;
	return {
		kind: "set",
		perServing: stripExtra(fields.out),
		aliasesUsed: fields.aliasesUsed,
	};
}

const nutrient = (description: string) => z.number().describe(description);

/**
 * Published (flat) nutrition field. The SDK runs the preprocess first, so the
 * handler receives the parse result under a private key and decides the error.
 * Strict clients see only plain number properties.
 */
export const McpCargoNutritionField = z.preprocess(
	(value) =>
		value === undefined
			? undefined
			: { [PARSED_KEY]: parseMcpCargoNutrition(value) },
	z
		.looseObject({
			energyKcal: nutrient("Required. Energy in kcal per 100 g (or 100 ml)."),
			proteinG: nutrient("Required. Protein in g per 100 g."),
			fatG: nutrient("Required. Fat in g per 100 g."),
			carbG: nutrient(
				"Required. Carbohydrate in g per 100 g (carbsG is accepted).",
			),
			fiberG: nutrient("Optional fibre in g per 100 g; omit when unknown."),
			sugarG: nutrient("Optional sugar in g per 100 g; omit when unknown."),
			satFatG: nutrient(
				"Optional saturated fat in g per 100 g; omit when unknown.",
			),
			sodiumMg: nutrient("Optional sodium in mg per 100 g; omit when unknown."),
			saltG: nutrient("Optional salt in g per 100 g; omit when unknown."),
			gramsPerUnit: nutrient(
				"Optional grams in one counted unit (unit, piece, can, pack). Ignored for g/ml packages.",
			),
		})
		.partial(),
);

/** update_meal nutritionOverride: same flat shape, per serving, no gramsPerUnit. */
export const McpMealNutritionOverrideField = z.preprocess(
	(value) =>
		value === undefined
			? undefined
			: { [PARSED_KEY]: parseMcpMealNutritionOverride(value) },
	z
		.looseObject({
			energyKcal: nutrient("Required. Energy in kcal per serving."),
			proteinG: nutrient("Required. Protein in g per serving."),
			fatG: nutrient("Required. Fat in g per serving."),
			carbG: nutrient("Required. Carbohydrate in g per serving."),
			fiberG: nutrient("Optional fibre in g per serving."),
			sugarG: nutrient("Optional sugar in g per serving."),
			satFatG: nutrient("Optional saturated fat in g per serving."),
			sodiumMg: nutrient("Optional sodium in mg per serving."),
			saltG: nutrient("Optional salt in g per serving."),
		})
		.partial(),
);

export const MCP_MEAL_NUTRITION_OVERRIDE_DESCRIPTION =
	"Optional. Set the Meal's nutrition per serving yourself (e.g. from the recipe's own label) instead of the totals computed from Ingredients. Required: energyKcal, proteinG, fatG, carbG; optional fiberG, sugarG, satFatG, sodiumMg, saltG. Kept when Ingredients or Cargo change. Pass null to go back to computed totals; omit to leave it as is.";

export type UpdateMealOverridePick =
	| { kind: "top" | "nested" | "none"; raw: unknown }
	| { kind: "conflict" };

/**
 * update_meal accepts nutritionOverride at the top level or inside `meal`
 * (1.11.49 live-check gap 2: the nested one was silently ignored). Both at
 * once is a conflict the caller must fix.
 */
export function pickUpdateMealNutritionOverride(
	top: unknown,
	nested: unknown,
): UpdateMealOverridePick {
	if (top !== undefined && nested !== undefined) return { kind: "conflict" };
	if (top !== undefined) return { kind: "top", raw: top };
	if (nested !== undefined) return { kind: "nested", raw: nested };
	return { kind: "none", raw: undefined };
}

/** Read update_meal's nutritionOverride parse result. */
export function readMcpMealNutritionOverride(
	arg: unknown,
): McpMealNutritionOverrideParse | undefined {
	if (arg == null || typeof arg !== "object") return undefined;
	return (arg as Record<string, unknown>)[PARSED_KEY] as
		| McpMealNutritionOverrideParse
		| undefined;
}

export const MCP_CARGO_NUTRITION_DESCRIPTION =
	"Nutrition per 100 g (or 100 ml), from the label's per-100 g column. Required: energyKcal, proteinG, fatG, carbG. Optional (omit when unknown): fiberG, sugarG, satFatG, sodiumMg, saltG, and gramsPerUnit for items counted in units. Aliases calories, protein, fat, carbs and carbsG are accepted. Never send per-serving or whole-package totals: perServing is rejected.";

/** Read the parse result the preprocess stored on the tool argument. */
export function readMcpCargoNutrition(
	arg: unknown,
): McpNutritionParse | undefined {
	if (arg == null || typeof arg !== "object") return undefined;
	const parsed = (arg as Record<string, unknown>)[PARSED_KEY];
	return parsed as McpNutritionParse | undefined;
}

/** Build the stored override snapshot from a successful parse. */
export function mcpNutritionToSnapshot(
	parse: Extract<McpNutritionParse, { kind: "set" }>,
): NutritionSnapshot & { source: "user_override" } {
	const perUnit =
		parse.gramsPerUnit != null
			? scalePer100g(parse.per100g, parse.gramsPerUnit)
			: null;
	return {
		source: "user_override",
		confidence: 1,
		verified: false,
		per100g: parse.per100g,
		perServing: perUnit,
		fdcId: null,
		description: null,
	};
}

function scalePer100g(per100g: NutrientValues, grams: number): NutrientValues {
	const factor = grams / 100;
	const scale = (v: number | null) =>
		v == null ? null : Math.round(v * factor * 100) / 100;
	return {
		energyKcal: scale(per100g.energyKcal) ?? 0,
		proteinG: scale(per100g.proteinG) ?? 0,
		fatG: scale(per100g.fatG) ?? 0,
		carbG: scale(per100g.carbG) ?? 0,
		fiberG: scale(per100g.fiberG),
		sugarG: scale(per100g.sugarG),
		satFatG: scale(per100g.satFatG),
		sodiumMg: scale(per100g.sodiumMg),
		saltG: scale(per100g.saltG),
	};
}
