/**
 * The MCP worker end to end through the real SDK v2 handler (#22): 2025-era
 * clients keep today's stateless behaviour, 2026-07-28 clients get the modern
 * path, and only a modern `server/discover` is answered without credentials.
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { MCP_SERVER_VERSION } from "~/lib/version";
import { createMockEnv } from "~/test/helpers/mock-env";
import { MCP_CACHE_HINTS, MCP_DISCOVER_CAPABILITIES } from "../constants";

const authenticateMcp = vi.fn();
/** The confirm tool's handler: records the arguments it ran with. */
const wipeRan = vi.fn();

vi.mock("~/lib/mcp/auth", () => ({
	authenticateMcp,
	MCP_AUTH_ERRORS: new Set([
		"Missing credentials - provide OAuth Bearer token or API key",
		"Invalid API key",
	]),
}));

vi.mock("~/lib/rate-limiter.server", () => ({
	checkRateLimit: vi.fn(async () => ({ allowed: true })),
}));

vi.mock("~/lib/oauth-telemetry.server", () => ({
	logMcpOAuthVerifyFailure: vi.fn(),
}));

vi.mock("~/lib/mcp/tools", async () => {
	const { registerResourcesAndPrompts } = await import("../resources");
	const { finalizeMcpToolSurface, trackMcpTool } = await import(
		"../tool-surface"
	);
	const { defineSharedTool, registerSharedMcpTool } = await import(
		"../tool-runtime"
	);
	const { ok } = await import("../envelope");
	const wipeNote = defineSharedTool({
		name: "wipe_note",
		description: "Wipe a note for good. Destructive: pass confirm:true.",
		inputSchema: z.object({ note: z.string(), confirm: z.boolean() }),
		scopes: ["mcp:read"],
		rateLimitCategory: "mcp_list",
		audit: false,
		destructiveHint: true,
		handler: async (_ctx, args) => {
			if (!args.confirm) {
				const { err } = await import("../envelope");
				return err("wipe_note", "invalid_input", "Pass confirm:true.", {
					details: { field: "confirm" },
				});
			}
			wipeRan(args);
			return ok("wipe_note", { wiped: args.note });
		},
	});
	return {
		registerTools: async (server: McpServer, env: unknown) => {
			registerResourcesAndPrompts(server);
			const tool = server.registerTool(
				"echo_note",
				{
					title: "Echo note",
					description: "Echo a note.",
					inputSchema: { note: z.string() },
					annotations: { readOnlyHint: true },
				},
				async ({ note }) => ({
					content: [{ type: "text" as const, text: `note: ${note}` }],
				}),
			);
			trackMcpTool(server, "echo_note", tool);
			registerSharedMcpTool(server, env as never, wipeNote);
			await finalizeMcpToolSurface(server);
		},
	};
});

const mcpWorker = await import("../../../../workers/mcp");

const MODERN = "2026-07-28";
const LEGACY = "2025-06-18";
const URL_MCP = "https://mcp.ration.mayutic.com/mcp";

function env() {
	return {
		...createMockEnv(),
		BETTER_AUTH_URL: "https://ration.mayutic.com",
		MCP_OAUTH_ENABLED: "true",
	} as unknown as Cloudflare.Env;
}

const ctx = {
	waitUntil: () => undefined,
	passThroughOnException: () => undefined,
	props: {},
} as unknown as ExecutionContext;

function envelope(capabilities: Record<string, unknown> = {}) {
	return {
		"io.modelcontextprotocol/protocolVersion": MODERN,
		"io.modelcontextprotocol/clientCapabilities": capabilities,
		"io.modelcontextprotocol/clientInfo": { name: "modern", version: "1" },
	};
}

type Reply = {
	status: number;
	headers: Headers;
	body: Record<string, unknown> | null;
	raw: string;
};

