/**
 * MCP e2e: real JSON-RPC against the ration-mcp worker bundle running in
 * Miniflare with local D1/KV/R2 (see global-setup.ts). Run with
 * `bun run test:mcp-e2e`. Add tool coverage in tool-cases.ts.
 */

import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
	envelopeOf,
	findBadTimestamps,
	findDeniedKeys,
	findSensitiveValues,
	McpTestClient,
} from "./harness";
import { sensitiveSeedValues } from "./seed";
import { type CaseContext, type Envelope, TOOL_CASES } from "./tool-cases";

const url = inject("mcpUrl");
const apiKey = inject("mcpApiKey");
const seed = inject("mcpSeed");
const sensitive = sensitiveSeedValues(apiKey);

/** Tools Phases 1-3 reshaped; tools/list must advertise every one of them. */
const AFFECTED_TOOLS = [
	"get_context",
	"get_billing_summary",
	"get_cargo_item",
	"list_inventory",
	"apply_inventory_import",
	"update_meal",
	"get_nutrition_summary",
	"log_manifest_intake",
	"quick_eat_cargo",
	"log_diary_food",
	"update_diary_food",
	"adjust_cargo_item",
	"add_cargo_item",
	"match_meals",
	"propose_manifest_plan",
	"get_meal",
	"list_meals",
	"list_nutrition_intakes",
	"search_ingredients",
	"update_cargo_item",
	"search_foods",
	"set_nutrition_match",
];

/** Pause before a `freshRateWindow` case: one full minute after the last call. */
const RATE_WINDOW_MS = 61_000;

describe("MCP transport", () => {
	it("rejects a call without credentials", async () => {
		const anonymous = new McpTestClient(url, null);
		const reply = await anonymous.post({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/list",
		});
		expect(reply.status).toBe(401);
		expect(reply.headers.get("www-authenticate")).toBeTruthy();
	});

	it("rejects an unknown API key", async () => {
		const stranger = new McpTestClient(
			url,
			"rtn_live_00000000000000000000000000000000",
		);
		const reply = await stranger.post({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/list",
		});
		expect(reply.status).toBe(401);
	});

	it("initializes and lists tools with input schemas", async () => {
		const client = new McpTestClient(url, apiKey);
		const info = await client.initialize();
		expect(info.serverInfo).toMatchObject({ name: "Ration MCP" });
		const tools = await client.listTools();
		const names = tools.map((tool) => tool.name);
		for (const name of AFFECTED_TOOLS) expect(names).toContain(name);
		const listInventory = tools.find((tool) => tool.name === "list_inventory");
		const properties = (
			listInventory?.inputSchema as { properties?: Record<string, unknown> }
		)?.properties;
		expect(Object.keys(properties ?? {})).toEqual(
			expect.arrayContaining(["nameContains", "tag", "includeNutrition"]),
		);
		// Phase 2 (#11) published fuelDate on update_diary_food; keep it there.
		const updateDiary = tools.find((tool) => tool.name === "update_diary_food");
		const updateProperties = (
			updateDiary?.inputSchema as { properties?: Record<string, unknown> }
		)?.properties;
		expect(Object.keys(updateProperties ?? {})).toEqual(
			expect.arrayContaining(["intakeId", "fuelDate", "fuelTimeZone"]),
		);
		// #33: strict clients (ChatGPT) reject $ref/$defs/definitions/allOf and
		// object anyOf in input schemas. Checked on the live tools/list.
		const violations = tools.flatMap((tool) =>
			strictSchemaViolations(tool.inputSchema, tool.name),
		);
		expect(violations).toEqual([]);
	});
});

const PRIMITIVE_TYPES = new Set([
	"string",
	"number",
	"integer",
	"boolean",
	"null",
]);

