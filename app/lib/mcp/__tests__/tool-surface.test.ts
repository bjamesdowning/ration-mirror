/**
 * Phase 5 tool surface (#17, #18, #21, Chef 1.12.0 item 5): what an MCP
 * client sees from tools/list and from a bad call, read through a real
 * client so it matches the wire.
 */
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import {
	buildMcpServerCard,
	MCP_ALL_TOOL_NAMES,
	MCP_TOOL_GROUPS,
} from "~/lib/agent-readiness";
import { FLAG_REGISTRY } from "~/lib/feature-flags/registry";
import { MCP_GUIDE_MARKDOWN, MCP_SERVER_INSTRUCTIONS } from "../guide";
import { registerTools } from "../tools";
import { listToolsForEnv } from "../tools-fingerprint";

const allOn = {
	FLAGS: { getBooleanValue: async () => true },
	__mcp: {},
} as never;
const allOff = {
	FLAGS: { getBooleanValue: async () => false },
	__mcp: {},
} as never;

vi.mock("~/lib/rate-limiter.server", async (importOriginal) => ({
	...(await importOriginal<typeof import("~/lib/rate-limiter.server")>()),
	checkRateLimit: vi.fn().mockResolvedValue({
		allowed: true,
		remaining: 10,
		resetAt: 0,
	}),
}));

/** A signed-in caller with full access, for calls that reach a handler. */
const signedIn = {
	FLAGS: { getBooleanValue: async () => false },
	__mcp: {
		scopes: ["mcp"],
		organizationId: "org-1",
		userId: "user-1",
		apiKeyId: "key-1",
	},
} as never;

const bytes = (value: unknown) =>
	new TextEncoder().encode(JSON.stringify(value)).length;

async function connectedClient(env: never) {
	const server = new McpServer(
		{ name: "Ration MCP", version: "test" },
		{ instructions: MCP_SERVER_INSTRUCTIONS },
	);
	await registerTools(server, env);
	const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
	await server.connect(serverSide);
	const client = new Client({ name: "surface-test", version: "0" });
	await client.connect(clientSide);
	return client;
}

