/**
 * #23 Client ID Metadata Documents end to end: real Better Auth on SQLite
 * with every drizzle migration, an in-memory KV and a stubbed network.
 */
import { makeSignature } from "better-auth/crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryKV } from "~/test/helpers/memory-kv";
import { createMigratedSqliteD1 } from "~/test/helpers/migrated-sqlite-d1";
import { createMockEnv } from "~/test/helpers/mock-env";

const logInfo = vi.hoisted(() => vi.fn());
const logWarn = vi.hoisted(() => vi.fn());
vi.mock("~/lib/logging.server", async (importOriginal) => {
	const actual = await importOriginal<typeof import("~/lib/logging.server")>();
	return {
		...actual,
		log: { ...actual.log, info: logInfo, warn: logWarn, error: vi.fn() },
	};
});

const { createAuth } = await import("~/lib/auth.server");
const { authenticateMcp } = await import("~/lib/mcp/auth");
const { withDefaultMcpResourceOnTokenExchange } = await import(
	"~/lib/oauth-auth-prepare.server"
);
const { pruneUnconsentedOAuthClients } = await import(
	"~/lib/oauth-client-prune.server"
);
const { resetRateLimit } = await import("~/lib/rate-limiter.server");

const BASE = "http://localhost:5173";
const SECRET = "test-secret-for-oauth-23-integration-0123456789";
const USER = "user-cimd";
const ORG = "org-cimd";
const SESSION_TOKEN = "session-token-cimd-0123456789";
const VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r7wW1gFWFOEjXk";
const CHALLENGE = "bwWFMyPfdG9qreDhH2lmftFx_dFeLDalzcT1gb_j68g";

const VSCODE_ID = "https://vscode.dev/oauth/client-metadata.json";
const VSCODE_DOC = {
	client_name: "Visual Studio Code",
	logo_uri: "https://code.visualstudio.com/assets/branding/code-stable.png",
	grant_types: [
		"authorization_code",
		"refresh_token",
		"urn:ietf:params:oauth:grant-type:device_code",
	],
	response_types: ["code"],
	token_endpoint_auth_method: "none",
	application_type: "native",
	client_id: VSCODE_ID,
	client_uri: "https://vscode.dev/product",
	redirect_uris: ["http://127.0.0.1:33418/", "https://vscode.dev/redirect"],
};
const CLAUDE_ID = "https://claude.ai/oauth/claude-code-client-metadata";
const CLAUDE_DOC = {
	client_id: CLAUDE_ID,
	client_name: "Claude Code",
	client_uri: "https://claude.ai",
	redirect_uris: ["http://localhost/callback", "http://127.0.0.1/callback"],
	grant_types: ["authorization_code", "refresh_token"],
	response_types: ["code"],
	token_endpoint_auth_method: "none",
};

type Sqlite = ReturnType<typeof createMigratedSqliteD1>["sqlite"];
let sqlite: Sqlite;
let env: Cloudflare.Env;
let docs: Map<string, () => Response>;
let fetchCalls: string[];
let auth: ReturnType<typeof createAuth>;

/** Memory KV that also exposes its store so a test can expire cache entries. */
function memoryKv() {
	const { kv, store } = createMemoryKV();
	return Object.assign(kv, { store });
}

function jsonResponse(body: unknown, headers: Record<string, string> = {}) {
	return new Response(JSON.stringify(body), {
		status: 200,
		headers: { "content-type": "application/json", ...headers },
	});
}

async function cookie() {
	const sig = await makeSignature(SESSION_TOKEN, SECRET);
	return `better-auth.session_token=${encodeURIComponent(`${SESSION_TOKEN}.${sig}`)}`;
}

function seedUser() {
	const now = Math.floor(Date.now() / 1000);
	sqlite
		.prepare(
			"INSERT INTO organization (id, name, slug, created_at, credits) VALUES (?, 'Kitchen', 'cimd', ?, 0)",
		)
		.run(ORG, now);
	sqlite
		.prepare(
			`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at, settings, tier)
			 VALUES (?, 'Cimd', 'cimd@example.test', 1, ?, ?, '{}', 'free')`,
		)
		.run(USER, now, now);
	sqlite
		.prepare(
			"INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES ('m-cimd', ?, ?, 'owner', ?)",
		)
		.run(ORG, USER, now);
	sqlite
		.prepare(
			`INSERT INTO session (id, expires_at, token, created_at, updated_at, user_id, active_organization_id)
			 VALUES ('s-cimd', ?, ?, ?, ?, ?, ?)`,
		)
		.run(now + 3600, SESSION_TOKEN, now, now, USER, ORG);
}