/** Paths in a JSON Schema that strict MCP clients reject. */
function strictSchemaViolations(node: unknown, path: string): string[] {
	if (Array.isArray(node)) {
		return node.flatMap((item, i) =>
			strictSchemaViolations(item, `${path}[${i}]`),
		);
	}
	if (!node || typeof node !== "object") return [];
	const out: string[] = [];
	for (const [key, value] of Object.entries(node)) {
		if (
			key === "$ref" ||
			key === "$defs" ||
			key === "definitions" ||
			key === "allOf"
		) {
			out.push(`${path}.${key}`);
		}
		if (key === "anyOf" && Array.isArray(value)) {
			const ok =
				value.length === 2 &&
				value.every(
					(branch) =>
						branch &&
						typeof branch === "object" &&
						PRIMITIVE_TYPES.has(String((branch as { type?: unknown }).type)),
				) &&
				value.some((branch) => (branch as { type?: unknown }).type === "null");
			if (!ok) out.push(`${path}.anyOf`);
		}
		if (key !== "enum" && key !== "const" && key !== "default") {
			out.push(...strictSchemaViolations(value, `${path}.${key}`));
		}
	}
	return out;
}

describe("MCP tool results (agent profile)", () => {
	const client = new McpTestClient(url, apiKey);
	const dataByCase = new Map<string, unknown>();
	const bytesByCase = new Map<string, number>();
	let lastCallAt = 0;
	const ctx: CaseContext = {
		ids: seed.ids,
		today: seed.today,
		data: (caseId) => {
			if (!dataByCase.has(caseId)) {
				throw new Error(`case ${caseId} has not run (or failed)`);
			}
			return dataByCase.get(caseId);
		},
		bytes: (caseId) => bytesByCase.get(caseId) ?? Number.NaN,
	};

	beforeAll(async () => {
		await client.initialize();
	});

	afterAll(() => {
		const lines = [...bytesByCase].map(
			([caseId, bytes]) => `  ${caseId.padEnd(32)} ${bytes} B`,
		);
		console.log(`[mcp-e2e] reply sizes\n${lines.join("\n")}`);
	});

	it("value scan catches a seeded id under a bare key", () => {
		// Guards the guard: a bare `id` holding the kitchen id must be found.
		expect(
			findSensitiveValues(
				{ organization: { id: seed.ids.organizationId } },
				sensitive,
			),
		).toEqual(["organizationId"]);
		expect(
			findSensitiveValues({ note: `key ${apiKey.slice(0, 17)}` }, sensitive),
		).toEqual(["apiKeyPrefix"]);
	});

	it("has a unique id per case", () => {
		const ids = TOOL_CASES.map((toolCase) => toolCase.id);
		expect(new Set(ids).size).toBe(ids.length);
	});

	for (const toolCase of TOOL_CASES) {
		it(
			toolCase.id,
			async () => {
				if (toolCase.freshRateWindow && lastCallAt > 0) {
					const waitMs = RATE_WINDOW_MS - (Date.now() - lastCallAt);
					if (waitMs > 0) {
						console.log(
							`[mcp-e2e] waiting ${Math.ceil(waitMs / 1000)} s for fresh rate windows before ${toolCase.id}`,
						);
						await new Promise((resolve) => setTimeout(resolve, waitMs));
					}
				}
				const { result, bytes } = await client
					.callTool(toolCase.tool, toolCase.args(ctx))
					.finally(() => {
						lastCallAt = Date.now();
					});
				const envelope = envelopeOf(result) as Envelope;
				if (toolCase.expectError) {
					// Error cases still get every scan below: no ids, ISO dates, size.
					expect(
						envelope.ok,
						`${toolCase.tool} should fail with ${toolCase.expectError}`,
					).toBe(false);
					expect(envelope.error?.code).toBe(toolCase.expectError);
				} else {
					expect(
						envelope.ok,
						`${toolCase.tool} error: ${JSON.stringify(envelope.error)}`,
					).toBe(true);
					expect(result.isError).toBe(false);
				}
				expect(envelope.tool).toBe(toolCase.tool);
				bytesByCase.set(toolCase.id, bytes);
				dataByCase.set(toolCase.id, envelope.data);

				expect(findDeniedKeys(envelope), "internal id keys in reply").toEqual(
					[],
				);
				// The whole tools/call result: text copy, structuredContent, _meta.
				expect(
					findSensitiveValues(result, sensitive),
					"seeded internal id values in reply",
				).toEqual([]);
				expect(findBadTimestamps(envelope), "non-ISO timestamps").toEqual([]);
				expect(
					bytes,
					`reply size budget for ${toolCase.id}`,
				).toBeLessThanOrEqual(toolCase.maxBytes);
				toolCase.check?.(envelope.data, ctx, envelope);
			},
			toolCase.freshRateWindow ? RATE_WINDOW_MS + 30_000 : undefined,
		);
	}
});
