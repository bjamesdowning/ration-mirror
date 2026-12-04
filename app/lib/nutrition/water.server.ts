import { assertActiveNutritionConsent } from "./consent.server";
import { assertNutritionWater } from "./fast-log-flag.server";
import { ensureFuelTimeZone } from "./fuel-cap.server";
import {
	fuelDateForInstant,
	isCalendarDate,
	noonOnFuelDate,
} from "./fuel-date";
import {
	isGoalEffectiveOnDate,
	nutritionIntakeRetentionCutoff,
} from "./goal-effective";
import { listNutritionGoals } from "./persist.server";
import {
	type NutritionFlagContext,
	NutritionOperationValidationError,
	type NutritionPrincipal,
	requireScope,
} from "./service.server";
import {
	positiveWaterGoal,
	readWaterDayTotal,
	readWaterGoal,
	readWaterTotalsForRange,
} from "./water-read.server";
import { WATER_DAY_MAX_ML, WATER_LOG_MAX_ML } from "./water-units";

export { EXPIRED_WATER_LOG_DELETE_SQL } from "./water-read.server";
export { positiveWaterGoal, readWaterTotalsForRange };

/**
 * Water tracking in Daily Fuel (#43). One row per tap in
 * `nutrition_water_log`, whole ml, Person-scoped. Water is free for everyone
 * and never touches the Fuel cap (`nutrition_fuel_day`). Undo is a soft void.
 */

/** Most logs one day read returns. Taps are capped by the 10 L day limit. */
export const WATER_LOG_LIST_LIMIT = 100;

/** Most logs one summary returns when `includeLogs` is set. */
export const WATER_SUMMARY_LOG_LIMIT = 500;

/** A log may be stamped this far ahead of the server clock (device skew). */
const WATER_FUTURE_SLACK_MS = 5 * 60 * 1000;

export type WaterSource = "app" | "web" | "mcp" | "copilot";

export type WaterDay = {
	fuelDate: string;
	totalMl: number;
	goalMl: number | null;
	count: number;
};

export type WaterLogDto = {
	id: string;
	fuelDate: string;
	amountMl: number;
	occurredAt: string;
	source: WaterSource;
	voidedAt: string | null;
	createdAt: string;
};

type WaterRow = {
	id: string;
	user_id: string;
	fuel_date: string;
	amount_ml: number;
	occurred_at: number;
	source: string;
	idempotency_key: string | null;
	voided_at: number | null;
	created_at: number;
};

export class WaterDailyLimitError extends Error {
	readonly code = "water_daily_limit" as const;
	readonly status = 409;

	constructor(
		readonly remainingMl: number,
		readonly limitMl = WATER_DAY_MAX_ML,
	) {
		super(
			`That would pass the ${limitMl / 1000} L daily water limit. ${remainingMl} ml left today.`,
		);
		this.name = "WaterDailyLimitError";
	}
}

export class WaterLogNotFoundError extends Error {
	readonly code = "not_found" as const;
	readonly status = 404;

	constructor() {
		super("Water log not found");
		this.name = "WaterLogNotFoundError";
	}
}

export class WaterIdempotencyConflictError extends Error {
	readonly code = "idempotency_conflict" as const;
	readonly status = 409;

	constructor() {
		super("This idempotency key was already used for a different amount");
		this.name = "WaterIdempotencyConflictError";
	}
}

const UUID_RE =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function waterSourceFor(
	surface: NutritionPrincipal["surface"],
): WaterSource {
	if (surface === "mobile") return "app";
	if (surface === "mcp" || surface === "copilot") return surface;
	return "web";
}

function iso(seconds: number | null): string | null {
	return seconds == null ? null : new Date(seconds * 1000).toISOString();
}

function toDto(row: WaterRow): WaterLogDto {
	const source = row.source as WaterSource;
	return {
		id: row.id,
		fuelDate: row.fuel_date,
		amountMl: row.amount_ml,
		occurredAt: iso(row.occurred_at) as string,
		source,
		voidedAt: iso(row.voided_at),
		createdAt: iso(row.created_at) as string,
	};
}

async function assertWaterConsent(
	db: D1Database,
	principal: NutritionPrincipal,
): Promise<{ id: string; statement: { policyVersion: string } }> {
	if (principal.surface === "mcp" || principal.surface === "copilot") {
		await assertActiveNutritionConsent(
			db,
			principal.userId,
			"agent_processing",
		);
	}
	// Water is part of food tracking: the intake consent covers it.
	return assertActiveNutritionConsent(db, principal.userId, "intake");
}

async function readWaterDay(
	db: D1Database,
	userId: string,
	fuelDate: string,
): Promise<WaterDay> {
	const [total, goalMl] = await Promise.all([
		readWaterDayTotal(db, userId, fuelDate),
		readWaterGoal(db, userId, fuelDate),
	]);
	return { fuelDate, totalMl: total.totalMl, goalMl, count: total.count };
}

