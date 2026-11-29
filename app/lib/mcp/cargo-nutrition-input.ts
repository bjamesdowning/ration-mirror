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
	if (typeof value === "string" && value.trim() !== "") {
		const n = Number(value);
		return Number.isFinite(n) ? n : Number.NaN;
	}
	return Number.NaN;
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
	const aliasesUsed: string[] = [];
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
		"gramsPerUnit",
	]);
	for (const key of Object.keys(values)) {
		if (!allowed.has(key)) {
			return invalid(
				`nutrition.${key}`,
				`Unknown nutrition field "${key}". Use ${[...allowed].join(", ")} (per 100 g).`,
			);
		}
	}

	const out: Record<string, number | null> = {};
	for (const field of MCP_NUTRITION_REQUIRED_FIELDS) {
		const value = values[field];
		if (value === undefined || value === null) {
			return invalid(
				`nutrition.${field}`,
				`nutrition.${field} is required (per 100 g). Send ${MCP_NUTRITION_REQUIRED_FIELDS.join(", ")}.`,
			);
		}
		const n = toNumber(value);
		if (n === undefined || !Number.isFinite(n) || n < 0 || n > MAX_NUTRIENT) {
			return invalid(
				`nutrition.${field}`,
				`nutrition.${field} must be a number from 0 to ${MAX_NUTRIENT} (per 100 g).`,
			);
		}
		out[field] = n;
	}
	for (const field of MCP_NUTRITION_OPTIONAL_FIELDS) {
		const value = values[field];
		if (value === undefined || value === null) {
			out[field] = null;
			continue;
		}
		const n = toNumber(value);
		if (n === undefined || !Number.isFinite(n) || n < 0 || n > MAX_NUTRIENT) {
			return invalid(
				`nutrition.${field}`,
				`nutrition.${field} must be a number from 0 to ${MAX_NUTRIENT}, or null when unknown.`,
			);
		}
		out[field] = n;
	}

	let gramsPerUnit: number | null = null;
	if (values.gramsPerUnit !== undefined && values.gramsPerUnit !== null) {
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
		per100g: out as unknown as NutrientValues,
		gramsPerUnit,
		aliasesUsed,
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
