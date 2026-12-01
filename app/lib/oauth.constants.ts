/**
 * OAuth / MCP authorization constants shared by AS (app worker) and RS (MCP worker).
 */

/** Granular MCP scopes exposed via OAuth consent (excludes legacy blanket `mcp`). */
export const OAUTH_MCP_SCOPES = [
	"mcp:read",
	"mcp:inventory:write",
	"mcp:galley:write",
	"mcp:manifest:write",
	"mcp:supply:write",
	"mcp:preferences:write",
	"mcp:nutrition:read",
	"mcp:nutrition:write",
] as const;

export type OAuthMcpScope = (typeof OAUTH_MCP_SCOPES)[number];

/** Granular MCP scopes available via open DCR. */
export const OAUTH_DCR_MCP_SCOPES = [...OAUTH_MCP_SCOPES] as const;

/** Scopes allowed at dynamic client registration. */
export const OAUTH_REGISTRATION_SCOPES = [
	...OAUTH_DCR_MCP_SCOPES,
	"offline_access",
] as const;

/**
 * Default scopes stored on newly registered MCP clients (DCR).
 * This is the client's *allowed request vocabulary*, not the user grant.
 * Consent still pre-checks only {@link OAUTH_CONSENT_DEFAULT_CHECKED_SCOPES};
 * users must opt into write/nutrition on the consent screen.
 */
export const OAUTH_REGISTRATION_DEFAULT_SCOPES = [
	...OAUTH_DCR_MCP_SCOPES,
	"offline_access",
] as const;

/** Full OAuth provider vocabulary. */
export const OAUTH_PROVIDER_SCOPES = [
	...OAUTH_MCP_SCOPES,
	"offline_access",
] as const;

/** Scopes advertised in public OAuth/PRM discovery. */
export const OAUTH_ADVERTISED_MCP_SCOPES = [...OAUTH_DCR_MCP_SCOPES] as const;

/** AS metadata scopes_supported (resource scopes + offline_access). */
export const OAUTH_ADVERTISED_SCOPES = [...OAUTH_REGISTRATION_SCOPES] as const;

/** MCP scope pre-checked on the consent screen. */
export const OAUTH_CONSENT_DEFAULT_CHECKED_SCOPES = ["mcp:read"] as const;

/**
 * Short-lived marker set when the user confirms a household on `/oauth/select-org`.
 * Read by `postLogin.shouldRedirect` during internal `oauth2Continue` so multi-household
 * users advance to consent without looping. Stripped on fresh browser authorize GETs.
 */
export const OAUTH_ORG_SELECTED_COOKIE = "ration_oauth_org_selected";

/**
 * Native MCP client callback URL schemes (custom URI handlers).
 *
 * This is also the allowlist of custom schemes a NEW dynamic client
 * registration may use in `redirect_uris` (#36), next to `https:` and
 * loopback `http:` (RFC 8252 §7.3). See `oauth-registration-redirect.ts`.
 * - `cursor:` and `warp:`: used by registered clients in production.
 * - `vscode:` and `windsurf:`: VS Code and Windsurf MCP sign-in callbacks.
 * Claude and ChatGPT register https callbacks; CLI clients use loopback.
 * Checked at registration only: authorize and token keep accepting every
 * redirect URI already stored on an existing client.
 */
export const NATIVE_MCP_CALLBACK_PROTOCOLS = [
	"cursor:",
	"warp:",
	"vscode:",
	"windsurf:",
] as const;

/** JWT claim namespace for Ration-specific org binding. */
export const RATION_ORG_CLAIM = "https://ration.mayutic.com/org";

/** Production MCP resource audience (RFC 8707). */
export const MCP_RESOURCE_AUDIENCE_PROD = "https://mcp.ration.mayutic.com/mcp";

/** Access token lifetime — 1 hour (clients must refresh via offline_access). */
/**
 * Grants the OAuth provider issues and advertises. `client_credentials` is
 * excluded: every MCP token must come from a user consent (authorization_code).
 */
export const OAUTH_GRANT_TYPES = [
	"authorization_code",
	"refresh_token",
] as const;

export const OAUTH_ACCESS_TOKEN_TTL_SEC = 3600;

export function getAuthorizationServerIssuer(authBaseUrl: string): string {
	return authBaseUrl.replace(/\/$/, "");
}

export function getMcpResourceAudience(
	requestOrOrigin: Request | string,
): string {
	if (typeof requestOrOrigin === "string") {
		const origin = requestOrOrigin.replace(/\/$/, "");
		return `${origin}/mcp`;
	}
	const url = new URL(requestOrOrigin.url);
	return `${url.origin}/mcp`;
}

export function getMcpResourceOrigin(
	requestOrOrigin: Request | string,
): string {
	if (typeof requestOrOrigin === "string") {
		return requestOrOrigin.replace(/\/$/, "");
	}
	return new URL(requestOrOrigin.url).origin;
}

/**
 * Build a RFC 6750 / MCP-auth WWW-Authenticate challenge for 401 responses.
 * Includes resource_metadata so clients can rediscover the AS and refresh.
 */
export function buildMcpWwwAuthenticate(
	resourceOrigin: string,
	options?: { error?: string; errorDescription?: string },
): string {
	const origin = resourceOrigin.replace(/\/$/, "");
	const parts = [
		`Bearer realm="Ration MCP"`,
		`resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
	];
	if (options?.error) {
		parts.push(`error="${options.error.replace(/"/g, "")}"`);
	}
	if (options?.errorDescription) {
		parts.push(
			`error_description="${options.errorDescription.replace(/"/g, "'")}"`,
		);
	}
	return parts.join(", ");
}

export function resolveMcpResourceAudience(env: Cloudflare.Env): string {
	const base = env.BETTER_AUTH_URL ?? "";
	if (base.includes("localhost") || base.includes("127.0.0.1")) {
		const hostname = base.includes("8787")
			? "localhost:8787"
			: "localhost:5173";
		return `http://${hostname}/mcp`;
	}
	return MCP_RESOURCE_AUDIENCE_PROD;
}

export function resolveAuthorizationServerUrl(env: Cloudflare.Env): string {
	return getAuthorizationServerIssuer(env.BETTER_AUTH_URL);
}

/**
 * The OAuth issuer identifier as advertised in the authorization-server
 * metadata and embedded in the JWT `iss` claim. Better Auth mounts under the
 * `/api/auth` basePath, so the issuer is the origin plus that path — NOT the
 * bare origin. This must match the `iss` claim exactly or `jwtVerify` rejects
 * every token.
 */
export function resolveAuthorizationServerIssuer(env: Cloudflare.Env): string {
	return `${getAuthorizationServerIssuer(env.BETTER_AUTH_URL)}/api/auth`;
}

/** Human-readable labels for consent UI. */
export const OAUTH_SCOPE_LABELS: Record<OAuthMcpScope, string> = {
	"mcp:read": "Read kitchen data (inventory, meals, plans, supply lists)",
	"mcp:inventory:write": "Add, update, and remove Cargo inventory",
	"mcp:galley:write": "Create and manage Galley meals",
	"mcp:manifest:write": "Manage meal plan entries",
	"mcp:supply:write": "Manage Supply shopping lists",
	"mcp:preferences:write": "Update account preferences",
	"mcp:nutrition:read": "Read personal nutrition goals and intake summaries",
	"mcp:nutrition:write": "Log or update personal nutrition goals and intake",
};

export function isApiKeyCredential(raw: string): boolean {
	return raw.startsWith("rtn_live_");
}

export function isLikelyJwt(raw: string): boolean {
	return raw.split(".").length === 3;
}
