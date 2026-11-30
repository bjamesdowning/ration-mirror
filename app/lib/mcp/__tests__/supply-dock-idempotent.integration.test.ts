/**
 * complete_supply_list on SQLite with every drizzle migration applied
 * (Chef 1.12.1 findings 1 and 2).
 *
 * Live check: `complete_supply_list {confirm:true, itemIds:[QA150 Zorbleflax]}`
 * came back timeout_ambiguous (operationKey null) after 20 s. The Cargo line
 * was created but the Supply Item stayed bought, so a retry would dock twice.
 * These tests pin: one transaction for Cargo + Supply clear, a replayable
 * operationKey, and USDA lookup after the commit (not on the request).
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	compareMigrationNames,
	splitDrizzleStatements,
} from "~/lib/drizzle-sql";
import { isFeatureEnabled } from "~/lib/feature-flags/flags.server";
import { maybeResolveCargoNutrition } from "~/lib/nutrition/persist.server";
import { completeSupplyList } from "~/lib/supply.server";
import { SupplyDockConflictError } from "~/lib/supply-list-errors";
import { createMockEnv } from "~/test/helpers/mock-env";
import { createSqliteD1 } from "~/test/helpers/sqlite-d1";
import type { McpToolContext } from "../auth";
import { createReadToolDefs } from "../tools/read";
import {
	completeSupplyListOperationKey,
	createSupplyToolDefs,
} from "../tools/supply";

vi.mock("~/lib/vector.server", async (importOriginal) => {
	const actual = await importOriginal<typeof import("~/lib/vector.server")>();
	return {
		...actual,
		findSimilarCargoBatch: vi.fn().mockResolvedValue(new Map()),
		upsertCargoVectors: vi.fn().mockResolvedValue(undefined),
		upsertCargoVector: vi.fn().mockResolvedValue(undefined),
		fillMissingCargoVectors: vi.fn().mockResolvedValue(undefined),
	};
});

vi.mock("~/lib/feature-flags/flags.server", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("~/lib/feature-flags/flags.server")>();
	return { ...actual, isFeatureEnabled: vi.fn() };
});

vi.mock("~/lib/nutrition/persist.server", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("~/lib/nutrition/persist.server")>();
	return {
		...actual,
		maybeResolveCargoNutrition: vi.fn(),
		recomputeMealsAffectedByCargoNutrition: vi.fn().mockResolvedValue(0),
	};
});

const ORG = "org-dock-f1";
const USER = "user-dock-f1";
const LIST_ID = "d0000000-0000-4000-8000-000000000001";
const ZORB_ID = "d0000000-0000-4000-8000-000000000011";
const RICE_ID = "d0000000-0000-4000-8000-000000000012";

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

/** In-memory KV: the outcome store must survive between calls. */
function memoryKv() {
	const store = new Map<string, string>();
	return {
		store,
		kv: {
			get: vi.fn(async (key: string, type?: string) => {
				const value = store.get(key);
				if (value == null) return null;
				return type === "json" ? JSON.parse(value) : value;
			}),
			put: vi.fn(async (key: string, value: string) => {
				store.set(key, value);
			}),
			delete: vi.fn(async (key: string) => {
				store.delete(key);
			}),
			getWithMetadata: vi.fn(async () => ({ value: null, metadata: null })),
			list: vi.fn(async () => ({ keys: [], list_complete: true, cursor: "" })),
		} as unknown as KVNamespace,
	};
}

