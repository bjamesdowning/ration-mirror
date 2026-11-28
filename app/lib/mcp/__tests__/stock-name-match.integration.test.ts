/**
 * adjust_cargo_item name resolution against real SQLite with every drizzle
 * migration applied (#13). SQLite `lower()` folds ASCII only, so the SQL
 * exact lookup misses accents, decomposed accents, and extra spaces. These
 * tests read the stored quantity, not only the reply.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	compareMigrationNames,
	splitDrizzleStatements,
} from "~/lib/drizzle-sql";
import { createMockEnv } from "~/test/helpers/mock-env";
import { createSqliteD1 } from "~/test/helpers/sqlite-d1";
import type { McpToolContext } from "../auth";
import { createInventoryToolDefs } from "../tools/inventory";

vi.mock("~/lib/vector.server", async (importOriginal) => {
	const actual = await importOriginal<typeof import("~/lib/vector.server")>();
	return {
		...actual,
		findSimilarCargoBatch: vi.fn().mockResolvedValue(new Map()),
	};
});

const ORG = "org-name-match";
const OTHER_ORG = "org-name-match-other";
const MILK_ID = "c0000000-0000-4000-8000-000000000001";
const CREME_ID = "c0000000-0000-4000-8000-000000000002";
const TOFU_ID = "c0000000-0000-4000-8000-000000000003";
const OTHER_CREME_ID = "c0000000-0000-4000-8000-000000000004";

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

function setup() {
	const { database, sqlite } = createSqliteD1({ doubleQuotedStrings: true });
	databases.push(sqlite);
	migrate(sqlite);
	const seconds = Math.floor(Date.now() / 1000);
	for (const [id, slug] of [
		[ORG, "name-match"],
		[OTHER_ORG, "name-match-other"],
	]) {
		sqlite
			.prepare(
				"INSERT INTO organization (id, name, slug, created_at, credits) VALUES (?, ?, ?, ?, 0)",
			)
			.run(id, slug, slug, seconds);
	}
	const insert = sqlite.prepare(
		`INSERT INTO cargo (id, organization_id, name, quantity, unit, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?)`,
	);
	insert.run(MILK_ID, ORG, "Whole milk", 1000, "ml", seconds, seconds);
	// Decomposed accents (NFD) and a trailing space, as an import can store it.
	insert.run(
		CREME_ID,
		ORG,
		"Cre\u0300me frai\u0302che ",
		200,
		"g",
		seconds,
		seconds,
	);
	insert.run(TOFU_ID, ORG, "豆腐", 2, "unit", seconds, seconds);
	insert.run(
		OTHER_CREME_ID,
		OTHER_ORG,
		"Crème fraîche",
		500,
		"g",
		seconds,
		seconds,
	);
	const env = {
		...createMockEnv(),
		DB: database,
		RATION_ENV: "test",
	} as unknown as Env;
	return { env, sqlite };
}

const ctx: McpToolContext = {
	organizationId: ORG,
	userId: "user-name-match",
	scopes: ["mcp:inventory:write"],
	authMethod: "api_key",
	apiKeyId: "key-1",
	keyName: "test",
	keyPrefix: "t_",
	preClaim: false,
	agentSurface: "mcp",
};

function adjust(env: Env) {
	const tool = createInventoryToolDefs(env as never).find(
		(def) => def.name === "adjust_cargo_item",
	);
	if (!tool) throw new Error("adjust_cargo_item is missing");
	return tool;
}

function quantity(sqlite: Sqlite, id: string): number {
	return (
		sqlite.prepare("SELECT quantity FROM cargo WHERE id = ?").get(id) as {
			quantity: number;
		}
	).quantity;
}

describe("adjust_cargo_item name matching on SQLite (#13)", () => {
	it("SQLite lower() alone does not fold accents", ({ expect }) => {
		const { sqlite } = setup();
		const row = sqlite
			.prepare(
				"SELECT id FROM cargo WHERE organization_id = ? AND lower(name) = lower(?)",
			)
			.get(ORG, "CRÈME FRAÎCHE");
		expect(row).toBeUndefined();
	});

	it.each([
		["composed accents in capitals", "CRÈME FRAÎCHE"],
		["accents left out", "creme fraiche"],
	])("applies an accented name: %s", async (_label, name) => {
		const { env, sqlite } = setup();
		const envelope = await adjust(env).handler(ctx, { name, delta: -50 });
		expect(envelope.ok).toBe(true);
		if (!envelope.ok) return;
		expect(envelope.data).toMatchObject({ adjusted: true, id: CREME_ID });
		expect(quantity(sqlite, CREME_ID)).toBe(150);
		// The other kitchen's line with the same name is untouched.
		expect(quantity(sqlite, OTHER_CREME_ID)).toBe(500);
	});

	it("applies a name with different case and spacing", async () => {
		const { env, sqlite } = setup();
		const envelope = await adjust(env).handler(ctx, {
			name: "  whole   MILK ",
			delta: -100,
		});
		expect(envelope.ok).toBe(true);
		expect(quantity(sqlite, MILK_ID)).toBe(900);
	});

	it("changes nothing for a different food or another non-Latin name", async () => {
		const { env, sqlite } = setup();
		for (const name of ["oat milk", "味噌"]) {
			const envelope = await adjust(env).handler(ctx, { name, delta: -1 });
			expect(envelope.ok).toBe(false);
			if (envelope.ok) continue;
			expect(envelope.error.code).toBe("not_found");
		}
		expect(quantity(sqlite, MILK_ID)).toBe(1000);
		expect(quantity(sqlite, TOFU_ID)).toBe(2);
	});

	it("does not match a name that exists only in another kitchen", async () => {
		const { env, sqlite } = setup();
		sqlite.prepare("DELETE FROM cargo WHERE id = ?").run(CREME_ID);
		const envelope = await adjust(env).handler(ctx, {
			name: "Crème fraîche",
			delta: -50,
		});
		expect(envelope.ok).toBe(false);
		expect(quantity(sqlite, OTHER_CREME_ID)).toBe(500);
	});
});
