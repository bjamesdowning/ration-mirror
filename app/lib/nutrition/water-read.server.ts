import { isGoalEffectiveOnDate } from "./goal-effective";
import { listNutritionGoals } from "./persist.server";

/**
 * Water reads with no service dependencies, so the Fuel day read can use them
 * without pulling in the write path.
 */

/** Live total and count for one Fuel day. Served by the covering partial index. */
export async function readWaterDayTotal(
	db: D1Database,
	userId: string,
	fuelDate: string,
): Promise<{ totalMl: number; count: number }> {
	const row = await db
		.prepare(
			`SELECT COALESCE(SUM(amount_ml), 0) AS total, COUNT(*) AS count
			 FROM nutrition_water_log
			 WHERE user_id = ? AND fuel_date = ? AND voided_at IS NULL`,
		)
		.bind(userId, fuelDate)
		.first<{ total: number; count: number }>();
	return { totalMl: Number(row?.total ?? 0), count: Number(row?.count ?? 0) };
}

/** Live totals for a date range in one grouped query (Fuel week, MCP summary). */
export async function readWaterTotalsForRange(
	db: D1Database,
	userId: string,
	from: string,
	to: string,
): Promise<Map<string, { totalMl: number; count: number }>> {
	const { results } = await db
		.prepare(
			`SELECT fuel_date, COALESCE(SUM(amount_ml), 0) AS total, COUNT(*) AS count
			 FROM nutrition_water_log
			 WHERE user_id = ? AND fuel_date >= ? AND fuel_date <= ? AND voided_at IS NULL
			 GROUP BY fuel_date`,
		)
		.bind(userId, from, to)
		.all<{ fuel_date: string; total: number; count: number }>();
	const totals = new Map<string, { totalMl: number; count: number }>();
	for (const row of results ?? []) {
		totals.set(row.fuel_date, {
			totalMl: Number(row.total ?? 0),
			count: Number(row.count ?? 0),
		});
	}
	return totals;
}

/** The water goal effective on `fuelDate`, or null. */
export async function readWaterGoal(
	db: D1Database,
	userId: string,
	fuelDate: string,
): Promise<number | null> {
	const goals = await listNutritionGoals(db, userId);
	const goal = goals.find((row) =>
		isGoalEffectiveOnDate(
			{ effectiveFrom: row.effectiveFrom, effectiveTo: row.effectiveTo },
			fuelDate,
		),
	);
	return positiveWaterGoal(goal?.waterMl);
}

export function positiveWaterGoal(value: unknown): number | null {
	const number = typeof value === "number" ? value : Number(value);
	if (value == null || !Number.isFinite(number) || number <= 0) return null;
	return Math.round(number);
}

/** Retention purge (cron): water logs older than the 396-day window. */
export const EXPIRED_WATER_LOG_DELETE_SQL = `DELETE FROM nutrition_water_log WHERE id IN (
  SELECT id FROM nutrition_water_log WHERE occurred_at < ?1 ORDER BY occurred_at ASC LIMIT ?2
)`;