function setup() {
	const { database, sqlite } = createSqliteD1({ doubleQuotedStrings: true });
	databases.push(sqlite);
	migrate(sqlite);
	const seconds = Math.floor(Date.now() / 1000);
	sqlite
		.prepare(
			"INSERT INTO organization (id, name, slug, created_at, credits) VALUES (?, ?, ?, ?, 0)",
		)
		.run(ORG, "dock", "dock-f1", seconds);
	sqlite
		.prepare(
			`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at, settings, tier)
			 VALUES (?, ?, ?, 1, ?, ?, '{}', 'free')`,
		)
		.run(USER, USER, `${USER}@example.test`, seconds, seconds);
	sqlite
		.prepare(
			"INSERT INTO supply_list (id, organization_id, name, kind, created_from, revision, created_at, updated_at) VALUES (?, ?, 'Live', 'live', 'manual', 0, ?, ?)",
		)
		.run(LIST_ID, ORG, seconds, seconds);
	const item = sqlite.prepare(
		`INSERT INTO supply_item (id, list_id, name, quantity, unit, base_quantity, base_unit, domain, is_purchased, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, 'food', 1, ?, ?)`,
	);
	item.run(
		ZORB_ID,
		LIST_ID,
		"QA150 Zorbleflax",
		1,
		"unit",
		1,
		"unit",
		seconds,
		seconds,
	);
	item.run(
		RICE_ID,
		LIST_ID,
		"QA150 rice",
		1,
		"kg",
		1000,
		"g",
		seconds,
		seconds,
	);
	const { kv, store } = memoryKv();
	const env = {
		...createMockEnv(),
		DB: database,
		RATION_KV: kv,
		RATION_ENV: "test",
	} as unknown as Env;
	return { env, sqlite, kvStore: store };
}

function count(sqlite: Sqlite, sql: string, ...params: string[]): number {
	return (sqlite.prepare(sql).get(...params) as { n: number }).n;
}

function cargoNamed(sqlite: Sqlite, name: string) {
	return sqlite
		.prepare(
			"SELECT id, quantity, nutrition FROM cargo WHERE organization_id = ? AND name = ?",
		)
		.all(ORG, name) as Array<{
		id: string;
		quantity: number;
		nutrition: string | null;
	}>;
}

const ctxBase: McpToolContext = {
	organizationId: ORG,
	userId: USER,
	scopes: ["mcp"],
	authMethod: "api_key",
	apiKeyId: "key-1",
	keyName: "test",
	keyPrefix: "t_",
	preClaim: false,
	agentSurface: "mcp",
};

function tool(env: Env, name: string) {
	const defs = [
		...createSupplyToolDefs(env as never),
		...createReadToolDefs(env as never),
	];
	const def = defs.find((d) => d.name === name);
	if (!def) throw new Error(`${name} is missing`);
	return def;
}

/** USDA lookups wait until `release()`: shows they are off the request path. */
function holdUsda(outcome: "no_nutrition" | "matched" = "no_nutrition") {
	let release: () => void = () => {};
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	vi.mocked(maybeResolveCargoNutrition).mockImplementation(
		async (_env, _name, _ctx, opts) => {
			await gate;
			if (outcome === "matched") {
				opts?.onOutcome?.({
					status: "matched",
					matchQuality: "high",
					description: "Rice, white, raw",
				});
				return {
					source: "usda",
					per100g: { energyKcal: 360, proteinG: 7, fatG: 0.6, carbG: 80 },
				} as never;
			}
			opts?.onOutcome?.({ status: "no_nutrition", description: null });
			return null;
		},
	);
	return () => release();
}

beforeEach(() => {
	vi.mocked(isFeatureEnabled).mockReset();
	vi.mocked(isFeatureEnabled).mockImplementation(
		async (_env, flag) => flag === "nutrition-engine",
	);
	vi.mocked(maybeResolveCargoNutrition).mockReset();
	vi.mocked(maybeResolveCargoNutrition).mockImplementation(
		async (_env, _name, _ctx, opts) => {
			opts?.onOutcome?.({ status: "no_nutrition", description: null });
			return null;
		},
	);
});