async function send(
	body: unknown,
	headers: Record<string, string> = {},
	method = "POST",
): Promise<Reply> {
	const response = await mcpWorker.default.fetch(
		new Request(URL_MCP, {
			method,
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
				...headers,
			},
			body: method === "POST" ? JSON.stringify(body) : undefined,
		}),
		env(),
		ctx,
	);
	const raw = await response.text();
	const data = raw.match(/^data: (.*)$/m)?.[1] ?? raw;
	let parsed: Record<string, unknown> | null = null;
	try {
		parsed = JSON.parse(data);
	} catch {
		parsed = null;
	}
	return {
		status: response.status,
		headers: response.headers,
		body: parsed,
		raw,
	};
}

const AUTH = { Authorization: "Bearer rtn_live_protocoltest" };

function result(reply: Reply): Record<string, unknown> {
	return (reply.body?.result ?? {}) as Record<string, unknown>;
}

beforeEach(() => {
	wipeRan.mockReset();
	authenticateMcp.mockReset();
	authenticateMcp.mockImplementation(
		async (_env: unknown, request: Request) => {
			if (!request.headers.get("Authorization")) {
				throw new Error(
					"Missing credentials - provide OAuth Bearer token or API key",
				);
			}
			return {
				organizationId: "org-1",
				userId: "user-1",
				apiKeyId: "key-1",
				keyName: "Test",
				keyPrefix: "rtn_test",
				scopes: ["mcp:read"],
				authMethod: "api_key",
			};
		},
	);
});

describe("2025-era clients (stateless legacy lane)", () => {
	const legacy = { ...AUTH, "MCP-Protocol-Version": LEGACY };

	it("initialize returns today's result with no session id", async () => {
		const reply = await send(
			{
				jsonrpc: "2.0",
				id: 1,
				method: "initialize",
				params: {
					protocolVersion: LEGACY,
					capabilities: {},
					clientInfo: { name: "old", version: "1" },
				},
			},
			AUTH,
		);
		expect(reply.status).toBe(200);
		expect(reply.headers.get("mcp-session-id")).toBeNull();
		expect(reply.headers.get("Link")).toBeTruthy();
		const init = result(reply);
		expect(init.protocolVersion).toBe(LEGACY);
		expect(init.serverInfo).toMatchObject({ name: "Ration MCP" });
		expect(init.capabilities).toEqual(MCP_DISCOVER_CAPABILITIES);
		expect(typeof init.instructions).toBe("string");
		expect(init).not.toHaveProperty("resultType");
	});

	it("notifications/initialized is accepted", async () => {
		const reply = await send(
			{ jsonrpc: "2.0", method: "notifications/initialized" },
			legacy,
		);
		expect(reply.status).toBe(202);
	});

	it("tools/list and tools/call keep the 2025 shape (no resultType, no cache hints)", async () => {
		const list = await send(
			{ jsonrpc: "2.0", id: 2, method: "tools/list" },
			{ ...legacy, "mcp-session-id": "stale-session-from-an-old-deploy" },
		);
		expect(list.status).toBe(200);
		expect(
			(result(list).tools as Array<{ name: string }>).map((t) => t.name),
		).toEqual(["echo_note", "wipe_note"]);
		expect(result(list)).not.toHaveProperty("resultType");
		expect(result(list)).not.toHaveProperty("ttlMs");

		const call = await send(
			{
				jsonrpc: "2.0",
				id: 3,
				method: "tools/call",
				params: { name: "echo_note", arguments: { note: "hi" } },
			},
			legacy,
		);
		expect(call.status).toBe(200);
		expect(result(call).content).toEqual([{ type: "text", text: "note: hi" }]);
		expect(result(call)).not.toHaveProperty("resultType");
	});

	it("accepts browser Origins (claude.ai, chatgpt.com)", async () => {
		for (const origin of ["https://claude.ai", "https://chatgpt.com"]) {
			const reply = await send(
				{ jsonrpc: "2.0", id: 4, method: "tools/list" },
				{ ...legacy, Origin: origin },
			);
			expect(reply.status).toBe(200);
		}
	});

	it("GET and DELETE answer 405", async () => {
		expect((await send(null, AUTH, "GET")).status).toBe(405);
		expect(
			(await send(null, { ...AUTH, "mcp-session-id": "x" }, "DELETE")).status,
		).toBe(405);
	});

	it("still needs credentials", async () => {
		const reply = await send({
			jsonrpc: "2.0",
			id: 5,
			method: "initialize",
			params: {
				protocolVersion: LEGACY,
				capabilities: {},
				clientInfo: { name: "old", version: "1" },
			},
		});
		expect(reply.status).toBe(401);
		expect(reply.headers.get("WWW-Authenticate")).toContain("Bearer");
	});

	it("confirm tools never get a form: no confirm:true is invalid_input", async () => {
		const reply = await send(
			{
				jsonrpc: "2.0",
				id: 6,
				method: "tools/call",
				params: { name: "wipe_note", arguments: { note: "a" } },
			},
			legacy,
		);
		expect(reply.status).toBe(200);
		const call = result(reply);
		expect(call).not.toHaveProperty("resultType");
		expect(call).not.toHaveProperty("_meta");
		expect(call.isError).toBe(true);
		expect(
			(call.structuredContent as { error: { code: string } }).error.code,
		).toBe("invalid_input");
		expect(wipeRan).not.toHaveBeenCalled();
	});
});

