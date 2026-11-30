import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { buildMcpServerCard } from "~/lib/agent-readiness";
import { MCP_SERVER_VERSION } from "../../version";
import { MCP_DISCOVER_CAPABILITIES } from "../constants";
import { registerTools } from "../tools";
import {
	fingerprintToolsList,
	listToolsForEnv,
	publishedToolsListHash,
} from "../tools-fingerprint";
import { TOOLS_LIST_HASH } from "../tools-list-hash";

function envWithFlags(on: boolean) {
	return {
		FLAGS: { getBooleanValue: async () => on },
		__mcp: {},
	} as never;
}
const env = envWithFlags(true);

async function currentHash(serverVersion = MCP_SERVER_VERSION) {
	return publishedToolsListHash({
		flagsOff: await listToolsForEnv(envWithFlags(false)),
		flagsOn: await listToolsForEnv(envWithFlags(true)),
		serverVersion,
	});
}

/**
 * 1.11.49 live-check gap 1: clients kept an old tools/list after a deploy.
 * The server cannot push list_changed across deploys (one stateless server
 * per request), so it declares listChanged and publishes a fingerprint.
 */
describe("tools/list freshness", () => {
	it("declares tools.listChanged on initialize", async () => {
		const server = new McpServer({ name: "cap-test", version: "0" });
		await registerTools(server, env);
		const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
		await server.connect(serverSide);
		const client = new Client({ name: "cap-client", version: "0" });
		await client.connect(clientSide);
		expect(client.getServerCapabilities()?.tools).toMatchObject({
			listChanged: true,
		});
		// The unauthenticated server/discover answer declares the same set.
		expect(client.getServerCapabilities()).toEqual(MCP_DISCOVER_CAPABILITIES);
		await client.close();
	});

	it("TOOLS_LIST_HASH matches the published tools/list (v1.13.1 finding 1)", async () => {
		const expected = await currentHash();
		expect(
			TOOLS_LIST_HASH,
			`tools/list or the version changed: set TOOLS_LIST_HASH in app/lib/mcp/tools-list-hash.ts to "${expected}"`,
		).toBe(expected);
		expect(TOOLS_LIST_HASH).toMatch(/^[0-9a-f]{16}$/);
	});

	it("the hash moves with either flag set and with the version", async () => {
		const off = await listToolsForEnv(envWithFlags(false));
		const on = await listToolsForEnv(envWithFlags(true));
		const base = await publishedToolsListHash({
			flagsOff: off,
			flagsOn: on,
			serverVersion: "1.0.0",
		});
		const reword = (tools: typeof on) =>
			tools.map((tool) =>
				tool.name === "get_context"
					? { ...tool, description: `${tool.description} (v2)` }
					: tool,
			);
		for (const changed of [
			{ flagsOff: reword(off), flagsOn: on, serverVersion: "1.0.0" },
			{ flagsOff: off, flagsOn: reword(on), serverVersion: "1.0.0" },
			{ flagsOff: off, flagsOn: on, serverVersion: "1.0.1" },
		]) {
			expect(await publishedToolsListHash(changed)).not.toBe(base);
		}
		expect(
			await publishedToolsListHash({
				flagsOff: [...off].reverse(),
				flagsOn: [...on].reverse(),
				serverVersion: "1.0.0",
			}),
		).toBe(base);
	});

	it("builds without code generation from strings (Workers)", async () => {
		// workerd refuses `new Function`, which Ajv uses to compile the output
		// schemas a default MCP Client validates. Listing must not depend on
		// it: on 1.12.0's first CI run the fingerprint came back null.
		const original = globalThis.Function;
		globalThis.Function = new Proxy(original, {
			construct() {
				throw new EvalError("Code generation from strings disallowed");
			},
			apply() {
				throw new EvalError("Code generation from strings disallowed");
			},
		});
		try {
			expect(await fingerprintToolsList(await listToolsForEnv(env))).toMatch(
				/^[0-9a-f]{16}$/,
			);
		} finally {
			globalThis.Function = original;
		}
	});

	it("changes when a schema or description changes, not when order does", async () => {
		const tools = await listToolsForEnv(env);
		const base = await fingerprintToolsList(tools);
		expect(await fingerprintToolsList([...tools].reverse())).toBe(base);
		const renamedField = tools.map((tool) =>
			tool.name === "add_cargo_item"
				? { ...tool, inputSchema: { type: "object", properties: {} } }
				: tool,
		);
		expect(await fingerprintToolsList(renamedField)).not.toBe(base);
		const reworded = tools.map((tool) =>
			tool.name === "search_ingredients"
				? { ...tool, description: `${tool.description} (v2)` }
				: tool,
		);
		expect(await fingerprintToolsList(reworded)).not.toBe(base);
	});

	it("the server card carries the fingerprint", async () => {
		const card = buildMcpServerCard(
			new Request(
				"https://ration.mayutic.com/.well-known/mcp/server-card.json",
			),
			{ toolsListFingerprint: TOOLS_LIST_HASH },
		);
		expect(card.toolsList).toEqual({
			fingerprint: TOOLS_LIST_HASH,
			listChanged: true,
		});
	});
});