describe("complete_supply_list is atomic and idempotent (Chef 1.12.1 F1)", () => {
	it("a retry with the same operationKey replays the first reply and docks nothing again", async () => {
		const { env, sqlite } = setup();
		const key = "e0000000-0000-4000-8000-0000000000aa";
		const first = await completeSupplyList(
			env,
			ORG,
			LIST_ID,
			{ userId: USER },
			{ itemIds: [ZORB_ID], operationKey: key },
		);
		expect(first).toMatchObject({ docked: 1, operationKey: key });
		expect(cargoNamed(sqlite, "QA150 Zorbleflax")).toHaveLength(1);
		const ledgerRows = count(sqlite, "SELECT count(*) n FROM ledger");
		const events = count(
			sqlite,
			"SELECT count(*) n FROM kitchen_event WHERE event_type = 'supply_docked'",
		);

		// Simulate the Supply Item still being bought (the 1.12.1 failure
		// left it there): a replay must still not dock it again.
		sqlite
			.prepare(
				`INSERT INTO supply_item (id, list_id, name, quantity, unit, base_quantity, base_unit, domain, is_purchased, created_at, updated_at)
				 VALUES (?, ?, 'QA150 Zorbleflax', 1, 'unit', 1, 'unit', 'food', 1, 0, 0)`,
			)
			.run(ZORB_ID, LIST_ID);
		const replay = await completeSupplyList(
			env,
			ORG,
			LIST_ID,
			{ userId: USER },
			{ itemIds: [ZORB_ID], operationKey: key },
		);
		expect(replay).toMatchObject({
			replayed: true,
			operationKey: key,
			docked: 1,
			items: [expect.objectContaining({ name: "QA150 Zorbleflax" })],
		});
		expect(cargoNamed(sqlite, "QA150 Zorbleflax")).toHaveLength(1);
		expect(count(sqlite, "SELECT count(*) n FROM ledger")).toBe(ledgerRows);
		expect(
			count(
				sqlite,
				"SELECT count(*) n FROM kitchen_event WHERE event_type = 'supply_docked'",
			),
		).toBe(events);
	});

	it("clears the docked Supply Item in the same commit as the Cargo write", async () => {
		const { env, sqlite } = setup();
		await completeSupplyList(
			env,
			ORG,
			LIST_ID,
			{ userId: USER },
			{
				itemIds: [ZORB_ID],
			},
		);
		expect(
			count(sqlite, "SELECT count(*) n FROM supply_item WHERE id = ?", ZORB_ID),
		).toBe(0);
		// The other bought item stays on the list.
		expect(
			count(sqlite, "SELECT count(*) n FROM supply_item WHERE id = ?", RICE_ID),
		).toBe(1);
	});

	it("a dock that cannot commit writes no Cargo and leaves the Supply Item bought", async () => {
		const { env, sqlite } = setup();
		// Another request already claimed this Supply Item.
		sqlite
			.prepare(
				"INSERT INTO supply_operation (id, organization_id, list_id, operation_id, operation_type, applied_at) VALUES ('x', ?, ?, ?, 'complete_supply_list_item', 0)",
			)
			.run(ORG, LIST_ID, `dock-item:${ZORB_ID}`);
		await expect(
			completeSupplyList(
				env,
				ORG,
				LIST_ID,
				{ userId: USER },
				{
					itemIds: [ZORB_ID],
				},
			),
		).rejects.toBeInstanceOf(SupplyDockConflictError);
		expect(cargoNamed(sqlite, "QA150 Zorbleflax")).toHaveLength(0);
		expect(count(sqlite, "SELECT count(*) n FROM ledger")).toBe(0);
		expect(
			count(sqlite, "SELECT count(*) n FROM supply_item WHERE id = ?", ZORB_ID),
		).toBe(1);
	});

	it("two docks of the same Supply Item with different keys dock it once", async () => {
		const { env, sqlite } = setup();
		const [a, b] = await Promise.allSettled([
			completeSupplyList(
				env,
				ORG,
				LIST_ID,
				{ userId: USER },
				{
					itemIds: [ZORB_ID],
					operationKey: "e0000000-0000-4000-8000-0000000000b1",
				},
			),
			completeSupplyList(
				env,
				ORG,
				LIST_ID,
				{ userId: USER },
				{
					itemIds: [ZORB_ID],
					operationKey: "e0000000-0000-4000-8000-0000000000b2",
				},
			),
		]);
		const docked = [a, b].filter(
			(r) =>
				r.status === "fulfilled" &&
				(r.value as { docked: number }).docked === 1,
		);
		expect(docked).toHaveLength(1);
		const rows = cargoNamed(sqlite, "QA150 Zorbleflax");
		expect(rows).toHaveLength(1);
		expect(rows[0]?.quantity).toBe(1);
	});

	it("does not wait for USDA on the request when it can finish in the background", async () => {
		const { env, sqlite } = setup();
		const release = holdUsda();
		const background: Promise<unknown>[] = [];
		const reply = await completeSupplyList(
			env,
			ORG,
			LIST_ID,
			{ userId: USER },
			{ itemIds: [ZORB_ID], waitUntil: (p) => background.push(p) },
		);
		// The reply came back while every USDA lookup is still held.
		expect((reply as { items?: unknown[] }).items?.[0]).toMatchObject({
			status: "created",
			nutritionOutcome: { status: "pending" },
		});
		release();
		await Promise.all(background);
		expect(maybeResolveCargoNutrition).toHaveBeenCalledWith(
			expect.anything(),
			"QA150 Zorbleflax",
			expect.anything(),
			expect.objectContaining({ organizationId: ORG }),
		);
		expect(cargoNamed(sqlite, "QA150 Zorbleflax")[0]?.nutrition).toBeNull();
	});

	it("the background lookup attaches a USDA match to the new line", async () => {
		const { env, sqlite } = setup();
		const release = holdUsda("matched");
		const background: Promise<unknown>[] = [];
		await completeSupplyList(
			env,
			ORG,
			LIST_ID,
			{ userId: USER },
			{
				itemIds: [RICE_ID],
				waitUntil: (p) => background.push(p),
			},
		);
		expect(cargoNamed(sqlite, "QA150 rice")[0]?.nutrition).toBeNull();
		release();
		await Promise.all(background);
		const stored = cargoNamed(sqlite, "QA150 rice")[0]?.nutrition;
		expect(JSON.parse(stored ?? "null")).toMatchObject({ source: "usda" });
	});

	it("a typed value set before the background lookup finishes is kept", async () => {
		const { env, sqlite } = setup();
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		vi.mocked(maybeResolveCargoNutrition).mockImplementation(async () => {
			await gate;
			return { source: "usda", per100g: { energyKcal: 1 } } as never;
		});
		const background: Promise<unknown>[] = [];
		await completeSupplyList(
			env,
			ORG,
			LIST_ID,
			{ userId: USER },
			{
				itemIds: [RICE_ID],
				waitUntil: (p) => background.push(p),
			},
		);
		const id = cargoNamed(sqlite, "QA150 rice")[0]?.id;
		sqlite.prepare("UPDATE cargo SET nutrition = ? WHERE id = ?").run(
			JSON.stringify({
				source: "user_override",
				per100g: { energyKcal: 350 },
			}),
			id ?? "",
		);
		release();
		await Promise.all(background);
		expect(
			JSON.parse(cargoNamed(sqlite, "QA150 rice")[0]?.nutrition ?? "null"),
		).toMatchObject({ source: "user_override" });
	});
});