describe("tools/list (#18, #21)", () => {
	it("stays under 50 KB for a caller with no features on", async () => {
		const tools = await listToolsForEnv(allOff);
		expect(bytes({ tools })).toBeLessThan(50 * 1024);
	});

	it("stays under 64 KB with every feature on (was 145 KB on 1.12.0)", async () => {
		const tools = await listToolsForEnv(allOn);
		expect(bytes({ tools })).toBeLessThan(64 * 1024);
	});

	it("is sorted by name and every tool has a title", async () => {
		const tools = await listToolsForEnv(allOn);
		const names = tools.map((tool) => tool.name);
		expect(names).toEqual([...names].sort());
		for (const tool of tools) {
			expect(tool.title, tool.name).toBeTruthy();
		}
	});

	it("hides tools the caller cannot use, but they stay callable", async () => {
		const off = (await listToolsForEnv(allOff)).map((tool) => tool.name);
		expect(off).not.toContain("list_supply_lists");
		expect(off).not.toContain("set_nutrition_goal");
		const on = (await listToolsForEnv(allOn)).map((tool) => tool.name);
		expect(on).toContain("list_supply_lists");
		expect(on).toContain("set_nutrition_goal");
		// Superseded by cook_manifest_entries / Daily Fuel when those are on.
		expect(on).not.toContain("consume_manifest_entries");
		expect(on).not.toContain("propose_food_log");
	});

	it("never names a feature flag or internal word in a description", async () => {
		const flagKeys = Object.keys(FLAG_REGISTRY);
		const tools = await listToolsForEnv(allOn);
		for (const tool of tools) {
			const text = JSON.stringify([tool.description, tool.inputSchema]);
			for (const key of flagKeys) {
				expect(text, `${tool.name} names ${key}`).not.toContain(key);
			}
			expect(text, tool.name).not.toMatch(/\biOS\b|feature flag/i);
		}
	});

	it("uses the glossary words in descriptions (#20, terminology.mdc)", async () => {
		const banned =
			/\b(pantry|inventory|grocery|groceries|recipes?|diary|intakes?|food log|personal log|meal plan|shopping list|dashboard|plate-up)\b/i;
		const tools = await listToolsForEnv(allOn);
		for (const tool of tools) {
			// Identifiers (snake_case, camelCase), `code` and URIs are names, not words.
			const prose = (tool.description ?? "")
				.replace(/`[^`]*`/g, " ")
				.replace(/\b[a-z]+:\/\/\S+/gi, " ")
				.replace(/\b\w*_\w*\b/g, " ")
				.replace(/\b[a-z]+[A-Z]\w*\b/g, " ");
			expect(prose, tool.name).not.toMatch(banned);
		}
	});

	it("publishes an outputSchema only where a tool defines its own", async () => {
		const tools = await listToolsForEnv(allOn);
		const withSchema = tools.filter((tool) => tool.outputSchema).length;
		// 1.12.0 attached one generic envelope schema to every tool.
		expect(withSchema).toBeLessThan(tools.length / 4);
	});
});

describe("server instructions and guide (#21)", () => {
	it("sends instructions on initialize and lists the guide resource", async () => {
		const client = await connectedClient(allOff);
		try {
			expect(client.getInstructions()).toBe(MCP_SERVER_INSTRUCTIONS);
			expect(MCP_SERVER_INSTRUCTIONS).toContain("get_context");
			expect(MCP_SERVER_INSTRUCTIONS).toContain("ration://guide");
			expect(MCP_GUIDE_MARKDOWN).toContain("carbsG");
		} finally {
			await client.close();
		}
	});
});

describe("ration://guide reads (Chef 1.12.1 F9)", () => {
	it("is listed and returns the guide text", async () => {
		const client = await connectedClient(allOff);
		try {
			const { resources } = await client.listResources();
			expect(resources.map((r) => r.uri)).toContain("ration://guide");
			const read = await client.readResource({ uri: "ration://guide" });
			const text = read.contents
				.map((c) => ("text" in c ? String(c.text) : ""))
				.join("");
			expect(text).toBe(MCP_GUIDE_MARKDOWN);
		} finally {
			await client.close();
		}
	});
});

describe("stale tool lists (Chef 1.12.1 F8)", () => {
	it("instructions, guide and get_context point at versions.toolsList", async () => {
		expect(MCP_SERVER_INSTRUCTIONS).toContain("get_context.versions.toolsList");
		expect(MCP_SERVER_INSTRUCTIONS).toMatch(/list tools again/);
		expect(MCP_GUIDE_MARKDOWN).toMatch(
			/earlier session[\s\S]*get_context\.versions\.toolsList/,
		);
		const tools = await listToolsForEnv(allOff);
		const context = tools.find((tool) => tool.name === "get_context");
		expect(context?.description).toMatch(/versions\.toolsList/);
		expect(context?.description).toMatch(/cached/);
	});
});

describe("invalid arguments (#17)", () => {
	it("come back as a tool error naming the field, not a protocol error", async () => {
		const client = await connectedClient(signedIn);
		try {
			const result = await client.callTool({
				name: "add_meal_plan_entry",
				arguments: {
					mealId: "11111111-1111-4111-8111-111111111111",
					date: "29-11-2026",
				},
			});
			expect(result.isError).toBe(true);
			const content = result.content as Array<{ type: string; text: string }>;
			const envelope = JSON.parse(content[0]?.text ?? "{}") as {
				ok: boolean;
				error: { code: string; details: { field: string } };
			};
			expect(envelope.ok).toBe(false);
			expect(envelope.error.code).toBe("invalid_input");
			expect(envelope.error.details.field).toBe("date");
		} finally {
			await client.close();
		}
	});

	it("every destructive tool accepts confirm", async () => {
		const client = await connectedClient(allOff);
		try {
			const tools = await client.listTools();
			const destructive = tools.tools.filter(
				(tool) => tool.annotations?.destructiveHint === true,
			);
			expect(destructive.length).toBeGreaterThan(0);
			for (const tool of destructive) {
				const props = (tool.inputSchema as { properties?: object }).properties;
				expect(props, tool.name).toHaveProperty("confirm");
			}
		} finally {
			await client.close();
		}
	});
});

describe("tool names drift (Chef 1.12.0 item 5, #24)", () => {
	it("MCP_ALL_TOOL_NAMES matches the registry; the card lists no tools", async () => {
		const server = new McpServer({ name: "card", version: "0" });
		await registerTools(server, allOn);
		const registered = Object.keys(
			(server as unknown as { _registeredTools: Record<string, unknown> })
				._registeredTools,
		).sort();
		// #24: the card no longer lists tools; MCP_ALL_TOOL_NAMES (docs,
		// OpenAPI, the capabilities resource) must still match the registry.
		const card = buildMcpServerCard(
			new Request(
				"https://ration.mayutic.com/.well-known/mcp/server-card.json",
			),
		);
		expect(card.capabilities).not.toHaveProperty("tools");
		expect([...MCP_ALL_TOOL_NAMES].sort()).toEqual(registered);
		expect(
			MCP_TOOL_GROUPS.some((g) =>
				(g.tools as readonly string[]).includes("log_diary_food"),
			),
		).toBe(true);
	});

	it("every tool in the fingerprinted (no-features) list is on the card", async () => {
		const listed = (await listToolsForEnv(allOff)).map((tool) => tool.name);
		for (const name of listed) {
			expect(MCP_ALL_TOOL_NAMES, name).toContain(name);
		}
	});
});
