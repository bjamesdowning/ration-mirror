import { deleteWaterLog } from "~/lib/nutrition/water-http.server";
import type { Route } from "./+types/nutrition.water.$id";
import { methodNotAllowed, withDiary } from "./nutrition.diary.shared";

/** DELETE /api/nutrition/water/:id — undo (soft-void) one of the caller's water logs. */
export async function action({ request, context, params }: Route.ActionArgs) {
	const id = params.id;
	if (!id || request.method !== "DELETE") methodNotAllowed();
	return withDiary(
		{ request, context },
		"web",
		"nutrition_water_write",
		(started) =>
			deleteWaterLog(started.env, started.principal, started.flags, id),
	);
}
