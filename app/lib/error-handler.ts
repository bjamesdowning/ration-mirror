import { data } from "react-router";
import { z } from "zod";
import { AIConsentRequiredError } from "./ai-consent.server";
import { CapacityExceededError } from "./capacity.server";
import { FeatureEnablementAffirmationError } from "./feature-enablement.server";
import { InvalidRationClientHeaderError } from "./feature-flags/context.server";
import { CreditForfeitUnacknowledgedError } from "./group-delete-credits";
import { GroupMembershipError } from "./group-membership.server";
import { log } from "./logging.server";
import { NutritionConsentError } from "./nutrition/consent.server";
import {
	FuelDailyLimitError,
	FuelDateImmutableError,
	FuelPhotoTooLargeError,
	FuelPhotoTypeError,
	FuelTimezoneRequiredError,
} from "./nutrition/fuel-errors";
import {
	InvalidListStateError,
	SupplyDockConflictError,
	SupplyItemLimitError,
	SupplyListNotFoundError,
} from "./supply-list-errors";
import { SupplySyncBusyError } from "./supply-sync-lock.server";
import { emitApiOutcome } from "./telemetry.server";

const MAX_ERROR_CAUSE_DEPTH = 5;

/**
 * Flatten Drizzle/D1 error trees. Drizzle wraps SQL failures as
 * `Failed query: …` and puts the real reason on `error.cause`.
 */
export function flattenErrorText(
	error: unknown,
	depth = MAX_ERROR_CAUSE_DEPTH,
): string {
	if (error == null) return "";
	if (typeof error === "string") return error;
	if (!(error instanceof Error)) return String(error);

	const parts: string[] = [error.message];
	let current: unknown = error.cause;
	for (let i = 0; i < depth && current != null; i++) {
		if (current instanceof Error) {
			parts.push(current.message);
			current = current.cause;
		} else {
			parts.push(String(current));
			break;
		}
	}
	return parts.join("\n");
}

function errorText(error: unknown): string {
	return flattenErrorText(error).toLowerCase();
}

/**
 * Returns true for permanent D1/SQL failures (schema drift, bad queries).
 * These should not be retried or mislabeled as transient load issues.
 * Do NOT match bare "failed query" — that is Drizzle's wrapper for almost
 * every D1 failure; inspect `cause` via flattenErrorText instead.
 */
export function isD1SchemaError(error: unknown): boolean {
	const msg = errorText(error);
	if (!msg) return false;
	return (
		msg.includes("no such table") ||
		msg.includes("no such column") ||
		msg.includes("syntax error") ||
		msg.includes("ambiguous column") ||
		msg.includes("d1_column_notfound")
	);
}

/**
 * Shown for a schema failure on member reads (Fuel, Manifest, and other
 * loaders). The machine code stays `admin_schema_error` for telemetry.
 * The sentence must not say admin.
 */
export const MEMBER_SCHEMA_ERROR = "Something went wrong. Please try again.";

/**
 * Permanent query-shape failures from D1's 100 bound-parameter ceiling.
 * Still mapped to 503 `server_busy` for clients, but must not be retried.
 */
export function isD1ParamLimitError(error: unknown): boolean {
	const msg = errorText(error);
	if (!msg) return false;
	return (
		msg.includes("too many bound parameters") ||
		msg.includes("too many sql variables") ||
		msg.includes("sqlite_range")
	);
}

/**
 * Returns true for errors that indicate D1 write contention or transient
 * infrastructure failures. Detected via error message patterns from D1 and
 * Cloudflare Workers runtime.
 */
export function isD1ContentionError(error: unknown): boolean {
	if (isD1SchemaError(error)) return false;
	const msg = errorText(error);
	if (!msg) return false;
	return (
		msg.includes("sqlite_busy") ||
		isD1ParamLimitError(error) ||
		msg.includes("database is locked") ||
		msg.includes("too many connections") ||
		// Prefer D1/query-shaped timeouts — bare "timeout" over-classifies
		// unrelated AbortErrors and fetch deadlines as "server busy".
		msg.includes("query timeout") ||
		msg.includes("a timeout occurred") ||
		msg.includes("request timed out") ||
		msg.includes("worker exceeded") ||
		// Cloudflare Debug D1 retryable infra strings
		// https://developers.cloudflare.com/d1/observability/debug-d1/
		msg.includes("storage operation exceeded timeout") ||
		msg.includes("network connection lost") ||
		msg.includes("object to be reset") ||
		msg.includes("d1 db is overloaded") ||
		msg.includes("cannot resolve d1 db") ||
		msg.includes("replica disconnected") ||
		msg.includes("internal error in d1") ||
		msg.includes("internal error while starting up d1") ||
		// D1 HTTP error codes for timeouts
		msg.includes("522") ||
		msg.includes("524")
	);
}

