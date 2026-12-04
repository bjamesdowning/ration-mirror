/**
 * Water tracking (#43) against real SQLite with every drizzle migration
 * applied: the atomic 10 L day limit, idempotent replay, undo, tenancy, the
 * nutrition-water flag (and its nutrition-fuel-page dependency), and that
 * water never touches the Fuel cap.
 */
import { afterEach, describe, expect, it } from "vitest";
import { createMigratedSqliteD1 } from "~/test/helpers/migrated-sqlite-d1";
import { createMockEnv } from "~/test/helpers/mock-env";
import type { createSqliteD1 } from "~/test/helpers/sqlite-d1";
import { getNutritionConsentStatement } from "../consent-policy";
import { type NutritionPrincipal, setGoal } from "../service.server";
import {
	getWaterSummary,
	listWaterLogs,
	logWater,
	voidWaterLog,
	WaterDailyLimitError,
	WaterIdempotencyConflictError,
	WaterLogNotFoundError,
} from "../water.server";

const USER = "user-water";
const OTHER_USER = "user-water-other";
const ORG = "org-water";
const ZONE = "Europe/Dublin";
const NOW = new Date("2026-12-04T15:00:00.000Z");
const TODAY = "2026-12-04";

const databases: Array<ReturnType<typeof createSqliteD1>["sqlite"]> = [];
afterEach(() => {
	for (const database of databases.splice(0)) database.close();
});

const ALL_ON = {
	"nutrition-fast-log": true,
	"nutrition-fuel-page": true,
	"nutrition-goals": true,
	"nutrition-water": true,
};

async function setup(overrides: Record<string, boolean> = ALL_ON) {
	const { database, sqlite } = createMigratedSqliteD1();
	databases.push(sqlite);
	const seconds = Math.floor(NOW.getTime() / 1000);
	for (const userId of [USER, OTHER_USER]) {
		sqlite
			.prepare(
				`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at, settings, tier)
				 VALUES (?, ?, ?, 1, ?, ?, ?, 'free')`,
			)
			.run(
				userId,
				userId,
				`${userId}@example.test`,
				seconds,
				seconds,
				JSON.stringify({ fuelTimeZone: ZONE }),
			);
		for (const purpose of ["intake", "goals", "agent_processing"] as const) {
			const statement = await getNutritionConsentStatement(purpose);
			sqlite
				.prepare(
					`INSERT INTO nutrition_consent (id, user_id, purpose, policy_version, source, granted_at, created_at,
					   statement_version, statement_sha256, privacy_notice_version, client_surface)
					 VALUES (?, ?, ?, ?, 'web', ?, ?, ?, ?, ?, 'web')`,
				)
				.run(
					`${userId}-${purpose}`,
					userId,
					purpose,
					statement.policyVersion,
					seconds - 86_400,
					seconds - 86_400,
					statement.statementVersion,
					statement.sha256,
					statement.privacyNoticeVersion,
				);
		}
	}
	sqlite
		.prepare(
			"INSERT INTO organization (id, name, slug, created_at, credits) VALUES (?, 'Water Kitchen', 'water-kitchen', ?, 0)",
		)
		.run(ORG, seconds);
	const env = {
		...createMockEnv(),
		DB: database,
		RATION_ENV: "test",
		FEATURE_FLAG_OVERRIDES: JSON.stringify(overrides),
	} as unknown as Env;
	return { env, sqlite };
}

function principal(
	userId = USER,
	surface: NutritionPrincipal["surface"] = "mobile",
): NutritionPrincipal {
	return {
		userId,
		organizationId: ORG,
		surface,
		authMethod: surface === "mobile" ? "session" : "api_key",
		scopes: ["nutrition:read", "nutrition:write"],
	};
}

const flags = { clientPlatform: "ios", clientVersion: "1.7.3" } as const;

let keyCounter = 0;
function key(): string {
	keyCounter += 1;
	return `00000000-0000-4000-8000-${String(keyCounter).padStart(12, "0")}`;
}

function log(env: Env, amountMl: number, extra: Record<string, unknown> = {}) {
	return logWater(env, principal(), flags, {
		amountMl,
		idempotencyKey: key(),
		now: NOW,
		...extra,
	});
}

async function capture(run: () => Promise<unknown>): Promise<unknown> {
	try {
		return await run();
	} catch (error) {
		return error;
	}
}

function codeOf(result: unknown): string | undefined {
	if (!result || typeof result !== "object") return undefined;
	const record = result as { data?: { code?: string }; code?: string };
	return record.data?.code ?? record.code;
}

