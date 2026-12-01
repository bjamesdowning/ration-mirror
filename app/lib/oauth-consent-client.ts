/**
 * Browser side of the consent submit. Kept free of React and DOM globals so
 * it can be unit tested; the page passes in fetch and its own origin.
 */

export const OAUTH_CONSENT_SUBMIT_PATH = "/oauth/consent/submit";

export const OAUTH_CONSENT_CLIENT_ERROR =
	"Unable to complete authorization. Restart the connection from your AI client.";

export type OAuthConsentSubmitResponseBody =
	| { ok: true; redirectTo: string }
	| { ok: false; error: string; errorCode?: string };

export type OAuthConsentClientOutcome =
	| { kind: "navigate"; url: string }
	| { kind: "error"; error: string; errorCode?: string };

/**
 * Only http(s) targets are navigated to. Native schemes and loopback arrive
 * as the same-origin /oauth/return handoff, so a javascript: or data: value
 * is never passed to location.assign even if a response were tampered with.
 */
export function toNavigableConsentRedirect(
	value: unknown,
	origin: string,
): string | null {
	if (typeof value !== "string" || value.length === 0) {
		return null;
	}
	try {
		const parsed = new URL(value, origin);
		if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
			return null;
		}
		return parsed.toString();
	} catch {
		return null;
	}
}

/** JSON body sent to /oauth/consent/submit (the server accepts JSON only). */
export type OAuthConsentSubmitRequestBody = {
	accept: boolean;
	oauth_query_b64: string;
	scopes: string[];
	offline_access: boolean;
};

/** Reads the consent form's fields into the JSON submit body. */
export function consentFormToJson(
	formData: FormData,
): OAuthConsentSubmitRequestBody {
	const oauthQueryB64 = formData.get("oauth_query_b64");
	return {
		accept: formData.get("accept") === "true",
		oauth_query_b64: typeof oauthQueryB64 === "string" ? oauthQueryB64 : "",
		scopes: formData.getAll("scopes").map(String),
		offline_access: formData.get("offline_access") === "true",
	};
}

type UntrustedSubmitBody = {
	ok?: unknown;
	redirectTo?: unknown;
	error?: unknown;
	errorCode?: unknown;
};

function isFromOrigin(response: Response, origin: string): boolean {
	if (response.redirected || !response.url) {
		return false;
	}
	try {
		return new URL(response.url).origin === origin;
	} catch {
		return false;
	}
}

/**
 * POST the consent form as JSON to the JSON endpoint and return where to go next.
 * The target is read only from our own endpoint's JSON, never from the page
 * or its query. `redirect: "error"` refuses any redirect on the way.
 */
export async function postOAuthConsent(
	formData: FormData,
	deps: { fetch: typeof fetch; origin: string },
): Promise<OAuthConsentClientOutcome> {
	let response: Response;
	try {
		response = await deps.fetch(OAUTH_CONSENT_SUBMIT_PATH, {
			method: "POST",
			body: JSON.stringify(consentFormToJson(formData)),
			credentials: "same-origin",
			redirect: "error",
			cache: "no-store",
			headers: {
				Accept: "application/json",
				"Content-Type": "application/json",
			},
		});
	} catch {
		return { kind: "error", error: OAUTH_CONSENT_CLIENT_ERROR };
	}

	if (!isFromOrigin(response, deps.origin)) {
		return { kind: "error", error: OAUTH_CONSENT_CLIENT_ERROR };
	}

	let body: UntrustedSubmitBody | null = null;
	try {
		body = (await response.json()) as UntrustedSubmitBody | null;
	} catch {
		body = null;
	}

	if (response.ok && body?.ok === true) {
		const url = toNavigableConsentRedirect(body.redirectTo, deps.origin);
		if (url) {
			return { kind: "navigate", url };
		}
		return { kind: "error", error: OAUTH_CONSENT_CLIENT_ERROR };
	}

	return {
		kind: "error",
		error:
			typeof body?.error === "string" && body.error.length > 0
				? body.error
				: OAUTH_CONSENT_CLIENT_ERROR,
		...(typeof body?.errorCode === "string"
			? { errorCode: body.errorCode }
			: {}),
	};
}