describe("discovery documents (#24)", () => {
	async function get(path: string) {
		return mcpWorker.default.fetch(
			new Request(`https://mcp.ration.mayutic.com${path}`, {
				headers: { Accept: "application/mcp-server-card+json" },
			}),
			env(),
			ctx,
		);
	}

	it("serves the SEP-2127 card at <mcp url>/server-card without auth", async () => {
		const response = await get("/mcp/server-card");
		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toBe(
			"application/mcp-server-card+json",
		);
		expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
		const card = (await response.json()) as Record<string, unknown>;
		expect(card.$schema).toBe(
			"https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json",
		);
		expect(card.name).toBe("com.mayutic.ration/mcp");
		expect(card.version).toBe(MCP_SERVER_VERSION);
		expect(card.remotes).toEqual([
			{ type: "streamable-http", url: "https://mcp.ration.mayutic.com/mcp" },
		]);
		expect(card).not.toHaveProperty("tools");
		expect(authenticateMcp).not.toHaveBeenCalled();
	});

	it("serves the AI Catalog pointing at the card", async () => {
		const response = await get("/.well-known/ai-catalog.json");
		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toBe(
			"application/ai-catalog+json",
		);
		expect(await response.json()).toEqual({
			specVersion: "1.0",
			entries: [
				{
					identifier: "urn:air:ration.mayutic.com:mcp:ration",
					type: "application/mcp-server-card+json",
					url: "https://mcp.ration.mayutic.com/mcp/server-card",
				},
			],
		});
	});

	it("keeps the old well-known card, with no tool list", async () => {
		const response = await get("/.well-known/mcp/server-card.json");
		expect(response.status).toBe(200);
		const card = (await response.json()) as {
			capabilities: Record<string, unknown>;
		};
		expect(card.capabilities).not.toHaveProperty("tools");
		expect(JSON.stringify(card)).not.toContain("echo_note");
	});
});

