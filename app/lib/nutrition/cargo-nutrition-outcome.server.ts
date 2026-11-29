/**
 * Why a Cargo line has no nutrition, kept after the reply that reported it
 * (Chef 1.12.1 findings 1 and 2).
 *
 * add_cargo_item and the Supply dock report `nutritionOutcome` once, in their
 * reply. A later get_cargo_item / list_inventory read had nothing to go on, so
 * the `no_nutrition` / `low_confidence` hint vanished. The outcome is stored
 * in KV per Cargo line (no schema change, no change to the mobile DTO) and
 * read back only while the line still has no nutrition. Best effort: a KV
 * failure never fails the write or the read.
 */
import { log } from "~/lib/logging.server";
import type { CargoNutritionOutcome } from "./cargo-nutrition.server";

/** Long enough to cover any agent session; KV drops the key afterwards. */
export const CARGO_NUTRITION_OUTCOME_TTL_SECONDS = 30 * 24 * 60 * 60;
/** Reads per call are capped; a page of Cargo can be large. */
export const CARGO_NUTRITION_OUTCOME_READ_CAP = 50;

export type StoredCargoNutritionOutcome =
	| Exclude<CargoNutritionOutcome, { status: "pending" }>
	| { status: "pending"; at: number };

export function cargoNutritionOutcomeKey(
	organizationId: string,
	cargoId: string,
): string {
	return `cargo-nutrition-outcome:v1:${organizationId}:${cargoId}`;
}

/** Store (or, for `matched`, forget) the outcome for one Cargo line. */
export async function writeCargoNutritionOutcome(
	env: Pick<Env, "RATION_KV">,
	organizationId: string,
	cargoId: string,
	outcome: CargoNutritionOutcome,
	now: number = Date.now(),
): Promise<void> {
	const kv = env.RATION_KV;
	if (!kv) return;
	const key = cargoNutritionOutcomeKey(organizationId, cargoId);
	try {
		if (outcome.status === "matched") {
			await kv.delete(key);
			return;
		}
		const stored: StoredCargoNutritionOutcome =
			outcome.status === "pending" ? { status: "pending", at: now } : outcome;
		await kv.put(key, JSON.stringify(stored), {
			expirationTtl: CARGO_NUTRITION_OUTCOME_TTL_SECONDS,
		});
	} catch (error) {
		log.warn("[Nutrition] outcome write failed", { error: String(error) });
	}
}

/** Stored outcomes by Cargo id (ids without one are absent). */
export async function readCargoNutritionOutcomes(
	env: Pick<Env, "RATION_KV">,
	organizationId: string,
	cargoIds: readonly string[],
): Promise<Map<string, StoredCargoNutritionOutcome>> {
	const out = new Map<string, StoredCargoNutritionOutcome>();
	const kv = env.RATION_KV;
	if (!kv || cargoIds.length === 0) return out;
	const ids = [...new Set(cargoIds)].slice(0, CARGO_NUTRITION_OUTCOME_READ_CAP);
	await Promise.all(
		ids.map(async (id) => {
			try {
				const value = await kv.get<StoredCargoNutritionOutcome>(
					cargoNutritionOutcomeKey(organizationId, id),
					"json",
				);
				if (value && typeof value === "object" && "status" in value) {
					out.set(id, value);
				}
			} catch {
				// A missing hint is better than a failed read.
			}
		}),
	);
	return out;
}
