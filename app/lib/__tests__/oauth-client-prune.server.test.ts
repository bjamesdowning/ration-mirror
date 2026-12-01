/**
 * #36: the prune deletes only dynamically registered clients that never
 * received consent. SQLite with every drizzle migration applied.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMigratedSqliteD1 } from "~/test/helpers/migrated-sqlite-d1";

const logInfo = vi.hoisted(() => vi.fn());
vi.mock("~/lib/logging.server", () => ({
	log: { info: logInfo, warn: vi.fn(), error: vi.fn() },
	redactId: (id: string) => `red(${id})`,
}));

const {
	markOAuthClientConsented,
	OAUTH_CLIENT_PRUNE_BATCH_SIZE,
	OAUTH_CLIENT_PRUNE_DRY_RUN,
	OAUTH_CLIENT_PRUNE_MAX_PER_RUN,
	pruneUnconsentedOAuthClients,
} = await import("../oauth-client-prune.server");

const NOW = new Date("2026-12-01T03:00:00Z");
const NOW_S = Math.floor(NOW.getTime() / 1000);
const DAY = 24 * 60 * 60;
const OLD = NOW_S - 3 * DAY;

type Sqlite = ReturnType<typeof createMigratedSqliteD1>["sqlite"];
let sqlite: Sqlite;
let db: D1Database;

beforeEach(() => {
	const created = createMigratedSqliteD1();
	sqlite = created.sqlite;
	db = created.database;
	logInfo.mockClear();
});

afterEach(() => {
	sqlite.close();
});

function addClient(
	clientId: string,
	overrides: Partial<{
		createdAt: number | null;
		updatedAt: number | null;
		skipConsent: number | null;
		userId: string | null;
		referenceId: string | null;
		disabled: number | null;
	}> = {},
) {
	const createdAt =
		overrides.createdAt === undefined ? OLD : overrides.createdAt;
	const updatedAt =
		overrides.updatedAt === undefined ? createdAt : overrides.updatedAt;
	sqlite
		.prepare(
			`INSERT INTO oauthClient (id, client_id, redirect_uris, token_endpoint_auth_method,
			  created_at, updated_at, skip_consent, user_id, reference_id, disabled)
			 VALUES (?, ?, ?, 'none', ?, ?, ?, ?, ?, ?)`,
		)
		.run(
			`row-${clientId}`,
			clientId,
			JSON.stringify(["cursor://anysphere.cursor-mcp/oauth/callback"]),
			createdAt,
			updatedAt,
			overrides.skipConsent ?? null,
			overrides.userId ?? null,
			overrides.referenceId ?? null,
			overrides.disabled ?? 0,
		);
}

function addConsent(clientId: string) {
	sqlite
		.prepare(
			`INSERT INTO oauthConsent (id, user_id, client_id, reference_id, scopes, created_at, updated_at)
			 VALUES (?, 'user-1', ?, 'org-1', '["mcp:read"]', ?, ?)`,
		)
		.run(`consent-${clientId}`, clientId, OLD, OLD);
}

function addAccessToken(clientId: string, expiresAt: number, revoked?: number) {
	sqlite
		.prepare(
			`INSERT INTO oauthAccessToken (id, token, client_id, user_id, scopes, created_at, expires_at, revoked)
			 VALUES (?, ?, ?, 'user-1', '["mcp:read"]', ?, ?, ?)`,
		)
		.run(
			`at-${clientId}`,
			`hash-at-${clientId}`,
			clientId,
			OLD,
			expiresAt,
			revoked ?? null,
		);
}

function addRefreshToken(
	clientId: string,
	expiresAt: number,
	revoked?: number,
) {
	sqlite
		.prepare(
			`INSERT INTO oauthRefreshToken (id, token, client_id, user_id, scopes, created_at, expires_at, revoked)
			 VALUES (?, ?, ?, 'user-1', '["mcp:read","offline_access"]', ?, ?, ?)`,
		)
		.run(
			`rt-${clientId}`,
			`hash-rt-${clientId}`,
			clientId,
			OLD,
			expiresAt,
			revoked ?? null,
		);
}

function clientIds(): string[] {
	return (
		sqlite
			.prepare("SELECT client_id FROM oauthClient ORDER BY client_id")
			.all() as Array<{ client_id: string }>
	).map((row) => row.client_id);
}

function seedEveryCase() {
	addClient("never-consented-old");
	addClient("consented");
	addConsent("consented");
	addClient("live-access-token-only");
	addAccessToken("live-access-token-only", NOW_S + 3600);
	addClient("expired-access-token-only");
	addAccessToken("expired-access-token-only", OLD + 3600);
	addClient("live-refresh-token-only");
	addRefreshToken("live-refresh-token-only", NOW_S + 30 * DAY);
	addClient("expired-revoked-refresh-token-only");
	addRefreshToken("expired-revoked-refresh-token-only", OLD + 60, OLD + 30);
	addClient("created-in-last-24h", { createdAt: NOW_S - 60 * 60 });
	addClient("created-just-under-24h", { createdAt: NOW_S - DAY + 1 });
	addClient("unknown-age", { createdAt: null, updatedAt: null });
	addClient("skip-consent", { skipConsent: 1 });
	addClient("user-owned", { userId: "user-1" });
	addClient("kitchen-owned", { referenceId: "org-1" });
	addClient("disabled", { disabled: 1 });
	addClient("stamped-after-revoke", { updatedAt: OLD + 600 });
	addClient("resource-linked");
	sqlite
		.prepare(
			"INSERT INTO oauthClientResource (id, client_id, resource_id, created_at) VALUES ('cr-1', 'resource-linked', 'res-1', ?)",
		)
		.run(OLD);
	addClient("audited");
	sqlite
		.prepare(
			`INSERT INTO nutrition_access_audit (id, surface, auth_method, client_id, event_type, outcome, request_id)
			 VALUES ('audit-1', 'mcp', 'oauth', 'audited', 'read', 'allowed', 'req-1')`,
		)
		.run();
}

describe("pruneUnconsentedOAuthClients", () => {
	it("ships in dry-run mode with small bounded batches", () => {
		expect(OAUTH_CLIENT_PRUNE_DRY_RUN).toBe(true);
		expect(OAUTH_CLIENT_PRUNE_BATCH_SIZE).toBe(50);
		expect(OAUTH_CLIENT_PRUNE_MAX_PER_RUN).toBe(300);
	});

	it("deletes only never-consented clients older than 24 hours", async () => {
		seedEveryCase();
		addClient("never-consented-older");

		const result = await pruneUnconsentedOAuthClients(db, {
			now: NOW,
			dryRun: false,
		});

		expect(result).toEqual({
			dryRun: false,
			candidates: 2,
			deleted: 2,
			kept: 15,
		});
		expect(clientIds()).not.toContain("never-consented-old");
		expect(clientIds()).not.toContain("never-consented-older");
		expect(clientIds()).toEqual(
			[
				"audited",
				"consented",
				"created-in-last-24h",
				"created-just-under-24h",
				"disabled",
				"expired-access-token-only",
				"expired-revoked-refresh-token-only",
				"kitchen-owned",
				"live-access-token-only",
				"live-refresh-token-only",
				"resource-linked",
				"skip-consent",
				"stamped-after-revoke",
				"unknown-age",
				"user-owned",
			].sort(),
		);
	});

	it("never deletes a client with a consent row, an access token or a refresh token", async () => {
		addClient("consented");
		addConsent("consented");
		addClient("access-only");
		addAccessToken("access-only", OLD + 60, OLD + 30);
		addClient("refresh-only");
		addRefreshToken("refresh-only", OLD + 60);

		const result = await pruneUnconsentedOAuthClients(db, {
			now: NOW,
			dryRun: false,
		});

		expect(result.deleted).toBe(0);
		expect(clientIds()).toEqual(["access-only", "consented", "refresh-only"]);
	});

	it("dry run counts candidates and deletes nothing", async () => {
		seedEveryCase();

		const result = await pruneUnconsentedOAuthClients(db, { now: NOW });

		expect(result).toEqual({
			dryRun: true,
			candidates: 1,
			deleted: 0,
			kept: 16,
		});
		expect(clientIds()).toContain("never-consented-old");
		expect(clientIds()).toHaveLength(16);
	});

	it("logs one structured line with counts only", async () => {
		seedEveryCase();

		await pruneUnconsentedOAuthClients(db, { now: NOW, dryRun: false });

		expect(logInfo).toHaveBeenCalledTimes(1);
		const [message, context] = logInfo.mock.calls[0] ?? [];
		expect(message).toBe("[CRON] OAuth client prune");
		expect(context).toEqual({
			event: "oauth_client_prune",
			dryRun: false,
			candidates: 1,
			deleted: 1,
			kept: 15,
		});
		expect(JSON.stringify(context)).not.toContain("never-consented-old");
		expect(JSON.stringify(context)).not.toContain("cursor://");
	});

	it("deletes in batches and stops at the per-run cap", async () => {
		for (let i = 0; i < 12; i++) {
			addClient(`stale-${String(i).padStart(2, "0")}`, { createdAt: OLD + i });
		}
		const prepare = vi.spyOn(db, "prepare");

		const first = await pruneUnconsentedOAuthClients(db, {
			now: NOW,
			dryRun: false,
			batchSize: 5,
			maxPerRun: 7,
		});

		expect(first).toMatchObject({ candidates: 12, deleted: 7, kept: 5 });
		const deletes = prepare.mock.calls.filter(([sql]) =>
			String(sql).startsWith("DELETE"),
		);
		expect(deletes).toHaveLength(2);
		// Oldest first.
		expect(clientIds()).toEqual([
			"stale-07",
			"stale-08",
			"stale-09",
			"stale-10",
			"stale-11",
		]);

		const second = await pruneUnconsentedOAuthClients(db, {
			now: NOW,
			dryRun: false,
			batchSize: 5,
			maxPerRun: 7,
		});
		expect(second).toMatchObject({ candidates: 5, deleted: 5, kept: 0 });
	});

	it("a stamped client survives even after its consent and tokens are gone", async () => {
		addClient("revoked-later");
		addConsent("revoked-later");
		await markOAuthClientConsented(db, "revoked-later", NOW);
		sqlite.exec("DELETE FROM oauthConsent");

		const result = await pruneUnconsentedOAuthClients(db, {
			now: NOW,
			dryRun: false,
		});

		expect(result.deleted).toBe(0);
		expect(clientIds()).toEqual(["revoked-later"]);
	});

	it("the stamp moves updated_at past created_at even within the same second", async () => {
		addClient("same-second", { createdAt: NOW_S, updatedAt: NOW_S });
		await markOAuthClientConsented(db, "same-second", NOW);
		const row = sqlite
			.prepare(
				"SELECT created_at, updated_at FROM oauthClient WHERE client_id = 'same-second'",
			)
			.get() as { created_at: number; updated_at: number };
		expect(row.updated_at).toBe(row.created_at + 1);
	});
});