function authorizeParams(clientId: string, redirectUri: string) {
	return new URLSearchParams({
		response_type: "code",
		client_id: clientId,
		redirect_uri: redirectUri,
		scope: "mcp:read offline_access",
		state: "state-cimd",
		code_challenge: CHALLENGE,
		code_challenge_method: "S256",
	});
}

async function authorize(clientId: string, redirectUri: string) {
	return (await auth.handler(
		new Request(
			`${BASE}/api/auth/oauth2/authorize?${authorizeParams(clientId, redirectUri)}`,
			{
				headers: { cookie: await cookie(), "CF-Connecting-IP": "203.0.113.7" },
			},
		),
	)) as Response;
}

/** Accepts consent the way /oauth/consent does and returns the code. */
async function consentCode(location: string) {
	expect(location).toContain("/oauth/consent");
	const signed = new URL(location, BASE).search.slice(1);
	const consent = (await auth.handler(
		new Request(`${BASE}/api/auth/oauth2/consent`, {
			method: "POST",
			headers: {
				cookie: await cookie(),
				"content-type": "application/json",
				accept: "application/json",
				origin: BASE,
			},
			body: JSON.stringify({
				accept: true,
				oauth_query: signed,
				scope: "mcp:read offline_access",
			}),
		}),
	)) as Response;
	expect(consent.status).toBe(200);
	const { url } = (await consent.json()) as { url: string };
	return new URL(url).searchParams.get("code");
}

/** authorize → consent accept → code → token, as /oauth/consent does it. */
async function connect(
	clientId: string,
	redirectUri: string,
	extraTokenParams: Record<string, string> = {},
) {
	const authz = await authorize(clientId, redirectUri);
	const location = authz.headers.get("location") ?? "";
	const code = location.startsWith(redirectUri)
		? new URL(location).searchParams.get("code") // consent already stored
		: await consentCode(location);
	expect(code, `authorize ${authz.status} ${location}`).toBeTruthy();
	return token({
		grant_type: "authorization_code",
		code: code as string,
		redirect_uri: redirectUri,
		client_id: clientId,
		code_verifier: VERIFIER,
		...extraTokenParams,
	});
}

async function token(body: Record<string, string>) {
	const request = await withDefaultMcpResourceOnTokenExchange(
		new Request(`${BASE}/api/auth/oauth2/token`, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams(body).toString(),
		}),
		env,
	);
	return auth.handler(request) as Promise<Response>;
}

beforeEach(async () => {
	const created = createMigratedSqliteD1();
	sqlite = created.sqlite;
	env = {
		...createMockEnv(),
		DB: created.database,
		RATION_KV: memoryKv(),
		BETTER_AUTH_URL: BASE,
		BETTER_AUTH_SECRET: SECRET,
	} as unknown as Cloudflare.Env;
	seedUser();
	docs = new Map([
		[VSCODE_ID, () => jsonResponse(VSCODE_DOC)],
		[CLAUDE_ID, () => jsonResponse(CLAUDE_DOC)],
	]);
	fetchCalls = [];
	auth = createAuth(env);
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const request = new Request(input as RequestInfo, init);
		if (request.url.startsWith(BASE)) {
			return auth.handler(request) as Promise<Response>;
		}
		fetchCalls.push(request.url);
		const doc = docs.get(request.url);
		return doc ? doc() : new Response("not found", { status: 404 });
	});
	for (const host of ["vscode.dev", "claude.ai"]) {
		await resetRateLimit(env.RATION_KV, "oauth_cimd_host", host);
	}
	await resetRateLimit(env.RATION_KV, "oauth_cimd_ip", "203.0.113.7");
	await resetRateLimit(env.RATION_KV, "oauth_cimd_ip", "unknown");
	logInfo.mockClear();
	logWarn.mockClear();
});

afterEach(() => {
	vi.restoreAllMocks();
	sqlite.close();
});

