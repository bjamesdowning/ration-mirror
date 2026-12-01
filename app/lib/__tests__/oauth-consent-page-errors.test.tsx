/**
 * v1.13.4: when the consent submit is blocked (403, 415, network error or a
 * response the client guard refuses) or fails, the page shows a plain-words
 * alert with the support address and never navigates. With JavaScript off a
 * <noscript> note explains why the buttons do nothing.
 */
import { renderToStaticMarkup } from "react-dom/server";
import { createMemoryRouter, RouterProvider } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { OAuthConsentView } from "~/components/oauth/OAuthConsentView";
import {
	type ConsentSubmitError,
	OAUTH_CONSENT_CLIENT_ERROR,
	OAUTH_CONSENT_FORBIDDEN_ERROR,
	OAUTH_CONSENT_NETWORK_ERROR,
	OAUTH_CONSENT_NOSCRIPT_NOTE,
	OAUTH_CONSENT_SUPPORT_EMAIL,
	submitConsentAndNavigate,
} from "~/lib/oauth-consent-client";
import { buildOAuthConsentDisplay } from "~/lib/oauth-consent-display";
import type { OAuthConsentLoaderData } from "~/routes/oauth.consent";

vi.mock("~/lib/auth.server", () => ({
	getAuth: () => ({ $context: Promise.resolve({ secret: "unused" }) }),
	getSessionForOAuthFlow: async () => null,
}));

const { default: OAuthConsentPage } = await import("~/routes/oauth.consent");

const ORIGIN = "https://ration.mayutic.com";
const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
// Exact strings agreed with Support and the Lead; tests pin them.
const FORBIDDEN_EXACT =
	"Your browser blocked this request. Try again in the same tab, or contact support@mayutic.com.";
const GENERIC_EXACT =
	"Something went wrong approving this connection. Please try again, or contact support@mayutic.com.";
const NETWORK_EXACT =
	"Couldn't reach Ration. Check your connection and try again, or contact support@mayutic.com.";
const NOSCRIPT_EXACT =
	"Approving a connection needs JavaScript. Turn it on and reload, or contact support@mayutic.com.";

function loaderData(): OAuthConsentLoaderData {
	const verified = new URLSearchParams({
		client_id: "dcr-client",
		redirect_uri: CALLBACK,
		scope: "mcp:read offline_access",
	});
	const display = buildOAuthConsentDisplay(verified, {
		skipConsent: null,
		userId: null,
		referenceId: null,
	});
	if (!display) throw new Error("display");
	return {
		ok: true as const,
		...display,
		hasRequestedScopes: true,
		oauthQueryB64: "b64",
		selectOrgHref: "/oauth/select-org?oauth_query=x",
		correlationId: "c",
	} as OAuthConsentLoaderData;
}

/** A Response as the browser's fetch returns it, from our own origin. */
function sameOrigin(response: Response, redirected = false) {
	Object.defineProperty(response, "url", {
		value: `${ORIGIN}/oauth/consent/submit`,
	});
	if (redirected)
		Object.defineProperty(response, "redirected", { value: true });
	return response;
}

const fetchReturning = (make: () => Response | Promise<Response>) =>
	(async () => make()) as unknown as typeof fetch;

async function submitWith(fetchImpl: typeof fetch) {
	const navigate = vi.fn();
	const error = await submitConsentAndNavigate(new FormData(), {
		fetch: fetchImpl,
		origin: ORIGIN,
		navigate,
	});
	return { error, navigate };
}

/** Renders inside a memory router, since the page uses react-router's Form. */
function renderInRouter(element: React.ReactElement) {
	const router = createMemoryRouter([{ path: "/oauth/consent", element }], {
		initialEntries: ["/oauth/consent"],
	});
	return renderToStaticMarkup(<RouterProvider router={router} />);
}

function renderView(error: ConsentSubmitError | null) {
	return renderInRouter(
		<OAuthConsentView
			loaderData={loaderData()}
			error={error}
			hydrated
			pending={false}
		/>,
	);
}