async function findByKey(
	db: D1Database,
	userId: string,
	idempotencyKey: string,
): Promise<WaterRow | null> {
	return db
		.prepare(
			"SELECT * FROM nutrition_water_log WHERE user_id = ? AND idempotency_key = ?",
		)
		.bind(userId, idempotencyKey)
		.first<WaterRow>();
}

function replayOf(row: WaterRow, amountMl: number): WaterRow {
	if (row.amount_ml !== amountMl) throw new WaterIdempotencyConflictError();
	return row;
}

export type LogWaterInput = {
	amountMl: number;
	idempotencyKey: string;
	fuelDate?: string;
	occurredAt?: Date;
	fuelTimeZone?: string | null;
	now?: Date;
};

/**
 * Resolve the Fuel day and instant. A past `fuelDate` without a time is
 * stamped at local noon; today without a time is stamped now.
 */
export function resolveWaterInstant(
	input: Pick<LogWaterInput, "fuelDate" | "occurredAt">,
	zone: string,
	now: Date,
): { fuelDate: string; occurredAt: Date } {
	if (input.fuelDate !== undefined && !isCalendarDate(input.fuelDate)) {
		throw new NutritionOperationValidationError("fuelDate must be YYYY-MM-DD");
	}
	if (input.occurredAt && Number.isNaN(input.occurredAt.getTime())) {
		throw new NutritionOperationValidationError("occurredAt must be a date");
	}
	const today = fuelDateForInstant(now, zone);
	let occurredAt: Date;
	if (input.occurredAt) {
		occurredAt = input.occurredAt;
	} else if (input.fuelDate && input.fuelDate !== today) {
		occurredAt = noonOnFuelDate(input.fuelDate, zone);
	} else {
		occurredAt = now;
	}
	const fuelDate = fuelDateForInstant(occurredAt, zone);
	if (input.fuelDate && input.fuelDate !== fuelDate) {
		throw new NutritionOperationValidationError(
			"occurredAt must fall on fuelDate in the Fuel time zone",
		);
	}
	if (occurredAt.getTime() > now.getTime() + WATER_FUTURE_SLACK_MS) {
		throw new NutritionOperationValidationError(
			"Water cannot be logged in the future",
		);
	}
	if (occurredAt.getTime() < nutritionIntakeRetentionCutoff(now).getTime()) {
		throw new NutritionOperationValidationError(
			"Water older than the retention window cannot be logged",
		);
	}
	return { fuelDate, occurredAt };
}

/**
 * Log one water tap. One atomic INSERT…SELECT enforces the 10 L day limit and
 * the idempotency key together, so concurrent taps cannot pass the limit. A
 * replayed key returns the stored log with `replayed: true`.
 */
