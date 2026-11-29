/**
 * Chef 1.12.0 item 11: set_nutrition_match picks outlived deleted Cargo and
 * nothing could list or clear them.
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
	clearUserMatchDecision,
	listUserMatchDecisions,
	pruneUserMatchDecisions,
} from "~/lib/nutrition/match-ledger.server";
import { createSqliteD1 } from "~/test/helpers/sqlite-d1";

const SCHEMA = `
	create table ingredient_nutrition_match (
		id text primary key,
		organization_id text not null,
		normalized_name text not null,
		fdc_id integer,
		description text,
		source text not null,
		confidence real not null,
		resolution_kind text,
		decision_source text,
		match_quality text,
		match_score real,
		score_margin real,
		matcher_version text,
		dataset_snapshot_id text,
		expires_at integer,
		reviewed_by_user_id text,
		reviewed_at integer,
		created_at integer not null default (unixepoch()),
		updated_at integer not null default (unixepoch())
	);
`;

let env: Env;
let raw: ReturnType<typeof createSqliteD1>["sqlite"];

function seed(
	org: string,
	name: string,
	decisionSource: "user" | "auto",
	fdcId = 171265,
) {
	raw
		.prepare(
			`insert into ingredient_nutrition_match
				(id, organization_id, normalized_name, fdc_id, description, source, confidence, decision_source)
			 values (?, ?, ?, ?, 'Milk, whole', 'usda', 1, ?)`,
		)
		.run(crypto.randomUUID(), org, name, fdcId, decisionSource);
}

beforeEach(() => {
	const sqlite = createSqliteD1();
	raw = sqlite.sqlite;
	raw.exec(SCHEMA);
	env = { DB: sqlite.database } as unknown as Env;
});

describe("person-made USDA picks", () => {
	it("lists only this kitchen's person-made picks, by name", async () => {
		seed("org-a", "whole milk", "user");
		seed("org-a", "basmati rice", "user", 169703);
		seed("org-a", "oats", "auto", 173904);
		seed("org-b", "butter", "user", 173430);
		const rows = await listUserMatchDecisions(env, "org-a");
		expect(rows.map((row) => row.normalizedName)).toEqual([
			"basmati rice",
			"whole milk",
		]);
	});

	it("clears one pick and reports when there was none", async () => {
		seed("org-a", "whole milk", "user");
		seed("org-a", "oats", "auto");
		expect(await clearUserMatchDecision(env, "org-a", "whole milk")).toBe(true);
		expect(await clearUserMatchDecision(env, "org-a", "whole milk")).toBe(
			false,
		);
		// Automatic matches are not person-made picks.
		expect(await clearUserMatchDecision(env, "org-a", "oats")).toBe(false);
	});

	it("prunes picks whose Cargo name is gone, keeping names still stocked", async () => {
		seed("org-a", "qa120 whole milk", "user");
		seed("org-a", "rice", "user", 169703);
		const removed = await pruneUserMatchDecisions(
			env,
			"org-a",
			["qa120 whole milk", "rice"],
			new Set(["rice"]),
		);
		expect(removed).toBe(1);
		expect(
			(await listUserMatchDecisions(env, "org-a")).map((r) => r.normalizedName),
		).toEqual(["rice"]);
	});
});
