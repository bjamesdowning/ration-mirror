/**
 * Missing-nutrition hints on Cargo reads (Chef 1.12.1 finding 2).
 *
 * add_cargo_item and complete_supply_list report why a new line has no
 * nutrition (`nutritionOutcome` + `nutritionWarnings`). The same outcome is
 * kept in KV (cargo-nutrition-outcome.server.ts) and shown again here by
 * get_cargo_item and list_inventory while the line still has no nutrition.
 */
import {
	readCargoNutritionOutcomes,
	type StoredCargoNutritionOutcome,
} from "~/lib/nutrition/cargo-nutrition-outcome.server";
import {
	type CargoNutritionOutcomeInput,
	cargoMissingNutritionWarnings,
	NUTRITION_PENDING_STALE_MS,
	type NutritionWarning,
} from "./nutrition-warnings";

export type CargoMissingNutritionHint = {
	nutritionOutcome: CargoNutritionOutcomeInput;
	nutritionWarnings: NutritionWarning[];
};

/** The outcome an agent sees: a pending lookup that never finished reads as no_nutrition. */
export function agentNutritionOutcome(
	stored: StoredCargoNutritionOutcome,
	now: number = Date.now(),
): CargoNutritionOutcomeInput {
	if (stored.status !== "pending") return stored;
	return now - stored.at > NUTRITION_PENDING_STALE_MS
		? { status: "no_nutrition", description: null }
		: { status: "pending" };
}

export function cargoMissingNutritionHint(
	stored: StoredCargoNutritionOutcome | undefined,
	now: number = Date.now(),
): CargoMissingNutritionHint | null {
	if (!stored || stored.status === "matched") return null;
	return {
		nutritionOutcome: agentNutritionOutcome(stored, now),
		nutritionWarnings: cargoMissingNutritionWarnings(stored, now),
	};
}

/** Hints for the given lines that have no nutrition (capped KV reads). */
export async function cargoMissingNutritionHints(
	env: Pick<Env, "RATION_KV">,
	organizationId: string,
	items: ReadonlyArray<{ id: string; nutrition: unknown }>,
): Promise<Map<string, CargoMissingNutritionHint>> {
	const out = new Map<string, CargoMissingNutritionHint>();
	const ids = items.filter((item) => item.nutrition == null).map((i) => i.id);
	if (ids.length === 0) return out;
	const stored = await readCargoNutritionOutcomes(env, organizationId, ids);
	const now = Date.now();
	for (const [id, outcome] of stored) {
		const hint = cargoMissingNutritionHint(outcome, now);
		if (hint) out.set(id, hint);
	}
	return out;
}
