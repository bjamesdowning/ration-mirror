/**
 * Supply dock merge rules end to end on SQLite (#9): dockSupplyItems with a
 * real Cargo table and a stubbed Vectorize. Golden pairs from the issue.
 */
import { drizzle } from "drizzle-orm/d1";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { cargo, type supplyItem } from "~/db/schema";
import { createSqliteD1 } from "~/test/helpers/sqlite-d1";

const { findSimilarCargoBatch } = vi.hoisted(() => ({
	findSimilarCargoBatch: vi.fn(),
}));

vi.mock("~/lib/vector.server", async (importOriginal) => {
	const actual = await importOriginal<typeof import("~/lib/vector.server")>();
	return {
		...actual,
		findSimilarCargoBatch,
		fillMissingCargoVectors: vi.fn().mockResolvedValue(undefined),
		upsertCargoVectors: vi.fn().mockResolvedValue(undefined),
		upsertCargoVector: vi.fn().mockResolvedValue(undefined),
		deleteCargoVectors: vi.fn().mockResolvedValue(undefined),
	};
});

vi.mock("~/lib/capacity.server", async (importOriginal) => {
	const actual = await importOriginal<typeof import("~/lib/capacity.server")>();
	return {
		...actual,
		checkCapacity: vi.fn().mockResolvedValue({ allowed: true }),
	};
});

vi.mock("~/lib/tags.server", async (importOriginal) => {
	const actual = await importOriginal<typeof import("~/lib/tags.server")>();
	return {
		...actual,
		getTagsForCargoIds: vi.fn().mockResolvedValue(new Map()),
		resolveTagIds: vi.fn().mockResolvedValue([]),
	};
});

vi.mock("~/lib/feature-flags/flags.server", () => ({
	isFeatureEnabled: vi.fn().mockResolvedValue(false),
}));

import { dockSupplyItems } from "~/lib/cargo.server";

const ORG = "org-dock";

const SCHEMA = `
	create table cargo (
		id text primary key,
		organization_id text not null,
		name text not null,
		quantity real not null,
		unit text not null,
		base_quantity real not null default 1,
		base_unit text not null default 'unit',
		domain text not null default 'food',
		status text not null default 'stable',
		expires_at integer,
		nutrition text,
		created_at integer not null default 0,
		updated_at integer not null default 0
	);
	create table ledger (
		id text primary key,
		organization_id text not null,
		user_id text,
		amount integer not null,
		reason text not null,
		created_at integer not null default 0,
		idempotency_key text
	);
	create table cargo_tag (
		cargo_id text not null,
		tag_id text not null,
		primary key (cargo_id, tag_id)
	);
	create table kitchen_event (
		id text primary key,
		organization_id text not null,
		user_id text,
		event_type text not null,
		occurred_at integer not null,
		meal_id text,
		cargo_id text,
		subject_name text not null,
		payload text not null default '{}'
	);
`;

type SupplyRow = typeof supplyItem.$inferSelect;

function supplyRow(
	partial: Partial<SupplyRow> & {
		name: string;
		quantity: number;
		unit: string;
	},
): SupplyRow {
	return {
		id: crypto.randomUUID(),
		listId: "list-1",
		baseQuantity: partial.quantity,
		baseUnit: partial.unit,
		domain: "food",
		isPurchased: true,
		sourceMealId: null,
		sourceMealIds: [],
		sourceOrigins: [],
		sourceCargoId: null,
		note: null,
		category: null,
		sortOrder: 0,
		createdAt: new Date(),
		updatedAt: new Date(),
		...partial,
	} as SupplyRow;
}

let db: D1Database;
let raw: ReturnType<typeof createSqliteD1>["sqlite"];

async function seedCargo(
	rows: Array<{ id: string; name: string; quantity: number; unit: string }>,
) {
	const d1 = drizzle(db);
	for (const row of rows) {
		await d1.insert(cargo).values({
			id: row.id,
			organizationId: ORG,
			name: row.name,
			quantity: row.quantity,
			unit: row.unit,
			baseQuantity: row.quantity,
			baseUnit: row.unit,
			domain: "food",
			status: "stable",
			createdAt: new Date(),
			updatedAt: new Date(),
		});
	}
}

function cargoRows() {
	return raw
		.prepare("select id, name, quantity, unit from cargo order by name")
		.all() as Array<{
		id: string;
		name: string;
		quantity: number;
		unit: string;
	}>;
}

function dockEvents() {
	return raw
		.prepare(
			"select subject_name, cargo_id from kitchen_event where event_type = 'supply_docked' order by subject_name",
		)
		.all() as Array<{ subject_name: string; cargo_id: string | null }>;
}

function vectorHit(
	itemName: string,
	itemId: string,
	hitName: string,
	score = 0.9,
) {
	findSimilarCargoBatch.mockResolvedValue(
		new Map([[itemName, [{ itemId, itemName: hitName, score }]]]),
	);
}

function envFor(): Env {
	return { DB: db, AI: {}, VECTORIZE: {} } as unknown as Env;
}

