/**
 * v1.13.4: Authorize did nothing for https callbacks (claude.ai). The
 * consent form was a native POST that 302'd cross-origin, and CSP
 * `form-action 'self'` blocks redirects a form submit follows. The page now
 * posts to /oauth/consent/submit with fetch and navigates itself with the
 * server-built URL from the JSON response.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const session = vi.hoisted(() => ({
	current: {
		session: { id: "s1", activeOrganizationId: "org-1" },
		user: { id: "user-1" },
	} as unknown,
}));
const invokeOAuth2Consent = vi.hoisted(() => vi.fn());
const markOAuthClientConsented = vi.hoisted(() => vi.fn());

vi.mock("~/lib/auth.server", () => ({
	getAuth: () => ({ $context: Promise.resolve({ secret: "unused" }) }),
	getSessionForOAuthFlow: async () => session.current,
}));
vi.mock("~/lib/oauth-auth-api.server", () => ({ invokeOAuth2Consent }));
vi.mock("~/lib/oauth-client-prune.server", () => ({
	markOAuthClientConsented,
}));

const { action: submitAction } = await import("~/routes/oauth.consent.submit");
const { action: pageAction } = await import("~/routes/oauth.consent");
const { isSameOriginConsentPost } = await import(
	"~/lib/oauth-consent-submit.server"
);
const {
	OAUTH_CONSENT_CLIENT_ERROR,
	OAUTH_CONSENT_FORBIDDEN_ERROR,
	OAUTH_CONSENT_NETWORK_ERROR,
	OAUTH_CONSENT_SUBMIT_PATH,
	consentFormToJson,
	postOAuthConsent,
	toNavigableConsentRedirect,
} = await import("~/lib/oauth-consent-client");
const { encodeOAuthQueryForForm } = await import("~/lib/oauth-query.server");
const { decodeNativeCallbackTarget, validateClientCallbackHandoffTarget } =
	await import("~/lib/oauth-native-handoff.server");

const ORIGIN = "https://ration.mayutic.com";
const CODE = "authz-code-SHOULD-NEVER-BE-LOGGED-7f3a";
const STATE = "state-abc";

const CALLBACKS = {
	claude: "https://claude.ai/api/mcp/auth_callback",
	cursor: "cursor://anysphere.cursor-mcp/oauth/callback",
	loopback: "http://127.0.0.1:33418/callback",
} as const;

function signedQuery(redirectUri: string) {
	return new URLSearchParams({
		response_type: "code",
		client_id: "dcr-client",
		redirect_uri: redirectUri,
		scope: "mcp:read offline_access",
		state: STATE,
		exp: String(Math.floor(Date.now() / 1000) + 600),
		sig: "signed-by-better-auth",
	}).toString();
}

function consentForm(
	redirectUri: string,
	extra: Record<string, string> = {},
	accept = "true",
) {
	const form = new FormData();
	form.set(
		"oauth_query_b64",
		encodeOAuthQueryForForm(signedQuery(redirectUri)),
	);
	form.set("accept", accept);
	form.append("scopes", "mcp:read");
	for (const [key, value] of Object.entries(extra)) form.set(key, value);
	return form;
}

/**
 * The JSON endpoint gets the JSON body the page sends; the native page POST
 * on /oauth/consent keeps its form body.
 */
function consentRequest(
	form: FormData,
	headers: Record<string, string> = { origin: ORIGIN },
	path = OAUTH_CONSENT_SUBMIT_PATH,
) {
	if (path === OAUTH_CONSENT_SUBMIT_PATH) {
		return new Request(`${ORIGIN}${path}`, {
			method: "POST",
			headers: { "content-type": "application/json", ...headers },
			body: JSON.stringify(consentFormToJson(form)),
		});
	}
	return new Request(`${ORIGIN}${path}`, {
		method: "POST",
		headers,
		body: form,
	});
}

const context = { cloudflare: { env: { DB: {} } } } as never;

/** Better Auth's oauth2Consent result: the registered redirect_uri + code + state. */
function betterAuthApproves(redirectUri: string) {
	const url = new URL(redirectUri);
	url.searchParams.set("code", CODE);
	url.searchParams.set("state", STATE);
	invokeOAuth2Consent.mockResolvedValue({
		redirect: true,
		url: url.toString(),
	});
	return url.toString();
}

