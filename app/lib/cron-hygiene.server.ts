/**
 * Bounded daily D1 hygiene so 03:00 cron cannot timeout a full-table DELETE
 * and starve account-purge retry on the same isolate.
 */

import { log } from "~/lib/logging.server";
import { backfillFuelDatesBounded } from "~/lib/nutrition/fuel-backfill.server";
import { nutritionIntakeRetentionCutoff } from "~/lib/nutrition/goal-effective";
import {
	purgeExpiredNutritionIntake,
	purgeExpiredNutritionRecomputeJobs,
} from "~/lib/nutrition/persist.server";
import { EXPIRED_WATER_LOG_DELETE_SQL } from "~/lib/nutrition/water-read.server";
import { pruneUnconsentedOAuthClients } from "~/lib/oauth-client-prune.server";
import { retryFailedPurgeJobs } from "~/lib/purge-retry-cron.server";

export const CRON_EXPIRED_ROW_DELETE_BATCH = 500;
export const CRON_EXPIRED_ROW_DELETE_MAX_ROUNDS = 40;

export const EXPIRED_SESSION_DELETE_SQL = `DELETE FROM session WHERE id IN (
  SELECT id FROM session WHERE expires_at < ?1 ORDER BY expires_at ASC LIMIT ?2
)`;

export const EXPIRED_QUEUE_JOB_DELETE_SQL = `DELETE FROM queue_job WHERE request_id IN (
  SELECT request_id FROM queue_job WHERE expires_at < ?1 ORDER BY expires_at ASC LIMIT ?2
)`;

export const SUPPLY_OPERATION_RETENTION_SECONDS = 30 * 24 * 60 * 60;

export const EXPIRED_SUPPLY_OPERATION_DELETE_SQL = `DELETE FROM supply_operation WHERE id IN (
  SELECT id FROM supply_operation WHERE applied_at < ?1 ORDER BY applied_at ASC LIMIT ?2
)`;

export async function deleteExpiredRowsInBatches(
	db: D1Database,
	sql: string,
	cutoffUnix: number,
	options?: { batchSize?: number; maxRounds?: number },
): Promise<number> {
	const batchSize = options?.batchSize ?? CRON_EXPIRED_ROW_DELETE_BATCH;
	const maxRounds = options?.maxRounds ?? CRON_EXPIRED_ROW_DELETE_MAX_ROUNDS;
	let total = 0;
	for (let round = 0; round < maxRounds; round++) {
		const result = await db.prepare(sql).bind(cutoffUnix, batchSize).run();
		const deleted = result.meta?.changes ?? 0;
		total += deleted;
		if (deleted < batchSize) break;
		if (round === maxRounds - 1) {
			log.warn(
				"[CRON] Expired-row delete hit max rounds; remaining rows wait until next run",
				{
					maxRounds,
					batchSize,
					deleted: total,
				},
			);
		}
	}
	return total;
}

export async function purgeExpiredSessions(
	env: Cloudflare.Env,
): Promise<number> {
	const nowUnix = Math.floor(Date.now() / 1000);
	try {
		const deleted = await deleteExpiredRowsInBatches(
			env.DB,
			EXPIRED_SESSION_DELETE_SQL,
			nowUnix,
		);
		if (deleted > 0) {
			log.info("[CRON] Purged expired sessions", { deleted });
		}
		return deleted;
	} catch (err) {
		log.error("[CRON] Session purge failed", err, {
			event: "cron_purge_failed",
		});
		return 0;
	}
}

export async function purgeExpiredQueueJobs(
	env: Cloudflare.Env,
): Promise<number> {
	const nowUnix = Math.floor(Date.now() / 1000);
	try {
		const deleted = await deleteExpiredRowsInBatches(
			env.DB,
			EXPIRED_QUEUE_JOB_DELETE_SQL,
			nowUnix,
		);
		if (deleted > 0) {
			log.info("[CRON] Purged expired queue jobs", { deleted });
		}
		return deleted;
	} catch (err) {
		log.error("[CRON] Queue job purge failed", err, {
			event: "cron_purge_failed",
		});
		return 0;
	}
}