beforeEach(() => {
	const sqlite = createSqliteD1();
	db = sqlite.database;
	raw = sqlite.sqlite;
	raw.exec(SCHEMA);
	findSimilarCargoBatch.mockReset();
	findSimilarCargoBatch.mockResolvedValue(new Map());
});

describe("dockSupplyItems merge rules (#9)", () => {
	it("creates a new Cargo line for oat milk instead of merging into an unrelated cheese", async () => {
		await seedCargo([
			{ id: "cheese", name: "QA Cheddar", quantity: 200, unit: "g" },
		]);
		vectorHit("QA Oat milk", "cheese", "QA Cheddar", 0.83);

		const result = await dockSupplyItems(envFor(), ORG, [
			supplyRow({ name: "QA Oat milk", quantity: 1, unit: "l" }),
		]);

		expect(result.created).toBe(1);
		expect(result.updated).toBe(0);
		const rows = cargoRows();
		expect(rows).toHaveLength(2);
		expect(rows.find((r) => r.id === "cheese")?.quantity).toBe(200);
		const oat = rows.find((r) => r.name === "QA Oat milk");
		expect(oat?.unit).toBe("l");
		expect(result.items).toEqual([
			expect.objectContaining({
				name: "QA Oat milk",
				status: "created",
				created: { id: oat?.id, name: "QA Oat milk" },
			}),
		]);
		expect(dockEvents()).toEqual([
			{ subject_name: "QA Oat milk", cargo_id: oat?.id },
		]);
	});

	it("refuses a litre-to-gram fuzzy match even when the names agree", async () => {
		await seedCargo([
			{ id: "milk-g", name: "Whole milk", quantity: 500, unit: "g" },
		]);
		vectorHit("Milk", "milk-g", "Whole milk");

		const result = await dockSupplyItems(envFor(), ORG, [
			supplyRow({ name: "Milk", quantity: 1, unit: "l" }),
		]);

		expect(result.created).toBe(1);
		expect(cargoRows().find((r) => r.id === "milk-g")?.quantity).toBe(500);
	});

	it("merges an agreeing fuzzy hit in the same unit family and reports mergedInto", async () => {
		await seedCargo([
			{ id: "milk-l", name: "Whole milk", quantity: 1, unit: "l" },
		]);
		vectorHit("Milk", "milk-l", "Whole milk");

		const result = await dockSupplyItems(envFor(), ORG, [
			supplyRow({ name: "Milk", quantity: 500, unit: "ml" }),
		]);

		expect(result.updated).toBe(1);
		expect(cargoRows()).toEqual([
			{ id: "milk-l", name: "Whole milk", quantity: 1.5, unit: "l" },
		]);
		expect(result.items).toEqual([
			expect.objectContaining({
				status: "merged",
				mergedInto: { id: "milk-l", name: "Whole milk" },
				matchedBy: "similar_name",
			}),
		]);
	});

	it("merges the exact name in another case without a vector search", async () => {
		await seedCargo([
			{ id: "rice", name: "Basmati Rice", quantity: 1, unit: "kg" },
		]);

		const result = await dockSupplyItems(envFor(), ORG, [
			supplyRow({ name: "basmati rice", quantity: 500, unit: "g" }),
		]);

		expect(result.updated).toBe(1);
		expect(cargoRows()[0]?.quantity).toBe(1.5);
		expect(result.items[0]).toMatchObject({
			mergedInto: { id: "rice", name: "Basmati Rice" },
			matchedBy: "exact_name",
		});
		expect(findSimilarCargoBatch).not.toHaveBeenCalled();
	});

	it("merges into the linked Cargo line (sourceCargoId) even when the name differs", async () => {
		await seedCargo([
			{ id: "beans", name: "Black beans (tins)", quantity: 2, unit: "unit" },
			{ id: "other", name: "Kidney beans", quantity: 3, unit: "unit" },
		]);
		vectorHit("Beans", "other", "Kidney beans", 0.95);

		const result = await dockSupplyItems(envFor(), ORG, [
			supplyRow({
				name: "Beans",
				quantity: 2,
				unit: "unit",
				sourceCargoId: "beans",
			}),
		]);

		expect(result.updated).toBe(1);
		const rows = cargoRows();
		expect(rows.find((r) => r.id === "beans")?.quantity).toBe(4);
		expect(rows.find((r) => r.id === "other")?.quantity).toBe(3);
		expect(result.items[0]).toMatchObject({
			mergedInto: { id: "beans", name: "Black beans (tins)" },
			matchedBy: "linked_item",
		});
		expect(dockEvents()).toEqual([
			{ subject_name: "Beans", cargo_id: "beans" },
		]);
	});

	it("falls back to the name rules when the linked Cargo line is gone", async () => {
		await seedCargo([{ id: "eggs", name: "Eggs", quantity: 6, unit: "unit" }]);

		const result = await dockSupplyItems(envFor(), ORG, [
			supplyRow({
				name: "eggs",
				quantity: 6,
				unit: "unit",
				sourceCargoId: "deleted-line",
			}),
		]);

		expect(result.items[0]).toMatchObject({
			mergedInto: { id: "eggs", name: "Eggs" },
			matchedBy: "exact_name",
		});
		expect(cargoRows()[0]?.quantity).toBe(12);
	});
});
