import type { data } from "react-router";
import { z } from "zod";
import { getSessionForOAuthFlow } from "~/lib/auth.server";
import { OAUTH_MCP_SCOPES, type OAuthMcpScope } from "~/lib/oauth.constants";
import { invokeOAuth2Consent } from "~/lib/oauth-auth-api.server";
import { markOAuthClientConsented } from "~/lib/oauth-client-prune.server";
import { appendClearOAuthOrgSelectedCookie } from "~/lib/oauth-cookies.server";
import {
	clearOAuthCorrelationCookie,
	getOAuthCorrelationId,
} from "~/lib/oauth-correlation.server";
import {
	buildNativeCallbackHandoffPath,
	shouldUseClientCallbackHandoff,
} from "~/lib/oauth-native-handoff.server";
import {
	buildConsentScopeForSubmit,
	decodeOAuthQueryFromForm,
} from "~/lib/oauth-query.server";
import {
	classifyOAuthClientRedirect,
	getSafeAuthRedirectUrl,
	mapOAuthCallbackError,
} from "~/lib/oauth-redirect.server";
import {
	mapUnknownConsentError,
	oauthErrorResponse,
} from "~/lib/oauth-route-errors.server";
import { logOAuthFlowEvent } from "~/lib/oauth-telemetry.server";

type ConsentErrorResult = ReturnType<typeof data>;

/**
 * Outcome of an Authorize/Deny submit. `destination` is built on the server
 * from Better Auth's oauth2Consent result: the client's registered
 * redirect_uri with code and state (Authorize) or error=access_denied and
 * state (Deny, RFC 6749 §4.1.2.1), or the same-origin /oauth/return handoff
 * for native, loopback and Cursor-hosted callbacks. It never comes from the
 * request. It can carry the authorization code, so it is never logged.
 */
export type OAuthConsentSubmitResult =
	| { kind: "navigate"; destination: string; headers: Headers }
	| { kind: "error"; response: ConsentErrorResult };

/**
 * CSRF guard for the consent POST. The internal oauth2Consent sub-request
 * sets its own Origin (internalAuthOrigin), so Better Auth's origin check
 * never sees the browser's. Check it here: the browser's Origin must be ours,
 * or, when a browser omits Origin, Sec-Fetch-Site must be same-origin.
 */
export function isSameOriginConsentPost(request: Request): boolean {
	const expected = new URL(request.url).origin;
	const origin = request.headers.get("origin");
	if (origin !== null) {
		return origin === expected;
	}
	return request.headers.get("sec-fetch-site") === "same-origin";
}

/** What the Authorize/Deny submit carries; nothing here chooses a redirect. */
export type OAuthConsentSubmitInput = {
	accept: boolean;
	/** Base64 of the signed oauth_query; Better Auth verifies the signature. */
	oauthQueryB64: string | null;
	scopes: string[];
	offlineAccess: boolean;
};

/**
 * JSON body for POST /oauth/consent/submit. Unknown keys (a "redirect_uri",
 * "redirectTo" or "client_id" an attacker adds) are dropped: the destination
 * is rebuilt from the verified oauth_query and the session only.
 */
export const OAuthConsentSubmitJsonSchema = z.object({
	accept: z.boolean(),
	oauth_query_b64: z.string().min(1).max(16_384),
	scopes: z.array(z.string().max(64)).max(32).default([]),
	offline_access: z.boolean().default(false),
});

/** True for `application/json`, with or without parameters such as charset. */
export function isJsonContentType(request: Request): boolean {
	const mediaType = (request.headers.get("content-type") ?? "")
		.split(";")[0]
		.trim()
		.toLowerCase();
	return mediaType === "application/json";
}

/** Native form POST on /oauth/consent (same-origin fallback). */
export async function readConsentFormInput(
	request: Request,
): Promise<OAuthConsentSubmitInput | null> {
	const form = await request.formData();
	const oauthQueryB64 = form.get("oauth_query_b64");
	return {
		accept: form.get("accept") === "true",
		oauthQueryB64: typeof oauthQueryB64 === "string" ? oauthQueryB64 : null,
		scopes: form.getAll("scopes").map(String),
		offlineAccess: form.get("offline_access") === "true",
	};
}

/** JSON submit on /oauth/consent/submit. Null when the body is not valid. */
export async function readConsentJsonInput(
	request: Request,
): Promise<OAuthConsentSubmitInput | null> {
	let raw: unknown;
	try {
		raw = await request.json();
	} catch {
		return null;
	}
	const parsed = OAuthConsentSubmitJsonSchema.safeParse(raw);
	if (!parsed.success) return null;
	return {
		accept: parsed.data.accept,
		oauthQueryB64: parsed.data.oauth_query_b64,
		scopes: parsed.data.scopes,
		offlineAccess: parsed.data.offline_access,
	};
}

