/**
 * v1.13.4 consent submit against real Better Auth on SQLite: the JSON
 * endpoint returns Better Auth's own redirect (registered redirect_uri + code
 * + state), and a tampered signed oauth_query is refused with no redirect and
 * no authorization code. The destination is never read from the request.
 */
import { makeSignature } from "better-auth/crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createMemoryKV } from "~/test/helpers/memory-kv";
import { createMigratedSqliteD1 } from "~/test/helpers/migrated-sqlite-d1";
import { createMockEnv } from "~/test/helpers/mock-env";

vi.mock("~/lib/logging.server", async (importOriginal) => {
	const actual = await importOriginal<typeof import("~/lib/logging.server")>();
	return {
		...actual,
		log: { ...actual.log, info: vi.fn(), warn: vi.fn(), error: vi.fn() },
	};
});

const { getAuth } = await import("~/lib/auth.server");
const { action: submitAction } = await import("~/routes/oauth.consent.submit");
const { encodeOAuthQueryForForm, getSignedOAuthQuery } = await import(
	"~/lib/oauth-query.server"
);
const { withDefaultMcpResourceOnTokenExchange } = await import(
	"~/lib/oauth-auth-prepare.server"
);

const BASE = "http://localhost:5173";
const SECRET = "test-secret-for-consent-submit-integration-0123";
const USER = "user-submit";
const ORG = "org-submit";
const SESSION_TOKEN = "session-token-submit-0123456789";
const VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r7wW1gFWFOEjXk";
const CHALLENGE = "bwWFMyPfdG9qreDhH2lmftFx_dFeLDalzcT1gb_j68g";
const CLAUDE_CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const EVIL_CALLBACK = "https://evil.example/cb";

type Sqlite = ReturnType<typeof createMigratedSqliteD1>["sqlite"];
let sqlite: Sqlite;
let env: Cloudflare.Env;
let auth: ReturnType<typeof getAuth>;
let clientId: string;
let attackerClientId: string;

async function cookie() {
	const sig = await makeSignature(SESSION_TOKEN, SECRET);
	return `better-auth.session_token=${encodeURIComponent(`${SESSION_TOKEN}.${sig}`)}`;
}

function seedUser() {
	const now = Math.floor(Date.now() / 1000);
	sqlite
		.prepare(
			"INSERT INTO organization (id, name, slug, created_at, credits) VALUES (?, 'Kitchen', 'submit', ?, 0)",
		)
		.run(ORG, now);
	sqlite
		.prepare(
			`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at, settings, tier)
			 VALUES (?, 'Submit', 'submit@example.test', 1, ?, ?, '{}', 'free')`,
		)
		.run(USER, now, now);
	sqlite
		.prepare(
			"INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES ('m-submit', ?, ?, 'owner', ?)",
		)
		.run(ORG, USER, now);
	sqlite
		.prepare(
			`INSERT INTO session (id, expires_at, token, created_at, updated_at, user_id, active_organization_id)
			 VALUES ('s-submit', ?, ?, ?, ?, ?, ?)`,
		)
		.run(now + 3600, SESSION_TOKEN, now, now, USER, ORG);
}

async function register(redirectUri: string) {
	const res = (await auth.handler(
		new Request(`${BASE}/api/auth/oauth2/register`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				client_name: "Submit test client",
				redirect_uris: [redirectUri],
				token_endpoint_auth_method: "none",
				grant_types: ["authorization_code", "refresh_token"],
				response_types: ["code"],
			}),
		}),
	)) as Response;
	expect(res.status).toBe(201);
	return ((await res.json()) as { client_id: string }).client_id;
}

/** /authorize → the signed oauth_query Better Auth puts on /oauth/consent. */
async function signedConsentQuery(forClient = clientId) {
	const params = new URLSearchParams({
		response_type: "code",
		client_id: forClient,
		redirect_uri: CLAUDE_CALLBACK,
		scope: "mcp:read offline_access",
		state: "state-submit",
		code_challenge: CHALLENGE,
		code_challenge_method: "S256",
	});
	const res = (await auth.handler(
		new Request(`${BASE}/api/auth/oauth2/authorize?${params}`, {
			headers: { cookie: await cookie() },
		}),
	)) as Response;
	const location = res.headers.get("location") ?? "";
	expect(location).toContain("/oauth/consent");
	const signed = getSignedOAuthQuery(new URL(location, BASE));
	expect(signed).toBeTruthy();
	return signed as string;
}

async function submit(oauthQuery: string, accept = true) {
	return submitAction({
		request: new Request(`${BASE}/oauth/consent/submit`, {
			method: "POST",
			headers: {
				cookie: await cookie(),
				origin: BASE,
				"content-type": "application/json",
			},
			body: JSON.stringify({
				accept,
				oauth_query_b64: encodeOAuthQueryForForm(oauthQuery),
				scopes: ["mcp:read"],
				offline_access: true,
			}),
		}),
		context: { cloudflare: { env } } as never,
	});
}

function codeRows(): number {
	return (
		sqlite.prepare("SELECT COUNT(*) AS n FROM verification").get() as {
			n: number;
		}
	).n;
}

