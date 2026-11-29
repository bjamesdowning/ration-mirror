/**
 * Org-scoped durable decisions for ingredient → FDC matches.
 */
import { and, eq, gt, isNull, or } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import * as schema from "~/db/schema";
import {
	NUTRITION_DATASET_SNAPSHOT_ID,
	NUTRITION_MATCHER_VERSION,
	NUTRITION_ORG_MATCH_HIT_TTL_MS,
	NUTRITION_ORG_MATCH_MISS_TTL_MS,
	NUTRITION_ORG_MATCH_REVIEW_TTL_MS,
} from "./constants";
import type { NutritionMatchQuality } from "./types";

export type MatchLedgerDecision = {
	fdcId: number | null;
	description: string | null;
	resolutionKind: string | null;
	decisionSource: string | null;
	matchQuality: NutritionMatchQuality | null;
	matchScore: number | null;
	scoreMargin: number | null;
	matcherVersion: string | null;
	datasetSnapshotId: string | null;
	reviewedByUserId: string | null;
};

export type UpsertMatchLedgerInput = {
	organizationId: string;
	normalizedName: string;
	fdcId: number | null;
	description: string | null;
	resolutionKind: "hit" | "miss" | "review";
	decisionSource: "automatic" | "user" | "barcode";
	matchQuality: NutritionMatchQuality | null;
	matchScore: number | null;
	scoreMargin: number | null;
	reviewedByUserId?: string | null;
	now?: Date;
};

function isUserDecision(source: string | null): boolean {
	return source === "user" || source === "barcode";
}

function versionCompatible(row: {
	matcherVersion: string | null;
	datasetSnapshotId: string | null;
	decisionSource: string | null;
}): boolean {
	if (isUserDecision(row.decisionSource)) return true;
	if (row.matcherVersion !== NUTRITION_MATCHER_VERSION) return false;
	if (row.datasetSnapshotId !== NUTRITION_DATASET_SNAPSHOT_ID) return false;
	return true;
}

/**
 * Read a non-expired org match decision. Automatic rows expire; user rows do not.
 * Version/snapshot mismatch invalidates automatic rows.
 */
export async function readOrgMatchDecision(
	env: Env,
	organizationId: string,
	normalizedName: string,
	now = new Date(),
): Promise<MatchLedgerDecision | null> {
	const db = drizzle(env.DB, { schema });
	const [row] = await db
		.select()
		.from(schema.ingredientNutritionMatch)
		.where(
			and(
				eq(schema.ingredientNutritionMatch.organizationId, organizationId),
				eq(schema.ingredientNutritionMatch.normalizedName, normalizedName),
				or(
					isNull(schema.ingredientNutritionMatch.expiresAt),
					gt(schema.ingredientNutritionMatch.expiresAt, now),
				),
			),
		)
		.limit(1);

	if (!row) return null;
	if (!versionCompatible(row)) return null;

	return {
		fdcId: row.fdcId,
		description: row.description,
		resolutionKind: row.resolutionKind,
		decisionSource: row.decisionSource,
		matchQuality: (row.matchQuality as NutritionMatchQuality | null) ?? null,
		matchScore: row.matchScore,
		scoreMargin: row.scoreMargin,
		matcherVersion: row.matcherVersion,
		datasetSnapshotId: row.datasetSnapshotId,
		reviewedByUserId: row.reviewedByUserId,
	};
}

