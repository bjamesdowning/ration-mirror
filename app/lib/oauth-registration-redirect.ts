/**
 * Redirect URI DENYLIST for NEW dynamic client registrations (#36).
 *
 * `POST /api/auth/oauth2/register` refuses a redirect URI only when:
 * - its scheme is in `REGISTRATION_DENIED_REDIRECT_SCHEMES` (script, data,
 *   local-file and browser-internal schemes),
 * - it is `http:` on anything but the exact loopback hosts `localhost`,
 *   `127.0.0.1` or `[::1]` (parsed hostname),
 * - it is `https:` without a host,
 * - it has a fragment or user info, or `new URL()` cannot parse it.
 * Every other scheme is allowed, so any desktop MCP client's own app scheme
 * (`cursor:`, `warp:`, `goose:`, `zed:`, `com.example.app:` ...) registers.
 *
 * The scheme and host are always read from the parsed URL, never the raw
 * text, so case tricks, leading whitespace or control characters and
 * percent-encoded schemes cannot slip past.
 *
 * Better Auth then applies its own RFC 8252 native rules: a custom scheme
 * needs `scheme://host/path` or the reverse-domain `com.example.app:/path`.
 *
 * Registration only. Authorize and token never call this, so clients
 * registered before #36 keep every redirect URI they already have.
 */

import { isLoopbackHttpRedirect } from "./oauth-loopback-redirect";

/**
 * Schemes a new client may never register as a redirect target. Script and
 * data schemes run or render attacker content in the browser; `file:`,
 * `blob:`, `filesystem:`, `about:` and `view-source:` point at local or
 * browser-internal content; `ws:`, `wss:`, `ftp:` and `mailto:` are not OAuth
 * callbacks. `http:` is handled separately (loopback only).
 */
export const REGISTRATION_DENIED_REDIRECT_SCHEMES: ReadonlySet<string> =
	new Set([
		"javascript:",
		"vbscript:",
		"data:",
		"file:",
		"blob:",
		"filesystem:",
		"about:",
		"view-source:",
		"ws:",
		"wss:",
		"ftp:",
		"mailto:",
	]);

/** Which rule refused a redirect URI. Logged; never shown to the client. */
export type RegistrationRedirectRejectRule =
	| "not_a_string"
	| "unparseable"
	| "fragment"
	| "userinfo"
	| "https_without_host"
	| "http_not_loopback"
	| "scheme_denied";

export type RegistrationRedirectVerdict =
	| { allowed: true }
	| {
			allowed: false;
			rule: RegistrationRedirectRejectRule;
			/** Parsed host only (never the full URI); null when there is none. */
			redirectHost: string | null;
			/** RFC 7591 §3.2.2 `error_description`: names the rule, never echoes the URI. */
			errorDescription: string;
	  };

/**
 * Plain-words reason per rule. `scheme_denied` names the parsed scheme, which
 * can only be one of `REGISTRATION_DENIED_REDIRECT_SCHEMES`.
 */
export const REGISTRATION_REDIRECT_ERROR_DESCRIPTIONS = {
	not_absolute:
		"redirect URIs must be absolute and must not contain a fragment or user info",
	https_without_host: "https redirect URIs must include a host",
	http_not_loopback:
		"http redirect URIs are only allowed for localhost, 127.0.0.1 or [::1]; use https",
	schemeDenied: (scheme: string) => `${scheme} redirect URIs are not allowed`,
} as const;

function describeRejection(
	rule: RegistrationRedirectRejectRule,
	url?: URL,
): string {
	switch (rule) {
		case "https_without_host":
			return REGISTRATION_REDIRECT_ERROR_DESCRIPTIONS.https_without_host;
		case "http_not_loopback":
			return REGISTRATION_REDIRECT_ERROR_DESCRIPTIONS.http_not_loopback;
		case "scheme_denied":
			return REGISTRATION_REDIRECT_ERROR_DESCRIPTIONS.schemeDenied(
				url?.protocol ?? "this scheme",
			);
		default:
			return REGISTRATION_REDIRECT_ERROR_DESCRIPTIONS.not_absolute;
	}
}

function reject(
	rule: RegistrationRedirectRejectRule,
	url?: URL,
): RegistrationRedirectVerdict {
	return {
		allowed: false,
		rule,
		redirectHost: url?.host || null,
		errorDescription: describeRejection(rule, url),
	};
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
	return REGISTRATION_DENIED_REDIRECT_SCHEMES.has(url.protocol)
		? reject("scheme_denied", url)
		: { allowed: true };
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
