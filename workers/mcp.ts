// First import. See workers/zod-init.ts. Do not reorder.
import "./zod-init";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createMcpHandler } from "agents/mcp";
import {
	AGENT_DISCOVERY_LINK_HEADER,
	buildMcpProtectedResourceMetadata,
	buildMcpServerCard,
} from "../app/lib/agent-readiness";
import type { McpToolContext } from "../app/lib/mcp/auth";
import { authenticateMcp, MCP_AUTH_ERRORS } from "../app/lib/mcp/auth";
import {
	MCP_SERVER_DISPLAY,
	MCP_SERVER_INSTRUCTIONS,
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
 * Runtime guard against silent SDK incompatibilities. The cast in `createServer`
 * bridges two distinct copies of `@modelcontextprotocol/sdk` (one bundled by
 * `agents/mcp`, one in this project). If a future SDK upgrade removes any of
 * these symbols we want to fail loudly at boot, not at first tool call.
 */
function assertCompatibleMcpServer(server: unknown): asserts server is {
	tool: unknown;
	resource: unknown;
	prompt: unknown;
	validateToolInput: unknown;
} {
	const s = server as Record<string, unknown> | null;
	if (!s || typeof s !== "object") {
		throw new Error("MCP SDK guard: server is not an object");
	}
	// tool-surface.ts relies on these SDK internals (handler-side argument
	// checks, #17) and on the low-level server (sorted tools/list, #18/#21).
	for (const sym of [
		"tool",
		"resource",
		"prompt",
		"validateToolInput",
	] as const) {
		if (typeof s[sym] !== "function") {
			throw new Error(
				`MCP SDK guard: server.${sym} is missing — SDK upgrade likely broke compatibility`,
			);
		}
	}
}

async function createServer(env: Cloudflare.Env & { __mcp: McpToolContext }) {
	const server = new McpServer(
		{ name: "Ration MCP", version: MCP_SERVER_VERSION, ...MCP_SERVER_DISPLAY },
		{ instructions: MCP_SERVER_INSTRUCTIONS },
	);

	assertCompatibleMcpServer(server);
	await registerTools(server, env);

	return server;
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
									"Content-Type, Accept, Authorization, mcp-session-id, MCP-Protocol-Version",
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

					const mcpCtx = await authenticateMcp(env, request);

					const envWithCtx = {
						...env,
						__mcp: mcpCtx,
					};

					// Create a new strict server instance per request (CVE requirement)
					const server = await createServer(envWithCtx);

					// Standard stateless MCP handler. Cast needed: agents bundles its own
					// @modelcontextprotocol/sdk; our McpServer is from the project's SDK —
					// structurally compatible (validated by assertCompatibleMcpServer above)
					// but distinct type identities.
					const handler = createMcpHandler(
						server as unknown as Parameters<typeof createMcpHandler>[0],
						{ route: "/mcp" },
					);

					const rawResponse = await handler(request, envWithCtx, ctx);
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