export async function logWater(
	env: Env,
	principal: NutritionPrincipal,
	flags: NutritionFlagContext,
	input: LogWaterInput,
): Promise<{ log: WaterLogDto; replayed: boolean; day: WaterDay }> {
	requireScope(principal, "nutrition:write");
	await assertNutritionWater(env, flags);
	const amountMl = input.amountMl;
	if (
		!Number.isInteger(amountMl) ||
		amountMl < 1 ||
		amountMl > WATER_LOG_MAX_ML
	) {
		throw new NutritionOperationValidationError(
			`amountMl must be a whole number from 1 to ${WATER_LOG_MAX_ML}`,
		);
	}
	if (!UUID_RE.test(input.idempotencyKey)) {
		throw new NutritionOperationValidationError(
			"idempotencyKey must be a UUID",
		);
	}
	const db = env.DB;
	const consent = await assertWaterConsent(db, principal);
	const existing = await findByKey(db, principal.userId, input.idempotencyKey);
	if (existing) {
		const row = replayOf(existing, amountMl);
		return {
			log: toDto(row),
			replayed: true,
			day: await readWaterDay(db, principal.userId, row.fuel_date),
		};
	}
	const now = input.now ?? new Date();
	const zone = await ensureFuelTimeZone(
		db,
		principal.userId,
		input.fuelTimeZone,
	);
	const { fuelDate, occurredAt } = resolveWaterInstant(input, zone, now);
	const id = crypto.randomUUID();
	const createdAt = Math.floor(now.getTime() / 1000);
	let changes = 0;
	try {
		const result = await db
			.prepare(
				`INSERT INTO nutrition_water_log (
				   id, user_id, fuel_date, amount_ml, occurred_at, source,
				   idempotency_key, health_sync_id, health_sync_version, consent_id,
				   created_at
				 )
				 SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 1, ?9, ?10
				 WHERE (
				   SELECT COALESCE(SUM(amount_ml), 0) FROM nutrition_water_log
				   WHERE user_id = ?2 AND fuel_date = ?3 AND voided_at IS NULL
				 ) + ?4 <= ?11
				 AND NOT EXISTS (
				   SELECT 1 FROM nutrition_water_log
				   WHERE user_id = ?2 AND idempotency_key = ?7
				 )`,
			)
			.bind(
				id,
				principal.userId,
				fuelDate,
				amountMl,
				Math.floor(occurredAt.getTime() / 1000),
				waterSourceFor(principal.surface),
				input.idempotencyKey,
				crypto.randomUUID(),
				consent.id,
				createdAt,
				WATER_DAY_MAX_ML,
			)
			.run();
		changes = result.meta?.changes ?? 0;
	} catch (error) {
		// The unique index is the backstop for a concurrent replay.
		const raced = await findByKey(db, principal.userId, input.idempotencyKey);
		if (!raced) throw error;
		const row = replayOf(raced, amountMl);
		return {
			log: toDto(row),
			replayed: true,
			day: await readWaterDay(db, principal.userId, row.fuel_date),
		};
	}
	if (changes === 0) {
		const raced = await findByKey(db, principal.userId, input.idempotencyKey);
		if (raced) {
			const row = replayOf(raced, amountMl);
			return {
				log: toDto(row),
				replayed: true,
				day: await readWaterDay(db, principal.userId, row.fuel_date),
			};
		}
		const { totalMl } = await readWaterDayTotal(db, principal.userId, fuelDate);
		throw new WaterDailyLimitError(Math.max(0, WATER_DAY_MAX_ML - totalMl));
	}
	const row = await db
		.prepare("SELECT * FROM nutrition_water_log WHERE id = ? AND user_id = ?")
		.bind(id, principal.userId)
		.first<WaterRow>();
	if (!row) throw new Error("Failed to read the new water log");
	await auditWater(
		db,
		principal,
		"nutrition_water_write",
		id,
		consent.statement.policyVersion,
	);
	return {
		log: toDto(row),
		replayed: false,
		day: await readWaterDay(db, principal.userId, fuelDate),
	};
}

/**
 * Value-free audit for agent writes only (MCP and Copilot). App taps are not
 * audited per row: at one row per tap that would double the table growth for
 * no access-control value. Amounts are never stored.
 */
async function auditWater(
	db: D1Database,
	principal: NutritionPrincipal,
	eventType: "nutrition_water_write" | "nutrition_water_void",
	operationId: string,
	consentPolicyVersion: string,
): Promise<void> {
	if (principal.surface !== "mcp" && principal.surface !== "copilot") return;
	await db
		.prepare(
			`INSERT INTO nutrition_access_audit (
			   id, user_id, organization_id, surface, auth_method, credential_id,
			   client_id, event_type, required_scope, consent_purpose,
			   consent_policy_version, outcome, item_count_bucket, request_id,
			   operation_id
			 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'nutrition:write', 'intake', ?, 'success', '1', ?, ?)`,
		)
		.bind(
			crypto.randomUUID(),
			principal.userId,
			principal.organizationId,
			principal.surface,
			principal.authMethod,
			principal.credentialId ?? null,
			principal.clientId ?? null,
			eventType,
			consentPolicyVersion,
			principal.requestId ?? operationId,
			operationId,
		)
		.run();
}

/** Undo: soft-void one of the caller's own water logs. A second void is a no-op. */
export async function voidWaterLog(
	env: Env,
	principal: NutritionPrincipal,
	flags: NutritionFlagContext,
	input: { id: string; now?: Date },
): Promise<{ log: WaterLogDto; replayed: boolean; day: WaterDay }> {
	requireScope(principal, "nutrition:write");
	await assertNutritionWater(env, flags);
	if (!UUID_RE.test(input.id)) throw new WaterLogNotFoundError();
	const db = env.DB;
	const consent = await assertWaterConsent(db, principal);
	const voidedAt = Math.floor((input.now ?? new Date()).getTime() / 1000);
	const result = await db
		.prepare(
			`UPDATE nutrition_water_log SET voided_at = ?
			 WHERE id = ? AND user_id = ? AND voided_at IS NULL`,
		)
		.bind(voidedAt, input.id, principal.userId)
		.run();
	const row = await db
		.prepare("SELECT * FROM nutrition_water_log WHERE id = ? AND user_id = ?")
		.bind(input.id, principal.userId)
		.first<WaterRow>();
	if (!row) throw new WaterLogNotFoundError();
	const replayed = (result.meta?.changes ?? 0) === 0;
	if (!replayed) {
		await auditWater(
			db,
			principal,
			"nutrition_water_void",
			input.id,
			consent.statement.policyVersion,
		);
	}
	return {
		log: toDto(row),
		replayed,
		day: await readWaterDay(db, principal.userId, row.fuel_date),
	};
}

