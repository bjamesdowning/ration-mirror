// First import. See workers/zod-init.ts. Do not reorder.
import "./zod-init";
import {
	isLegacyRequest,
	McpServer,
	type McpServerFactory,
} from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import {
	AGENT_DISCOVERY_LINK_HEADER,
	AI_CATALOG_MEDIA_TYPE,
	buildAiCatalog,
	buildMcpProtectedResourceMetadata,
	buildMcpServerCard,
	buildSep2127ServerCard,
	MCP_SERVER_CARD_MEDIA_TYPE,
	MCP_SERVER_CARD_SUFFIX,
} from "../app/lib/agent-readiness";
import type { McpToolContext } from "../app/lib/mcp/auth";
import { authenticateMcp, MCP_AUTH_ERRORS } from "../app/lib/mcp/auth";
import {
	MCP_CACHE_HINTS,
	MCP_DISCOVER_CAPABILITIES,
} from "../app/lib/mcp/constants";
import {
	MCP_SERVER_DISPLAY,
	MCP_SERVER_INSTRUCTIONS,
	MCP_SERVER_NAME,
} from "../app/lib/mcp/guide";
import { registerTools } from "../app/lib/mcp/tools";
import { anonymousToolsListFingerprint } from "../app/lib/mcp/tools-fingerprint";
import {
	enforceMcpRequestLimits,
	resolveMcpClientIp,
} from "../app/lib/mcp/transport.server";
import {
	MCP_CORS_HEADERS,
	sanitizeMcpHandlerResponse,
	withMcpCors,
} from "../app/lib/mcp/worker-response.server";
import {
	buildMcpWwwAuthenticate,
	resolveAuthorizationServerIssuer,
	resolveMcpResourceAudience,
} from "../app/lib/oauth.constants";
import { logMcpOAuthVerifyFailure } from "../app/lib/oauth-telemetry.server";
import { fetchLogContext, runWithOpsEnv } from "../app/lib/ops-context.server";
import { checkRateLimit } from "../app/lib/rate-limiter.server";
import { MCP_SERVER_VERSION } from "../app/lib/version";

const MCP_SERVER_CARD_PATH = "/.well-known/mcp/server-card.json";
/** SEP-2127 card: the streamable-HTTP URL plus `/server-card` (#24). */
const SEP2127_SERVER_CARD_PATH = `/mcp${MCP_SERVER_CARD_SUFFIX}`;
const AI_CATALOG_PATH = "/.well-known/ai-catalog.json";

/** A public discovery document: CORS for browsers, cached for an hour. */
function discoveryDocument(body: unknown, contentType: string): Response {
	return withMcpCors(
		new Response(JSON.stringify(body), {
			headers: {
				...MCP_CORS_HEADERS,
				"Content-Type": contentType,
				"Cache-Control": "public, max-age=3600",
			},
		}),
	);
}

/** Main-app URL for this MCP host (mcp.example.com -> example.com). */
function appOriginRequest(url: URL): Request {
	const app = new URL(url.toString());
	app.hostname = app.hostname.replace(/^mcp\./, "");
	return new Request(app.toString());
}

const PROTECTED_RESOURCE_PATHS = new Set([
	"/.well-known/oauth-protected-resource",
	"/.well-known/oauth-protected-resource/mcp",
]);

/**
 * Runtime guard against silent SDK incompatibilities. tool-surface.ts and
 * tool-runtime.ts rely on these SDK 2.x members (handler-side argument checks,
 * #17; the sorted, compact tools/list, #18/#21). If an upgrade removes one,
 * fail loudly at boot, not at the first tool call.
 */
