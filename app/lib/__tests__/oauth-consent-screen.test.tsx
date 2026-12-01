/**
 * #36: the consent screen shows the client and scopes only from the verified
 * signed query, labels self-registered clients as unverified and shows where
 * approval sends the browser.
 */
import { makeSignature } from "better-auth/crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OAuthConsentSummary } from "~/components/oauth/OAuthConsentSummary";
import { createMigratedSqliteD1 } from "~/test/helpers/migrated-sqlite-d1";
import { createMockEnv } from "~/test/helpers/mock-env";
import {
	buildOAuthConsentDisplay,
	formatRedirectDestination,
	isUnverifiedOAuthClient,
} from "../oauth-consent-display";

const SECRET = "consent-test-secret-0123456789abcdef";

vi.mock("~/lib/auth.server", () => ({
	getAuth: () => ({ $context: Promise.resolve({ secret: SECRET }) }),
	getSessionForOAuthFlow: async () => ({
		session: { id: "s1", activeOrganizationId: "org-1" },
		user: { id: "user-1" },
	}),
}));

const { loader } = await import("~/routes/oauth.consent");

/** Signs like Better Auth's `signParams` (sorted params, ba_param names, HMAC). */
async function signQuery(
	params: Record<string, string>,
	secret = SECRET,
	expOffsetSeconds = 600,
): Promise<string> {
	const query = new URLSearchParams(params);
	query.set("exp", String(Math.floor(Date.now() / 1000) + expOffsetSeconds));
	query.set("ba_iat", String(Date.now()));
	const names = [...new Set([...query.keys(), "ba_param"])].sort();
	for (const name of names) query.append("ba_param", name);
	const canonical = new URLSearchParams(
		[...query.entries()].sort(([a, av], [b, bv]) =>
			a < b ? -1 : a > b ? 1 : av < bv ? -1 : av > bv ? 1 : 0,
		),
	);
	query.set("sig", await makeSignature(canonical.toString(), secret));
	return query.toString();
}

const BASE_PARAMS = {
	response_type: "code",
	client_id: "dcr-client",
	redirect_uri: "cursor://anysphere.cursor-mcp/oauth/callback",
	scope: "mcp:read offline_access",
	state: "s",
	code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
	code_challenge_method: "S256",
};

type Sqlite = ReturnType<typeof createMigratedSqliteD1>["sqlite"];
let sqlite: Sqlite;
let env: Cloudflare.Env;

function addClient(clientId: string, owner: { userId?: string } = {}) {
	sqlite
		.prepare(
			`INSERT INTO oauthClient (id, client_id, redirect_uris, user_id, created_at, updated_at)
			 VALUES (?, ?, '[]', ?, 1, 1)`,
		)
		.run(`row-${clientId}`, clientId, owner.userId ?? null);
}

beforeEach(() => {
	const created = createMigratedSqliteD1();
	sqlite = created.sqlite;
	env = { ...createMockEnv(), DB: created.database } as Cloudflare.Env;
	addClient("dcr-client");
	addClient("other-client");
	addClient("first-party", { userId: "owner-1" });
});

afterEach(() => {
	sqlite.close();
});

function load(search: string) {
	return loader({
		request: new Request(`https://ration.mayutic.com/oauth/consent?${search}`),
		context: { cloudflare: { env } } as never,
	});
}

