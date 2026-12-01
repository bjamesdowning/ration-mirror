/**
 * Browser side of the consent submit. Kept free of React and DOM globals so
 * it can be unit tested; the page passes in fetch and its own origin.
 */

export const OAUTH_CONSENT_SUBMIT_PATH = "/oauth/consent/submit";

/** Shown in <noscript>: Authorize/Deny need JavaScript to submit. */
export const OAUTH_CONSENT_NOSCRIPT_NOTE =
	"Approving a connection needs JavaScript. Turn it on and reload, or contact support@mayutic.com.";

/** Support address every consent submit error names. */
export const OAUTH_CONSENT_SUPPORT_EMAIL = "support@mayutic.com";

/*
 * Fixed consent submit errors. Nothing from the response body or a URL is
 * ever shown; the response picks one of these strings and nothing else.
 */

/** 403: the Origin / Sec-Fetch-Site check refused the POST. */
export const OAUTH_CONSENT_FORBIDDEN_ERROR =
	"Your browser blocked this request. Try again in the same tab, or contact support@mayutic.com.";

/** 415, any other non-OK or unexpected response, or a guard refusal. */
export const OAUTH_CONSENT_CLIENT_ERROR =
	"Something went wrong approving this connection. Please try again, or contact support@mayutic.com.";

/** fetch rejected: offline, DNS, an extension cancelling the request. */
export const OAUTH_CONSENT_NETWORK_ERROR =
	"Couldn't reach Ration. Check your connection and try again, or contact support@mayutic.com.";

/** Codes the page acts on (a restart link); never shown as text. */
const KNOWN_ERROR_CODES = new Set([
	"flow_expired",
	"flow_invalid",
	"flow_step_mismatch",
	"flow_user_mismatch",
	"consent_rejected",
	"org_required",
	"not_member",
	"client_unknown",
	"missing_oauth_query",
	"redirect_missing",
]);

export type OAuthConsentSubmitResponseBody =
	| { ok: true; redirectTo: string }
	| { ok: false; error: string; errorCode?: string };

export type OAuthConsentClientOutcome =
	| { kind: "navigate"; url: string }
	| {
			kind: "error";
			reason: "forbidden" | "network" | "failed";
			error: string;
			errorCode?: string;
	  };

function failed(errorCode?: string): OAuthConsentClientOutcome {
	return {
		kind: "error",
		reason: "failed",
		error: OAUTH_CONSENT_CLIENT_ERROR,
		...(errorCode ? { errorCode } : {}),
	};
}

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
		// Offline, DNS, an extension cancelling the request, or the
		// `redirect: "error"` guard.
		return {
			kind: "error",
			reason: "network",
			error: OAUTH_CONSENT_NETWORK_ERROR,
		};
	}

	if (!isFromOrigin(response, deps.origin)) {
		return failed();
	}

	if (response.status === 403) {
		return {
			kind: "error",
			reason: "forbidden",
			error: OAUTH_CONSENT_FORBIDDEN_ERROR,
		};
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
		return failed();
	}

	// 415, 400, 500 or anything unexpected: one fixed message. A known
	// errorCode is kept only so the page can offer a restart link.
	return failed(
		typeof body?.errorCode === "string" && KNOWN_ERROR_CODES.has(body.errorCode)
			? body.errorCode
			: undefined,
	);
}

export type ConsentSubmitError = { error?: string; errorCode?: string };

/**
 * Posts the consent and navigates only on success. Returns the fixed
 * plain-words error to show otherwise; `navigate` is never called then.
 */
export async function submitConsentAndNavigate(
	formData: FormData,
	deps: {
		fetch: typeof fetch;
		origin: string;
		navigate: (url: string) => void;
	},
): Promise<ConsentSubmitError | null> {
	const outcome = await postOAuthConsent(formData, deps);
	if (outcome.kind === "navigate") {
		deps.navigate(outcome.url);
		return null;
	}
	return {
		error: outcome.error,
		...(outcome.errorCode ? { errorCode: outcome.errorCode } : {}),
	};
}