function isDataWithResponseInit(error: unknown): boolean {
	return (
		error !== null &&
		typeof error === "object" &&
		"type" in error &&
		(error as { type: string }).type === "DataWithResponseInit"
	);
}

/** Retries transient D1 failures (contention, timeouts) with linear backoff. */
export async function retryOnD1Contention<T>(
	fn: () => Promise<T>,
	options?: { maxAttempts?: number; delayMs?: number },
): Promise<T> {
	const maxAttempts = options?.maxAttempts ?? 3;
	const delayMs = options?.delayMs ?? 100;

	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		try {
			return await fn();
		} catch (error) {
			// Param-limit errors are permanent for this query shape — do not retry.
			if (
				isD1ParamLimitError(error) ||
				!isD1ContentionError(error) ||
				attempt === maxAttempts
			) {
				throw error;
			}
			await new Promise((resolve) => setTimeout(resolve, delayMs * attempt));
		}
	}

	throw new Error("retryOnD1Contention exhausted attempts");
}

/**
 * Run a route loader with D1 retry and map transient infrastructure failures to
 * a 503 `data()` response instead of an opaque "Unexpected Server Error".
 */
export async function runRouteLoader<T>(fn: () => Promise<T>): Promise<T> {
	try {
		return await retryOnD1Contention(fn);
	} catch (error) {
		rethrowRouteLoaderError(error);
	}
}

export function rethrowRouteLoaderError(error: unknown): never {
	if (error instanceof Response) {
		throw error;
	}

	if (isDataWithResponseInit(error)) {
		throw error;
	}

	if (isD1ContentionError(error)) {
		log.warn("[loader] D1 contention or timeout", {
			errorMessage: flattenErrorText(error),
		});
		throwServerBusy();
	}

	if (isD1SchemaError(error)) {
		log.critical("[loader] D1 schema or query error", error, {
			errorMessage: flattenErrorText(error),
		});
		emitApiOutcome("5xx", "admin_schema_error");
		throw data(
			{
				error: MEMBER_SCHEMA_ERROR,
				code: "admin_schema_error" as const,
			},
			{ status: 500 },
		);
	}

	throw error;
}

/** Structured 503 for transient infra load — shared by loaders and auth session lookup. */
export function throwServerBusy(): never {
	emitApiOutcome("503", "server_busy");
	throw data(
		{
			error:
				"The server is under heavy load. Please wait a moment and try again.",
			code: "server_busy" as const,
		},
		{
			status: 503,
			headers: { "Retry-After": "5" },
		},
	);
}

/**
 * Admin route loader wrapper — maps unhandled failures to structured responses
 * and logs server-side detail without exposing SQL internals to clients.
 */
export async function runAdminLoader<T>(fn: () => Promise<T>): Promise<T> {
	try {
		return await runRouteLoader(fn);
	} catch (error) {
		if (error instanceof Response) {
			throw error;
		}

		if (isDataWithResponseInit(error)) {
			throw error;
		}

		log.error("[admin.loader] Unhandled loader failure", error);
		throw data(
			{
				error: "Admin metrics unavailable. Please try again.",
				code: "admin_load_failed" as const,
			},
			{ status: 500 },
		);
	}
}

/**
 * Standardized error handler for API and Action routes.
 * Ensures consistent error responses and logging.
 * Re-throws DataWithResponseInit so React Router handles them correctly.
 */