/** Upsert an org match decision with TTL rules from the release plan. */
export async function upsertOrgMatchDecision(
	env: Env,
	input: UpsertMatchLedgerInput,
): Promise<void> {
	const now = input.now ?? new Date();
	const isUser =
		input.decisionSource === "user" || input.decisionSource === "barcode";
	let expiresAt: Date | null = null;
	if (!isUser) {
		const ttl =
			input.resolutionKind === "miss"
				? NUTRITION_ORG_MATCH_MISS_TTL_MS
				: input.resolutionKind === "review"
					? NUTRITION_ORG_MATCH_REVIEW_TTL_MS
					: NUTRITION_ORG_MATCH_HIT_TTL_MS;
		expiresAt = new Date(now.getTime() + ttl);
	}

	const db = drizzle(env.DB, { schema });
	const confidence =
		input.matchQuality === "verified" || input.matchQuality === "high"
			? 0.95
			: input.matchQuality === "medium"
				? 0.7
				: input.fdcId == null
					? 0
					: 0.4;

	await db
		.insert(schema.ingredientNutritionMatch)
		.values({
			organizationId: input.organizationId,
			normalizedName: input.normalizedName,
			fdcId: input.fdcId,
			description: input.description,
			source: input.decisionSource,
			confidence,
			resolutionKind: input.resolutionKind,
			decisionSource: input.decisionSource,
			matchQuality: input.matchQuality,
			matchScore: input.matchScore,
			scoreMargin: input.scoreMargin,
			matcherVersion: NUTRITION_MATCHER_VERSION,
			datasetSnapshotId: NUTRITION_DATASET_SNAPSHOT_ID,
			expiresAt,
			reviewedByUserId: input.reviewedByUserId ?? null,
			reviewedAt: isUser ? now : null,
			createdAt: now,
			updatedAt: now,
		})
		.onConflictDoUpdate({
			target: [
				schema.ingredientNutritionMatch.organizationId,
				schema.ingredientNutritionMatch.normalizedName,
			],
			set: {
				fdcId: input.fdcId,
				description: input.description,
				source: input.decisionSource,
				confidence,
				resolutionKind: input.resolutionKind,
				decisionSource: input.decisionSource,
				matchQuality: input.matchQuality,
				matchScore: input.matchScore,
				scoreMargin: input.scoreMargin,
				matcherVersion: NUTRITION_MATCHER_VERSION,
				datasetSnapshotId: NUTRITION_DATASET_SNAPSHOT_ID,
				expiresAt,
				reviewedByUserId: input.reviewedByUserId ?? null,
				reviewedAt: isUser ? now : null,
				updatedAt: now,
			},
		});
}

/** A USDA pick a person made with set_nutrition_match (Chef 1.12.0 item 11). */
export type UserMatchDecision = {
	normalizedName: string;
	fdcId: number | null;
	description: string | null;
	updatedAt: Date;
};

/** The person-made picks in a kitchen, A-Z by name. Cached engine rows are left out. */
export async function listUserMatchDecisions(
	env: Env,
	organizationId: string,
): Promise<UserMatchDecision[]> {
	const db = drizzle(env.DB, { schema });
	const rows = await db
		.select({
			normalizedName: schema.ingredientNutritionMatch.normalizedName,
			fdcId: schema.ingredientNutritionMatch.fdcId,
			description: schema.ingredientNutritionMatch.description,
			updatedAt: schema.ingredientNutritionMatch.updatedAt,
		})
		.from(schema.ingredientNutritionMatch)
		.where(
			and(
				eq(schema.ingredientNutritionMatch.organizationId, organizationId),
				eq(schema.ingredientNutritionMatch.decisionSource, "user"),
			),
		);
	return rows.sort((a, b) =>
		a.normalizedName < b.normalizedName
			? -1
			: a.normalizedName > b.normalizedName
				? 1
				: 0,
	);
}

/** Forget a person-made pick. Returns whether one was removed. */
export async function clearUserMatchDecision(
	env: Env,
	organizationId: string,
	normalizedName: string,
): Promise<boolean> {
	const db = drizzle(env.DB, { schema });
	const removed = await db
		.delete(schema.ingredientNutritionMatch)
		.where(
			and(
				eq(schema.ingredientNutritionMatch.organizationId, organizationId),
				eq(schema.ingredientNutritionMatch.normalizedName, normalizedName),
				eq(schema.ingredientNutritionMatch.decisionSource, "user"),
			),
		)
		.returning({ id: schema.ingredientNutritionMatch.id });
	return removed.length > 0;
}

/**
 * After Cargo is deleted, drop person-made picks for names no Cargo line in
 * the kitchen still has (Chef 1.12.0 item 11: picks outlived their items).
 * `remainingNames` are the normalized names of the kitchen's Cargo now.
 */
export async function pruneUserMatchDecisions(
	env: Env,
	organizationId: string,
	deletedNames: readonly string[],
	remainingNames: ReadonlySet<string>,
): Promise<number> {
	let removed = 0;
	for (const name of new Set(deletedNames)) {
		if (!name || remainingNames.has(name)) continue;
		if (await clearUserMatchDecision(env, organizationId, name)) removed++;
	}
	return removed;
}
