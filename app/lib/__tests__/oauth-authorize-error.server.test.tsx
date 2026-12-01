/** #36: browser page for an authorize request with an unregistered redirect URI. */
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import OAuthErrorPage, { loader } from "~/routes/oauth.error";
import {
	AUTHORIZE_ERROR_URI_MAX_CHARS,
	toAuthorizeRedirectErrorPage,
	truncateRedirectUriForDisplay,
} from "../oauth-authorize-error.server";
import { REGISTRATION_REDIRECT_URI_ERROR_DESCRIPTION } from "../oauth-registration-redirect";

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

describe("truncateRedirectUriForDisplay", () => {
	it("keeps short URIs and truncates long ones with an ellipsis", () => {
		expect(truncateRedirectUriForDisplay("https://claude.ai/cb")).toBe(
			"https://claude.ai/cb",
		);
		const long = `https://example.com/${"a".repeat(300)}`;
		const shown = truncateRedirectUriForDisplay(long);
		expect(Array.from(shown)).toHaveLength(AUTHORIZE_ERROR_URI_MAX_CHARS + 1);
		expect(shown.endsWith("…")).toBe(true);
	});
});

describe("toAuthorizeRedirectErrorPage", () => {
	it("sends a browser to the error page with the truncated URI", async () => {
		const uri = `https://evil.example/${"x".repeat(400)}`;
		const response = await toAuthorizeRedirectErrorPage(
			browserRequest(uri),
			refusal(),
		);
		expect(response.status).toBe(302);
		const location = new URL(
			response.headers.get("location") ?? "",
			"https://ration.mayutic.com",
		);
		expect(location.pathname).toBe("/oauth/error");
		expect(location.searchParams.get("uri")).toBe(
			truncateRedirectUriForDisplay(uri),
		);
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

	it("keeps the support address out of error_description", () => {
		expect(REGISTRATION_REDIRECT_URI_ERROR_DESCRIPTION).not.toContain("@");
	});
});

describe("/oauth/error page", () => {
	it("escapes and truncates the URI and points to support", async () => {
		const hostile = `javascript:alert(1)//<script>alert(2)</script>${"y".repeat(300)}`;
		const data = await loader({
			request: new Request(
				`https://ration.mayutic.com/oauth/error?reason=invalid_redirect&uri=${encodeURIComponent(hostile)}`,
			),
		});
		expect(Array.from(data.uri ?? "")).toHaveLength(
			AUTHORIZE_ERROR_URI_MAX_CHARS + 1,
		);

		const html = renderToStaticMarkup(<OAuthErrorPage loaderData={data} />);
		expect(html).not.toContain("<script>");
		expect(html).toContain("&lt;script&gt;");
		expect(html).not.toMatch(/href="javascript:/i);
		expect(html).toContain("support@mayutic.com");
		expect(html).toContain('href="mailto:support@mayutic.com"');
	});

	it("renders without a URI", async () => {
		const data = await loader({
			request: new Request("https://ration.mayutic.com/oauth/error"),
		});
		expect(data.uri).toBeNull();
		const html = renderToStaticMarkup(<OAuthErrorPage loaderData={data} />);
		expect(html).toContain("Connection stopped");
	});
});