/** Deletes applied supply_operation rows older than 30 days. Never touches list rows. */
export async function purgeExpiredSupplyOperations(
	env: Cloudflare.Env,
	now: Date = new Date(),
): Promise<number> {
	const cutoffUnix =
		Math.floor(now.getTime() / 1000) - SUPPLY_OPERATION_RETENTION_SECONDS;
	try {
		const deleted = await deleteExpiredRowsInBatches(
			env.DB,
			EXPIRED_SUPPLY_OPERATION_DELETE_SQL,
			cutoffUnix,
		);
		if (deleted > 0) {
			log.info("[CRON] Purged expired supply operations", { deleted });
		}
		return deleted;
	} catch (err) {
		log.error("[CRON] Supply operation purge failed", err, {
			event: "cron_purge_failed",
		});
		return 0;
	}
}

/** Session + queue + OAuth client + nutrition retention, then GDPR purge retry — one D1 writer at a time. */
export async function runDailyD1HygieneThenPurgeRetry(
	env: Cloudflare.Env,
): Promise<void> {
	await purgeExpiredSessions(env);
	await purgeExpiredQueueJobs(env);
	await purgeExpiredSupplyOperations(env);
	await pruneOAuthClients(env);
	await repairLegacyFuelDates(env);
	await purgeExpiredNutritionRetention(env);
	await retryFailedPurgeJobs(env);
}

/** Never-consented OAuth clients (#36). Logs its own count line. */
async function pruneOAuthClients(env: Cloudflare.Env): Promise<void> {
	try {
		await pruneUnconsentedOAuthClients(env.DB);
	} catch (err) {
		log.error("[CRON] OAuth client prune failed", err, {
			event: "cron_purge_failed",
			code: "oauth_client_prune_failed",
		});
	}
}

async function repairLegacyFuelDates(env: Cloudflare.Env): Promise<void> {
	try {
		const updated = await backfillFuelDatesBounded(env.DB);
		if (updated > 0) {
			log.info("[CRON] Backfilled legacy fuel dates", { updated });
		}
	} catch (err) {
		log.error("[CRON] Fuel date backfill failed", err, {
			event: "cron_purge_failed",
			code: "fuel_date_backfill_failed",
		});
	}
}

async function purgeExpiredNutritionRetention(
	env: Cloudflare.Env,
): Promise<void> {
	const now = new Date();
	try {
		const deleted = await purgeExpiredNutritionIntake(env.DB, now);
		if (deleted > 0) {
			log.info("[CRON] Purged expired nutrition intake", { deleted });
		}
	} catch (err) {
		log.error("[CRON] Nutrition intake purge failed", err, {
			event: "cron_purge_failed",
		});
	}
	try {
		// Water grows one row per tap, so it uses the batched loop (up to
		// 20,000 rows per run) rather than one capped delete.
		const deleted = await deleteExpiredRowsInBatches(
			env.DB,
			EXPIRED_WATER_LOG_DELETE_SQL,
			Math.floor(nutritionIntakeRetentionCutoff(now).getTime() / 1000),
		);
		if (deleted > 0) {
			log.info("[CRON] Purged expired water logs", { deleted });
		}
	} catch (err) {
		log.error("[CRON] Water log purge failed", err, {
			event: "cron_purge_failed",
		});
	}
	try {
		const deleted = await purgeExpiredNutritionRecomputeJobs(env.DB, now);
		if (deleted > 0) {
			log.info("[CRON] Purged expired nutrition recompute jobs", { deleted });
		}
	} catch (err) {
		log.error("[CRON] Nutrition recompute job purge failed", err, {
			event: "cron_purge_failed",
		});
	}
}