const { createOAuthDiscoveryHandler } = await import(
	"~/lib/oauth-discovery.server"
);
const { CIMD_ERROR_DESCRIPTIONS } = await import("~/lib/oauth-cimd.server");

function clientRow(clientId: string) {
	return sqlite
		.prepare(
			"SELECT client_id, client_discovery_id, token_endpoint_auth_method, client_secret, redirect_uris FROM oauthClient WHERE client_id = ?",
		)
		.get(clientId) as
		| {
				client_id: string;
				client_discovery_id: string | null;
				token_endpoint_auth_method: string;
				client_secret: string | null;
				redirect_uris: string;
		  }
		| undefined;
}

async function tokens(res: Response) {
	expect(res.status, await res.clone().text()).toBe(200);
	return (await res.json()) as { access_token: string; refresh_token: string };
}

async function callMcp(accessToken: string) {
	return authenticateMcp(
		env,
		new Request("https://mcp.ration.mayutic.com/mcp", {
			method: "POST",
			headers: { Authorization: `Bearer ${accessToken}` },
		}),
	);
}

/** Better Auth sends a signed-in browser to its error page, never to consent. */
function expectInvalidRedirect(res: Response) {
	const location = res.headers.get("location") ?? "";
	expect(location).not.toContain("/oauth/consent");
	expect(location).toContain("error=invalid_redirect");
}

/** Expire every cached metadata document (as if the cache lifetime passed). */
async function expireCimdCache() {
	const { store } = env.RATION_KV as unknown as {
		store?: Map<string, unknown>;
	};
	if (store) {
		for (const key of [...store.keys()]) {
			if (key.startsWith("oauth:cimd:")) store.delete(key);
		}
	}
}

describe("discovery metadata", () => {
	it("advertises CIMD support and public clients", async () => {
		const handler = createOAuthDiscoveryHandler(auth, env);
		const res = await handler(
			new Request(`${BASE}/.well-known/oauth-authorization-server`),
		);
		const meta = (await res.json()) as Record<string, unknown>;
		expect(meta.client_id_metadata_document_supported).toBe(true);
		expect(meta.token_endpoint_auth_methods_supported).toContain("none");
		// DCR stays advertised and open.
		expect(meta.registration_endpoint).toBe(`${BASE}/api/auth/oauth2/register`);
	});
});