/** Today's (or `fuelDate`'s) live logs, newest first, plus the day total. */
export async function listWaterLogs(
	env: Env,
	principal: NutritionPrincipal,
	flags: NutritionFlagContext,
	input: { fuelDate?: string; fuelTimeZone?: string | null; now?: Date },
): Promise<{ day: WaterDay; logs: WaterLogDto[] }> {
	requireScope(principal, "nutrition:read");
	await assertNutritionWater(env, flags);
	const db = env.DB;
	await assertWaterConsent(db, principal);
	let fuelDate = input.fuelDate;
	if (fuelDate !== undefined && !isCalendarDate(fuelDate)) {
		throw new NutritionOperationValidationError("date must be YYYY-MM-DD");
	}
	if (!fuelDate) {
		const zone = await ensureFuelTimeZone(
			db,
			principal.userId,
			input.fuelTimeZone,
		);
		fuelDate = fuelDateForInstant(input.now ?? new Date(), zone);
	}
	const [{ results }, day] = await Promise.all([
		db
			.prepare(
				`SELECT * FROM nutrition_water_log
				 WHERE user_id = ? AND fuel_date = ? AND voided_at IS NULL
				 ORDER BY occurred_at DESC, created_at DESC
				 LIMIT ?`,
			)
			.bind(principal.userId, fuelDate, WATER_LOG_LIST_LIMIT)
			.all<WaterRow>(),
		readWaterDay(db, principal.userId, fuelDate),
	]);
	return { day, logs: (results ?? []).map(toDto) };
}

/** Per-day water totals and goals for from..to (MCP `get_water_summary`). */
export async function getWaterSummary(
	env: Env,
	principal: NutritionPrincipal,
	flags: NutritionFlagContext,
	input: { from: string; to: string; includeLogs?: boolean },
): Promise<{
	from: string;
	to: string;
	days: WaterDay[];
	logs?: WaterLogDto[];
	logsTruncated?: boolean;
}> {
	requireScope(principal, "nutrition:read");
	await assertNutritionWater(env, flags);
	const db = env.DB;
	await assertWaterConsent(db, principal);
	const [totals, goals] = await Promise.all([
		readWaterTotalsForRange(db, principal.userId, input.from, input.to),
		listNutritionGoals(db, principal.userId),
	]);
	const days: WaterDay[] = [];
	for (const fuelDate of calendarRange(input.from, input.to)) {
		const goal = goals.find((row) =>
			isGoalEffectiveOnDate(
				{ effectiveFrom: row.effectiveFrom, effectiveTo: row.effectiveTo },
				fuelDate,
			),
		);
		const total = totals.get(fuelDate);
		days.push({
			fuelDate,
			totalMl: total?.totalMl ?? 0,
			goalMl: positiveWaterGoal(goal?.waterMl),
			count: total?.count ?? 0,
		});
	}
	if (!input.includeLogs) return { from: input.from, to: input.to, days };
	const { results } = await db
		.prepare(
			`SELECT * FROM nutrition_water_log
			 WHERE user_id = ? AND fuel_date >= ? AND fuel_date <= ? AND voided_at IS NULL
			 ORDER BY fuel_date ASC, occurred_at ASC
			 LIMIT ?`,
		)
		.bind(principal.userId, input.from, input.to, WATER_SUMMARY_LOG_LIMIT + 1)
		.all<WaterRow>();
	const rows = results ?? [];
	return {
		from: input.from,
		to: input.to,
		days,
		logs: rows.slice(0, WATER_SUMMARY_LOG_LIMIT).map(toDto),
		logsTruncated: rows.length > WATER_SUMMARY_LOG_LIMIT,
	};
}

function calendarRange(from: string, to: string): string[] {
	const out: string[] = [];
	const start = Date.parse(`${from}T00:00:00.000Z`);
	const end = Date.parse(`${to}T00:00:00.000Z`);
	if (!Number.isFinite(start) || !Number.isFinite(end)) return out;
	for (let t = start; t <= end && out.length < 400; t += 86_400_000) {
		out.push(new Date(t).toISOString().slice(0, 10));
	}
	return out;
}

/** The caller's live water logs inside retention, for the data export. */
export async function exportWaterLogs(
	db: D1Database,
	userId: string,
	now: Date = new Date(),
): Promise<WaterLogDto[]> {
	const cutoff = Math.floor(
		nutritionIntakeRetentionCutoff(now).getTime() / 1000,
	);
	const { results } = await db
		.prepare(
			`SELECT * FROM nutrition_water_log
			 WHERE user_id = ? AND occurred_at >= ? AND voided_at IS NULL
			 ORDER BY occurred_at ASC`,
		)
		.bind(userId, cutoff)
		.all<WaterRow>();
	return (results ?? []).map(toDto);
}