/** A same-origin fetch Response as the browser would see it. */
function asBrowserResponse(response: Response, url = `${ORIGIN}/x`) {
	Object.defineProperty(response, "url", { value: url });
	return response;
}

/** Browser fetch wired to the real submit route action. */
function fetchIntoSubmitRoute(): typeof fetch {
	return (async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(new URL(String(input), ORIGIN), {
			...init,
			headers: { ...(init?.headers as object), origin: ORIGIN },
		});
		const response = await submitAction({ request, context });
		return asBrowserResponse(response, request.url);
	}) as typeof fetch;
}

let logged: string[];
beforeEach(() => {
	invokeOAuth2Consent.mockReset();
	markOAuthClientConsented.mockReset();
	logged = [];
	for (const level of ["log", "info", "warn", "error", "debug"] as const) {
		vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
			logged.push(
				args
					.map((a) => (typeof a === "string" ? a : JSON.stringify(a)))
					.join(" "),
			);
		});
	}
});
afterEach(() => {
	vi.restoreAllMocks();
});

describe("consent submit endpoint", () => {
	it("returns the https callback with code for claude.ai instead of a 302", async () => {
		const expected = betterAuthApproves(CALLBACKS.claude);
		const response = await submitAction({
			request: consentRequest(consentForm(CALLBACKS.claude)),
			context,
		});

		expect(response.status).toBe(200);
		expect(response.headers.get("location")).toBeNull();
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(response.headers.get("content-security-policy")).toBeNull();
		expect(await response.json()).toEqual({ ok: true, redirectTo: expected });
		expect(markOAuthClientConsented).toHaveBeenCalledWith({}, "dcr-client");
	});

	it.each([
		["cursor", CALLBACKS.cursor],
		["loopback", CALLBACKS.loopback],
	])(
		"returns the same-origin /oauth/return handoff for %s",
		async (_label, uri) => {
			const expected = betterAuthApproves(uri);
			const response = await submitAction({
				request: consentRequest(consentForm(uri)),
				context,
			});
			const body = (await response.json()) as {
				ok: boolean;
				redirectTo: string;
			};

			expect(response.status).toBe(200);
			expect(body.ok).toBe(true);
			expect(body.redirectTo.startsWith("/oauth/return?to=")).toBe(true);
			const target = decodeNativeCallbackTarget(
				new URL(body.redirectTo, ORIGIN).searchParams.get("to") ?? "",
			);
			expect(target).toBe(expected);
			expect(validateClientCallbackHandoffTarget(target)).toBe(expected);
		},
	);

	it("takes the target only from Better Auth, never from the request", async () => {
		const expected = betterAuthApproves(CALLBACKS.claude);
		const body = {
			...consentFormToJson(consentForm(CALLBACKS.claude)),
			redirectTo: "https://evil.example/steal",
			redirect_uri: "https://evil.example/steal",
			client_id: "attacker-client",
		};
		const request = new Request(
			`${ORIGIN}${OAUTH_CONSENT_SUBMIT_PATH}?redirect_uri=https://evil.example/x`,
			{
				method: "POST",
				headers: { origin: ORIGIN, "content-type": "application/json" },
				body: JSON.stringify(body),
			},
		);
		const response = await submitAction({ request, context });

		expect(await response.json()).toEqual({ ok: true, redirectTo: expected });
		const [, , sent] = invokeOAuth2Consent.mock.calls[0];
		expect(JSON.stringify(sent)).not.toContain("evil.example");
		expect(JSON.stringify(sent)).not.toContain("attacker-client");
	});

	it.each([
		["a foreign Origin", { origin: "https://evil.example" }],
		["Origin: null", { origin: "null" }],
		["no Origin and a cross-site fetch", { "sec-fetch-site": "cross-site" }],
		["no Origin and no Sec-Fetch-Site", {}],
	])("refuses a cross-origin consent POST (%s)", async (_label, headers) => {
		betterAuthApproves(CALLBACKS.claude);
		const response = await submitAction({
			request: consentRequest(consentForm(CALLBACKS.claude), headers),
			context,
		});

		expect(response.status).toBe(403);
		expect(await response.json()).toMatchObject({
			ok: false,
			errorCode: "flow_invalid",
		});
		expect(invokeOAuth2Consent).not.toHaveBeenCalled();
		expect(markOAuthClientConsented).not.toHaveBeenCalled();
	});

	it.each([
		[
			"application/x-www-form-urlencoded",
			"application/x-www-form-urlencoded",
			() =>
				new URLSearchParams({
					accept: "true",
					oauth_query_b64: encodeOAuthQueryForForm(
						signedQuery(CALLBACKS.claude),
					),
				}).toString(),
		],
		["text/plain", "text/plain", () => JSON.stringify({ accept: true })],
		["multipart/form-data", null, () => consentForm(CALLBACKS.claude)],
		["a missing Content-Type", "", () => JSON.stringify({ accept: true })],
		[
			"a JSON look-alike",
			"application/json-patch+json",
			() => JSON.stringify(consentFormToJson(consentForm(CALLBACKS.claude))),
		],
	] as const)(
		"refuses a %s submit with 415 and no redirect",
		async (_label, type, body) => {
			betterAuthApproves(CALLBACKS.claude);
			const headers: Record<string, string> = { origin: ORIGIN };
			if (type) headers["content-type"] = type;
			const request = new Request(`${ORIGIN}${OAUTH_CONSENT_SUBMIT_PATH}`, {
				method: "POST",
				headers,
				body: body(),
			});
			if (type === "") request.headers.delete("content-type");
			const response = await submitAction({ request, context });

			expect(response.status).toBe(415);
			const json = await response.json();
			expect(json).toMatchObject({ ok: false, errorCode: "flow_invalid" });
			expect(json).not.toHaveProperty("redirectTo");
			expect(invokeOAuth2Consent).not.toHaveBeenCalled();
			expect(markOAuthClientConsented).not.toHaveBeenCalled();
		},
	);

	it.each([
		["invalid JSON", "{not json"],
		["a missing oauth_query_b64", JSON.stringify({ accept: true })],
		[
			"a string accept",
			JSON.stringify({ accept: "true", oauth_query_b64: "x" }),
		],
	])("refuses %s with no redirect", async (_label, raw) => {
		betterAuthApproves(CALLBACKS.claude);
		const response = await submitAction({
			request: new Request(`${ORIGIN}${OAUTH_CONSENT_SUBMIT_PATH}`, {
				method: "POST",
				headers: { origin: ORIGIN, "content-type": "application/json" },
				body: raw,
			}),
			context,
		});
		expect(response.status).toBe(400);
		const json = await response.json();
		expect(json).toMatchObject({ ok: false, errorCode: "flow_invalid" });
		expect(json).not.toHaveProperty("redirectTo");
		expect(invokeOAuth2Consent).not.toHaveBeenCalled();
	});

	it("accepts a same-origin POST without Origin when Sec-Fetch-Site says so", () => {
		expect(
			isSameOriginConsentPost(
				consentRequest(new FormData(), { "sec-fetch-site": "same-origin" }),
			),
		).toBe(true);
	});

	it("refuses the native page POST from another origin too", async () => {
		betterAuthApproves(CALLBACKS.cursor);
		const result = await pageAction({
			request: consentRequest(
				consentForm(CALLBACKS.cursor),
				{ origin: "https://evil.example" },
				"/oauth/consent",
			),
			context,
		});
		expect(result).toMatchObject({ init: { status: 403 } });
		expect(invokeOAuth2Consent).not.toHaveBeenCalled();
	});

	it.each([
		["an https callback", CALLBACKS.claude, (u: string, e: string) => u === e],
		[
			"a native callback (via /oauth/return)",
			CALLBACKS.cursor,
			(u: string) => u.startsWith("/oauth/return?to="),
		],
		[
			"a loopback callback (via /oauth/return)",
			CALLBACKS.loopback,
			(u: string) => u.startsWith("/oauth/return?to="),
		],
	])(
		"Deny returns the client's callback with error=access_denied and state for %s",
		async (_label, uri, check) => {
			const denied = `${uri}?error=access_denied&error_description=${encodeURIComponent("The user denied the request")}&state=${STATE}`;
			invokeOAuth2Consent.mockResolvedValue({ redirect: true, url: denied });
			const response = await submitAction({
				request: consentRequest(consentForm(uri, {}, "false")),
				context,
			});
			expect(response.status).toBe(200);
			const body = (await response.json()) as {
				ok: boolean;
				redirectTo: string;
			};
			expect(body.ok).toBe(true);
			expect(check(body.redirectTo, denied)).toBe(true);
			const [, , sent] = invokeOAuth2Consent.mock.calls[0];
			expect(sent).toMatchObject({ accept: false });
			expect(markOAuthClientConsented).not.toHaveBeenCalled();
			if (body.redirectTo.startsWith("/oauth/return?to=")) {
				const target = decodeNativeCallbackTarget(
					new URL(body.redirectTo, ORIGIN).searchParams.get("to") ?? "",
				);
				expect(validateClientCallbackHandoffTarget(target)).toBe(denied);
			}
		},
	);

	it("Deny without an access_denied redirect from Better Auth is an error with no target", async () => {
		invokeOAuth2Consent.mockResolvedValue({
			redirect: true,
			url: `${CALLBACKS.claude}?code=${CODE}&state=${STATE}`,
		});
		const response = await submitAction({
			request: consentRequest(consentForm(CALLBACKS.claude, {}, "false")),
			context,
		});
		expect(response.status).toBe(400);
		const body = await response.json();
		expect(body).toMatchObject({ ok: false, errorCode: "consent_rejected" });
		expect(body).not.toHaveProperty("redirectTo");
	});

	it("returns a JSON error without a target when there is no session", async () => {
		const saved = session.current;
		session.current = null;
		try {
			const anon = await submitAction({
				request: consentRequest(consentForm(CALLBACKS.claude)),
				context,
			});
			expect(anon.status).toBe(400);
			const body = await anon.json();
			expect(body).toMatchObject({ ok: false, errorCode: "flow_invalid" });
			expect(body).not.toHaveProperty("redirectTo");
		} finally {
			session.current = saved;
		}
	});

	it("never logs the code-bearing redirect URL", async () => {
		for (const uri of Object.values(CALLBACKS)) {
			betterAuthApproves(uri);
			await submitAction({
				request: consentRequest(consentForm(uri)),
				context,
			});
		}
		const output = logged.join("\n");
		expect(output).toContain("oauth_flow");
		expect(output).not.toContain(CODE);
		expect(output).not.toContain("code=");
		expect(output).not.toContain("auth_callback");
		expect(output).not.toContain("/oauth/return?to=");
	});

	it("keeps the native page POST working for same-origin handoffs", async () => {
		betterAuthApproves(CALLBACKS.cursor);
		const thrown = await pageAction({
			request: consentRequest(
				consentForm(CALLBACKS.cursor),
				{ origin: ORIGIN },
				"/oauth/consent",
			),
			context,
		}).catch((error: unknown) => error);
		expect(thrown).toBeInstanceOf(Response);
		const response = thrown as Response;
		expect(response.status).toBe(302);
		expect(
			response.headers.get("location")?.startsWith("/oauth/return?to="),
		).toBe(true);
	});
});