function assertCompatibleMcpServer(server: unknown): void {
	const s = server as Record<string, unknown> | null;
	if (!s || typeof s !== "object") {
		throw new Error("MCP SDK guard: server is not an object");
	}
	for (const sym of [
		"registerTool",
		"registerResource",
		"registerPrompt",
		"validateToolInput",
	] as const) {
		if (typeof s[sym] !== "function") {
			throw new Error(
				`MCP SDK guard: server.${sym} is missing — SDK upgrade likely broke compatibility`,
			);
		}
	}
	const lowLevel = s.server as Record<string, unknown> | undefined;
	if (typeof lowLevel?.setRequestHandler !== "function") {
		throw new Error(
			"MCP SDK guard: server.server.setRequestHandler is missing — SDK upgrade likely broke compatibility",
		);
	}
}

const SERVER_INFO = {
	name: MCP_SERVER_NAME,
	version: MCP_SERVER_VERSION,
	...MCP_SERVER_DISPLAY,
};

/** Same instructions and 2026-07-28 cache hints for both servers. */
const SERVER_OPTIONS = {
	instructions: MCP_SERVER_INSTRUCTIONS,
	cacheHints: MCP_CACHE_HINTS,
};

async function createServer(env: Cloudflare.Env & { __mcp: McpToolContext }) {
	const server = new McpServer(SERVER_INFO, SERVER_OPTIONS);

	assertCompatibleMcpServer(server);
	await registerTools(server, env);

	return server;
}

/** Answers `server/discover` only: no tools, resources or prompts. */
function createDiscoverServer(): McpServer {
	const server = new McpServer(SERVER_INFO, SERVER_OPTIONS);
	server.server.registerCapabilities(MCP_DISCOVER_CAPABILITIES);
	return server;
}

/**
 * True only for a 2026-07-28 `server/discover`: a POST whose body is one
 * JSON-RPC object (not a batch) with that method, carrying the per-request
 * envelope. A claim-less or batched discover is not one; it needs credentials
 * like everything else.
 */
async function isModernDiscover(request: Request): Promise<boolean> {
	if (request.method !== "POST") return false;
	let body: unknown;
	try {
		body = JSON.parse(await request.clone().text());
	} catch {
		return false;
	}
	if (!body || typeof body !== "object" || Array.isArray(body)) return false;
	if ((body as { method?: unknown }).method !== "server/discover") return false;
	// The SDK types Request from lib.dom; the Workers Request is the same at
	// runtime.
	const probe = request.clone() as unknown as Parameters<
		typeof isLegacyRequest
	>[0];
	return !(await isLegacyRequest(probe, body));
}

/**
 * Stateless MCP over HTTP for both protocol eras. 2026-07-28 requests are
 * served on the modern path; 2025-era requests (initialize, then calls with
 * no envelope) get a fresh server per request on the stateless legacy path,
 * which answers GET and DELETE with 405 as before. Origin checks stay off
 * here: browser clients (claude.ai, chatgpt.com) send an Origin, and access
 * is decided by the bearer credential checked before this runs.
 */
function mcpHandler(factory: McpServerFactory) {
	return createMcpHandler(factory, {
		route: "/mcp",
		legacy: "stateless",
		allowedOriginHostnames: "*",
	});
}

