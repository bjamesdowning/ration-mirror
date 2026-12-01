/**
 * #36 hard requirement: a client registered and consented before the
 * hardening keeps working. Real Better Auth on SQLite with every drizzle
 * migration applied. Its stored redirect URI uses a scheme that new
 * registrations may not use; the refresh exchange, an authenticated MCP
 * request and authorize must all still succeed, and the prune keeps it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMigratedSqliteD1 } from "~/test/helpers/migrated-sqlite-d1";
import { createMockEnv } from "~/test/helpers/mock-env";

const logWarn = vi.hoisted(() => vi.fn());
vi.mock("~/lib/logging.server", async (importOriginal) => {
	const actual = await importOriginal<typeof import("~/lib/logging.server")>();
	return {
		...actual,
		log: { ...actual.log, info: vi.fn(), warn: logWarn, error: vi.fn() },
	};
});

const { createAuth } = await import("~/lib/auth.server");
const { authenticateMcp } = await import("~/lib/mcp/auth");
const { hashOAuthStoredToken } = await import("~/lib/oauth-token-hash.server");
const { pruneUnconsentedOAuthClients } = await import(
	"~/lib/oauth-client-prune.server"
);
const { toAuthorizeRedirectErrorPage } = await import(
	"~/lib/oauth-authorize-error.server"
);
const { OAUTH_REGISTRATION_SCOPES } = await import("~/lib/oauth.constants");
const { withDefaultMcpResourceOnTokenExchange } = await import(
	"~/lib/oauth-auth-prepare.server"
);

const BASE = "http://localhost:5173";
const USER = "user-legacy";
const ORG = "org-legacy";
const CLIENT = "legacy-client";
// Not https, loopback, cursor, warp, vscode or windsurf: refused for NEW clients.
const LEGACY_REDIRECT = "legacyapp://oauth/callback";
const REFRESH = "legacy-refresh-token-plain-value";

type Sqlite = ReturnType<typeof createMigratedSqliteD1>["sqlite"];
let sqlite: Sqlite;
let env: Cloudflare.Env;

async function seedLegacyClient() {
	const now = Math.floor(Date.now() / 1000);
	const registered = now - 30 * 24 * 60 * 60;
	sqlite
		.prepare(
			"INSERT INTO organization (id, name, slug, created_at, credits) VALUES (?, 'Kitchen', 'legacy', ?, 0)",
		)
		.run(ORG, registered);
	sqlite
		.prepare(
			`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at, settings, tier)
			 VALUES (?, 'Legacy', 'legacy@example.test', 1, ?, ?, '{}', 'free')`,
		)
		.run(USER, registered, registered);
	sqlite
		.prepare(
			"INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES ('m-legacy', ?, ?, 'owner', ?)",
		)
		.run(ORG, USER, registered);
	// Registered before #36: updated_at == created_at (no consent stamp yet).
	sqlite
		.prepare(
			`INSERT INTO oauthClient (id, client_id, redirect_uris, token_endpoint_auth_method, public,
			  grant_types, response_types, scopes, require_pkce, created_at, updated_at, disabled)
			 VALUES ('row-legacy', ?, ?, 'none', 1, ?, '["code"]', ?, 1, ?, ?, 0)`,
		)
		.run(
			CLIENT,
			JSON.stringify([LEGACY_REDIRECT]),
			JSON.stringify(["authorization_code", "refresh_token"]),
			JSON.stringify([...OAUTH_REGISTRATION_SCOPES]),
			registered,
			registered,
		);
	sqlite
		.prepare(
			`INSERT INTO oauthConsent (id, user_id, client_id, reference_id, scopes, created_at, updated_at)
			 VALUES ('consent-legacy', ?, ?, ?, '["mcp:read","offline_access"]', ?, ?)`,
		)
		.run(USER, CLIENT, ORG, registered, registered);
	sqlite
		.prepare(
			`INSERT INTO oauthRefreshToken (id, token, client_id, user_id, reference_id, scopes, created_at, expires_at)
			 VALUES ('rt-legacy', ?, ?, ?, ?, '["mcp:read","offline_access"]', ?, ?)`,
		)
		.run(
			await hashOAuthStoredToken(REFRESH),
			CLIENT,
			USER,
			ORG,
			registered,
			now + 30 * 24 * 60 * 60,
		);
}

/** Same preparation as `/api/auth/*`: the MCP resource is defaulted, so a JWT is issued. */
async function refresh(
	auth: ReturnType<typeof createAuth>,
	refreshToken: string,
) {
	const request = await withDefaultMcpResourceOnTokenExchange(
		new Request(`${BASE}/api/auth/oauth2/token`, {
			method: "POST",
			headers: { "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				grant_type: "refresh_token",
				refresh_token: refreshToken,
				client_id: CLIENT,
			}).toString(),
		}),
		env,
	);
	return auth.handler(request) as Promise<Response>;
}

