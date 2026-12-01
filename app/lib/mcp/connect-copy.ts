/**
 * Shared user-facing copy for OAuth-first MCP connection.
 * Import from UI, agent-readiness, MCP resources, and docs generators.
 */

/** Production MCP server URL (Streamable HTTP transport). */
export const MCP_ENDPOINT_URL = "https://mcp.ration.mayutic.com/mcp";

/** Hub Settings anchor for Connected Agents management. */
export const CONNECTED_AGENTS_SETTINGS_PATH = "/hub/settings#connected-agents";

/** OAuth-first connection steps (plain strings for markdown/docs). */
export const MCP_CONNECT_STEPS = [
	`In your MCP client, add server URL \`${MCP_ENDPOINT_URL}\``,
	"Complete browser sign-in, select your household, and approve permissions (in that order)",
	"Manage or revoke access anytime in Hub → Settings → Developer → MCP",
] as const;

/** Compact setup steps for in-app UI (no markdown backticks). */
export const MCP_SETUP_STEPS_SHORT = [
	"Add the MCP server URL in your AI client",
	"Sign in, select your household, and approve scopes",
	"Manage or revoke access anytime in Settings → Developer → MCP",
] as const;

/** Developer Overview path cards. */
export const DEVELOPER_OVERVIEW_PATHS = {
	mcp: {
		title: "Connect an AI agent",
		description:
			"OAuth MCP for Cursor, Claude Desktop, and compatible clients.",
		bullets: [
			"Paste one MCP server URL",
			"Authorize in your browser with scoped consent",
			"No API key required for standard clients",
		],
		cta: "Open MCP setup",
	},
	rest: {
		title: "REST & automation",
		description:
			"API keys for scripts, CI, and bulk CSV/JSON export or import.",
		bullets: [
			"Organization-scoped keys with least-privilege scopes",
			"REST v1 for Cargo, Galley, and Supply",
			"Advanced MCP header auth when OAuth is unavailable",
		],
		cta: "Manage API keys",
	},
} as const;

/** OAuth troubleshooting rows for Hub Settings and docs. */
export const MCP_OAUTH_TROUBLESHOOTING = [
	{
		symptom: 'Browser shows "No authorization code received"',
		fix: "Your MCP client reached its OAuth callback without a code — usually Deny was clicked, the flow expired (~10 minutes), or an old browser tab was reused. Remove the MCP server in Cursor, re-add the URL, and complete sign-in → household → Authorize in one fresh tab. Prefer native URL config over mcp-remote when Cursor supports it.",
	},
	{
		symptom: "Browser opens repeatedly or authorization fails",
		fix: "Revoke the grant below, remove the MCP server in your client, re-add the URL, and finish sign-in → household → authorize in one tab within a few minutes.",
	},
	{
		symptom: "Agent listed here but tools fail",
		fix: 'Revoke and reconnect — the grant may be incomplete (shows "Not linked"). Household selection is required for every new connection.',
	},
	{
		symptom: "Mid-session Unauthorized / tools suddenly fail",
		fix: "Access tokens last 1 hour; MCP clients must refresh using offline_access. If the client does not refresh, reconnect. Revoking the grant or leaving the household also causes immediate 401s.",
	},
	{
		symptom: "Wrong pantry data",
		fix: "Revoke and reconnect, choosing the correct household at the selection step.",
	},
	{
		symptom: 'Consent screen says "Unverified app"',
		fix: 'Expected for AI clients that register themselves (Cursor, Claude Desktop, Gemini CLI, Warp, CLIs). Approve only if you started the connection from that client and the "sent to" host matches it. Clients that publish a client metadata document (for example VS Code and Claude Code) show "Published by <host>" instead.',
	},
	{
		symptom: 'Consent screen says "Published by <host>"',
		fix: "The client identified itself with a metadata document on that website, for example vscode.dev or claude.ai. Approve only if the host is the real website of the app you are connecting. If the screen also warns that the app sends you to a different website, approve only if you trust that site.",
	},
	{
		symptom: 'Browser shows "Connection stopped"',
		fix: "The client asked to return to an address it never registered. Remove the MCP server in the client and add the URL again. If it keeps happening, email support@mayutic.com with the host shown.",
	},
	{
		symptom: "Client registration fails with invalid_redirect_uri",
		fix: "The error_description says which rule failed. New registrations refuse javascript:, data:, file: and other script or browser-internal schemes, plain http outside localhost/127.0.0.1/[::1], and fragments. Any app scheme (cursor:, warp:, goose: ...) is accepted when it has a path, for example goose://oauth/callback. Existing connections are not affected.",
	},
	{
		symptom: "Sign-in fails with invalid_client and a client metadata document message",
		fix: "The client identifies itself with an https URL (a client metadata document) that Ration could not fetch or accept. The error_description says why: no response within 3 seconds, not served as application/json, larger than 5 KB, a redirect, a client_id that does not match its URL, or a redirect URI that is not allowed. Failures are remembered for 60 seconds, so wait a minute and try again; if it persists, update the client or contact its publisher.",
	},
	{
		symptom: "Sign-in fails with temporarily_unavailable (too many client metadata lookups)",
		fix: "Too many metadata document lookups for one website or from one network in a minute. Wait a minute and connect again.",
	},
] as const;

/** Short positioning line for marketing surfaces. */
export const MCP_AGENT_READY_TAGLINE =
	"Paste one URL, authorize in your browser, and your AI agent can operate your kitchen with scoped consent.";

/** Supported MCP clients (paste-URL / OAuth discovery). */
export const MCP_SUPPORTED_CLIENTS = [
	"Cursor",
	"Claude Desktop",
	"ChatGPT desktop",
	"Goose",
	"Zed",
	"Warp",
	"Any MCP client with OAuth 2.1 discovery",
] as const;

/** mcp-remote config for advanced API-key auth (manual header). */
export const MCP_API_KEY_CONFIG_SNIPPET = `{
  "mcpServers": {
    "ration": {
      "command": "npx",
      "args": [
        "mcp-remote",
        "${MCP_ENDPOINT_URL}",
        "--header",
        "Authorization:\${RATION_AUTH_HEADER}"
      ],
      "env": {
        "RATION_AUTH_HEADER": "Bearer <your-mcp-scoped-key>"
      }
    }
  }
}`;

/** Markdown block for agent skills and connection guides. */
export function formatMcpConnectMarkdown(): string {
	return MCP_CONNECT_STEPS.map((step, i) => `${i + 1}. ${step}`).join("\n");
}

/** Plain-text connection guide for MCP resources. */
export function formatMcpConnectPlainText(): string {
	const steps = MCP_CONNECT_STEPS.map((step, i) => `${i + 1}. ${step}`).join(
		"\n",
	);
	return `${MCP_AGENT_READY_TAGLINE}

${steps}

Advanced: organization API keys with mcp:* scopes remain supported for REST v1 and manual MCP header auth. Create keys in Hub → Settings → Developer → API Keys.`;
}
