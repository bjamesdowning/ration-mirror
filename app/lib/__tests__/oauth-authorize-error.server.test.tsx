/** #36: browser page for an authorize request with an unregistered redirect URI. */
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import OAuthErrorPage, { loader } from "~/routes/oauth.error";
import {
	displayableHost,
	redirectUriHost,
	toAuthorizeRedirectErrorPage,
} from "../oauth-authorize-error.server";

const AUTHORIZE =
	"https://ration.mayutic.com/api/auth/oauth2/authorize?client_id=c&redirect_uri=";

function refusal() {
	return new Response(
		JSON.stringify({
			error: "invalid_redirect",
			error_description: "invalid redirect uri",
		}),
		{ status: 400, headers: { "content-type": "application/json" } },
	);
}

function browserRequest(redirectUri: string, accept = "text/html") {
	return new Request(`${AUTHORIZE}${encodeURIComponent(redirectUri)}`, {
		headers: { accept },
	});
}

async function renderPage(query: string) {
	const data = await loader({
		request: new Request(`https://ration.mayutic.com/oauth/error?${query}`),
	});
	return {
		data,
		html: renderToStaticMarkup(<OAuthErrorPage loaderData={data} />),
	};
}

describe("redirectUriHost / displayableHost", () => {
	it.each([
		["https://claude.ai/api/mcp/auth_callback?x=1", "claude.ai"],
		["http://127.0.0.1:33418/callback", "127.0.0.1:33418"],
		["cursor://anysphere.cursor-mcp/oauth/callback", "anysphere.cursor-mcp"],
		["javascript:alert(1)", null],
		["not a url", null],
		[null, null],
	])("redirectUriHost(%j) is %j", (uri, host) => {
		expect(redirectUriHost(uri)).toBe(host);
	});

	it.each([
		["claude.ai", "claude.ai"],
		["Claude.AI", "claude.ai"],
		["127.0.0.1:33418", "127.0.0.1:33418"],
		["[::1]:8080", "[::1]:8080"],
		["evil.example/phish?x=1", null],
		["user@evil.example", null],
		["<script>alert(1)</script>", null],
		["Your account is locked call 555", null],
		["", null],
		[null, null],
	])("displayableHost(%j) is %j", (value, host) => {
		expect(displayableHost(value)).toBe(host);
	});
});

describe("toAuthorizeRedirectErrorPage", () => {
	it("sends a browser to the error page with the parsed host only", async () => {
		const response = await toAuthorizeRedirectErrorPage(
			browserRequest("https://evil.example/cb?token=secret-value"),
			refusal(),
		);
		expect(response.status).toBe(302);
		const location = response.headers.get("location") ?? "";
		const target = new URL(location, "https://ration.mayutic.com");
		expect(target.pathname).toBe("/oauth/error");
		expect(target.searchParams.get("host")).toBe("evil.example");
		expect(location).not.toContain("secret-value");
		expect(location).not.toContain("cb");
	});

	it("omits the host when the redirect URI has none", async () => {
		const response = await toAuthorizeRedirectErrorPage(
			browserRequest("javascript:alert(1)"),
			refusal(),
		);
		const target = new URL(
			response.headers.get("location") ?? "",
			"https://ration.mayutic.com",
		);
		expect(target.searchParams.has("host")).toBe(false);
	});

	it("leaves API callers, other errors and other paths untouched", async () => {
		const api = refusal();
		expect(
			await toAuthorizeRedirectErrorPage(
				browserRequest("https://x.example", "application/json"),
				api,
			),
		).toBe(api);

		const other = new Response(JSON.stringify({ error: "invalid_client" }), {
			status: 400,
		});
		expect(
			await toAuthorizeRedirectErrorPage(browserRequest("https://x"), other),
		).toBe(other);

		const ok = new Response(null, { status: 302 });
		expect(
			await toAuthorizeRedirectErrorPage(browserRequest("https://x"), ok),
		).toBe(ok);

		const token = refusal();
		expect(
			await toAuthorizeRedirectErrorPage(
				new Request("https://ration.mayutic.com/api/auth/oauth2/token", {
					headers: { accept: "text/html" },
				}),
				token,
			),
		).toBe(token);
	});
});

describe("/oauth/error page", () => {
	it("shows the parsed host and the support line", async () => {
		const { data, html } = await renderPage(
			"reason=invalid_redirect&host=evil.example",
		);
		expect(data.host).toBe("evil.example");
		expect(html).toContain("evil.example");
		expect(html).toContain('href="mailto:support@mayutic.com"');
	});

	it.each([
		"Your Ration account is suspended. Call +1 555 0100 now",
		"<script>alert(1)</script>",
		"https://evil.example/phish?code=1",
		"javascript:alert(document.cookie)",
	])("never renders crafted ?uri= or ?host= text %j", async (crafted) => {
		const query = new URLSearchParams({
			reason: "invalid_redirect",
			uri: crafted,
			host: crafted,
		}).toString();
		const { data, html } = await renderPage(query);
		expect(data.host).toBeNull();
		expect(html).not.toContain(crafted);
		expect(html).not.toContain("<script>");
		expect(html).not.toContain("Requested return host");
		expect(html).toContain("support@mayutic.com");
	});

	it("drops everything but the host from a host value with extra text", async () => {
		const { html } = await renderPage("host=evil.example%2Fpay-here");
		expect(html).not.toContain("pay-here");
		expect(html).not.toContain("evil.example");
	});

	it("renders without a host", async () => {
		const { data, html } = await renderPage("reason=invalid_redirect");
		expect(data.host).toBeNull();
		expect(html).toContain("Connection stopped");
		expect(html).toContain("support@mayutic.com");
	});
});
