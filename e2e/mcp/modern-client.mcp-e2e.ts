/**
 * MCP e2e, 2026-07-28 lane (Phase 6, #22/#24). The same worker bundle as
 * mcp-tools.mcp-e2e.ts, spoken to by the official
 * `@modelcontextprotocol/client` 2.3.1 pinned to 2026-07-28, plus raw HTTP
 * for what a client library hides (status codes, cache hints, headers).
 * Every call here is read-only or changes nothing.
 */

import {
	Client,
	type ElicitResult,
	StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { afterEach, describe, expect, inject, it } from "vitest";

const url = inject("mcpUrl");
const apiKey = inject("mcpApiKey");

const MODERN = "2026-07-28";
const ENVELOPE = {
	"io.modelcontextprotocol/protocolVersion": MODERN,
	"io.modelcontextprotocol/clientCapabilities": {},
	"io.modelcontextprotocol/clientInfo": {
		name: "ration-mcp-e2e-raw",
		version: "1.0.0",
	},
};

type RawReply = {
	status: number;
	headers: Headers;
	result: Record<string, unknown>;
	raw: string;
};

/** One raw 2026-07-28 JSON-RPC request; `bearer: null` sends no credentials. */
async function raw(
	method: string,
	params: Record<string, unknown> = {},
	bearer: string | null = apiKey,
): Promise<RawReply> {
	const response = await fetch(url, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			"MCP-Protocol-Version": MODERN,
			"Mcp-Method": method,
			...(typeof params.name === "string"
				? { "Mcp-Name": params.name }
				: typeof params.uri === "string"
					? { "Mcp-Name": params.uri }
					: {}),
			...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method,
			params: { ...params, _meta: ENVELOPE },
		}),
	});
	const text = await response.text();
	const data = text.match(/^data: (.*)$/m)?.[1] ?? text;
	let result: Record<string, unknown> = {};
	try {
		result =
			(JSON.parse(data) as { result?: Record<string, unknown> }).result ?? {};
	} catch {
		result = {};
	}
	return {
		status: response.status,
		headers: response.headers,
		result,
		raw: text,
	};
}

const clients: Client[] = [];

/** The official client, pinned to 2026-07-28, signed in with the e2e key. */
async function modernClient(onElicit?: () => ElicitResult): Promise<Client> {
	const client = new Client(
		{ name: "ration-mcp-e2e-modern", version: "1.0.0" },
		{
			capabilities: onElicit ? { elicitation: { form: {} } } : {},
			versionNegotiation: { mode: { pin: MODERN } },
		},
	);
	if (onElicit) {
		client.setRequestHandler("elicitation/create", async () => onElicit());
	}
	await client.connect(
		new StreamableHTTPClientTransport(new URL(url), {
			requestInit: { headers: { Authorization: `Bearer ${apiKey}` } },
		}),
	);
	clients.push(client);
	return client;
}

afterEach(async () => {
	await Promise.all(clients.splice(0).map((client) => client.close()));
});

const structured = (result: unknown) =>
	(result as { structuredContent?: Record<string, unknown> })
		.structuredContent ?? {};

describe("2026-07-28 transport (raw HTTP)", () => {
	it("server/discover answers without credentials and names no tools", async () => {
		const reply = await raw("server/discover", {}, null);
		expect(reply.status).toBe(200);
		expect(reply.result.supportedVersions).toContain(MODERN);
		expect(reply.result.resultType).toBe("complete");
		expect(reply.result).toMatchObject({
			ttlMs: 3_600_000,
			cacheScope: "public",
		});
		expect(reply.raw).not.toContain("search_ingredients");
	});

	it("everything else without credentials is 401 with a Bearer challenge", async () => {
		for (const [method, params] of [
			["tools/list", {}],
			["tools/call", { name: "get_context", arguments: {} }],
			["resources/list", {}],
			["prompts/list", {}],
		] as const) {
			const reply = await raw(method, params, null);
			expect(reply.status, method).toBe(401);
			expect(reply.headers.get("www-authenticate"), method).toContain("Bearer");
		}
	});

	it("signed in: resultType and cache hints", async () => {
		const list = await raw("tools/list");
		expect(list.status).toBe(200);
		expect(list.result).toMatchObject({
			resultType: "complete",
			ttlMs: 300_000,
			cacheScope: "private",
		});
		const resources = await raw("resources/list");
		expect(resources.result).toMatchObject({
			ttlMs: 3_600_000,
			cacheScope: "private",
		});
		const guide = await raw("resources/read", { uri: "ration://guide" });
		expect(guide.result).toMatchObject({
			resultType: "complete",
			ttlMs: 3_600_000,
			cacheScope: "private",
		});
		const call = await raw("tools/call", {
			name: "get_context",
			arguments: {},
		});
		expect(call.result.resultType).toBe("complete");
		expect(call.result).not.toHaveProperty("ttlMs");
		expect(call.result._meta).toMatchObject({
			"io.modelcontextprotocol/serverInfo": { name: "Ration MCP" },
		});
	});

	it("GET and DELETE on /mcp answer 405", async () => {
		for (const method of ["GET", "DELETE"]) {
			const response = await fetch(url, {
				method,
				headers: {
					Accept: "text/event-stream",
					Authorization: `Bearer ${apiKey}`,
				},
			});
			await response.body?.cancel();
			expect(response.status, method).toBe(405);
		}
	});
});