describe("consent page client submit", () => {
	it.each([
		["claude.ai (https)", CALLBACKS.claude, (u: string, e: string) => u === e],
		[
			"cursor://",
			CALLBACKS.cursor,
			(u: string) => u.startsWith(`${ORIGIN}/oauth/return?to=`),
		],
		[
			"loopback",
			CALLBACKS.loopback,
			(u: string) => u.startsWith(`${ORIGIN}/oauth/return?to=`),
		],
	])("Authorize yields a navigable URL for %s", async (_label, uri, check) => {
		const expected = betterAuthApproves(uri);
		const outcome = await postOAuthConsent(consentForm(uri), {
			fetch: fetchIntoSubmitRoute(),
			origin: ORIGIN,
		});
		expect(outcome.kind).toBe("navigate");
		if (outcome.kind !== "navigate") return;
		expect(check(outcome.url, expected)).toBe(true);
	});

	it("posts same-origin with credentials and refuses redirects", async () => {
		const fetchMock = vi.fn(async () =>
			asBrowserResponse(
				Response.json({ ok: true, redirectTo: `${CALLBACKS.claude}?code=x` }),
			),
		);
		await postOAuthConsent(new FormData(), {
			fetch: fetchMock as unknown as typeof fetch,
			origin: ORIGIN,
		});
		expect(fetchMock).toHaveBeenCalledWith(
			OAUTH_CONSENT_SUBMIT_PATH,
			expect.objectContaining({
				method: "POST",
				credentials: "same-origin",
				redirect: "error",
			}),
		);
		const init = (
			fetchMock.mock.calls[0] as unknown as [string, RequestInit]
		)[1];
		expect(new Headers(init.headers).get("content-type")).toBe(
			"application/json",
		);
		expect(JSON.parse(String(init.body))).toEqual({
			accept: false,
			oauth_query_b64: "",
			scopes: [],
			offline_access: false,
		});
	});

	it.each([
		[
			"a redirected response",
			() => {
				const r = asBrowserResponse(
					Response.json({ ok: true, redirectTo: CALLBACKS.claude }),
				);
				Object.defineProperty(r, "redirected", { value: true });
				return r;
			},
		],
		[
			"a response from another origin",
			() =>
				asBrowserResponse(
					Response.json({ ok: true, redirectTo: CALLBACKS.claude }),
					"https://evil.example/oauth/consent/submit",
				),
		],
		[
			"a response with no URL",
			() => Response.json({ ok: true, redirectTo: CALLBACKS.claude }),
		],
		[
			"a javascript: target",
			() =>
				asBrowserResponse(
					Response.json({ ok: true, redirectTo: "javascript:alert(1)" }),
				),
		],
		[
			"a 415",
			() => asBrowserResponse(Response.json({ ok: false }, { status: 415 })),
		],
	])("does not navigate for %s (generic error)", async (_label, make) => {
		const outcome = await postOAuthConsent(new FormData(), {
			fetch: (async () => make()) as unknown as typeof fetch,
			origin: ORIGIN,
		});
		expect(outcome).toEqual({
			kind: "error",
			reason: "failed",
			error: OAUTH_CONSENT_CLIENT_ERROR,
		});
	});

	it("does not navigate for a 403 and says the browser blocked it", async () => {
		const outcome = await postOAuthConsent(new FormData(), {
			fetch: (async () =>
				asBrowserResponse(
					Response.json({ ok: false }, { status: 403 }),
				)) as unknown as typeof fetch,
			origin: ORIGIN,
		});
		expect(outcome).toEqual({
			kind: "error",
			reason: "forbidden",
			error: OAUTH_CONSENT_FORBIDDEN_ERROR,
		});
	});

	it("does not navigate when fetch rejects and says Ration was unreachable", async () => {
		const outcome = await postOAuthConsent(new FormData(), {
			fetch: (async () => {
				throw new TypeError("Failed to fetch");
			}) as unknown as typeof fetch,
			origin: ORIGIN,
		});
		expect(outcome).toEqual({
			kind: "error",
			reason: "network",
			error: OAUTH_CONSENT_NETWORK_ERROR,
		});
	});

	it("does not navigate for a non-2xx response that claims ok", async () => {
		const outcome = await postOAuthConsent(new FormData(), {
			fetch: (async () =>
				asBrowserResponse(
					Response.json(
						{ ok: true, redirectTo: CALLBACKS.claude },
						{ status: 500 },
					),
				)) as unknown as typeof fetch,
			origin: ORIGIN,
		});
		expect(outcome).toEqual({
			kind: "error",
			reason: "failed",
			error: OAUTH_CONSENT_CLIENT_ERROR,
		});
	});

	it("keeps a known error code but never echoes the server's text", async () => {
		const outcome = await postOAuthConsent(new FormData(), {
			fetch: (async () =>
				asBrowserResponse(
					Response.json(
						{ ok: false, error: "Expired.", errorCode: "flow_invalid" },
						{ status: 400 },
					),
				)) as unknown as typeof fetch,
			origin: ORIGIN,
		});
		expect(outcome).toEqual({
			kind: "error",
			reason: "failed",
			error: OAUTH_CONSENT_CLIENT_ERROR,
			errorCode: "flow_invalid",
		});
	});

	it("only navigates to http(s) targets", () => {
		expect(toNavigableConsentRedirect(CALLBACKS.claude, ORIGIN)).toBe(
			CALLBACKS.claude,
		);
		expect(toNavigableConsentRedirect("/oauth/return?to=abc", ORIGIN)).toBe(
			`${ORIGIN}/oauth/return?to=abc`,
		);
		for (const bad of [
			"javascript:alert(1)",
			"data:text/html,x",
			CALLBACKS.cursor,
			"",
			42,
			null,
		]) {
			expect(toNavigableConsentRedirect(bad, ORIGIN)).toBeNull();
		}
	});
});
