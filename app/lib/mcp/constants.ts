/**
 * Default wall-clock budget for a single MCP/Copilot tool handler.
 * Prevents hung Workers AI / D1 calls from stalling the agent turn forever.
 * @see https://github.com/modelcontextprotocol/docs/blob/main/docs/concepts/tools.mdx
 */
export const MCP_TOOL_TIMEOUT_MS = 20_000;

/** Max classified rows returned in preview_inventory_import (summary-first). */
export const INVENTORY_IMPORT_PREVIEW_SAMPLE_ROWS = 10;

/** Copilot client: end turn if no stream frame while active (ms). */
export const COPILOT_TURN_WATCHDOG_MS = 90_000;

/**
 * Capabilities the signed-in MCP server declares (tools, resources and
 * prompts, each with listChanged). The unauthenticated `server/discover`
 * server registers none of them, so it declares these itself; a test keeps
 * the two equal.
 */
export const MCP_DISCOVER_CAPABILITIES = {
	tools: { listChanged: true },
	resources: { listChanged: true },
	prompts: { listChanged: true },
};

/**
 * Cache hints for 2026-07-28 results (`ttlMs` / `cacheScope`). 2025-era
 * replies never carry them. tools/list depends on the caller's flags, so it
 * is private and short; server/discover holds no user data.
 */
export const MCP_CACHE_HINTS = {
	"tools/list": { ttlMs: 300_000, cacheScope: "private" },
	"resources/list": { ttlMs: 3_600_000, cacheScope: "private" },
	"resources/read": { ttlMs: 3_600_000, cacheScope: "private" },
	"server/discover": { ttlMs: 3_600_000, cacheScope: "public" },
} as const;
