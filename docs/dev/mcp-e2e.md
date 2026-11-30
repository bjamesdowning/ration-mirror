# MCP e2e suite

End-to-end tests for the Ration MCP server. They send real JSON-RPC (`initialize`, `tools/list`, `tools/call`) to the `ration-mcp` worker running locally in Miniflare, and check what an agent actually receives.

Unit tests under `app/lib/mcp/__tests__/` cover handlers with mocks. This suite covers what mocks cannot: the bundled worker, auth, the transport, the D1 schema from `drizzle/`, and the agent reply projection, all together.

## Run it

```bash
bun run test:mcp-e2e
```

No secrets, no network, and no remote bindings. In CI it runs as the `mcp-e2e` job on merge request pipelines, in parallel with the other test jobs, and publishes `reports/mcp-e2e-junit.xml`.

## How it works

`e2e/mcp/global-setup.ts` runs once:

1. Bundles the worker with `wrangler deploy --config wrangler.mcp.jsonc --env= --dry-run --outdir <tmp>`. This is the bundle Workers Builds ships. Nothing is uploaded.
2. Starts Miniflare on `127.0.0.1` with in-memory bindings only: D1 (`DB`, `NUTRITION_DB`), KV (`RATION_KV`), R2 (`STORAGE`), and a Vectorize stub worker bound as `VECTORIZE` and `VECTORIZE_EG2` (see **Vectorize stub** below). There is no AI, real Vectorize, Flagship, or analytics binding.
3. Applies every `drizzle/*.sql` migration to the local D1.
4. Seeds one test kitchen (`e2e/mcp/seed.ts`), mints an API key for it, and writes the stub's cached embeddings to `RATION_KV`.
5. Passes the URL, key, and seed ids to the tests with Vitest `provide`/`inject`.

The bundle step refuses to run without `--dry-run` and strips `CLOUDFLARE_*` variables from wrangler's environment, and the CI job unsets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. `wrangler.mcp.jsonc` names production D1/KV ids and the custom domain; the dry run only bundles, and Miniflare gets its own local bindings. The worker's outbound `fetch` is limited to loopback: any other host gets a 599 and is logged as `[mcp-e2e] blocked outbound fetch to <host>`.

Worker vars: `RATION_ENV=development`, `MCP_OAUTH_ENABLED=false` (API key auth only), and a local-only `BETTER_AUTH_SECRET` placeholder. `FEATURE_FLAG_OVERRIDES` turns on only the flags the suite needs (`E2E_FLAG_OVERRIDES` in `global-setup.ts`). Everything else keeps its registry default.

## Files

| File | Purpose |
|------|---------|
| `vitest.mcp-e2e.config.ts` | Vitest config for this suite only. Not part of `test:unit`. |
| `e2e/mcp/global-setup.ts` | Bundle, Miniflare, migrations, seed, teardown. |
| `e2e/mcp/seed.ts` | The test kitchen: user, kitchen, API key, consents, tags, Cargo (including a name stored with decomposed accents a jar whose per-serving nutrition is the whole jar, and Free range eggs, Honey and Unsalted butter for the bunched-score cases; Honey carries an impossible label, 5000 kcal and 90 g each of protein, fat and carbs per 100 g, for the per-100 g warnings), four meals (two with a nutrition snapshot, one with no ingredients, one imported chili whose numbers look wrong), and a cooked Manifest entry. Fixed ids in `SEED_IDS`. |
| `e2e/mcp/vector-stub.ts` | The Vectorize stub: scenario names and scores, their cached embeddings, and the stub worker source. |
| `e2e/mcp/harness.ts` | `McpTestClient` (JSON and SSE replies, session header) and the shared checks: `findDeniedKeys`, `findBadTimestamps`, `envelopeOf`. |
| `e2e/mcp/tool-cases.ts` | One entry per `tools/call`. |
| `e2e/mcp/mcp-tools.mcp-e2e.ts` | Transport tests (401s, `initialize`, `tools/list`) and the runner for `TOOL_CASES`. |
| `e2e/mcp/modern-client.mcp-e2e.ts` | The 2026-07-28 lane: raw HTTP for `server/discover` without credentials, 401s, `resultType`, cache hints and 405 on GET/DELETE; the SEP-2127 server card and `ai-catalog.json`; and the official `@modelcontextprotocol/client` pinned to 2026-07-28 for `tools/list`, `tools/call` and the confirm form (decline, accept, `confirm:true`). Read-only or no-effect calls only. |

## What every tool case checks