describe("complete_supply_list over MCP (Chef 1.12.1 F1 + F2)", () => {
	it("derives a stable operationKey from itemIds and replays a retry", async () => {
		const { env, sqlite } = setup();
		const background: Promise<unknown>[] = [];
		const ctx = {
			...ctxBase,
			waitUntil: (p: Promise<unknown>) => background.push(p),
		};
		const args = { confirm: true, itemIds: [ZORB_ID] };
		const first = await tool(env, "complete_supply_list").handler(ctx, args);
		expect(first.ok).toBe(true);
		if (!first.ok) return;
		const key = completeSupplyListOperationKey(args);
		expect(first.data).toMatchObject({ operationKey: key, docked: 1 });
		expect(
			(first.data as { items: Array<{ nutritionWarnings?: unknown }> }).items[0]
				?.nutritionWarnings,
		).toEqual([expect.objectContaining({ code: "nutrition_pending" })]);
		await Promise.all(background);

		const retry = await tool(env, "complete_supply_list").handler(ctx, args);
		expect(retry.ok && retry.data).toMatchObject({
			replayed: true,
			operationKey: key,
		});
		expect(cargoNamed(sqlite, "QA150 Zorbleflax")).toHaveLength(1);
	});

	it("get_cargo_item and list_inventory keep the dock's no_nutrition warning (F2)", async () => {
		const { env, sqlite } = setup();
		const release = holdUsda();
		const background: Promise<unknown>[] = [];
		const ctx = {
			...ctxBase,
			waitUntil: (p: Promise<unknown>) => background.push(p),
		};
		await tool(env, "complete_supply_list").handler(ctx, {
			confirm: true,
			itemIds: [ZORB_ID],
		});
		const id = cargoNamed(sqlite, "QA150 Zorbleflax")[0]?.id ?? "";

		const pending = await tool(env, "get_cargo_item").handler(ctx, {
			itemId: id,
		});
		expect(pending.ok && pending.data).toMatchObject({
			nutritionOutcome: { status: "pending" },
			nutritionWarnings: [
				expect.objectContaining({ code: "nutrition_pending" }),
			],
		});

		release();
		await Promise.all(background);
		const item = await tool(env, "get_cargo_item").handler(ctx, { itemId: id });
		expect(item.ok && item.data).toMatchObject({
			nutritionOutcome: { status: "no_nutrition" },
			nutritionWarnings: [expect.objectContaining({ code: "no_nutrition" })],
		});
		const list = await tool(env, "list_inventory").handler(ctx, {});
		expect(list.ok).toBe(true);
		if (!list.ok) return;
		const row = (list.data as Array<{ id: string }>).find((r) => r.id === id);
		expect(row).toMatchObject({
			nutritionWarnings: [expect.objectContaining({ code: "no_nutrition" })],
		});
	});
});

