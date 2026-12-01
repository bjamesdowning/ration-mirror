import type { AppLoadContext } from "react-router";
import type { OAuthConsentSubmitResponseBody } from "~/lib/oauth-consent-client";
import { submitOAuthConsent } from "~/lib/oauth-consent-submit.server";

/**
 * JSON endpoint behind the consent page's Authorize/Deny buttons.
 *
 * CSP `form-action 'self'` covers every redirect a form submit follows, so a
 * native POST that 302s to an https callback (claude.ai, chatgpt.com) is
 * blocked by Chrome and Arc. The page posts here with fetch instead and
 * navigates itself with window.location.assign, which form-action does not
 * govern. The site-wide CSP is unchanged.
 */
export async function action({
	request,
	context,
}: {
	request: Request;
	context: AppLoadContext;
}) {
	const result = await submitOAuthConsent(request, context, { body: "json" });

	if (result.kind === "navigate") {
		const headers = new Headers(result.headers);
		headers.set("Cache-Control", "no-store");
		const body: OAuthConsentSubmitResponseBody = {
			ok: true,
			redirectTo: result.destination,
		};
		return Response.json(body, { status: 200, headers });
	}

	const init = result.response.init ?? {};
	const headers = new Headers(init.headers);
	headers.set("Cache-Control", "no-store");
	const payload = result.response.data as {
		error?: string;
		errorCode?: string;
	};
	const body: OAuthConsentSubmitResponseBody = {
		ok: false,
		error: payload.error ?? "Unable to complete authorization.",
		...(payload.errorCode ? { errorCode: payload.errorCode } : {}),
	};
	return Response.json(body, { status: init.status ?? 400, headers });
}
