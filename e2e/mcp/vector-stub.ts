/**
 * Deterministic stand-in for the Vectorize index in the MCP e2e suite.
 *
 * Miniflare has no local Vectorize, and the suite has no AI binding, so by
 * default every semantic search is empty. That hides the name-matching cases
 * that only show up with real scores (#13 follow-up): "egg" scoring Honey
 * 0.950 next to Eggs 0.989, and "butter" scoring Peanut butter 0.954 next to
 * Butter 0.993. Here:
 *
 * - `VECTOR_SCENARIOS` lists a few query names and the exact matches the
 *   index returns for them. Scores are the ones seen live on 1.11.47.
 * - `vectorCacheEntries` gives the RATION_KV embedding-cache entries for those
 *   names, so `embedBatchWithCache` finds a vector without calling AI. The
 *   vector carries only the scenario number in its first slot.
 * - `vectorStubSource` is a tiny worker whose `VectorizeStub` entrypoint is
 *   bound as VECTORIZE (and VECTORIZE_EG2). `query` reads the scenario
 *   number and returns that scenario's matches for the seeded kitchen only.
 *   Writes are accepted and ignored, so nothing is ever "indexed": a line
 *   added during the run stays invisible to vectors, like a line whose
 *   embedding has not been backfilled yet.
 *
 * Any other name has no cached vector, so its search stays empty as before.
 */

import { createHash } from "node:crypto";
import type { SEED_IDS } from "./seed";

export const VECTOR_STUB_WORKER = "ration-mcp-e2e-vectorize";
export const VECTOR_STUB_EXPORT = "VectorizeStub";

/**
 * Must match `app/lib/vector.server.ts` (EMBED_CACHE_PREFIX, legacyCacheKey,
 * gemma2CacheKey, EMBEDDING_DIMENSIONS). If they drift, the egg and butter
 * e2e cases fail with `not_found`.
 */
export const E2E_EMBED_CACHE_PREFIX = "vec:";
export const E2E_EMBEDDING_DIMENSIONS = 768;
const GEMMA_2_KEY_INFIX = "@cf/google/embeddinggemma-2:768:v1:";

export type VectorScenario = {
	/** Name exactly as a tool sends it to vector search (trimmed). */
	query: string;
	matches: Array<{ id: string; name: string; score: number }>;
};

/** Scores from Ration Chef's live 1.11.47 run, in index (not score) order. */
export function vectorScenarios(ids: typeof SEED_IDS): VectorScenario[] {
	return [
		{
			query: "egg",
			matches: [
				{ id: ids.cargoHoneyId, name: "Honey", score: 0.95 },
				{ id: ids.cargoEggsId, name: "Free range eggs", score: 0.989 },
			],
		},
		{
			query: "butter",
			matches: [
				{
					id: ids.cargoPeanutButterId,
					name: "E2E peanut butter",
					score: 0.954,
				},
				{ id: ids.cargoButterId, name: "Unsalted butter", score: 0.993 },
			],
		},
		{
			// The top hit is another food, so the caller must be asked.
			query: "peanut butter",
			matches: [
				{ id: ids.cargoPeanutButterId, name: "E2E peanut butter", score: 0.95 },
				{ id: ids.cargoButterId, name: "Unsalted butter", score: 0.96 },
			],
		},
		{
			// A line added during the run is never in the index; the closest
			// indexed item is a different food.
			query: "e2e KIMCHI",
			matches: [{ id: ids.cargoHoneyId, name: "Honey", score: 0.95 }],
		},
	];
}

/** Same as `sha256Hex` in `app/lib/crypto.ts`: the first 32 hex chars. */
function sha256Hex(text: string): string {
	return createHash("sha256").update(text).digest("hex").slice(0, 32);
}

function scenarioVector(index: number): number[] {
	const vector = new Array<number>(E2E_EMBEDDING_DIMENSIONS).fill(0);
	vector[0] = index + 1;
	return vector;
}

/** KV entries (legacy and gemma-2 cache keys) for every scenario query. */
export function vectorCacheEntries(
	scenarios: readonly VectorScenario[],
): Array<{ key: string; value: string }> {
	return scenarios.flatMap((scenario, index) => {
		const hash = sha256Hex(scenario.query.trim().slice(0, 500));
		const value = JSON.stringify(scenarioVector(index));
		return [
			{ key: `${E2E_EMBED_CACHE_PREFIX}${hash}`, value },
			{ key: `${E2E_EMBED_CACHE_PREFIX}${GEMMA_2_KEY_INFIX}${hash}`, value },
		];
	});
}

/** ES module source for the stub worker. */
export function vectorStubSource(
	scenarios: readonly VectorScenario[],
	organizationId: string,
): string {
	const table = scenarios.map((scenario) =>
		scenario.matches.map((match) => ({
			id: match.id,
			score: match.score,
			metadata: { name: match.name, domain: "food", organizationId },
		})),
	);
	return `import { WorkerEntrypoint } from "cloudflare:workers";
const TABLE = ${JSON.stringify(table)};
const NAMESPACE = ${JSON.stringify(organizationId)};
export class ${VECTOR_STUB_EXPORT} extends WorkerEntrypoint {
	async query(vector, options) {
		const scenario = Math.round(Number(vector?.[0] ?? 0)) - 1;
		const rows = options?.namespace === NAMESPACE ? (TABLE[scenario] ?? []) : [];
		const matches = rows.slice(0, options?.topK ?? 3);
		return { count: matches.length, matches };
	}
	async upsert(rows) { return { mutationId: "mcp-e2e", count: rows?.length ?? 0 }; }
	async insert(rows) { return { mutationId: "mcp-e2e", count: rows?.length ?? 0 }; }
	async deleteByIds(ids) { return { mutationId: "mcp-e2e", count: ids?.length ?? 0 }; }
	async getByIds() { return []; }
	async describe() { return { dimensions: ${E2E_EMBEDDING_DIMENSIONS}, vectorCount: 0 }; }
}
export default { fetch() { return new Response("mcp-e2e vectorize stub", { status: 404 }); } };
`;
}
