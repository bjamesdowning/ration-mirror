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
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type {
	JsonSchemaValidator,
	jsonSchemaValidator,
} from "@modelcontextprotocol/sdk/validation/types.js";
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

const PASS_THROUGH_VALIDATOR: jsonSchemaValidator = {
	getValidator<T>(): JsonSchemaValidator<T> {
		return (input) => ({
			valid: true,
			data: input as T,
			errorMessage: undefined,
		});
	},
};

/** The tools/list reply this env would get, read through a real MCP client. */
export async function listToolsForEnv(
	env: Cloudflare.Env & { __mcp: McpToolContext },
): Promise<ListedTool[]> {
	const server = new McpServer({ name: "Ration MCP", version: "fingerprint" });
	await registerTools(server, env);
	const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
	await server.connect(serverSide);
	// The default validator compiles output schemas with Ajv (`new Function`),
	// which workerd refuses. The fingerprint only reads the list, so it skips
	// validation.
	const client = new Client(
		{ name: "ration-fingerprint", version: "0" },
		{ jsonSchemaValidator: PASS_THROUGH_VALIDATOR },
	);
	try {
		await client.connect(clientSide);
		const { tools } = await client.listTools();
		return tools;
	} finally {
		await client.close();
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
