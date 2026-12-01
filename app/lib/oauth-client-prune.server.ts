/**
 * Daily prune of dynamically registered OAuth clients that never received
 * consent (#36). Runs from the 03:00 UTC cron in `workers/app.ts`.
 *
 * A client is deleted only when ALL of these hold, checked inside the same
 * DELETE statement so a consent that lands mid-run still protects it:
 * - no oauthConsent row, no oauthAccessToken row and no oauthRefreshToken
 *   row, live, expired or revoked;
 * - no nutrition_access_audit row names it (it once called the MCP server);
 * - `updated_at` is null or equal to `created_at`. Ration stamps
 *   `updated_at` when a user approves the client and when a grant is revoked,
 *   because revoking deletes the consent row and Better Auth deletes token
 *   rows on revoke or replay. The stamp keeps a once-consented client from
 *   ever looking never-consented. Better Auth's client update endpoints also
 *   move it, which keeps managed clients.
 * - it is not first-party or trusted: `skip_consent` unset, no owner
 *   `user_id` or `reference_id`, not `disabled`, no oauthClientResource link;
 * - `created_at` is known and older than 24 hours, so a sign-in still in
 *   progress keeps its client. Age protects; it never qualifies a client.
 *
 * Tenancy: none. oauthClient is a global Better Auth table; no Kitchen or
 * Person data is read or written. Logs carry counts only, never ids or URIs.
 */

import { log } from "~/lib/logging.server";

/**
 * Dry run: count and log what would be deleted, delete nothing. Ships true;
 * a one-line MR flips it after the production counts are reviewed.
 */
export const OAUTH_CLIENT_PRUNE_DRY_RUN = true;

/** Rows per DELETE statement. */
export const OAUTH_CLIENT_PRUNE_BATCH_SIZE = 50;

/** Most rows one run may delete (6 batches); the rest wait for the next day. */
export const OAUTH_CLIENT_PRUNE_MAX_PER_RUN = 300;

/** Clients younger than this are never pruned (sign-in still in progress). */
export const OAUTH_CLIENT_PRUNE_MIN_AGE_SECONDS = 24 * 60 * 60;

/**
 * Shared predicate. ?1 = created_at cutoff (unix seconds). Every clause is a
 * reason to KEEP the client; a row is prunable only when none applies.
 */
const PRUNABLE_CLIENT_WHERE = `c.created_at IS NOT NULL
  AND c.created_at < ?1
  AND (c.updated_at IS NULL OR c.updated_at = c.created_at)
  AND c.user_id IS NULL
  AND c.reference_id IS NULL
  AND COALESCE(c.skip_consent, 0) = 0
  AND COALESCE(c.disabled, 0) = 0
  AND NOT EXISTS (SELECT 1 FROM oauthConsent x WHERE x.client_id = c.client_id)
  AND NOT EXISTS (SELECT 1 FROM oauthAccessToken x WHERE x.client_id = c.client_id)
  AND NOT EXISTS (SELECT 1 FROM oauthRefreshToken x WHERE x.client_id = c.client_id)
  AND NOT EXISTS (SELECT 1 FROM oauthClientResource x WHERE x.client_id = c.client_id)
  AND c.client_id NOT IN (
    SELECT a.client_id FROM nutrition_access_audit a WHERE a.client_id IS NOT NULL
  )`;

export const OAUTH_CLIENT_PRUNE_COUNT_SQL = `SELECT
  (SELECT COUNT(*) FROM oauthClient) AS total,
  (SELECT COUNT(*) FROM oauthClient c WHERE ${PRUNABLE_CLIENT_WHERE}) AS candidates`;

/** ?2 = batch size. Oldest first. */
export const OAUTH_CLIENT_PRUNE_DELETE_SQL = `DELETE FROM oauthClient WHERE id IN (
  SELECT c.id FROM oauthClient c WHERE ${PRUNABLE_CLIENT_WHERE}
  ORDER BY c.created_at ASC LIMIT ?2
)`;

/**
 * Evidence stamp: sets `updated_at` past `created_at` so the prune keeps the
 * client forever. ?1 = now (unix seconds), ?2 = client_id.
 */
export const OAUTH_CLIENT_MARK_CONSENTED_SQL = `UPDATE oauthClient
  SET updated_at = CASE WHEN ?1 > created_at THEN ?1 ELSE created_at + 1 END
  WHERE client_id = ?2`;

export type OAuthClientPruneResult = {
	dryRun: boolean;
	candidates: number;
	deleted: number;
	kept: number;
};

export async function pruneUnconsentedOAuthClients(
	db: D1Database,
	options?: {
		now?: Date;
		dryRun?: boolean;
		batchSize?: number;
		maxPerRun?: number;
	},
): Promise<OAuthClientPruneResult> {
	const now = options?.now ?? new Date();
	const dryRun = options?.dryRun ?? OAUTH_CLIENT_PRUNE_DRY_RUN;
	const batchSize = options?.batchSize ?? OAUTH_CLIENT_PRUNE_BATCH_SIZE;
	const maxPerRun = options?.maxPerRun ?? OAUTH_CLIENT_PRUNE_MAX_PER_RUN;
	const cutoff =
		Math.floor(now.getTime() / 1000) - OAUTH_CLIENT_PRUNE_MIN_AGE_SECONDS;

	const counts = await db
		.prepare(OAUTH_CLIENT_PRUNE_COUNT_SQL)
		.bind(cutoff)
		.first<{ total: number; candidates: number }>();
	const total = counts?.total ?? 0;
	const candidates = counts?.candidates ?? 0;

	let deleted = 0;
	if (!dryRun) {
		while (deleted < maxPerRun) {
			const limit = Math.min(batchSize, maxPerRun - deleted);
			const result = await db
				.prepare(OAUTH_CLIENT_PRUNE_DELETE_SQL)
				.bind(cutoff, limit)
				.run();
			const changes = result.meta?.changes ?? 0;
			deleted += changes;
			if (changes < limit) break;
		}
	}

	const result: OAuthClientPruneResult = {
		dryRun,
		candidates,
		deleted,
		kept: total - deleted,
	};
	log.info("[CRON] OAuth client prune", {
		event: "oauth_client_prune",
		...result,
	});
	return result;
}

/**
 * Record that a client was consented to, or had a grant revoked, so the prune
 * never treats it as never-consented. Best effort: a failure is logged and
 * never blocks the consent or revoke that called it.
 */
export async function markOAuthClientConsented(
	db: D1Database,
	clientId: string,
	now: Date = new Date(),
): Promise<void> {
	try {
		await db
			.prepare(OAUTH_CLIENT_MARK_CONSENTED_SQL)
			.bind(Math.floor(now.getTime() / 1000), clientId)
			.run();
	} catch {
		log.warn("[OAuth] Client consent stamp failed", {
			event: "oauth_client_mark_failed",
		});
	}
}