async function register(
	auth: ReturnType<typeof createAuth>,
	redirectUris: string[],
	applicationType?: "native",
) {
	return auth.handler(
		new Request(`${BASE}/api/auth/oauth2/register`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				client_name: "Test MCP client",
				redirect_uris: redirectUris,
				token_endpoint_auth_method: "none",
				grant_types: ["authorization_code", "refresh_token"],
				response_types: ["code"],
				...(applicationType ? { application_type: applicationType } : {}),
			}),
		}),
	) as Promise<Response>;
}

beforeEach(async () => {
	const created = createMigratedSqliteD1();
	sqlite = created.sqlite;
	env = {
		...createMockEnv(),
		DB: created.database,
		BETTER_AUTH_URL: BASE,
		BETTER_AUTH_SECRET: "test-secret-for-oauth-36-integration-0123456789",
	} as unknown as Cloudflare.Env;
	await seedLegacyClient();
	logWarn.mockClear();
});

afterEach(() => {
	sqlite.close();
});

describe("existing consented client after #36", () => {
	it("refreshes, calls MCP, survives the prune and refreshes again", async () => {
		const auth = createAuth(env);
		// ration-mcp fetches the JWKS from the auth server; serve it in-process.
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
			const request = new Request(input as RequestInfo, init);
			return auth.handler(request) as Promise<Response>;
		});

		const first = await refresh(auth, REFRESH);
		expect(first.status).toBe(200);
		const firstBody = (await first.json()) as {
			access_token: string;
			refresh_token: string;
		};
		expect(firstBody.access_token.split(".")).toHaveLength(3);
		expect(typeof firstBody.refresh_token).toBe("string");

		const mcp = await authenticateMcp(
			env,
			new Request("https://mcp.ration.mayutic.com/mcp", {
				method: "POST",
				headers: { Authorization: `Bearer ${firstBody.access_token}` },
			}),
		);
		expect(mcp.organizationId).toBe(ORG);
		expect(mcp.userId).toBe(USER);
		expect(mcp.scopes).toContain("mcp:read");

		const pruned = await pruneUnconsentedOAuthClients(env.DB, {
			dryRun: false,
		});
		expect(pruned.deleted).toBe(0);
		const row = sqlite
			.prepare("SELECT redirect_uris FROM oauthClient WHERE client_id = ?")
			.get(CLIENT) as { redirect_uris: string } | undefined;
		expect(row?.redirect_uris).toBe(JSON.stringify([LEGACY_REDIRECT]));

		const second = await refresh(auth, firstBody.refresh_token);
		expect(second.status).toBe(200);
	});

	it("authorize still accepts the stored non-allowlisted redirect URI", async () => {
		const auth = createAuth(env);
		const params = new URLSearchParams({
			response_type: "code",
			client_id: CLIENT,
			redirect_uri: LEGACY_REDIRECT,
			scope: "mcp:read offline_access",
			state: "state-1",
			code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
			code_challenge_method: "S256",
		});
		const response = (await auth.handler(
			new Request(`${BASE}/api/auth/oauth2/authorize?${params}`),
		)) as Response;

		expect(response.status).not.toBe(400);
		const location = response.headers.get("location") ?? "";
		expect(location).toContain("/oauth/sign-in");
	});

	it("sends a browser to the error page for an unregistered redirect URI", async () => {
		const auth = createAuth(env);
		const params = new URLSearchParams({
			response_type: "code",
			client_id: CLIENT,
			redirect_uri: "https://not-registered.example/cb",
			scope: "mcp:read",
			state: "state-2",
			code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
			code_challenge_method: "S256",
		});
		const request = new Request(`${BASE}/api/auth/oauth2/authorize?${params}`, {
			headers: { accept: "text/html" },
		});
		const response = await toAuthorizeRedirectErrorPage(
			request,
			(await auth.handler(request.clone())) as Response,
		);

		expect(response.status).toBe(302);
		expect(response.headers.get("location")).toBe(
			"/oauth/error?reason=invalid_redirect&host=not-registered.example",
		);
	});
});