describe("consent loader", () => {
	it("shows the signed client, scopes and redirect host and ignores tampered raw params", async () => {
		const signed = await signQuery(BASE_PARAMS);
		const tampered = new URLSearchParams({
			oauth_query: signed,
			client_id: "other-client",
			scope: "mcp:nutrition:write mcp:inventory:write",
			redirect_uri: "https://evil.example/cb",
		});

		const data = await load(tampered.toString());

		expect(data.ok).toBe(true);
		if (!data.ok) return;
		expect(data.clientId).toBe("dcr-client");
		expect(data.requestedScopes).toEqual(["mcp:read"]);
		expect(data.requestsOfflineAccess).toBe(true);
		expect(data.requestsNutrition).toBe(false);
		expect(data.redirectDestination).toBe("cursor://anysphere.cursor-mcp");
		expect(data.unverified).toBe(true);
	});

	it("does not label a first-party client", async () => {
		const signed = await signQuery({
			...BASE_PARAMS,
			client_id: "first-party",
		});
		const data = await load(
			new URLSearchParams({ oauth_query: signed }).toString(),
		);
		expect(data.ok && data.unverified).toBe(false);
	});

	it("is an error, not a fallback, when the signed query is missing", async () => {
		const data = await load(
			new URLSearchParams({
				client_id: "dcr-client",
				scope: "mcp:read",
				redirect_uri: "https://evil.example/cb",
			}).toString(),
		);
		expect(data).toMatchObject({ ok: false, errorCode: "missing_oauth_query" });
	});

	it("is an error when a signed value was changed", async () => {
		const signed = new URLSearchParams(await signQuery(BASE_PARAMS));
		signed.set("client_id", "other-client");
		const data = await load(
			new URLSearchParams({ oauth_query: signed.toString() }).toString(),
		);
		expect(data).toMatchObject({ ok: false, errorCode: "flow_invalid" });
	});

	it("is an error when signed with another secret or expired", async () => {
		const forged = await signQuery(BASE_PARAMS, "attacker-secret");
		expect(
			await load(new URLSearchParams({ oauth_query: forged }).toString()),
		).toMatchObject({ ok: false, errorCode: "flow_invalid" });

		const expired = await signQuery(BASE_PARAMS, SECRET, -10);
		expect(
			await load(new URLSearchParams({ oauth_query: expired }).toString()),
		).toMatchObject({ ok: false, errorCode: "flow_invalid" });
	});

	it("is an error when the signed client is not registered", async () => {
		const signed = await signQuery({ ...BASE_PARAMS, client_id: "gone" });
		expect(
			await load(new URLSearchParams({ oauth_query: signed }).toString()),
		).toMatchObject({ ok: false, errorCode: "flow_invalid" });
	});
});

describe("consent display helpers", () => {
	it.each([
		["https://claude.ai/api/mcp/auth_callback", "claude.ai"],
		["https://chatgpt.com:8443/cb", "chatgpt.com:8443"],
		["http://127.0.0.1:33418/callback", "127.0.0.1:33418"],
		["http://[::1]:8080/cb", "[::1]:8080"],
		[
			"cursor://anysphere.cursor-mcp/oauth/callback",
			"cursor://anysphere.cursor-mcp",
		],
		["warp://mcp/oauth2callback", "warp://mcp"],
		["com.example.app:/oauth", "com.example.app:"],
	])("formats %s as %s", (uri, expected) => {
		expect(formatRedirectDestination(uri)).toBe(expected);
	});

	it("returns null for an unparseable redirect URI", () => {
		expect(formatRedirectDestination("not a url")).toBeNull();
		expect(
			buildOAuthConsentDisplay(
				new URLSearchParams({ client_id: "c", redirect_uri: "nope" }),
				{ skipConsent: null, userId: null, referenceId: null },
			),
		).toBeNull();
	});

	it("labels only self-registered clients as unverified", () => {
		const none = { skipConsent: null, userId: null, referenceId: null };
		expect(isUnverifiedOAuthClient(none)).toBe(true);
		expect(isUnverifiedOAuthClient({ ...none, skipConsent: true })).toBe(false);
		expect(isUnverifiedOAuthClient({ ...none, userId: "u" })).toBe(false);
		expect(isUnverifiedOAuthClient({ ...none, referenceId: "o" })).toBe(false);
	});
});

describe("OAuthConsentSummary", () => {
	it("shows the unverified label and the redirect host", () => {
		const html = renderToStaticMarkup(
			<OAuthConsentSummary
				clientId="dcr-client"
				redirectDestination="cursor://anysphere.cursor-mcp"
				unverified
			/>,
		);
		expect(html).toContain("Unverified app");
		expect(html).toContain("After you approve, you&#x27;ll be sent to");
		expect(html).toContain("cursor://anysphere.cursor-mcp");
	});

	it("omits the label for first-party clients and escapes values", () => {
		const html = renderToStaticMarkup(
			<OAuthConsentSummary
				clientId={'<img src=x onerror="alert(1)">'}
				redirectDestination="<b>claude.ai</b>"
				unverified={false}
			/>,
		);
		expect(html).not.toContain("Unverified app");
		expect(html).not.toContain("<img");
		expect(html).not.toContain("<b>");
		expect(html).toContain("&lt;b&gt;claude.ai&lt;/b&gt;");
	});
});