describe("logWater", () => {
	it("logs a tap on today's Fuel day and replays the same key", async () => {
		const { env } = await setup();
		const idempotencyKey = key();
		const first = await logWater(env, principal(), flags, {
			amountMl: 250,
			idempotencyKey,
			now: NOW,
		});
		expect(first.replayed).toBe(false);
		expect(first.log).toMatchObject({ amountMl: 250, fuelDate: TODAY });
		expect(first.day).toMatchObject({ totalMl: 250, count: 1, goalMl: null });
		const again = await logWater(env, principal(), flags, {
			amountMl: 250,
			idempotencyKey,
			now: NOW,
		});
		expect(again.replayed).toBe(true);
		expect(again.log.id).toBe(first.log.id);
		expect(again.day.totalMl).toBe(250);
		await expect(
			logWater(env, principal(), flags, {
				amountMl: 500,
				idempotencyKey,
				now: NOW,
			}),
		).rejects.toBeInstanceOf(WaterIdempotencyConflictError);
	});

	it("enforces 5,000 ml per log and 10,000 ml per day, and never touches the Fuel cap", async () => {
		const { env, sqlite } = await setup();
		for (const bad of [0, -5, 2.5, 5_001]) {
			expect(codeOf(await capture(() => log(env, bad)))).toBe(
				"nutrition_operation_invalid",
			);
		}
		await log(env, 5_000);
		await log(env, 4_900);
		const over = await capture(() => log(env, 101));
		expect(over).toBeInstanceOf(WaterDailyLimitError);
		expect((over as WaterDailyLimitError).remainingMl).toBe(100);
		const fits = await log(env, 100);
		expect(fits.day.totalMl).toBe(10_000);
		expect(await capture(() => log(env, 1))).toBeInstanceOf(
			WaterDailyLimitError,
		);
		const fuelDays = sqlite
			.prepare("SELECT COUNT(*) AS n FROM nutrition_fuel_day")
			.get() as { n: number };
		expect(fuelDays.n).toBe(0);
		// A past day has its own limit.
		const yesterday = await log(env, 500, { fuelDate: "2026-12-03" });
		expect(yesterday.log.fuelDate).toBe("2026-12-03");
		expect(yesterday.day.totalMl).toBe(500);
	});

	it("refuses the future and a date outside the time zone day", async () => {
		const { env } = await setup();
		expect(
			codeOf(
				await capture(() =>
					log(env, 250, { occurredAt: new Date("2026-12-05T12:00:00Z") }),
				),
			),
		).toBe("nutrition_operation_invalid");
		expect(
			codeOf(
				await capture(() =>
					log(env, 250, {
						fuelDate: "2026-12-03",
						occurredAt: new Date("2026-12-04T10:00:00Z"),
					}),
				),
			),
		).toBe("nutrition_operation_invalid");
	});

	it("needs intake consent, and agent consent for MCP", async () => {
		const { env, sqlite } = await setup();
		sqlite
			.prepare(
				"UPDATE nutrition_consent SET withdrawn_at = 1 WHERE user_id = ? AND purpose = 'agent_processing'",
			)
			.run(USER);
		const viaMcp = await capture(() =>
			logWater(env, principal(USER, "mcp"), flags, {
				amountMl: 250,
				idempotencyKey: key(),
				now: NOW,
			}),
		);
		expect(codeOf(viaMcp)).toBe("nutrition_consent_required");
		expect((await log(env, 250)).replayed).toBe(false);
		sqlite
			.prepare(
				"UPDATE nutrition_consent SET withdrawn_at = 1 WHERE user_id = ? AND purpose = 'intake'",
			)
			.run(USER);
		expect(codeOf(await capture(() => log(env, 250)))).toBe(
			"nutrition_consent_required",
		);
	});

	it("audits agent writes without the amount, and not app taps", async () => {
		const { env, sqlite } = await setup();
		await log(env, 250);
		await logWater(env, principal(USER, "mcp"), flags, {
			amountMl: 330,
			idempotencyKey: key(),
			now: NOW,
		});
		const rows = sqlite
			.prepare(
				"SELECT * FROM nutrition_access_audit WHERE event_type = 'nutrition_water_write'",
			)
			.all() as Array<Record<string, unknown>>;
		expect(rows).toHaveLength(1);
		expect(rows[0]?.surface).toBe("mcp");
		expect(Object.values(rows[0] ?? {})).not.toContain(330);
	});
});