describe("new dynamic registration after #36", () => {
	// Typical desktop clients (Cursor, MCP SDK 1.x) omit application_type;
	// MCP SDK 2.x sends "native" for app schemes and loopback. Every case
	// below without application_type except https fails without
	// clientRegistrationDefaultApplicationType: "infer" (Better Auth 1.7.10
	// defaults to "web"): the Cursor/Warp registration regression fixed here.
	it.each([
		["https", "https://claude.ai/api/mcp/auth_callback", undefined],
		["loopback http", "http://127.0.0.1:33418/callback", undefined],
		["loopback http (native)", "http://127.0.0.1:33418/callback", "native"],
		["cursor", "cursor://anysphere.cursor-mcp/oauth/callback", undefined],
		["warp", "warp://mcp/oauth2callback", undefined],
		["goose", "goose://oauth/callback", undefined],
		["goose (native)", "goose://oauth/callback", "native"],
		["made-up scheme", "my-made-up-app://callback/path", undefined],
		["reverse-domain scheme", "com.example.app:/oauth2redirect", undefined],
		["legacy scheme", LEGACY_REDIRECT, undefined],
	] as const)("accepts %s", async (_label, uri, applicationType) => {
		const response = await register(createAuth(env), [uri], applicationType);
		expect(response.status).toBe(201);
		const body = (await response.json()) as { redirect_uris: string[] };
		expect(body.redirect_uris).toEqual([uri]);
	});

	it("keeps an https client registered without application_type as web", async () => {
		const response = await register(createAuth(env), [
			"https://claude.ai/api/mcp/auth_callback",
		]);
		const body = (await response.json()) as { application_type?: string };
		expect(body.application_type ?? "web").toBe("web");
	});

	it("Better Auth still needs a path on a host-bearing app scheme", async () => {
		const response = await register(createAuth(env), ["goose://callback"]);
		expect(response.status).toBe(400);
		const body = (await response.json()) as { error: string };
		expect(body.error).toBe("invalid_redirect_uri");
		expect(logWarn).not.toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ event: "oauth_register_redirect_rejected" }),
		);
	});

	const NOT_ABSOLUTE =
		"redirect URIs must be absolute and must not contain a fragment or user info";
	const HTTP_LOOPBACK_ONLY =
		"http redirect URIs are only allowed for localhost, 127.0.0.1 or [::1]; use https";
	it.each([
		["javascript:alert(1)", "javascript: redirect URIs are not allowed"],
		["data:text/html,hi", "data: redirect URIs are not allowed"],
		["file:///etc/passwd", "file: redirect URIs are not allowed"],
		["vbscript:msgbox(1)", "vbscript: redirect URIs are not allowed"],
		["blob:https://claude.ai/x", "blob: redirect URIs are not allowed"],
		["http://evil.example/cb", HTTP_LOOPBACK_ONLY],
		["http://localhost.evil.com/cb", HTTP_LOOPBACK_ONLY],
		["https://claude.ai/cb#x", NOT_ABSOLUTE],
		["https://user:pw@claude.ai/cb", NOT_ABSOLUTE],
		["not-a-url", NOT_ABSOLUTE],
	])(
		"rejects %s with a plain-words invalid_redirect_uri",
		async (uri, description) => {
			const before = sqlite
				.prepare("SELECT count(*) AS n FROM oauthClient")
				.get() as { n: number };
			const response = await register(createAuth(env), [uri]);

			expect(response.status).toBe(400);
			const body = (await response.json()) as {
				error: string;
				error_description: string;
			};
			expect(body.error).toBe("invalid_redirect_uri");
			expect(body.error_description).toBe(description);
			expect(body.error_description).not.toContain(uri);
			expect(body.error_description).not.toContain("support@");
			const after = sqlite
				.prepare("SELECT count(*) AS n FROM oauthClient")
				.get() as { n: number };
			expect(after.n).toBe(before.n);
		},
	);

	it("logs the rule and host only for a rejected registration", async () => {
		await register(createAuth(env), [
			"http://localhost.evil.com/cb?token=secret-value",
		]);

		const call = logWarn.mock.calls.find(
			([, context]) =>
				(context as { event?: string })?.event ===
				"oauth_register_redirect_rejected",
		);
		expect(call?.[1]).toEqual({
			event: "oauth_register_redirect_rejected",
			rule: "http_not_loopback",
			redirectHost: "localhost.evil.com",
		});
		expect(JSON.stringify(logWarn.mock.calls)).not.toContain("secret-value");
		expect(JSON.stringify(logWarn.mock.calls)).not.toContain("/cb");
	});
});
