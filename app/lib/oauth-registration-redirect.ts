/**
 * Redirect URI policy for NEW dynamic client registrations (#36).
 *
 * `POST /api/auth/oauth2/register` accepts a redirect URI only when it is:
 * - `https:` with a host,
 * - loopback `http:` (parsed hostname exactly `localhost`, `127.0.0.1` or
 *   `[::1]`, any port or path), or
 * - a native MCP client scheme in `NATIVE_MCP_CALLBACK_PROTOCOLS`.
 * Everything else is refused: `javascript:`, `data:`, `file:`, non-loopback
 * `http:`, any fragment, any user info, anything `new URL()` cannot parse.
 *
 * The scheme and host are always read from the parsed URL, never the raw
 * text, so case tricks, leading whitespace or control characters and
 * percent-encoded schemes cannot slip past.
 *
 * Registration only. Authorize and token never call this, so clients
 * registered before #36 keep every redirect URI they already have.
 */

import { NATIVE_MCP_CALLBACK_PROTOCOLS } from "./oauth.constants";
import { isLoopbackHttpRedirect } from "./oauth-loopback-redirect";

/** RFC 7591 §3.2.2 error description; never echoes the submitted URI. */
export const REGISTRATION_REDIRECT_URI_ERROR_DESCRIPTION =
	"redirect_uris must use https, a loopback http address, or a supported app scheme, without a fragment";

/** Which rule refused a redirect URI. Logged; never shown to the client. */
export type RegistrationRedirectRejectRule =
	| "not_a_string"
	| "unparseable"
	| "fragment"
	| "userinfo"
	| "https_without_host"
	| "http_not_loopback"
	| "scheme_not_allowed";

export type RegistrationRedirectVerdict =
	| { allowed: true }
	| {
			allowed: false;
			rule: RegistrationRedirectRejectRule;
			/** Parsed host only (never the full URI); null when there is none. */
			redirectHost: string | null;
	  };

const NATIVE_SCHEMES: ReadonlySet<string> = new Set(
	NATIVE_MCP_CALLBACK_PROTOCOLS,
);

function reject(
	rule: RegistrationRedirectRejectRule,
	url?: URL,
): RegistrationRedirectVerdict {
	return { allowed: false, rule, redirectHost: url?.host || null };
}

export function checkRegistrationRedirectUri(
	uri: unknown,
): RegistrationRedirectVerdict {
	if (typeof uri !== "string") return reject("not_a_string");
	let url: URL;
	try {
		url = new URL(uri);
	} catch {
		return reject("unparseable");
	}
	// A trailing "#" defines an (empty) fragment that URL.hash hides.
	if (url.hash !== "" || uri.includes("#")) return reject("fragment", url);
	if (url.username !== "" || url.password !== "") {
		return reject("userinfo", url);
	}
	if (url.protocol === "https:") {
		return url.hostname !== ""
			? { allowed: true }
			: reject("https_without_host", url);
	}
	if (url.protocol === "http:") {
		return isLoopbackHttpRedirect(url.href)
			? { allowed: true }
			: reject("http_not_loopback", url);
	}
	return NATIVE_SCHEMES.has(url.protocol)
		? { allowed: true }
		: reject("scheme_not_allowed", url);
}

export function isAllowedRegistrationRedirectUri(uri: string): boolean {
	return checkRegistrationRedirectUri(uri).allowed;
}

/**
 * First refused `redirect_uris` entry in a registration body, or null when
 * all pass. A body without a `redirect_uris` array is left to Better Auth's
 * own schema validation.
 */
export function findRejectedRegistrationRedirectUri(
	body: unknown,
): Extract<RegistrationRedirectVerdict, { allowed: false }> | null {
	if (!body || typeof body !== "object") return null;
	const uris = (body as { redirect_uris?: unknown }).redirect_uris;
	if (!Array.isArray(uris)) return null;
	for (const uri of uris) {
		const verdict = checkRegistrationRedirectUri(uri);
		if (!verdict.allowed) return verdict;
	}
	return null;
}