describe("CIMD end to end", () => {
	it("VS Code-style: connects, calls MCP and refreshes with one document fetch", async () => {
		const first = await tokens(
			await connect(VSCODE_ID, "http://127.0.0.1:33418/"),
		);
		const mcp = await callMcp(first.access_token);
		expect(mcp.organizationId).toBe(ORG);
		expect(mcp.userId).toBe(USER);

		const refreshed = await tokens(
			await token({
				grant_type: "refresh_token",
				refresh_token: first.refresh_token,
				client_id: VSCODE_ID,
			}),
		);
		expect((await callMcp(refreshed.access_token)).organizationId).toBe(ORG);
		expect(fetchCalls).toEqual([VSCODE_ID]);

		const row = clientRow(VSCODE_ID);
		expect(row?.client_discovery_id).toBe("cimd");
		expect(row?.token_endpoint_auth_method).toBe("none");
		expect(row?.client_secret).toBeNull();
	});

	it("VS Code-style: accepts its https redirect on the publisher's host", async () => {
		const res = await authorize(VSCODE_ID, "https://vscode.dev/redirect");
		expect(res.headers.get("location") ?? "").toContain("/oauth/consent");
	});

	it.each([
		"http://localhost:54321/callback",
		"http://127.0.0.1:61234/callback",
		"http://localhost/callback",
	])(
		"Claude-style: accepts a loopback redirect on any port (%s)",
		async (uri) => {
			const first = await tokens(await connect(CLAUDE_ID, uri));
			expect((await callMcp(first.access_token)).userId).toBe(USER);
		},
	);

	it.each([
		["different path", "http://localhost:54321/other"],
		["different loopback host", "http://[::1]:54321/callback"],
		["extra query", "http://127.0.0.1:5000/callback?x=1"],
		["unlisted https", "https://claude.ai/callback"],
	])(
		"Claude-style: refuses a redirect that is not registered (%s)",
		async (_l, uri) => {
			const res = await authorize(CLAUDE_ID, uri);
			expectInvalidRedirect(res);
		},
	);

	it("treats a CIMD client as public: no secret is stored and none is accepted", async () => {
		// A secret in the document is dropped; a secret at the token endpoint is
		// refused by Better Auth like for any public client.
		docs.set(CLAUDE_ID, () =>
			jsonResponse({
				...CLAUDE_DOC,
				client_secret: "doc-secret",
				token_endpoint_auth_method: "client_secret_post",
			}),
		);
		const withSecret = await connect(
			CLAUDE_ID,
			"http://localhost:4000/callback",
			{
				client_secret: "doc-secret",
			},
		);
		expect(withSecret.status).toBe(400);
		expect(await withSecret.json()).toMatchObject({ error: "invalid_client" });
		const row = clientRow(CLAUDE_ID);
		expect(row?.token_endpoint_auth_method).toBe("none");
		expect(row?.client_secret).toBeNull();

		const plain = await connect(CLAUDE_ID, "http://localhost:4001/callback");
		expect((await tokens(plain)).access_token).toBeTruthy();
	});

	it("logs client_id_type on authorize", async () => {
		await authorize(CLAUDE_ID, "http://localhost:4000/callback");
		expect(logInfo).toHaveBeenCalledWith("[OAuth] Authorize request", {
			event: "oauth_authorize_client",
			client_id_type: "cimd",
		});
		await authorize("some-dcr-client", "cursor://anysphere.cursor-mcp/cb");
		expect(logInfo).toHaveBeenCalledWith("[OAuth] Authorize request", {
			event: "oauth_authorize_client",
			client_id_type: "dcr",
		});
	});

	it("enforces a changed redirect_uris list after consent, once the cache expires", async () => {
		await tokens(await connect(VSCODE_ID, "http://127.0.0.1:33418/"));

		docs.set(VSCODE_ID, () =>
			jsonResponse({
				...VSCODE_DOC,
				redirect_uris: ["https://vscode.dev/redirect"],
			}),
		);
		await expireCimdCache();

		const removed = await authorize(VSCODE_ID, "http://127.0.0.1:33418/");
		expectInvalidRedirect(removed);
		expect(clientRow(VSCODE_ID)?.redirect_uris).not.toContain("127.0.0.1");
		expect(fetchCalls).toEqual([VSCODE_ID, VSCODE_ID]);

		// Still consented, so the listed redirect gets a code straight away.
		const kept = await authorize(VSCODE_ID, "https://vscode.dev/redirect");
		expect(kept.headers.get("location") ?? "").toMatch(
			/^https:\/\/vscode\.dev\/redirect\?code=/,
		);
	});

	it("keeps a consented CIMD client through the prune", async () => {
		await tokens(await connect(VSCODE_ID, "http://127.0.0.1:33418/"));
		const old = Math.floor(Date.now() / 1000) - 90 * 24 * 3600;
		sqlite
			.prepare(
				"UPDATE oauthClient SET created_at = ?, updated_at = ? WHERE client_id = ?",
			)
			.run(old, old, VSCODE_ID);
		sqlite.prepare("DELETE FROM oauthClientResource").run();
		sqlite.prepare("DELETE FROM oauthRefreshToken").run();

		const result = await pruneUnconsentedOAuthClients(env.DB, {
			dryRun: false,
		});
		expect(result.deleted).toBe(0);
		expect(clientRow(VSCODE_ID)).toBeDefined();
	});

	it("keeps a CIMD client that only has tokens through the prune", async () => {
		await tokens(await connect(VSCODE_ID, "http://127.0.0.1:33418/"));
		const old = Math.floor(Date.now() / 1000) - 90 * 24 * 3600;
		sqlite
			.prepare(
				"UPDATE oauthClient SET created_at = ?, updated_at = ? WHERE client_id = ?",
			)
			.run(old, old, VSCODE_ID);
		sqlite.prepare("DELETE FROM oauthClientResource").run();
		sqlite.prepare("DELETE FROM oauthConsent").run();

		const result = await pruneUnconsentedOAuthClients(env.DB, {
			dryRun: false,
		});
		expect(result.deleted).toBe(0);
		expect(clientRow(VSCODE_ID)).toBeDefined();
	});
});