/** Text of the single role="alert" element, HTML entities decoded. */
function alertText(html: string): string | null {
	const match = html.match(/<p[^>]*role="alert"[^>]*>([\s\S]*?)<\/p>/);
	if (!match) return null;
	return match[1]
		.replace(/<[^>]+>/g, "")
		.replace(/&#x27;|&#39;/g, "'")
		.replace(/&quot;/g, '"')
		.replace(/&amp;/g, "&");
}

const errorBody = (status: number) =>
	fetchReturning(() =>
		sameOrigin(
			Response.json(
				{
					ok: false,
					error: "server detail D1 timeout",
					errorCode: "flow_invalid",
				},
				{ status },
			),
		),
	);

describe("consent page submit errors", () => {
	it("uses the exact agreed strings", () => {
		expect(OAUTH_CONSENT_FORBIDDEN_ERROR).toBe(FORBIDDEN_EXACT);
		expect(OAUTH_CONSENT_CLIENT_ERROR).toBe(GENERIC_EXACT);
		expect(OAUTH_CONSENT_NETWORK_ERROR).toBe(NETWORK_EXACT);
		expect(OAUTH_CONSENT_NOSCRIPT_NOTE).toBe(NOSCRIPT_EXACT);
		for (const text of [
			FORBIDDEN_EXACT,
			GENERIC_EXACT,
			NETWORK_EXACT,
			NOSCRIPT_EXACT,
		]) {
			expect(text).toContain(OAUTH_CONSENT_SUPPORT_EMAIL);
		}
	});

	it.each([
		["a 403", errorBody(403), FORBIDDEN_EXACT],
		["a 415", errorBody(415), GENERIC_EXACT],
		["a 400", errorBody(400), GENERIC_EXACT],
		["a 500", errorBody(500), GENERIC_EXACT],
		[
			"a network error",
			(async () => {
				throw new TypeError("Failed to fetch");
			}) as unknown as typeof fetch,
			NETWORK_EXACT,
		],
		[
			"a redirected response (client guard)",
			fetchReturning(() =>
				sameOrigin(Response.json({ ok: true, redirectTo: CALLBACK }), true),
			),
			GENERIC_EXACT,
		],
		[
			"a javascript: target (client guard)",
			fetchReturning(() =>
				sameOrigin(
					Response.json({ ok: true, redirectTo: "javascript:alert(1)" }),
				),
			),
			GENERIC_EXACT,
		],
	] as const)(
		"%s shows the exact alert, re-enables the buttons and does not navigate",
		async (_label, fetchImpl, expected) => {
			const { error, navigate } = await submitWith(fetchImpl);

			expect(navigate).not.toHaveBeenCalled();
			expect(error?.error).toBe(expected);

			const html = renderView(error);
			expect(alertText(html)).toBe(expected);
			expect(alertText(html)).toContain("support@mayutic.com");
			expect(html).not.toContain("server detail");
			expect(html).not.toContain("/oauth/consent/submit");
			expect(html).not.toContain(CALLBACK);
			expect(html).not.toMatch(/<button[^>]*\sdisabled=""/);
		},
	);

	it("Deny navigates to the client's access_denied callback with no alert", async () => {
		const denied = `${CALLBACK}?error=access_denied&state=s`;
		const { error, navigate } = await submitWith(
			fetchReturning(() =>
				sameOrigin(Response.json({ ok: true, redirectTo: denied })),
			),
		);
		expect(error).toBeNull();
		expect(navigate).toHaveBeenCalledTimes(1);
		expect(navigate).toHaveBeenCalledWith(denied);
		expect(alertText(renderView(error))).toBeNull();
	});

	it("navigates once on success and shows no alert", async () => {
		const { error, navigate } = await submitWith(
			fetchReturning(() =>
				sameOrigin(
					Response.json({ ok: true, redirectTo: `${CALLBACK}?code=c&state=s` }),
				),
			),
		);
		expect(error).toBeNull();
		expect(navigate).toHaveBeenCalledTimes(1);
		expect(navigate).toHaveBeenCalledWith(`${CALLBACK}?code=c&state=s`);
		expect(alertText(renderView(null))).toBeNull();
	});
});

describe("consent page without JavaScript", () => {
	it("renders the noscript note in the page HTML", () => {
		const html = renderInRouter(<OAuthConsentPage loaderData={loaderData()} />);
		const noscript = html.match(/<noscript>([\s\S]*?)<\/noscript>/);
		expect(noscript).not.toBeNull();
		expect(noscript?.[1]).toContain(NOSCRIPT_EXACT);
		// Server render: buttons stay disabled until hydration.
		expect(html).toMatch(/<button[^>]*\sdisabled=""/);
	});
});
