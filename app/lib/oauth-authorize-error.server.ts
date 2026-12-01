/**
 * Browser-friendly page for an /oauth2/authorize request refused because its
 * redirect_uri is not registered for the client (#36).
 *
 * The JSON error and its `error_description` stay exactly as Better Auth
 * returns them for API callers. A browser navigation (Accept: text/html) is
 * sent to `/oauth/error` instead, which shows the requested URI as escaped
 * text, truncated, with a line pointing to support.
 */

export const AUTHORIZE_ERROR_PAGE_PATH = "/oauth/error";

/** Longest redirect URI shown on the error page. */
export const AUTHORIZE_ERROR_URI_MAX_CHARS = 120;

/** Truncate for display; the result is rendered as text, never as a link. */
export function truncateRedirectUriForDisplay(
	uri: string,
	max: number = AUTHORIZE_ERROR_URI_MAX_CHARS,
): string {
	const chars = Array.from(uri);
	return chars.length <= max ? uri : `${chars.slice(0, max).join("")}…`;
}

function isBrowserAuthorizeRequest(request: Request): boolean {
	if (request.method !== "GET") return false;
	if (!new URL(request.url).pathname.endsWith("/oauth2/authorize")) {
		return false;
	}
	return (request.headers.get("accept") ?? "").includes("text/html");
}

/**
 * Returns the handler response unchanged unless it is the authorize
 * redirect refusal for a browser, in which case it redirects to the page.
 */
export async function toAuthorizeRedirectErrorPage(
	request: Request,
	response: Response,
): Promise<Response> {
	if (response.status !== 400 || !isBrowserAuthorizeRequest(request)) {
		return response;
	}
	let body: unknown;
	try {
		body = await response.clone().json();
	} catch {
		return response;
	}
	if ((body as { error?: unknown } | null)?.error !== "invalid_redirect") {
		return response;
	}
	const requested = new URL(request.url).searchParams.get("redirect_uri") ?? "";
	const target = new URL(AUTHORIZE_ERROR_PAGE_PATH, request.url);
	target.searchParams.set("reason", "invalid_redirect");
	target.searchParams.set("uri", truncateRedirectUriForDisplay(requested));
	return new Response(null, {
		status: 302,
		headers: {
			Location: `${target.pathname}${target.search}`,
			"Cache-Control": "no-store",
		},
	});
}
