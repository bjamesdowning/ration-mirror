import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { buildMcpServerCard } from "~/lib/agent-readiness";
import { MCP_DISCOVER_CAPABILITIES } from "../constants";
import { registerTools } from "../tools";
import {
	fingerprintToolsList,
	listToolsForEnv,
	toolsListFingerprintForEnv,
} from "../tools-fingerprint";

const env = {
	FLAGS: { getBooleanValue: async () => true },
	__mcp: {},
} as never;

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

	it("is a stable 16-hex fingerprint of the real tools/list", async () => {
		const first = await toolsListFingerprintForEnv(env);
		const second = await toolsListFingerprintForEnv(env);
		expect(first).toMatch(/^[0-9a-f]{16}$/);
		expect(second).toBe(first);
		const tools = await listToolsForEnv(env);
		expect(await fingerprintToolsList(tools)).toBe(first);
	});

	it("builds without code generation from strings (Workers)", async () => {
		// workerd refuses `new Function`, which Ajv uses to compile the output
		// schemas a default MCP Client validates. The fingerprint must not
		// depend on it: on 1.12.0's first CI run it came back null.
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
			expect(await toolsListFingerprintForEnv(env)).toMatch(/^[0-9a-f]{16}$/);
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
		const fingerprint = await toolsListFingerprintForEnv(env);
		const card = buildMcpServerCard(
			new Request(
				"https://ration.mayutic.com/.well-known/mcp/server-card.json",
			),
			{ toolsListFingerprint: fingerprint },
		);
		expect(card.toolsList).toEqual({ fingerprint, listChanged: true });
	});
});
