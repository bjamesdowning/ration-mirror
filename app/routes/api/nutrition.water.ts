import { getWaterLogs, postWaterLog } from "~/lib/nutrition/water-http.server";
import type { Route } from "./+types/nutrition.water";
import { methodNotAllowed, withDiary } from "./nutrition.diary.shared";

/**
 * GET /api/nutrition/water?date=YYYY-MM-DD — the caller's live water logs for a
 * Fuel day (newest first, at most 100) and the day total. nutrition-water.
 */
export async function loader({ request, context }: Route.LoaderArgs) {
	return withDiary(
		{ request, context },
		"web",
		"nutrition_summary",
		(started) =>
			getWaterLogs(request, started.env, started.principal, started.flags),
	);
}

/**
 * POST /api/nutrition/water — log one water tap
 * `{amountMl, idempotencyKey, fuelDate?, occurredAt?, fuelTimeZone?}`.
 * Free for everyone; never counts toward the Fuel cap. A replayed
 * idempotencyKey returns the stored log with `replayed: true`.
 */
export async function action({ request, context }: Route.ActionArgs) {
	if (request.method !== "POST") methodNotAllowed();
	return withDiary(
		{ request, context },
		"web",
		"nutrition_water_write",
		(started) =>
			postWaterLog(request, started.env, started.principal, started.flags),
	);
}