describe("flag", () => {
	it("is off by default and needs nutrition-fuel-page", async () => {
		const off = await setup({
			"nutrition-fast-log": true,
			"nutrition-fuel-page": true,
		});
		expect(codeOf(await capture(() => log(off.env, 250)))).toBe(
			"FEATURE_DISABLED",
		);
		const noFuelPage = await setup({
			"nutrition-fast-log": true,
			"nutrition-fuel-page": false,
			"nutrition-water": true,
		});
		expect(codeOf(await capture(() => log(noFuelPage.env, 250)))).toBe(
			"FEATURE_DISABLED",
		);
		expect(
			codeOf(
				await capture(() =>
					getWaterSummary(noFuelPage.env, principal(), flags, {
						from: TODAY,
						to: TODAY,
					}),
				),
			),
		).toBe("FEATURE_DISABLED");
	});
});

describe("undo and tenancy", () => {
	it("voids once, frees the day, and a second void is a no-op", async () => {
		const { env } = await setup();
		const first = await log(env, 500);
		await log(env, 250);
		const undone = await voidWaterLog(env, principal(), flags, {
			id: first.log.id,
			now: NOW,
		});
		expect(undone.replayed).toBe(false);
		expect(undone.day).toMatchObject({ totalMl: 250, count: 1 });
		const again = await voidWaterLog(env, principal(), flags, {
			id: first.log.id,
			now: NOW,
		});
		expect(again.replayed).toBe(true);
		const listed = await listWaterLogs(env, principal(), flags, { now: NOW });
		expect(listed.logs.map((item) => item.amountMl)).toEqual([250]);
	});

	it("never shows or voids another person's water", async () => {
		const { env } = await setup();
		const mine = await log(env, 750);
		await expect(
			voidWaterLog(env, principal(OTHER_USER), flags, {
				id: mine.log.id,
				now: NOW,
			}),
		).rejects.toBeInstanceOf(WaterLogNotFoundError);
		const theirs = await listWaterLogs(env, principal(OTHER_USER), flags, {
			now: NOW,
		});
		expect(theirs.logs).toEqual([]);
		expect(theirs.day.totalMl).toBe(0);
		const summary = await getWaterSummary(env, principal(OTHER_USER), flags, {
			from: TODAY,
			to: TODAY,
			includeLogs: true,
		});
		expect(summary.days[0]?.totalMl).toBe(0);
		expect(summary.logs).toEqual([]);
		// The other person's own day limit is separate.
		const other = await logWater(env, principal(OTHER_USER), flags, {
			amountMl: 5_000,
			idempotencyKey: key(),
			now: NOW,
		});
		expect(other.day.totalMl).toBe(5_000);
	});
});

describe("water goal", () => {
	it("keeps water when macros change, keeps macros when only water changes, and clears on null", async () => {
		const { env } = await setup();
		const goal = (input: Record<string, unknown>) =>
			setGoal(env, principal(), flags, {
				operationKey: key(),
				dailyEnergyKcal: null,
				proteinG: null,
				carbsG: null,
				fatG: null,
				fiberG: null,
				effectiveFrom: TODAY,
				...input,
			});
		await goal({ dailyEnergyKcal: 2_000, proteinG: 120 });
		const withWater = await goal({ waterMl: 2_500, keepOtherTargets: true });
		expect(withWater.goal).toMatchObject({
			dailyEnergyKcal: 2_000,
			proteinG: 120,
			waterMl: 2_500,
		});
		const macros = await goal({ dailyEnergyKcal: 2_200, proteinG: 120 });
		expect(macros.goal).toMatchObject({
			dailyEnergyKcal: 2_200,
			waterMl: 2_500,
		});
		const summary = await getWaterSummary(env, principal(), flags, {
			from: TODAY,
			to: TODAY,
		});
		expect(summary.days[0]?.goalMl).toBe(2_500);
		const cleared = await goal({ waterMl: null, keepOtherTargets: true });
		expect(cleared.goal.waterMl ?? null).toBeNull();
		expect(cleared.goal.dailyEnergyKcal).toBe(2_200);
	});

	it("refuses a water goal while nutrition-water is off", async () => {
		const { env } = await setup({
			"nutrition-fast-log": true,
			"nutrition-fuel-page": true,
			"nutrition-goals": true,
		});
		const result = await capture(() =>
			setGoal(env, principal(), flags, {
				operationKey: key(),
				dailyEnergyKcal: null,
				proteinG: null,
				carbsG: null,
				fatG: null,
				fiberG: null,
				effectiveFrom: TODAY,
				waterMl: 2_000,
				keepOtherTargets: true,
			}),
		);
		expect(codeOf(result)).toBe("FEATURE_DISABLED");
	});
});
