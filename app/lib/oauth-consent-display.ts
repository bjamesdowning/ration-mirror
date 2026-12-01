/**
 * What the OAuth consent screen shows (#36). Every field comes from the
 * Better Auth signed query after its signature is verified, never from raw
 * URL params, plus the registered client row looked up by that client_id.
 */

import { OAUTH_MCP_SCOPES, type OAuthMcpScope } from "./oauth.constants";

export type OAuthClientTrustRecord = {
	skipConsent: boolean | null;
	userId: string | null;
	referenceId: string | null;
	/** "cimd" for a Client ID Metadata Document client (#23), else null. */
	clientDiscoveryId?: string | null;
	/** client_name from the metadata document; shown only with its publisher. */
	name?: string | null;
};

export type OAuthConsentDisplay = {
	clientId: string;
	/** Where the browser goes after approval, e.g. `claude.ai` or `cursor://anysphere.cursor-mcp`. */
	redirectDestination: string;
	/** True for clients that registered themselves (RFC 7591 dynamic registration). */
	unverified: boolean;
	/**
	 * CIMD clients (#23): host of the https client_id URL that published the
	 * metadata document, e.g. `vscode.dev`. Null for every other client.
	 */
	publisherHost: string | null;
	/** CIMD client_name, only ever displayed next to publisherHost. */
	clientName: string | null;
	/**
	 * True when a CIMD client sends the browser to an https host other than
	 * its publisher. Loopback and app-scheme redirects never set this.
	 */
	redirectHostMismatch: boolean;
	requestedScopes: OAuthMcpScope[];
	requestsOfflineAccess: boolean;
	requestsNutrition: boolean;
};

/**
 * Host of a redirect URI for display. https and loopback http show the host
 * (with port); a native app scheme shows scheme plus host, such as
 * `cursor://anysphere.cursor-mcp`. Null when the URI does not parse.
 */
export function formatRedirectDestination(redirectUri: string): string | null {
	let url: URL;
	try {
		url = new URL(redirectUri);
	} catch {
		return null;
	}
	if (url.protocol === "https:" || url.protocol === "http:") {
		return url.host || null;
	}
	return url.host ? `${url.protocol}//${url.host}` : url.protocol;
}

/**
 * Host of a CIMD client_id (`https://vscode.dev/oauth/…` → `vscode.dev`).
 * Null unless the client came from a Client ID Metadata Document.
 */
export function cimdPublisherHost(
	clientId: string,
	client: OAuthClientTrustRecord,
): string | null {
	if (client.clientDiscoveryId !== "cimd") return null;
	try {
		const url = new URL(clientId);
		return url.protocol === "https:" && url.hostname
			? url.hostname.toLowerCase()
			: null;
	} catch {
		return null;
	}
}

function httpsRedirectHost(redirectUri: string): string | null {
	try {
		const url = new URL(redirectUri);
		return url.protocol === "https:" ? url.hostname.toLowerCase() : null;
	} catch {
		return null;
	}
}

/**
 * First-party clients (skip_consent, or owned by a user or kitchen) are not
 * labelled. Everything else registered itself and is shown as unverified.
 */
export function isUnverifiedOAuthClient(
	client: OAuthClientTrustRecord,
): boolean {
	// A CIMD client is identified by its publisher's domain instead (#23).
	if (client.clientDiscoveryId === "cimd") return false;
	return !(client.skipConsent || client.userId || client.referenceId);
}

/**
 * Builds the consent display from a VERIFIED signed query. Null when the
 * query lacks a client_id or a parseable redirect_uri.
 */
export function buildOAuthConsentDisplay(
	verified: URLSearchParams,
	client: OAuthClientTrustRecord,
): OAuthConsentDisplay | null {
	const clientId = verified.get("client_id");
	const redirectUri = verified.get("redirect_uri");
	if (!clientId || !redirectUri) return null;
	const redirectDestination = formatRedirectDestination(redirectUri);
	if (!redirectDestination) return null;

	const scopes = (verified.get("scope") ?? "").split(/\s+/).filter(Boolean);
	const requestedScopes = scopes.filter((s): s is OAuthMcpScope =>
		(OAUTH_MCP_SCOPES as readonly string[]).includes(s),
	);
	const publisherHost = cimdPublisherHost(clientId, client);
	const redirectHost = httpsRedirectHost(redirectUri);
	return {
		clientId,
		redirectDestination,
		unverified: publisherHost ? false : isUnverifiedOAuthClient(client),
		publisherHost,
		clientName: publisherHost ? client.name?.trim() || null : null,
		redirectHostMismatch:
			publisherHost !== null &&
			redirectHost !== null &&
			redirectHost !== publisherHost,
		requestedScopes,
		requestsOfflineAccess: scopes.includes("offline_access"),
		requestsNutrition: requestedScopes.some((scope) =>
			scope.startsWith("mcp:nutrition:"),
		),
	};
}