export async function submitOAuthConsent(
	request: Request,
	context: Parameters<typeof getSessionForOAuthFlow>[0],
	options: { body: "form" | "json" } = { body: "form" },
): Promise<OAuthConsentSubmitResult> {
	const env = context.cloudflare.env;
	const correlationId = getOAuthCorrelationId(request);
	const fail = (response: ConsentErrorResult): OAuthConsentSubmitResult => ({
		kind: "error",
		response,
	});

	if (!isSameOriginConsentPost(request)) {
		return fail(
			oauthErrorResponse("flow_invalid", {
				step: "consent",
				correlationId,
				status: 403,
			}),
		);
	}

	// The JSON endpoint takes JSON only: a cross-site form (urlencoded,
	// multipart or text/plain, the CORS "simple" types) can never reach it.
	if (options.body === "json" && !isJsonContentType(request)) {
		return fail(
			oauthErrorResponse("flow_invalid", {
				step: "consent",
				correlationId,
				status: 415,
			}),
		);
	}

	const session = await getSessionForOAuthFlow(context, request);
	if (!session) {
		return fail(
			oauthErrorResponse("flow_invalid", { step: "consent", correlationId }),
		);
	}

	const input =
		options.body === "json"
			? await readConsentJsonInput(request)
			: await readConsentFormInput(request);
	if (!input) {
		return fail(
			oauthErrorResponse("flow_invalid", { step: "consent", correlationId }),
		);
	}
	const accept = input.accept;
	const oauthQuery = input.oauthQueryB64
		? decodeOAuthQueryFromForm(input.oauthQueryB64)
		: null;
	const selectedScopes = input.scopes.filter((s): s is OAuthMcpScope =>
		(OAUTH_MCP_SCOPES as readonly string[]).includes(s),
	);
	const offlineAccessSelected = input.offlineAccess;

	if (!oauthQuery) {
		return fail(
			oauthErrorResponse("missing_oauth_query", {
				step: "consent",
				correlationId,
			}),
		);
	}

	if (!new URLSearchParams(oauthQuery).get("sig")) {
		return fail(
			oauthErrorResponse("flow_invalid", { step: "consent", correlationId }),
		);
	}

	const started = Date.now();
	const clientId =
		new URLSearchParams(oauthQuery).get("client_id") ?? undefined;

	try {
		const result = await invokeOAuth2Consent(env, request, {
			accept,
			oauth_query: oauthQuery,
			...(accept
				? {
						scope: buildConsentScopeForSubmit(selectedScopes, oauthQuery, {
							offlineAccessSelected,
						}),
					}
				: {}),
		});

		const redirectUrl = getSafeAuthRedirectUrl(result);
		if (!redirectUrl) {
			return fail(
				oauthErrorResponse("redirect_missing", {
					step: "consent",
					clientId,
					correlationId,
				}),
			);
		}

		const classification = classifyOAuthClientRedirect(redirectUrl);

		if (!accept) {
			const denyHeaders = new Headers();
			appendClearOAuthOrgSelectedCookie(denyHeaders, request);
			// RFC 6749 §4.1.2.1: Deny returns to the client's registered
			// redirect_uri with error=access_denied and the original state.
			// Better Auth builds that URL from the verified oauth_query.
			if (
				classification.kind === "error" &&
				classification.error === "access_denied"
			) {
				logOAuthFlowEvent({
					step: "consent",
					outcome: "error",
					errorCode: "consent_rejected",
					clientId,
					correlationId,
					durationMs: Date.now() - started,
				});
				clearOAuthCorrelationCookie(denyHeaders, request);
				return {
					kind: "navigate",
					destination: shouldUseClientCallbackHandoff(redirectUrl)
						? buildNativeCallbackHandoffPath(redirectUrl)
						: redirectUrl,
					headers: denyHeaders,
				};
			}
			return fail(
				oauthErrorResponse("consent_rejected", {
					step: "consent",
					clientId,
					correlationId,
					headers: denyHeaders,
				}),
			);
		}

		if (classification.kind === "error") {
			return fail(
				oauthErrorResponse(mapOAuthCallbackError(classification.error), {
					step: "consent",
					clientId,
					correlationId,
				}),
			);
		}

		if (classification.kind !== "code" && classification.kind !== "internal") {
			return fail(
				oauthErrorResponse("redirect_missing", {
					step: "consent",
					clientId,
					correlationId,
				}),
			);
		}

		if (clientId) {
			// Evidence for the #36 prune: this client has been approved.
			await markOAuthClientConsented(env.DB, clientId);
		}
		logOAuthFlowEvent({
			step: "consent",
			outcome: "success",
			clientId,
			correlationId,
			durationMs: Date.now() - started,
		});
		const headers = new Headers();
		clearOAuthCorrelationCookie(headers, request);
		appendClearOAuthOrgSelectedCookie(headers, request);
		const destination = shouldUseClientCallbackHandoff(redirectUrl)
			? buildNativeCallbackHandoffPath(redirectUrl)
			: redirectUrl;
		return { kind: "navigate", destination, headers };
	} catch (error) {
		if (error instanceof Response) {
			throw error;
		}
		return fail(
			mapUnknownConsentError(error, {
				step: "consent",
				clientId,
				correlationId,
			}),
		);
	}
}