describe("a replay is the first reply, exactly (carry-over item 2)", () => {
	it("completeSupplyList: same fields, plus replayed:true", async () => {
		const { env } = setup();
		const key = "e0000000-0000-4000-8000-0000000000bb";
		const first = await completeSupplyList(
			env,
			ORG,
			LIST_ID,
			{ userId: USER },
			{ itemIds: [ZORB_ID], operationKey: key },
		);
		expect(first).toHaveProperty("cargoSelectionsCleared");
		const replay = await completeSupplyList(
			env,
			ORG,
			LIST_ID,
			{ userId: USER },
			{ itemIds: [ZORB_ID], operationKey: key },
		);
		expect(JSON.parse(JSON.stringify(replay))).toStrictEqual({
			...JSON.parse(JSON.stringify(first)),
			replayed: true,
		});
	});

	it("complete_supply_list over MCP: the retry's data equals the first data plus replayed", async () => {
		const { env } = setup();
		const background: Promise<unknown>[] = [];
		const ctx = {
			...ctxBase,
			waitUntil: (p: Promise<unknown>) => background.push(p),
		};
		const args = { confirm: true, itemIds: [ZORB_ID, RICE_ID] };
		const first = await tool(env, "complete_supply_list").handler(ctx, args);
		await Promise.all(background);
		const retry = await tool(env, "complete_supply_list").handler(ctx, args);
		if (!first.ok || !retry.ok) throw new Error("dock failed");
		expect(JSON.parse(JSON.stringify(retry.data))).toStrictEqual({
			...JSON.parse(JSON.stringify(first.data)),
			replayed: true,
		});
		expect(retry.data).not.toHaveProperty("created");
	});

	it("the stored reply is a superset older code can still read", async () => {
		const { env, sqlite } = setup();
		const key = "e0000000-0000-4000-8000-0000000000cc";
		await completeSupplyList(
			env,
			ORG,
			LIST_ID,
			{ userId: USER },
			{ itemIds: [ZORB_ID], operationKey: key },
		);
		const row = sqlite
			.prepare(
				"SELECT result_json AS json FROM supply_operation WHERE organization_id = ? AND operation_id = ?",
			)
			.get(ORG, `dock:${key}`) as { json: string };
		const stored = JSON.parse(row.json);
		// 1.12.x read docked, summary and items from this row.
		expect(stored).toMatchObject({
			docked: 1,
			summary: { updated: 0, created: 1 },
			items: [expect.objectContaining({ name: "QA150 Zorbleflax" })],
			cargoSelectionsCleared: expect.any(Number),
			cargoSelectionsReduced: expect.any(Number),
			operationKey: key,
		});
	});
});