export function handleApiError(error: unknown) {
	if (error instanceof z.ZodError) {
		return data(
			{ error: "Validation failed", details: error.flatten() },
			{ status: 400 },
		);
	}

	if (error instanceof Response) {
		return error;
	}

	// Re-throw RR data() responses so the framework handles them
	if (isDataWithResponseInit(error)) {
		throw error;
	}

	if (error instanceof InvalidRationClientHeaderError) {
		return data(
			{ error: error.message, code: "invalid_client_header" as const },
			{ status: 400 },
		);
	}

	if (error instanceof CreditForfeitUnacknowledgedError) {
		return data(
			{
				error: error.message,
				code: error.code,
				credits: error.credits,
				current: error.credits,
			},
			{ status: error.status },
		);
	}

	if (error instanceof CapacityExceededError) {
		return data(
			{
				error: "capacity_exceeded",
				code: "capacity_exceeded" as const,
				resource: error.resource,
				current: error.current,
				limit: error.limit,
				tier: error.tier,
				isExpired: error.isExpired,
				canAdd: error.canAdd,
				upgradePath: "crew_member",
			},
			{ status: 403 },
		);
	}

	if (error instanceof NutritionConsentError) {
		return data(
			{
				error: error.message,
				code: error.code,
				statement: error.statement,
			},
			{ status: error.status },
		);
	}

	if (error instanceof AIConsentRequiredError) {
		return data(
			{
				error: error.message,
				code: error.code,
			},
			{ status: error.status },
		);
	}

	if (error instanceof FeatureEnablementAffirmationError) {
		return data(
			{
				error: error.message,
				code: error.code,
			},
			{ status: error.status },
		);
	}

	if (error instanceof SupplyListNotFoundError) {
		return data(
			{ error: error.message, code: "list_not_found" as const },
			{ status: 404 },
		);
	}

	if (error instanceof SupplyDockConflictError) {
		return data({ error: error.message, code: error.code }, { status: 409 });
	}

	if (error instanceof InvalidListStateError) {
		return data(
			{
				error: error.message,
				code: "invalid_list_state" as const,
				state: error.state,
			},
			{ status: 409 },
		);
	}

	if (error instanceof FuelDailyLimitError) {
		return data(
			{
				error: "Daily Fuel limit reached",
				code: error.code,
				upgradeRequired: error.upgradeRequired,
				limit: error.limit,
				used: error.used,
				localDate: error.localDate,
			},
			{ status: error.status },
		);
	}

	if (
		error instanceof FuelTimezoneRequiredError ||
		error instanceof FuelDateImmutableError ||
		error instanceof FuelPhotoTooLargeError ||
		error instanceof FuelPhotoTypeError
	) {
		return data(
			{ error: error.message, code: error.code },
			{ status: error.status },
		);
	}

	if (error instanceof SupplyItemLimitError) {
		return data(
			{
				error: error.message,
				code: "invalid_input" as const,
				limit: error.limit,
			},
			{ status: 400 },
		);
	}

	if (
		error instanceof Error &&
		"code" in error &&
		(error as { code?: string }).code === "nutrition_consent_required"
	) {
		return data(
			{
				error: error.message,
				code: "nutrition_consent_required" as const,
			},
			{ status: 403 },
		);
	}

	if (
		error instanceof Error &&
		"code" in error &&
		(error as { code?: string }).code === "nutrition_updating"
	) {
		return data(
			{
				error: error.message,
				code: "nutrition_updating" as const,
			},
			{ status: 409 },
		);
	}

	if (
		error instanceof Error &&
		"code" in error &&
		(error as { code?: string }).code === "nutrition_unavailable"
	) {
		return data(
			{
				error: error.message,
				code: "nutrition_unavailable" as const,
			},
			{ status: 422 },
		);
	}

	if (
		error instanceof Error &&
		"code" in error &&
		(error as { code?: string }).code === "entry_not_prepared"
	) {
		return data(
			{
				error: error.message,
				code: "entry_not_prepared" as const,
			},
			{ status: 409 },
		);
	}

	if (
		error instanceof Error &&
		"code" in error &&
		"status" in error &&
		[
			"idempotency_conflict",
			"operation_in_progress",
			"nutrition_write_conflict",
			"nutrition_operation_invalid",
			"amount_unit_unavailable",
			"capability_unavailable",
			"insufficient_credits",
			"food_log_model_failed",
			"nutrition_persistence_invariant",
			"undo_conflict",
			"not_found",
			"insufficient_scope",
			"confirmation_required",
		].includes((error as { code?: string }).code ?? "")
	) {
		const typed = error as Error & {
			code: string;
			status: number;
			requiredScope?: string;
			retryable?: boolean;
			allowedUnits?: readonly string[];
		};
		return data(
			{
				error: typed.message,
				code: typed.code,
				...(typed.retryable != null ? { retryable: typed.retryable } : {}),
				...(typed.requiredScope ? { requiredScope: typed.requiredScope } : {}),
				...(typed.allowedUnits ? { allowedUnits: typed.allowedUnits } : {}),
			},
			{ status: typed.status },
		);
	}

	if (error instanceof GroupMembershipError) {
		return data(
			{ error: error.message, code: error.code },
			{ status: error.status },
		);
	}

	if (error instanceof SupplySyncBusyError) {
		log.warn("[API] Supply sync lock contention", {
			errorMessage: error.message,
		});
		emitApiOutcome("429", "supply_sync_busy");
		return data(
			{
				error:
					"Supply sync is already running. Please wait a moment and try again.",
				code: "supply_sync_busy" as const,
			},
			{
				status: 429,
				headers: { "Retry-After": String(error.retryAfterSeconds) },
			},
		);
	}

	// Graceful tier gate: convert capacity_exceeded throws to 403 with upgrade path
	if (
		error instanceof Error &&
		error.message.startsWith("capacity_exceeded:")
	) {
		const parts = error.message.split(":");
		const resource = parts[1] ?? "unknown";
		return data(
			{
				error: "capacity_exceeded",
				resource,
				upgradePath: "crew_member",
			},
			{ status: 403 },
		);
	}

	// Insufficient Cargo: cook/deduct failed — return 422 so clients can show a clear message
	if (
		error instanceof Error &&
		error.message.startsWith("Insufficient Cargo for:")
	) {
		return data(
			{ error: error.message, code: "insufficient_cargo" as const },
			{ status: 422 },
		);
	}

	// Linked cargo row missing during cook deduction
	if (
		error instanceof Error &&
		error.message.startsWith("Cargo not found for ingredient")
	) {
		return data(
			{
				error:
					"A linked Cargo item is missing. Re-link the ingredient or update the recipe, then try again.",
				code: "cargo_not_found" as const,
			},
			{ status: 422 },
		);
	}

	// Unit mismatch between recipe ingredient and cargo stock
	if (error instanceof Error && error.message.startsWith("Cannot convert")) {
		return data(
			{
				error:
					"Ingredient units do not match Cargo. Update the recipe or cargo unit, then try again.",
				code: "unit_conversion_failed" as const,
			},
			{ status: 422 },
		);
	}

	// Meal missing or not in the caller's organization
	if (error instanceof Error && error.message.startsWith("Meal not found")) {
		return data(
			{
				error: "Meal not found or you do not have access to it.",
				code: "not_found" as const,
			},
			{ status: 404 },
		);
	}

	// D1 contention / transient infrastructure error — return 503 with a
	// user-friendly message and Retry-After hint instead of a generic 500.
	if (isD1ContentionError(error)) {
		log.warn("[API] D1 contention or timeout", {
			errorMessage: flattenErrorText(error),
		});
		emitApiOutcome("503", "server_busy");
		return data(
			{
				error:
					"The server is under heavy load. Please wait a moment and try again.",
				code: "server_busy" as const,
			},
			{
				status: 503,
				headers: { "Retry-After": "5" },
			},
		);
	}

	if (isD1SchemaError(error)) {
		log.critical("[API] D1 schema or query error", error, {
			errorMessage: flattenErrorText(error),
		});
		emitApiOutcome("5xx", "admin_schema_error");
		return data(
			{
				error: MEMBER_SCHEMA_ERROR,
				code: "admin_schema_error" as const,
			},
			{ status: 500 },
		);
	}

	log.error("[API] Unhandled error", error, {
		errorMessage: flattenErrorText(error),
	});
	emitApiOutcome("5xx", "unhandled");

	// Never expose raw error details to clients — prevents information disclosure
	return data(
		{ error: "An unexpected error occurred. Please try again later." },
		{ status: 500 },
	);
}

/**
 * Returns a safe, user-facing error message for MCP tool responses.
 * Logs the real error server-side; never exposes internal details to the client.
 * Use in MCP tool catch blocks — call log.error before returning.
 */
export function publicErrorMessageForTool(error: unknown): string {
	if (error instanceof z.ZodError) {
		const flat = error.flatten();
		const fieldKeys = Object.keys(flat.fieldErrors).filter(Boolean);
		return fieldKeys.length > 0
			? `Validation failed: ${fieldKeys.join(", ")}`
			: "Validation failed.";
	}

	if (error instanceof Error) {
		// Insufficient Cargo is actionable — user needs to add ingredients
		if (error.message.startsWith("Insufficient Cargo for:")) {
			return error.message;
		}
		// capacity_exceeded — safe tier message, no internal detail
		if (error.message.startsWith("capacity_exceeded:")) {
			return "Tier limit reached. Upgrade or remove items.";
		}
		// D1 contention — same copy as handleApiError
		if (isD1ContentionError(error)) {
			return "The server is under heavy load. Please wait a moment and try again.";
		}
	}

	return "An unexpected error occurred. Try again later.";
}
