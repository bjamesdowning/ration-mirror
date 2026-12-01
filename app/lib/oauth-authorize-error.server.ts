/**
 * Browser-friendly page for an /oauth2/authorize request refused because its
 * redirect_uri is not registered for the client (#36).
 *
 * The JSON error and its `error_description` stay exactly as Better Auth
 * returns them for API callers. A browser navigation (Accept: text/html) is
 * sent to `/oauth/error` instead. Only the parsed host of the requested
 * redirect URI travels in the query (`host`), and the page shows it only
 * after re-parsing it as a bare host, so no other text from the request or
 * the page URL is ever rendered.
 */

export const AUTHORIZE_ERROR_PAGE_PATH = "/oauth/error";

/** Longest DNS name plus room for a port. */
const MAX_HOST_CHARS = 260;

/** Parsed host of a redirect URI, or null when it won't parse or has none. */
export function redirectUriHost(uri: string | null): string | null {
	if (!uri) return null;
	try {
		const host = new URL(uri).host;
		return host.length > 0 && host.length <= MAX_HOST_CHARS ? host : null;
	} catch {
		return null;
	}
}

/**
 * Host from the error page query, or null. The value must parse as exactly a
 * host (optionally with a port): no path, query, user info or other text.
 */
export function displayableHost(value: string | null): string | null {
	if (!value || value.length > MAX_HOST_CHARS) return null;
	let url: URL;
	try {
		url = new URL(`https://${value}/`);
	} catch {
		return null;
	}
	const exact =
		url.host === value.toLowerCase() &&
		url.pathname === "/" &&
		url.search === "" &&
		url.hash === "" &&
		url.username === "" &&
		url.password === "";
	return exact ? url.host : null;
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
	const host = redirectUriHost(
		new URL(request.url).searchParams.get("redirect_uri"),
	);
	const target = new URL(AUTHORIZE_ERROR_PAGE_PATH, request.url);
	target.searchParams.set("reason", "invalid_redirect");
	if (host) target.searchParams.set("host", host);
	return new Response(null, {
		status: 302,
		headers: {
			Location: `${target.pathname}${target.search}`,
			"Cache-Control": "no-store",
		},
	});
}