describe("discovery documents (#24)", () => {
	it("serves the SEP-2127 server card at <mcp url>/server-card", async () => {
		const response = await fetch(`${url}/server-card`);
		expect(response.status).toBe(200);
		expect(response.headers.get("access-control-allow-origin")).toBe("*");
		const card = (await response.json()) as Record<string, unknown>;
		expect(card.name).toBe("com.mayutic.ration/mcp");
		expect(typeof card.version).toBe("string");
		expect(card).not.toHaveProperty("tools");
		expect(JSON.stringify(card)).not.toContain("search_ingredients");
	});

	it("the older card and get_context carry the same tools/list hash (v1.13.1 finding 1)", async () => {
		const response = await fetch(
			new URL("/.well-known/mcp/server-card.json", url),
		);
		expect(response.status).toBe(200);
		const card = (await response.json()) as {
			toolsList?: { fingerprint?: string };
		};
		const client = await modernClient();
		const context = structured(
			await client.callTool({ name: "get_context", arguments: {} }),
		) as { data?: { versions?: { toolsList?: string } } };
		expect(card.toolsList?.fingerprint).toMatch(/^[0-9a-f]{16}$/);
		expect(context.data?.versions?.toolsList).toBe(card.toolsList?.fingerprint);
	});

	it("lists the card in /.well-known/ai-catalog.json", async () => {
		const response = await fetch(new URL("/.well-known/ai-catalog.json", url));
		expect(response.status).toBe(200);
		expect(response.headers.get("access-control-allow-origin")).toBe("*");
		const catalog = (await response.json()) as {
			entries: Array<{ identifier: string; url: string }>;
		};
		expect(catalog.entries).toEqual([
			expect.objectContaining({
				identifier: "urn:air:ration.mayutic.com:mcp:ration",
				url: expect.stringMatching(/\/mcp\/server-card$/),
			}),
		]);
	});
});

describe("official client pinned to 2026-07-28", () => {
	it("connects in the modern era and lists the tools", async () => {
		const client = await modernClient();
		expect(client.getProtocolEra()).toBe("modern");
		expect(client.getDiscoverResult()?.supportedVersions).toContain(MODERN);
		const { tools } = await client.listTools();
		const names = tools.map((tool) => tool.name);
		expect(names).toEqual(
			expect.arrayContaining([
				"get_context",
				"search_ingredients",
				"list_inventory",
				"complete_supply_list",
			]),
		);
		// Carry-over item 1: published, optional, a UUID.
		const supply = tools.find((tool) => tool.name === "complete_supply_list");
		const schema = supply?.inputSchema as {
			properties?: Record<string, { format?: string }>;
			required?: string[];
		};
		expect(schema.properties?.operationKey?.format).toBe("uuid");
		expect(schema.required ?? []).not.toContain("operationKey");
	});

	it("calls a tool and gets the same envelope as a 2025 client", async () => {
		const client = await modernClient();
		const result = await client.callTool({
			name: "get_context",
			arguments: {},
		});
		expect(result.isError).toBe(false);
		const envelope = structured(result);
		expect(envelope).toMatchObject({ ok: true, tool: "get_context" });
		// Carry-over item 8: no flag keys in agent-facing notes.
		const notes = (envelope.data as { nutritionNotes?: string[] })
			.nutritionNotes;
		expect(notes?.length).toBeGreaterThan(0);
		expect(JSON.stringify(notes)).not.toMatch(
			/nutrition-(engine|manifest|goals|cook-log-split)/,
		);
	});

	it("a confirm tool asks with a form; decline changes nothing", async () => {
		let asked = 0;
		const client = await modernClient(() => {
			asked++;
			return { action: "decline" };
		});
		const result = await client.callTool({
			name: "clear_nutrition_match",
			arguments: { name: "E2E never remembered" },
		});
		expect(asked).toBe(1);
		expect(structured(result)).toMatchObject({
			ok: false,
			outcome: "no_effect",
			error: { code: "consent_required" },
		});
	});

	it("a remove tool asks too (v1.13.1 finding 3)", async () => {
		let asked = 0;
		const client = await modernClient(() => {
			asked++;
			return { action: "decline" };
		});
		const result = await client.callTool({
			name: "remove_supply_item",
			arguments: { itemId: "e2e10000-0000-4000-8000-000000000092" },
		});
		expect(asked).toBe(1);
		expect(structured(result)).toMatchObject({
			ok: false,
			outcome: "no_effect",
			error: { code: "consent_required" },
		});
	});

	it("without form support a destructive tool answers confirmation_required", async () => {
		const client = await modernClient();
		const result = await client.callTool({
			name: "remove_meal_plan_entry",
			arguments: { entryId: "e2e10000-0000-4000-8000-000000000093" },
		});
		expect(structured(result)).toMatchObject({
			ok: false,
			outcome: "no_effect",
			error: { code: "confirmation_required", details: { field: "confirm" } },
		});
	});

	it("accepting the form runs the tool", async () => {
		const client = await modernClient(() => ({
			action: "accept",
			content: { confirm: true },
		}));
		const result = await client.callTool({
			name: "clear_nutrition_match",
			arguments: { name: "E2E never remembered" },
		});
		// It ran: nothing was remembered for this name, so not_found, not a
		// consent or confirm error.
		expect(structured(result)).toMatchObject({
			ok: false,
			error: { code: "not_found" },
		});
	});

	it("confirm:true skips the form", async () => {
		let asked = 0;
		const client = await modernClient(() => {
			asked++;
			return { action: "decline" };
		});
		const result = await client.callTool({
			name: "clear_nutrition_match",
			arguments: { name: "E2E never remembered", confirm: true },
		});
		expect(asked).toBe(0);
		expect(structured(result)).toMatchObject({
			error: { code: "not_found" },
		});
	});
});