describe("2026-07-28 clients (modern lane)", () => {
	const modern = (method: string, name?: string) => ({
		"MCP-Protocol-Version": MODERN,
		"Mcp-Method": method,
		...(name ? { "Mcp-Name": name } : {}),
	});

	it("server/discover works without credentials and lists no tools", async () => {
		const reply = await send(
			{
				jsonrpc: "2.0",
				id: 10,
				method: "server/discover",
				params: { _meta: envelope() },
			},
			modern("server/discover"),
		);
		expect(reply.status).toBe(200);
		expect(authenticateMcp).not.toHaveBeenCalled();
		const discover = result(reply);
		expect(discover.supportedVersions).toContain(MODERN);
		expect(discover.capabilities).toEqual(MCP_DISCOVER_CAPABILITIES);
		expect(discover.resultType).toBe("complete");
		expect(reply.raw).not.toContain("echo_note");
		expect(
			(discover._meta as Record<string, { name: string }>)[
				"io.modelcontextprotocol/serverInfo"
			].name,
		).toBe("Ration MCP");
	});

	it("a batched or envelope-less discover needs credentials", async () => {
		const batched = await send(
			[
				{
					jsonrpc: "2.0",
					id: 11,
					method: "server/discover",
					params: { _meta: envelope() },
				},
			],
			modern("server/discover"),
		);
		expect(batched.status).toBe(401);
		const bare = await send({
			jsonrpc: "2.0",
			id: 12,
			method: "server/discover",
			params: {},
		});
		expect(bare.status).toBe(401);
		expect(authenticateMcp).toHaveBeenCalledTimes(2);
	});

	it("every other method needs credentials", async () => {
		for (const [method, params] of [
			["tools/list", { _meta: envelope() }],
			[
				"tools/call",
				{ name: "echo_note", arguments: { note: "x" }, _meta: envelope() },
			],
			["resources/list", { _meta: envelope() }],
			["prompts/list", { _meta: envelope() }],
		] as const) {
			const reply = await send(
				{ jsonrpc: "2.0", id: 13, method, params },
				modern(method, method === "tools/call" ? "echo_note" : undefined),
			);
			expect(reply.status, method).toBe(401);
			expect(reply.headers.get("WWW-Authenticate"), method).toContain("Bearer");
		}
	});

	it("signed in: tools/list and tools/call carry resultType", async () => {
		const list = await send(
			{
				jsonrpc: "2.0",
				id: 14,
				method: "tools/list",
				params: { _meta: envelope() },
			},
			{ ...AUTH, ...modern("tools/list") },
		);
		expect(list.status).toBe(200);
		expect(result(list).resultType).toBe("complete");
		expect(
			(result(list).tools as Array<{ name: string }>).map((t) => t.name),
		).toEqual(["echo_note", "wipe_note"]);

		const call = await send(
			{
				jsonrpc: "2.0",
				id: 15,
				method: "tools/call",
				params: {
					name: "echo_note",
					arguments: { note: "hey" },
					_meta: envelope(),
				},
			},
			{ ...AUTH, ...modern("tools/call", "echo_note") },
		);
		expect(call.status).toBe(200);
		expect(result(call).resultType).toBe("complete");
		expect(result(call).content).toEqual([{ type: "text", text: "note: hey" }]);
	});

	const callWipe = (
		args: Record<string, unknown>,
		capabilities: Record<string, unknown>,
		inputResponses?: Record<string, unknown>,
	) =>
		send(
			{
				jsonrpc: "2.0",
				id: 20,
				method: "tools/call",
				params: {
					name: "wipe_note",
					arguments: args,
					_meta: envelope(capabilities),
					...(inputResponses ? { inputResponses } : {}),
				},
			},
			{ ...AUTH, ...modern("tools/call", "wipe_note") },
		);
	const FORM = { elicitation: { form: {} } };

	it("cache hints: tools/list, resources and discover", async () => {
		const hint = (r: Record<string, unknown>) => ({
			ttlMs: r.ttlMs,
			cacheScope: r.cacheScope,
		});
		const list = await send(
			{
				jsonrpc: "2.0",
				id: 16,
				method: "tools/list",
				params: { _meta: envelope() },
			},
			{ ...AUTH, ...modern("tools/list") },
		);
		expect(hint(result(list))).toEqual(MCP_CACHE_HINTS["tools/list"]);
		expect(MCP_CACHE_HINTS["tools/list"]).toEqual({
			ttlMs: 300_000,
			cacheScope: "private",
		});
		const resources = await send(
			{
				jsonrpc: "2.0",
				id: 17,
				method: "resources/list",
				params: { _meta: envelope() },
			},
			{ ...AUTH, ...modern("resources/list") },
		);
		expect(hint(result(resources))).toEqual({
			ttlMs: 3_600_000,
			cacheScope: "private",
		});
		const read = await send(
			{
				jsonrpc: "2.0",
				id: 18,
				method: "resources/read",
				params: { uri: "ration://guide", _meta: envelope() },
			},
			{ ...AUTH, ...modern("resources/read", "ration://guide") },
		);
		expect(hint(result(read))).toEqual({
			ttlMs: 3_600_000,
			cacheScope: "private",
		});
		const discover = await send(
			{
				jsonrpc: "2.0",
				id: 19,
				method: "server/discover",
				params: { _meta: envelope() },
			},
			modern("server/discover"),
		);
		expect(hint(result(discover))).toEqual({
			ttlMs: 3_600_000,
			cacheScope: "public",
		});
		const call = await callWipe({ note: "a", confirm: true }, {});
		expect(result(call)).not.toHaveProperty("ttlMs");
	});

	it("tools/call carries the lean serverInfo _meta", async () => {
		const call = result(await callWipe({ note: "a", confirm: true }, {}));
		expect(call.resultType).toBe("complete");
		expect(call._meta).toEqual({
			"io.modelcontextprotocol/serverInfo": {
				name: "Ration MCP",
				version: MCP_SERVER_VERSION,
			},
		});
	});

	it("confirm tool without elicitation: invalid_input as before", async () => {
		const call = result(await callWipe({ note: "a" }, {}));
		expect(call.resultType).toBe("complete");
		expect(
			(call.structuredContent as { error: { code: string } }).error.code,
		).toBe("invalid_input");
		expect(wipeRan).not.toHaveBeenCalled();
	});

	it("confirm tool with form elicitation asks, then runs on accept", async () => {
		const ask = result(await callWipe({ note: "a" }, FORM));
		expect(ask.resultType).toBe("input_required");
		const form = (
			ask.inputRequests as Record<
				string,
				{ method: string; params: Record<string, unknown> }
			>
		).confirm;
		expect(form.method).toBe("elicitation/create");
		expect(form.params.mode).toBe("form");
		expect(form.params.requestedSchema).toMatchObject({
			required: ["confirm"],
		});
		expect(wipeRan).not.toHaveBeenCalled();

		const accepted = result(
			await callWipe({ note: "a" }, FORM, {
				confirm: { action: "accept", content: { confirm: true } },
			}),
		);
		expect(accepted.resultType).toBe("complete");
		expect(accepted.isError).toBe(false);
		expect(wipeRan).toHaveBeenCalledWith({ note: "a", confirm: true });
	});

	it("an empty elicitation capability means form mode", async () => {
		const ask = result(await callWipe({ note: "a" }, { elicitation: {} }));
		expect(ask.resultType).toBe("input_required");
		const urlOnly = result(
			await callWipe({ note: "a" }, { elicitation: { url: {} } }),
		);
		expect(urlOnly.resultType).toBe("complete");
	});

	it("decline, cancel or an unticked box changes nothing", async () => {
		for (const response of [
			{ action: "decline" },
			{ action: "cancel" },
			{ action: "accept", content: { confirm: false } },
		]) {
			const call = result(
				await callWipe({ note: "a" }, FORM, { confirm: response }),
			);
			expect(call.resultType).toBe("complete");
			const envelopeBody = call.structuredContent as {
				error: { code: string };
				outcome: string;
			};
			expect(envelopeBody.error.code).toBe("consent_required");
			expect(envelopeBody.outcome).toBe("no_effect");
		}
		expect(wipeRan).not.toHaveBeenCalled();
	});

	it("confirm:true skips the form", async () => {
		const call = result(await callWipe({ note: "a", confirm: true }, FORM));
		expect(call.resultType).toBe("complete");
		expect(wipeRan).toHaveBeenCalledTimes(1);
	});

	it("CORS preflight allows the 2026 routing headers", async () => {
		const response = await mcpWorker.default.fetch(
			new Request(URL_MCP, { method: "OPTIONS" }),
			env(),
			ctx,
		);
		const allowed = response.headers.get("Access-Control-Allow-Headers") ?? "";
		expect(allowed).toContain("Mcp-Method");
		expect(allowed).toContain("Mcp-Name");
		expect(allowed).toContain("MCP-Protocol-Version");
	});
});
