/**
 * adjust_cargo_item name resolution against real SQLite with every drizzle
 * migration applied (#13). SQLite `lower()` folds ASCII only, so the SQL
 * exact lookup misses accents, decomposed accents, and extra spaces. These
 * tests read the stored quantity, not only the reply.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	compareMigrationNames,
	splitDrizzleStatements,
} from "~/lib/drizzle-sql";
import { findSimilarCargoBatch } from "~/lib/vector.server";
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

describe("adjust_cargo_item with bunched vector scores (#13 follow-up)", () => {
	const EGGS_ID = "c0000000-0000-4000-8000-000000000011";
	const HONEY_ID = "c0000000-0000-4000-8000-000000000012";
	const BUTTER_ID = "c0000000-0000-4000-8000-000000000013";
	const PB_ID = "c0000000-0000-4000-8000-000000000014";

	beforeEach(() => {
		vi.mocked(findSimilarCargoBatch).mockReset();
		vi.mocked(findSimilarCargoBatch).mockResolvedValue(new Map());
	});

	function withRows(rows: Array<[string, string, number, string]>) {
		const setupResult = setup();
		const seconds = Math.floor(Date.now() / 1000);
		const insert = setupResult.sqlite.prepare(
			`INSERT INTO cargo (id, organization_id, name, quantity, unit, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?)`,
		);
		for (const [id, name, qty, unit] of rows) {
			insert.run(id, ORG, name, qty, unit, seconds, seconds);
		}
		return setupResult;
	}

	function hits(
		query: string,
		list: Array<{ itemId: string; itemName: string; score: number }>,
	) {
		vi.mocked(findSimilarCargoBatch).mockResolvedValue(
			new Map([[query, list]]),
		);
	}

	it("uses a just-added exact name while vectors return another item", async () => {
		const { env, sqlite } = withRows([
			[HONEY_ID, "Honey", 340, "g"],
			[EGGS_ID, "Eggs", 12, "unit"],
		]);
		// Eggs is not indexed yet; the index only has Honey, close by.
		hits("eggs", [{ itemId: HONEY_ID, itemName: "Honey", score: 0.95 }]);
		const envelope = await adjust(env).handler(ctx, {
			name: "eggs",
			delta: -2,
		});
		expect(envelope.ok).toBe(true);
		expect(quantity(sqlite, EGGS_ID)).toBe(10);
		expect(quantity(sqlite, HONEY_ID)).toBe(340);
		expect(findSimilarCargoBatch).not.toHaveBeenCalled();
	});

	it("picks Butter, not Peanut butter, before any vector search", async () => {
		const { env, sqlite } = withRows([
			[PB_ID, "Peanut butter", 1000, "g"],
			[BUTTER_ID, "Butter", 250, "g"],
		]);
		hits("butter", [
			{ itemId: PB_ID, itemName: "Peanut butter", score: 0.993 },
		]);
		const envelope = await adjust(env).handler(ctx, {
			name: "butter",
			delta: -50,
		});
		expect(envelope.ok).toBe(true);
		expect(quantity(sqlite, BUTTER_ID)).toBe(200);
		expect(quantity(sqlite, PB_ID)).toBe(1000);
		expect(findSimilarCargoBatch).not.toHaveBeenCalled();
	});

	it("applies the clear winner for egg with honey at 0.950", async () => {
		const { env, sqlite } = withRows([
			[HONEY_ID, "Honey", 340, "g"],
			[EGGS_ID, "Free range eggs", 12, "unit"],
		]);
		hits("egg", [
			{ itemId: HONEY_ID, itemName: "Honey", score: 0.95 },
			{ itemId: EGGS_ID, itemName: "Free range eggs", score: 0.989 },
		]);
		const envelope = await adjust(env).handler(ctx, { name: "egg", delta: -1 });
		expect(envelope.ok).toBe(true);
		if (!envelope.ok) return;
		expect(envelope.data).toMatchObject({ adjusted: true, id: EGGS_ID });
		expect(quantity(sqlite, EGGS_ID)).toBe(11);
	});

	it("applies Unsalted butter for butter with peanut butter at 0.954", async () => {
		const { env, sqlite } = withRows([
			[PB_ID, "Peanut butter", 1000, "g"],
			[BUTTER_ID, "Unsalted butter", 250, "g"],
		]);
		hits("butter", [
			{ itemId: PB_ID, itemName: "Peanut butter", score: 0.954 },
			{ itemId: BUTTER_ID, itemName: "Unsalted butter", score: 0.993 },
		]);
		const envelope = await adjust(env).handler(ctx, {
			name: "butter",
			delta: -50,
		});
		expect(envelope.ok).toBe(true);
		expect(quantity(sqlite, BUTTER_ID)).toBe(200);
		expect(quantity(sqlite, PB_ID)).toBe(1000);
	});

	it("returns sorted candidates and name_disagrees when the top hit is another food", async () => {
		const { env, sqlite } = withRows([
			[PB_ID, "Peanut butter", 1000, "g"],
			[BUTTER_ID, "Unsalted butter", 250, "g"],
		]);
		hits("butter", [
			{ itemId: BUTTER_ID, itemName: "Unsalted butter", score: 0.95 },
			{ itemId: PB_ID, itemName: "Peanut butter", score: 0.993 },
		]);
		const envelope = await adjust(env).handler(ctx, {
			name: "butter",
			delta: -50,
		});
		expect(envelope.ok).toBe(true);
		if (!envelope.ok) return;
		const data = envelope.data as {
			adjusted: boolean;
			reason: string;
			note: string;
			candidates: Array<{ id: string; matchScore: number }>;
		};
		expect(data.adjusted).toBe(false);
		expect(data.reason).toBe("name_disagrees");
		expect(data.note).toContain("The top pantry match");
		expect(data.candidates.map((c) => c.matchScore)).toEqual([0.993, 0.95]);
		expect(data.candidates.map((c) => c.id)).toEqual([PB_ID, BUTTER_ID]);
		expect(quantity(sqlite, BUTTER_ID)).toBe(250);
		expect(quantity(sqlite, PB_ID)).toBe(1000);
	});

	it("explains a lone different-food hit without saying Multiple", async () => {
		const { env, sqlite } = withRows([[HONEY_ID, "Honey", 340, "g"]]);
		hits("egg", [{ itemId: HONEY_ID, itemName: "Honey", score: 0.99 }]);
		const envelope = await adjust(env).handler(ctx, { name: "egg", delta: -1 });
		expect(envelope.ok).toBe(true);
		if (!envelope.ok) return;
		expect(envelope.data).toMatchObject({
			adjusted: false,
			reason: "name_disagrees",
			note: expect.stringContaining("The only pantry match"),
		});
		expect(JSON.stringify(envelope.data)).not.toContain("Multiple");
		expect(quantity(sqlite, HONEY_ID)).toBe(340);
	});
});
