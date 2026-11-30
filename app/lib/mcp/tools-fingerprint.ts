/**
 * Fingerprint of the published MCP `tools/list` (1.11.49 live-check gap 1;
 * v1.13.1 finding 1).
 *
 * The server is stateless (one McpServer per request), so it cannot push
 * `notifications/tools/list_changed` across a deploy, although it declares
 * `tools.listChanged`. `get_context.versions.toolsList` and the server
 * card's `toolsList.fingerprint` carry TOOLS_LIST_HASH: if it differs from
 * the one a client cached, it lists tools again.
 *
 * TOOLS_LIST_HASH is fixed at build time (tools-list-hash.ts) from the full
 * published list with flags off and with every flag on, plus the server
 * version, so a release that changes replies but not schemas (1.13.0) still
 * moves it. tools-fingerprint.test.ts fails when the list changes and the
 * constant does not.
 */
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import type { McpToolContext } from "./auth";
import { registerTools } from "./tools";

type ListedTool = {
	name: string;
	title?: string;
	description?: string;
	inputSchema?: unknown;
	outputSchema?: unknown;
	annotations?: unknown;
};

/** JSON with object keys sorted, so equal content hashes equally. */
function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (value && typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>)
			.filter(([, v]) => v !== undefined)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
		return `{${entries
			.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`)
			.join(",")}}`;
	}
	return JSON.stringify(value ?? null);
}

/** Tool names, titles, descriptions, schemas and annotations, in name order. */
function listMaterial(tools: readonly ListedTool[]) {
	return [...tools]
		.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
		.map((tool) => ({
			name: tool.name,
			title: tool.title ?? null,
			description: tool.description ?? null,
			inputSchema: tool.inputSchema ?? null,
			outputSchema: tool.outputSchema ?? null,
			annotations: tool.annotations ?? null,
		}));
}

async function shortSha256(value: unknown): Promise<string> {
	const bytes = new TextEncoder().encode(canonicalJson(value));
	const digest = await crypto.subtle.digest("SHA-256", bytes);
	return Array.from(new Uint8Array(digest).slice(0, 8))
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
}

/** Short SHA-256 of one tools/list (key order and tool order ignored). */
export async function fingerprintToolsList(
	tools: readonly ListedTool[],
): Promise<string> {
	return shortSha256(listMaterial(tools));
}

/**
 * The value TOOLS_LIST_HASH must hold: both published lists (flags off, all
 * flags on) and the server version.
 */
export async function publishedToolsListHash(input: {
	flagsOff: readonly ListedTool[];
	flagsOn: readonly ListedTool[];
	serverVersion: string;
}): Promise<string> {
	return shortSha256({
		serverVersion: input.serverVersion,
		flagsOff: listMaterial(input.flagsOff),
		flagsOn: listMaterial(input.flagsOn),
	});
}

type RpcReply = {
	id?: number | string;
	result?: { tools?: ListedTool[] };
	error?: { message: string };
};

/**
 * The tools/list reply this env would get: a real server answering a
 * 2025-era `initialize` + `tools/list` over an in-memory transport, so the
 * list passes through the same wire encoding a client sees. Raw JSON-RPC, not
 * an SDK client: the client package is a test-only dependency, and its
 * default output-schema validator compiles with `new Function`, which workerd
 * refuses.
 */
export async function listToolsForEnv(
	env: Cloudflare.Env & { __mcp: McpToolContext },
): Promise<ListedTool[]> {
	const server = new McpServer({ name: "Ration MCP", version: "fingerprint" });
	await registerTools(server, env);
	const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
	await server.connect(serverSide);
	const waiting = new Map<number, (reply: RpcReply) => void>();
	clientSide.onmessage = (message) => {
		const reply = message as RpcReply;
		if (typeof reply.id === "number") waiting.get(reply.id)?.(reply);
	};
	await clientSide.start();
	const request = (
		id: number,
		method: string,
		params: Record<string, unknown>,
	) =>
		new Promise<RpcReply>((resolve) => {
			waiting.set(id, resolve);
			void clientSide.send({ jsonrpc: "2.0", id, method, params });
		});
	try {
		await request(1, "initialize", {
			protocolVersion: "2025-06-18",
			capabilities: {},
			clientInfo: { name: "ration-fingerprint", version: "0" },
		});
		await clientSide.send({
			jsonrpc: "2.0",
			method: "notifications/initialized",
		});
		const reply = await request(2, "tools/list", {});
		if (!reply.result?.tools) {
			throw new Error(reply.error?.message ?? "tools/list failed");
		}
		return reply.result.tools;
	} finally {
		await server.close();
	}
}