export default {
	async fetch(
		request: Request,
		env: Cloudflare.Env,
		ctx: ExecutionContext,
	): Promise<Response> {
		return runWithOpsEnv(
			env,
			async () => {
				const url = new URL(request.url);

				if (PROTECTED_RESOURCE_PATHS.has(url.pathname)) {
					const issuer = resolveAuthorizationServerIssuer(env);
					const metadata = buildMcpProtectedResourceMetadata(request, issuer);
					return withMcpCors(
						Response.json(metadata, {
							headers: {
								...MCP_CORS_HEADERS,
								"Cache-Control": "public, max-age=3600",
							},
						}),
					);
				}

				if (url.pathname === SEP2127_SERVER_CARD_PATH) {
					return discoveryDocument(
						buildSep2127ServerCard(request),
						MCP_SERVER_CARD_MEDIA_TYPE,
					);
				}

				if (url.pathname === AI_CATALOG_PATH) {
					return discoveryDocument(
						buildAiCatalog(request),
						AI_CATALOG_MEDIA_TYPE,
					);
				}

				if (url.pathname === MCP_SERVER_CARD_PATH) {
					// Same document as the main app's /.well-known/mcp/server-card.json.
					return withMcpCors(
						Response.json(
							buildMcpServerCard(appOriginRequest(url), {
								toolsListFingerprint: await anonymousToolsListFingerprint(env),
							}),
							{
								headers: {
									...MCP_CORS_HEADERS,
									"Cache-Control": "public, max-age=3600",
								},
							},
						),
					);
				}

				if (url.pathname !== "/mcp") {
					return new Response("Not Found", { status: 404 });
				}

				if (request.method === "OPTIONS") {
					return withMcpCors(
						new Response(null, {
							status: 204,
							headers: {
								...MCP_CORS_HEADERS,
								"Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
								"Access-Control-Allow-Headers":
									"Content-Type, Accept, Authorization, mcp-session-id, MCP-Protocol-Version, Mcp-Method, Mcp-Name",
								"Access-Control-Max-Age": "86400",
							},
						}),
					);
				}

				try {
					const clientIp = resolveMcpClientIp(request);
					const limitResponse = await enforceMcpRequestLimits(request);
					if (limitResponse) {
						return withMcpCors(limitResponse);
					}

					const httpRl = await checkRateLimit(
						env.RATION_KV,
						"mcp_http",
						clientIp,
					);
					if (!httpRl.allowed) {
						return withMcpCors(
							Response.json(
								{ error: "Too many requests" },
								{
									status: 429,
									headers: {
										"Retry-After": String(httpRl.retryAfter ?? 60),
									},
								},
							),
						);
					}

					let rawResponse: Response;
					if (await isModernDiscover(request)) {
						// 2026-07-28 discovery needs no credentials and reveals no
						// tools: name, version, instructions and capabilities only.
						rawResponse = await mcpHandler(createDiscoverServer)(
							request,
							env,
							ctx,
						);
					} else {
						const mcpCtx = await authenticateMcp(env, request);

						const envWithCtx = {
							...env,
							__mcp: mcpCtx,
						};

						// A new server instance per request (CVE requirement).
						rawResponse = await mcpHandler(() => createServer(envWithCtx))(
							request,
							envWithCtx,
							ctx,
						);
					}
					const response = await sanitizeMcpHandlerResponse(rawResponse);
					// Attach discovery Link header so any client that hits /mcp without
					// reading discovery first can still find the server card and protected-
					// resource metadata.
					const newHeaders = new Headers(response.headers);
					newHeaders.set("Link", AGENT_DISCOVERY_LINK_HEADER);
					for (const [key, value] of Object.entries(MCP_CORS_HEADERS)) {
						newHeaders.set(key, value);
					}
					return new Response(response.body, {
						status: response.status,
						statusText: response.statusText,
						headers: newHeaders,
					});
				} catch (error) {
					const isAuthError =
						error instanceof Error && MCP_AUTH_ERRORS.has(error.message);
					const status = isAuthError ? 401 : 500;
					const message = isAuthError ? error.message : "Internal Server Error";
					if (isAuthError) {
						logMcpOAuthVerifyFailure({ errorCode: message });
					}
					const audience = resolveMcpResourceAudience(env);
					const resourceOrigin = audience.replace(/\/mcp$/, "");
					const wwwAuth = buildMcpWwwAuthenticate(resourceOrigin, {
						error: "invalid_token",
						errorDescription:
							"OAuth access token missing, expired, or revoked. Refresh with offline_access or reconnect.",
					});
					return withMcpCors(
						Response.json(
							{ error: message },
							isAuthError
								? { status, headers: { "WWW-Authenticate": wwwAuth } }
								: { status },
						),
					);
				}
			},
			fetchLogContext(request, "ration-mcp"),
		);
	},
} satisfies ExportedHandler<Cloudflare.Env>;