- The envelope is `ok: true` and the result is not `isError`.
- The text copy and `structuredContent` agree.
- No internal id key at any depth (kitchen, user, membership, consent, credential, key ids), ignoring case and underscores. The deny-list in `harness.ts` is kept separate from `app/lib/mcp/response-profile.ts` on purpose, so a change to one does not silently pass the other.
- No seeded internal id **value** anywhere in the result, including inside strings and under a bare `id` key. `sensitiveSeedValues` in `seed.ts` lists them: the user, kitchen, membership, API key, and consent ids, the API key, and its stored prefix. Key names alone miss `organization: { id }`; this check does not. If you seed another id that agents must not see, add it there. Entity ids that agents pass back to other tools (Cargo, meals, Manifest) are not in the list.
- Every key ending in `At` is `null`, an ISO 8601 date-time, or a `YYYY-MM-DD` date. A `Date` that turned into `{}` fails here.
- The reply fits its `maxBytes` budget. The run prints a size table at the end; use it when you set or tighten a budget.

## Add a tool case

1. If the tool needs data the seed does not have, add it to `seedMcpKitchen` with a fixed id in `SEED_IDS`. Keep the insert order valid for foreign keys.
2. If the tool is behind a flag, add the flag to `E2E_FLAG_OVERRIDES`.
3. Append a case to `TOOL_CASES`:

   ```ts
   {
   	id: "get_cargo_item:milk",
   	tool: "get_cargo_item",
   	args: (ctx) => ({ id: ctx.ids.cargoMilkId }),
   	maxBytes: 4_000,
   	check: (data) => {
   		expect(data).toMatchObject({ name: "Whole milk" });
   	},
   },
   ```

   Case ids must be unique. A later case can read an earlier case's data with `ctx.data(caseId)`, or its size with `ctx.bytes(caseId)`.
4. Run `bun run test:mcp-e2e` and set `maxBytes` from the size table with some headroom.

Set `freshRateWindow: true` on the first case of a block that would push a rate category over its per-minute limit. The runner then waits until 61 s after the previous call, so every window starts empty, and gives that case a longer timeout. The Phase 3 block starts with one (`adjust_cargo_item:case-and-spacing`), which adds about a minute to the run. The Phase 3 fix-up cases (`adjust_cargo_item:egg-not-honey` through `get_cargo_item:honey-untouched`) run in the same window: 9 writes of 15.

Cases run in order against one kitchen, so a write changes what later cases see. Put a write after the reads that depend on the old state, or use its own seeded rows.

For a write that takes a day (`date`, `fuelDate`), add read cases for that day and for today. A reply field only echoes the request. Quick Eat once replied with the chosen day but stored its Manifest day as today, and only a read by that day showed it (`list_nutrition_intakes:quick-eat-on-chosen-day` and `:quick-eat-not-today`).

## Vectorize stub

Name matching for stock writes only goes wrong with real scores, which sit close together for short names. `e2e/mcp/vector-stub.ts` makes a few of them deterministic:

- `vectorScenarios` lists query names and the matches the index returns for each, with the scores seen live on 1.11.47: `"egg"` gives Honey 0.950 and Free range eggs 0.989; `"butter"` gives E2E peanut butter 0.954 and Unsalted butter 0.993; `"peanut butter"` gives Unsalted butter 0.96 on top of the jar at 0.95; `"e2e KIMCHI"` gives Honey 0.95.
- `vectorCacheEntries` writes a cached embedding for each name to `RATION_KV` under the same keys `embedBatchWithCache` reads (legacy and gemma-2), so no AI call is needed. The vector holds only the scenario number. If the production cache key or vector size changes, the egg and butter cases fail (the search comes back empty and the name is `not_found`), so update `vectorCacheEntries` with it.
- The stub worker's `query` returns that scenario's matches for the seeded kitchen only. `upsert`, `insert` and `deleteByIds` are accepted and ignored, so a line added during the run is never indexed, like a line whose embedding is still being backfilled. That makes "exact name right after `add_cargo_item`" deterministic: `adjust_cargo_item:just-added-exact-name` would hit Honey if the pantry lookup did not run first.
- `nutrition-engine` stays off in this suite, so `add_cargo_item` and `update_cargo_item` ignore a nutrition override here. The per-100 g warnings are checked on the seeded Honey row through `list_inventory` and `get_cargo_item`; the add and update replies are covered by unit tests.

To add a scenario, append it to `vectorScenarios` with seeded ids, and pass the name exactly as the tool sends it to vector search.

## Limits

- **Rate limits.** The worker's KV rate limits apply (per minute: 30 list calls, 20 search calls, 15 writes per kitchen and per key, and 120 requests per IP). The Phase 1-2 cases already make 13 writes, so the Phase 3 cases run after a `freshRateWindow` pause. Count the writes in a block before adding more; start a new block with another pause, or split cases across files with their own seeded key.
- **No AI, stubbed Vectorize.** AI recipe tools and vector merges are not covered, and vectors are never written. Semantic search returns matches only for the stub's scenario names; every other name searches empty. Tools that only queue vector work still pass.
- **No OAuth.** OAuth is off, so only API key auth is exercised.
