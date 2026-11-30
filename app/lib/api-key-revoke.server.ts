import { and, eq } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import * as schema from "../db/schema";

/**
 * Roles that may hold API keys for a kitchen. Creating a key needs owner or
 * admin (`/api/api-keys`), so a member's keys go when they drop below that.
 */
export const API_KEY_HOLDER_ROLES: readonly string[] = ["owner", "admin"];

/** True when a role change takes a person out of the key-holding roles. */
export function roleChangeRevokesApiKeys(
	previousRole: string,
	nextRole: string,
): boolean {
	return (
		API_KEY_HOLDER_ROLES.includes(previousRole) &&
		!API_KEY_HOLDER_ROLES.includes(nextRole)
	);
}

/**
 * Delete one person's API keys for one kitchen (#2). Returns the statement so
 * callers put it in the same `db.batch` as the membership change. Scope is
 * always userId + organizationId: their keys for other kitchens, and other
 * people's keys (agent stub users included), are untouched.
 */
export function deleteMembershipApiKeys(
	db: DrizzleD1Database<typeof schema>,
	userId: string,
	organizationId: string,
) {
	return db
		.delete(schema.apiKey)
		.where(
			and(
				eq(schema.apiKey.userId, userId),
				eq(schema.apiKey.organizationId, organizationId),
			),
		);
}
