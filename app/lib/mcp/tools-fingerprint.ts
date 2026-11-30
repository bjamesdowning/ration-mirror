/**
 * Fingerprint of the MCP `tools/list` reply (1.11.49 live-check gap 1).
 *
 * The server is stateless (one McpServer per request), so it cannot push
 * `notifications/tools/list_changed` across a deploy, although it declares
 * `tools.listChanged`. A client that cached an older tools/list keeps sending
 * old shapes. `get_context.versions.toolsList` and the server card's
 * `toolsListFingerprint` let a client (or a person) see that its cached list
 * is stale: if the fingerprint differs from the one it cached, list again.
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

/** Short SHA-256 of the tool names, titles, descriptions and schemas, in name order. */
export async function fingerprintToolsList(
	tools: readonly ListedTool[],
): Promise<string> {
	const material = [...tools]
		.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
		.map((tool) => ({
			name: tool.name,
			title: tool.title ?? null,
			description: tool.description ?? null,
			inputSchema: tool.inputSchema ?? null,
			outputSchema: tool.outputSchema ?? null,
			annotations: tool.annotations ?? null,
		}));
	const bytes = new TextEncoder().encode(canonicalJson(material));
	const digest = await crypto.subtle.digest("SHA-256", bytes);
	return Array.from(new Uint8Array(digest).slice(0, 8))
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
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

/** Fingerprint for this env's tool list, or null if it cannot be built. */
export async function toolsListFingerprintForEnv(
	env: Cloudflare.Env & { __mcp: McpToolContext },
): Promise<string | null> {
	try {
		return await fingerprintToolsList(await listToolsForEnv(env));
	} catch {
		return null;
	}
}

let anonymousFingerprint: Promise<string | null> | null = null;

/**
 * Fingerprint of the list with no signed-in person (flag-gated tools as off
 * for an anonymous context), cached per isolate. Used by the server card.
 */
export function anonymousToolsListFingerprint(
	env: Cloudflare.Env,
): Promise<string | null> {
	if (!anonymousFingerprint) {
		const pending = toolsListFingerprintForEnv({
			...env,
			__mcp: {} as McpToolContext,
		});
		anonymousFingerprint = pending;
		// Do not keep a failure for the life of the isolate.
		void pending.then((value) => {
			if (value == null && anonymousFingerprint === pending) {
				anonymousFingerprint = null;
			}
		});
	}
	return anonymousFingerprint;
}
