/**
 * The mcp-e2e Vectorize stub seeds RATION_KV with cached embeddings so the
 * worker never needs AI. If the cache key or vector size in
 * `vector.server.ts` changes, the e2e cases would silently fall back to an
 * empty search; this test fails first.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EMBEDDING_DIMENSIONS, embedBatchWithCache } from "~/lib/vector.server";
import { SEED_IDS } from "../../../../e2e/mcp/seed";
import {
	E2E_EMBEDDING_DIMENSIONS,
	vectorCacheEntries,
	vectorScenarios,
} from "../../../../e2e/mcp/vector-stub";

vi.mock("~/lib/feature-flags/flags.server", () => ({
	isFeatureEnabled: vi.fn().mockResolvedValue(false),
}));

function kvWith(entries: Array<{ key: string; value: string }>) {
	const store = new Map(entries.map((entry) => [entry.key, entry.value]));
	return {
		get: vi.fn(async (key: string, type?: string) => {
			const raw = store.get(key);
			if (raw == null) return null;
			return type === "json" ? JSON.parse(raw) : raw;
		}),
		put: vi.fn(),
	};
}

describe("mcp-e2e vector stub cache entries", () => {
	const scenarios = vectorScenarios(SEED_IDS);
	const env = () =>
		({ RATION_KV: kvWith(vectorCacheEntries(scenarios)) }) as unknown as Env;

	beforeEach(() => vi.clearAllMocks());

	it("uses the production vector size", () => {
		expect(E2E_EMBEDDING_DIMENSIONS).toBe(EMBEDDING_DIMENSIONS);
	});

	it.each([false, true])(
		"is found by embedBatchWithCache without AI (gemma-2 %s)",
		async (gemma2) => {
			const { isFeatureEnabled } = await import(
				"~/lib/feature-flags/flags.server"
			);
			vi.mocked(isFeatureEnabled).mockResolvedValue(gemma2);
			const queries = scenarios.map((scenario) => scenario.query);
			const vectors = await embedBatchWithCache(env(), [...queries, "kale"]);
			expect(vectors.slice(0, -1).map((vector) => vector?.[0])).toEqual(
				queries.map((_query, index) => index + 1),
			);
			// Any other name has no cached vector, so its search stays empty.
			expect(vectors.at(-1)).toBeNull();
		},
	);
});