function tamper(signed: string, edit: (params: URLSearchParams) => void) {
	const params = new URLSearchParams(signed);
	edit(params);
	return params.toString();
}

beforeAll(async () => {
	const created = createMigratedSqliteD1();
	sqlite = created.sqlite;
	env = {
		...createMockEnv(),
		DB: created.database,
		RATION_KV: createMemoryKV().kv,
		BETTER_AUTH_URL: BASE,
		BETTER_AUTH_SECRET: SECRET,
	} as unknown as Cloudflare.Env;
	seedUser();
	auth = getAuth(env);
	clientId = await register(CLAUDE_CALLBACK);
	attackerClientId = await register(EVIL_CALLBACK);
});

afterAll(() => {
	sqlite.close();
});

describe("POST /oauth/consent/submit with real Better Auth", () => {
	it.each([
		[
			"a bad signature",
			(p: URLSearchParams) => {
				const sig = p.get("sig") ?? "";
				p.set("sig", `${sig.slice(0, -2)}${sig.endsWith("AA") ? "BB" : "AA"}`);
			},
		],
		[
			"a modified redirect_uri",
			(p: URLSearchParams) => p.set("redirect_uri", EVIL_CALLBACK),
		],
		[
			"a modified client_id",
			(p: URLSearchParams) => p.set("client_id", attackerClientId),
		],
		[
			"a modified state",
			(p: URLSearchParams) => p.set("state", "attacker-state"),
		],
		[
			"a widened scope",
			(p: URLSearchParams) =>
				p.set("scope", "mcp:read mcp:write offline_access"),
		],
		[
			"an extended exp",
			(p: URLSearchParams) =>
				p.set("exp", String(Math.floor(Date.now() / 1000) + 86_400)),
		],
	])("refuses %s with no redirect and no code", async (_label, edit) => {
		const signed = await signedConsentQuery();
		const before = codeRows();
		const response = await submit(tamper(signed, edit));

		expect(response.status).toBeGreaterThanOrEqual(400);
		const text = await response.text();
		const body = JSON.parse(text);
		expect(body.ok).toBe(false);
		expect(body).not.toHaveProperty("redirectTo");
		expect(text).not.toContain("code=");
		expect(text).not.toContain("evil.example");
		expect(codeRows()).toBe(before);
	});

	it("returns Better Auth's registered https callback with code and state, and the code redeems", async () => {
		const signed = await signedConsentQuery();
		const before = codeRows();
		const response = await submit(signed);

		expect(response.status).toBe(200);
		// The code is stored in verification, so the refusals above prove none
		// was issued.
		expect(codeRows()).toBe(before + 1);
		const body = (await response.json()) as { ok: true; redirectTo: string };
		expect(body.ok).toBe(true);
		const target = new URL(body.redirectTo);
		expect(`${target.origin}${target.pathname}`).toBe(CLAUDE_CALLBACK);
		expect(target.searchParams.get("state")).toBe("state-submit");
		const code = target.searchParams.get("code");
		expect(code).toBeTruthy();

		const tokenRequest = await withDefaultMcpResourceOnTokenExchange(
			new Request(`${BASE}/api/auth/oauth2/token`, {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({
					grant_type: "authorization_code",
					code: code as string,
					redirect_uri: CLAUDE_CALLBACK,
					client_id: clientId,
					code_verifier: VERIFIER,
				}).toString(),
			}),
			env,
		);
		const tokenResponse = (await auth.handler(tokenRequest)) as Response;
		expect(tokenResponse.status).toBe(200);
		expect(
			((await tokenResponse.json()) as { access_token?: string }).access_token,
		).toBeTruthy();
	});
});

describe("Deny with real Better Auth (RFC 6749 §4.1.2.1)", () => {
	// A fresh client each time: one that already has consent skips the screen.
	it("returns the registered https callback with error=access_denied and the original state, and no code", async () => {
		const signed = await signedConsentQuery(await register(CLAUDE_CALLBACK));
		const before = codeRows();
		const response = await submit(signed, false);

		expect(response.status).toBe(200);
		const body = (await response.json()) as { ok: boolean; redirectTo: string };
		expect(body.ok).toBe(true);
		const target = new URL(body.redirectTo);
		expect(`${target.origin}${target.pathname}`).toBe(CLAUDE_CALLBACK);
		expect(target.searchParams.get("error")).toBe("access_denied");
		expect(target.searchParams.get("state")).toBe("state-submit");
		expect(target.searchParams.has("code")).toBe(false);
		expect(codeRows()).toBe(before);
	});

	it("refuses a Deny with a tampered oauth_query, with no redirect", async () => {
		const signed = await signedConsentQuery(await register(CLAUDE_CALLBACK));
		const response = await submit(
			tamper(signed, (p) => p.set("redirect_uri", EVIL_CALLBACK)),
			false,
		);
		expect(response.status).toBeGreaterThanOrEqual(400);
		const text = await response.text();
		expect(JSON.parse(text)).not.toHaveProperty("redirectTo");
		expect(text).not.toContain("evil.example");
	});
});
