/**
 * Idempotent Supply dock (Chef 1.12.1 finding 1).
 *
 * complete_supply_list used to write Cargo first and clear the docked Supply
 * Items last, in separate D1 calls, with no idempotency key. When the request
 * ran past the MCP budget (timeout_ambiguous) the Cargo line existed but the
 * Supply Item stayed bought, so a retry docked it twice.
 *
 * Now one D1 batch (one transaction) holds:
 *   1. a claim row per docked Supply Item (`dock-item:<supplyItemId>`) in
 *      `supply_operation`; its unique (organization_id, operation_id) index
 *      makes a second dock of the same Supply Item fail as a whole;
 *   2. the operation row (`dock:<operationKey>`) with the reply JSON, read
 *      back on a retry with the same key;
 *   3. the Cargo inserts / updates, ledger rows and supply_docked events;
 *   4. the Supply Item deletes.
 * Old rows are removed by the daily supply_operation hygiene (30 days).
 */
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { supplyOperation } from "~/db/schema";

export const DOCK_OPERATION_TYPE = "complete_supply_list";
export const DOCK_ITEM_CLAIM_TYPE = "complete_supply_list_item";

export function dockOperationId(operationKey: string): string {
	return `dock:${operationKey}`;
}

export function dockItemClaimId(supplyItemId: string): string {
	return `dock-item:${supplyItemId}`;
}

/** FNV-1a 64-bit over UTF-16 code units, from a given offset basis. */
function fnv1a64(input: string, basis: bigint): bigint {
	const prime = 0x100000001b3n;
	const mask = 0xffffffffffffffffn;
	let hash = basis;
	for (let i = 0; i < input.length; i++) {
		hash ^= BigInt(input.charCodeAt(i));
		hash = (hash * prime) & mask;
	}
	return hash;
}

/**
 * The operation key for a dock of named Supply Items when the caller sent
 * none. Deterministic, so a retry with the same itemIds replays the first
 * reply. Supply Item ids are never reused after a dock, so this cannot
 * shadow a later, different dock. UUID-shaped (version 8) so it can be sent
 * back as `operationKey`.
 */
export function deriveDockOperationKey(
	listId: string,
	itemIds: readonly string[],
): string {
	const input = `${listId}|${[...new Set(itemIds)].sort().join(",")}`;
	const hi = fnv1a64(input, 0xcbf29ce484222325n).toString(16).padStart(16, "0");
	const lo = fnv1a64(input, 0x84222325cbf29ce4n).toString(16).padStart(16, "0");
	const hex = `${hi}${lo}`;
	const variant = ((Number.parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
	return [
		hex.slice(0, 8),
		hex.slice(8, 12),
		`8${hex.slice(13, 16)}`,
		`${variant}${hex.slice(17, 20)}`,
		hex.slice(20, 32),
	].join("-");
}

/** The stored reply of an earlier dock with this key, or null. */
export async function readDockReplay<T>(
	db: D1Database,
	organizationId: string,
	operationKey: string,
): Promise<{ found: boolean; result: T | null }> {
	const d1 = drizzle(db);
	const [row] = await d1
		.select({ resultJson: supplyOperation.resultJson })
		.from(supplyOperation)
		.where(
			and(
				eq(supplyOperation.organizationId, organizationId),
				eq(supplyOperation.operationId, dockOperationId(operationKey)),
				eq(supplyOperation.operationType, DOCK_OPERATION_TYPE),
			),
		)
		.limit(1);
	if (!row) return { found: false, result: null };
	if (!row.resultJson) return { found: true, result: null };
	try {
		return { found: true, result: JSON.parse(row.resultJson) as T };
	} catch {
		return { found: true, result: null };
	}
}
