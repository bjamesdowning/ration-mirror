/**
 * #2: an API key works only while its creator is a member of the key's
 * kitchen, and leaving or losing owner/admin deletes their keys for that
 * kitchen. SQLite with every drizzle migration applied.
 */

import { waitUntil } from "cloudflare:workers";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createApiKey,
	requireApiKey,
	verifyApiKey,
} from "~/lib/api-key.server";
import {
	compareMigrationNames,
	splitDrizzleStatements,
} from "~/lib/drizzle-sql";
import { leaveGroup, removeGroupMember } from "~/lib/group-membership.server";
import { authenticateMcp } from "~/lib/mcp/auth";
import { action as webRoleAction } from "~/routes/api/groups.members.$memberId.role";
import { action as webTransferAction } from "~/routes/api/groups.ownership.transfer";
import { action as mobileRoleAction } from "~/routes/api/mobile/v1.groups.members.$memberId.role";
import { action as mobileTransferAction } from "~/routes/api/mobile/v1.groups.ownership.transfer";
import { createSqliteD1 } from "~/test/helpers/sqlite-d1";

const actor = vi.hoisted(() => ({ userId: "", organizationId: "" }));

vi.mock("~/lib/auth.server", () => ({
	requireActiveGroup: async () => ({
		session: { user: { id: actor.userId } },
		groupId: actor.organizationId,
	}),
}));

vi.mock("~/lib/mobile/auth.server", () => ({
	requireMobileActiveGroup: async () => ({
		userId: actor.userId,
		organizationId: actor.organizationId,
	}),
}));

vi.mock("~/lib/rate-limiter.server", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("~/lib/rate-limiter.server")>();
	return { ...actual, checkRateLimit: async () => ({ allowed: true }) };
});

vi.mock("~/lib/capacity.server", async (importOriginal) => {
	const actual = await importOriginal<typeof import("~/lib/capacity.server")>();
	return {
		...actual,
		assertCanOwnAnotherGroup: async () => ({ allowed: true }),
		invalidateTierCache: async () => undefined,
	};
});

const KITCHEN = "org-key-kitchen";
const OTHER = "org-key-other";
const OWNER = "user-key-owner";
const ADMIN = "user-key-admin";
const MEMBER = "user-key-member";
const AGENT = "user-key-agent";
const OWNER_MEMBER_ID = "m-owner";
const ADMIN_MEMBER_ID = "m-admin";
const MEMBER_MEMBER_ID = "m-member";

type Sqlite = ReturnType<typeof createSqliteD1>["sqlite"];
const databases: Sqlite[] = [];
afterEach(() => {
	for (const database of databases.splice(0)) database.close();
});

function migrate(sqlite: Sqlite) {
	const dir = join(process.cwd(), "drizzle");
	const files = readdirSync(dir)
		.filter((name) => name.endsWith(".sql"))
		.sort(compareMigrationNames);
	for (const file of files) {
		for (const statement of splitDrizzleStatements(
			readFileSync(join(dir, file), "utf8"),
		)) {
			sqlite.exec(statement);
		}
	}
}

let db: D1Database;
let sqlite: Sqlite;
let env: Cloudflare.Env;

function seed() {
	const seconds = Math.floor(Date.now() / 1000);
	const org = sqlite.prepare(
		"INSERT INTO organization (id, name, slug, created_at, credits) VALUES (?, ?, ?, ?, 0)",
	);
	org.run(KITCHEN, "Kitchen", "key-kitchen", seconds);
	org.run(OTHER, "Other", "key-other", seconds);
	const user = sqlite.prepare(
		`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at, settings, tier)
		 VALUES (?, ?, ?, 1, ?, ?, '{}', 'free')`,
	);
	for (const id of [OWNER, ADMIN, MEMBER, AGENT]) {
		user.run(id, id, `${id}@example.test`, seconds, seconds);
	}
	const member = sqlite.prepare(
		"INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (?, ?, ?, ?, ?)",
	);
	member.run(OWNER_MEMBER_ID, KITCHEN, OWNER, "owner", seconds);
	member.run(ADMIN_MEMBER_ID, KITCHEN, ADMIN, "admin", seconds);
	member.run(MEMBER_MEMBER_ID, KITCHEN, MEMBER, "member", seconds);
	member.run("m-agent", KITCHEN, AGENT, "admin", seconds);
	member.run("m-owner-other", OTHER, OWNER, "owner", seconds);
	member.run("m-admin-other", OTHER, ADMIN, "owner", seconds);
}

async function keyFor(userId: string, organizationId: string) {
	const { key } = await createApiKey(env, organizationId, userId, "test", [
		"mcp",
		"inventory",
	]);
	return key;
}

function keyCount(userId: string, organizationId: string): number {
	const row = sqlite
		.prepare(
			"SELECT count(*) AS n FROM api_key WHERE user_id = ? AND organization_id = ?",
		)
		.get(userId, organizationId) as { n: number };
	return row.n;
}

function context() {
	return { cloudflare: { env } } as never;
}

function patchRole(memberId: string, role: string) {
	return new Request(
		`https://ration.mayutic.com/api/groups/members/${memberId}/role`,
		{
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ role }),
		},
	);
}

function postTransfer(newOwnerMemberId: string) {
	return new Request(
		"https://ration.mayutic.com/api/groups/ownership/transfer",
		{
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ newOwnerMemberId }),
		},
	);
}

beforeEach(() => {
	const created = createSqliteD1({ doubleQuotedStrings: true });
	databases.push(created.sqlite);
	sqlite = created.sqlite;
	db = created.database;
	migrate(sqlite);
	seed();
	env = { DB: db, RATION_KV: {} } as unknown as Cloudflare.Env;
	vi.mocked(waitUntil).mockClear();
});