describe("CIMD refusals at /authorize", () => {
	it.each([
		["hex IP literal", "https://0x7f.1/meta", "ip_literal"],
		["decimal IP literal", "https://2130706433/meta", "ip_literal"],
		["IPv6 literal", "https://[::1]/meta", "ip_literal"],
		["localhost", "https://localhost/meta", "local_host"],
		["*.internal", "https://metadata.google.internal/meta", "local_host"],
		["own host", "https://ration.mayutic.com/meta", "own_host"],
		["bare own domain", "https://mayutic.com/meta", "own_host"],
		["port", "https://vscode.dev:8443/meta", "invalid_url"],
	] as const)("refuses %s without fetching", async (_label, raw, why) => {
		const clientId = new URL(raw).href;
		const res = await authorize(clientId, "http://127.0.0.1/callback");
		expect(res.status).toBe(400);
		const body = (await res.json()) as {
			error: string;
			error_description: string;
		};
		expect(body).toEqual({
			error: "invalid_client",
			error_description: CIMD_ERROR_DESCRIPTIONS[why],
		});
		expect(fetchCalls).toEqual([]);
		expect(clientRow(clientId)).toBeUndefined();
	});

	it.each([
		[
			"redirect response",
			() =>
				new Response(null, {
					status: 302,
					headers: { location: "http://169.254.169.254/" },
				}),
			"redirect",
		],
		[
			"oversize body",
			() =>
				jsonResponse({
					...CLAUDE_DOC,
					client_id: "https://evil.example.com/meta",
					pad: "x".repeat(6000),
				}),
			"too_large",
		],
		[
			"wrong content-type",
			() =>
				new Response(
					JSON.stringify({
						...CLAUDE_DOC,
						client_id: "https://evil.example.com/meta",
					}),
					{
						headers: { "content-type": "text/html" },
					},
				),
			"content_type",
		],
		[
			"client_id mismatch",
			() => jsonResponse(CLAUDE_DOC),
			"client_id_mismatch",
		],
		[
			"denied redirect URI",
			() =>
				jsonResponse({
					...CLAUDE_DOC,
					client_id: "https://evil.example.com/meta",
					redirect_uris: ["javascript:alert(1)"],
				}),
			"redirect_uri_denied",
		],
		[
			"timeout",
			() => {
				throw new DOMException("timed out", "TimeoutError");
			},
			"timeout",
		],
	] as const)("refuses a document with a %s", async (_label, respond, why) => {
		const clientId = "https://evil.example.com/meta";
		docs.set(clientId, respond as () => Response);
		const res = await authorize(clientId, "http://127.0.0.1/callback");
		expect(res.status).toBe(400);
		expect(await res.json()).toEqual({
			error: "invalid_client",
			error_description: CIMD_ERROR_DESCRIPTIONS[why],
		});
		expect(fetchCalls).toEqual([clientId]);
		expect(clientRow(clientId)).toBeUndefined();
	});
});

describe("DCR is unchanged with CIMD enabled", () => {
	it("a client without CIMD still registers (infer cases) and connects end to end", async () => {
		for (const uri of [
			"cursor://anysphere.cursor-mcp/oauth/callback",
			"warp://mcp/oauth2callback",
			"http://127.0.0.1:33418/callback",
			"https://claude.ai/api/mcp/auth_callback",
		]) {
			const reg = (await auth.handler(
				new Request(`${BASE}/api/auth/oauth2/register`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						client_name: "DCR client",
						redirect_uris: [uri],
						token_endpoint_auth_method: "none",
						grant_types: ["authorization_code", "refresh_token"],
						response_types: ["code"],
					}),
				}),
			)) as Response;
			expect(reg.status).toBe(201);
			const { client_id } = (await reg.json()) as { client_id: string };
			expect(client_id.startsWith("https://")).toBe(false);
			expect(clientRow(client_id)?.client_discovery_id).toBeNull();

			const first = await tokens(await connect(client_id, uri));
			expect((await callMcp(first.access_token)).userId).toBe(USER);
			const refreshed = await tokens(
				await token({
					grant_type: "refresh_token",
					refresh_token: first.refresh_token,
					client_id,
				}),
			);
			expect(refreshed.access_token).toBeTruthy();
		}
		expect(fetchCalls).toEqual([]);
	});
});
