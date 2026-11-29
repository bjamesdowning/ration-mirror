/**
 * USDA nutrition for Cargo lines a Supply dock created or merged into,
 * resolved after the dock committed (Chef 1.12.1 finding 1).
 *
 * The live USDA lookup (FTS, then the FoodData Central API) used to run on
 * the dock request and pushed complete_supply_list past the 20 s MCP budget.
 * It now runs in `ctx.waitUntil` once the Cargo writes and the Supply clear
 * have landed. It writes only to lines that still exist and still have no
 * nutrition, so a value typed in the meantime always wins.
 */
import { and, eq, inArray, isNull } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { cargo } from "~/db/schema";
import type { FlagshipEvaluationContext } from "~/lib/feature-flags/context.server";
import { log } from "~/lib/logging.server";
import { bumpReadinessCacheVersions } from "~/lib/readiness-cache.server";
import { toSupportedUnit } from "~/lib/units";
import type { CargoNutritionOutcome } from "./cargo-nutrition.server";
import { writeCargoNutritionOutcome } from "./cargo-nutrition-outcome.server";
import {
	maybeResolveCargoNutrition,
	recomputeMealsAffectedByCargoNutrition,
} from "./persist.server";

/** Same cap the ingest path uses for parallel USDA lookups. */
const DOCKED_NUTRITION_CONCURRENCY = 4;

export type DockedNutritionResolveSummary = {
	matched: number;
	missing: number;
	skipped: number;
};

export async function resolveDockedCargoNutrition(
	env: Env,
	organizationId: string,
	cargoIds: readonly string[],
	flagContext: FlagshipEvaluationContext,
	options: { userId?: string | null } = {},
): Promise<DockedNutritionResolveSummary> {
	const summary: DockedNutritionResolveSummary = {
		matched: 0,
		missing: 0,
		skipped: 0,
	};
	const ids = [...new Set(cargoIds)];
	if (ids.length === 0) return summary;
	const d1 = drizzle(env.DB);
	const rows = await d1
		.select({
			id: cargo.id,
			name: cargo.name,
			quantity: cargo.quantity,
			unit: cargo.unit,
			nutrition: cargo.nutrition,
		})
		.from(cargo)
		.where(
			and(eq(cargo.organizationId, organizationId), inArray(cargo.id, ids)),
		);
	const todo = rows.filter((row) => row.nutrition == null);
	summary.skipped = ids.length - todo.length;

	const queue = [...todo];
	const worker = async () => {
		for (let row = queue.shift(); row; row = queue.shift()) {
			let outcome: CargoNutritionOutcome = {
				status: "no_nutrition",
				description: null,
			};
			try {
				const snapshot = await maybeResolveCargoNutrition(
					env,
					row.name,
					flagContext,
					{
						quantity: row.quantity,
						unit: toSupportedUnit(row.unit) ?? null,
						allowAiEstimate: false,
						organizationId,
						userId: options.userId ?? undefined,
						onOutcome: (next) => {
							outcome = next;
						},
					},
				);
				if (snapshot) {
					const written = await d1
						.update(cargo)
						.set({ nutrition: snapshot, updatedAt: new Date() })
						.where(
							and(
								eq(cargo.id, row.id),
								eq(cargo.organizationId, organizationId),
								isNull(cargo.nutrition),
							),
						)
						.returning({ id: cargo.id });
					if (written.length > 0) {
						summary.matched += 1;
						await recomputeMealsAffectedByCargoNutrition(
							env,
							env.DB,
							organizationId,
							row.id,
							row.name,
							flagContext,
						);
					} else {
						summary.skipped += 1;
					}
				} else {
					summary.missing += 1;
				}
			} catch (error) {
				summary.missing += 1;
				log.error("[Nutrition] deferred dock resolve failed", {
					error: String(error),
				});
			}
			await writeCargoNutritionOutcome(env, organizationId, row.id, outcome);
		}
	};
	await Promise.all(
		Array.from(
			{ length: Math.min(DOCKED_NUTRITION_CONCURRENCY, todo.length) },
			worker,
		),
	);
	if (summary.matched > 0) {
		await bumpReadinessCacheVersions(env.RATION_KV, organizationId);
	}
	return summary;
}