describe("verifyApiKey requires kitchen membership (#2)", () => {
	it("accepts a member's key", async () => {
		const key = await keyFor(ADMIN, KITCHEN);
		expect((await verifyApiKey(db, key))?.organizationId).toBe(KITCHEN);
	});

	it("rejects a key whose creator is no longer a member, without touching lastUsedAt", async () => {
		const key = await keyFor(ADMIN, KITCHEN);
		// A removal from before this change: the key row is still there.
		sqlite.prepare("DELETE FROM member WHERE id = ?").run(ADMIN_MEMBER_ID);
		vi.mocked(waitUntil).mockClear();
		expect(await verifyApiKey(db, key)).toBeNull();
		expect(waitUntil).not.toHaveBeenCalled();
		const row = sqlite
			.prepare("SELECT last_used_at FROM api_key WHERE user_id = ?")
			.get(ADMIN) as { last_used_at: number | null };
		expect(row.last_used_at).toBeNull();
	});

	it("REST and MCP both answer 401 for that key", async () => {
		const key = await keyFor(ADMIN, KITCHEN);
		sqlite.prepare("DELETE FROM member WHERE id = ?").run(ADMIN_MEMBER_ID);
		const request = new Request("https://ration.mayutic.com/api/v1/x", {
			headers: { Authorization: `Bearer ${key}` },
		});
		const thrown = await requireApiKey(context(), request).catch((e) => e);
		expect(thrown?.init?.status).toBe(401);
		await expect(
			authenticateMcp(
				env,
				new Request("https://mcp.ration.mayutic.com/mcp", {
					headers: { Authorization: `Bearer ${key}` },
				}),
			),
		).rejects.toThrow("Invalid API key");
	});
});

describe("leaving or being removed deletes that kitchen's keys (#2)", () => {
	it("removeGroupMember deletes the removed member's keys for this kitchen only", async () => {
		const kitchenKey = await keyFor(ADMIN, KITCHEN);
		const otherKey = await keyFor(ADMIN, OTHER);
		const agentKey = await keyFor(AGENT, KITCHEN);
		await removeGroupMember({
			env,
			organizationId: KITCHEN,
			actorUserId: OWNER,
			targetMemberId: ADMIN_MEMBER_ID,
		});
		expect(keyCount(ADMIN, KITCHEN)).toBe(0);
		expect(await verifyApiKey(db, kitchenKey)).toBeNull();
		expect((await verifyApiKey(db, otherKey))?.organizationId).toBe(OTHER);
		expect((await verifyApiKey(db, agentKey))?.userId).toBe(AGENT);
	});

	it("leaveGroup deletes the leaver's keys for this kitchen only", async () => {
		const kitchenKey = await keyFor(ADMIN, KITCHEN);
		const otherKey = await keyFor(ADMIN, OTHER);
		const agentKey = await keyFor(AGENT, KITCHEN);
		await leaveGroup({ env, organizationId: KITCHEN, userId: ADMIN });
		expect(keyCount(ADMIN, KITCHEN)).toBe(0);
		expect(await verifyApiKey(db, kitchenKey)).toBeNull();
		expect((await verifyApiKey(db, otherKey))?.organizationId).toBe(OTHER);
		expect((await verifyApiKey(db, agentKey))?.userId).toBe(AGENT);
	});
});

describe.each([
	["web", webRoleAction],
	["mobile", mobileRoleAction],
] as const)("%s role change (#2)", (_lane, roleAction) => {
	it("demoting an admin to member deletes their keys for this kitchen", async () => {
		await keyFor(ADMIN, KITCHEN);
		const otherKey = await keyFor(ADMIN, OTHER);
		actor.userId = OWNER;
		actor.organizationId = KITCHEN;
		const result = await roleAction({
			request: patchRole(ADMIN_MEMBER_ID, "member"),
			context: context(),
			params: { memberId: ADMIN_MEMBER_ID },
		} as never);
		expect(result).toMatchObject({ success: true, role: "member" });
		expect(keyCount(ADMIN, KITCHEN)).toBe(0);
		expect((await verifyApiKey(db, otherKey))?.organizationId).toBe(OTHER);
	});

	it("promoting a member to admin deletes nothing", async () => {
		await keyFor(AGENT, KITCHEN);
		actor.userId = OWNER;
		actor.organizationId = KITCHEN;
		const result = await roleAction({
			request: patchRole(MEMBER_MEMBER_ID, "admin"),
			context: context(),
			params: { memberId: MEMBER_MEMBER_ID },
		} as never);
		expect(result).toMatchObject({ success: true, role: "admin" });
		expect(keyCount(AGENT, KITCHEN)).toBe(1);
	});
});

describe.each([
	["web", webTransferAction],
	["mobile", mobileTransferAction],
] as const)("%s ownership transfer (#2)", (_lane, transferAction) => {
	it("deletes the former owner's keys for this kitchen, not elsewhere", async () => {
		const kitchenKey = await keyFor(OWNER, KITCHEN);
		const otherKey = await keyFor(OWNER, OTHER);
		const newOwnerKey = await keyFor(ADMIN, KITCHEN);
		actor.userId = OWNER;
		actor.organizationId = KITCHEN;
		const result = await transferAction({
			request: postTransfer(ADMIN_MEMBER_ID),
			context: context(),
			params: {},
		} as never);
		expect(result).toMatchObject({ success: true });
		expect(keyCount(OWNER, KITCHEN)).toBe(0);
		expect(await verifyApiKey(db, kitchenKey)).toBeNull();
		expect((await verifyApiKey(db, otherKey))?.organizationId).toBe(OTHER);
		expect((await verifyApiKey(db, newOwnerKey))?.userId).toBe(ADMIN);
	});
});
