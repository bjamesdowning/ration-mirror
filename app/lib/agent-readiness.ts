import {
	AGENT_CLAIM_REISSUE_PATH,
	AGENT_ORPHAN_INACTIVITY_MS,
	CLAIM_OTP_MAX_ATTEMPTS,
	CLAIM_OTP_TTL_SEC,
	CLAIM_TOKEN_SLIDE_MS,
} from "./agent/claim.constants";
import { AGENT_API_KEY_SCOPES } from "./agent/scopes";
import { sha256Hex } from "./crypto";
import { formatMcpConnectMarkdown, MCP_ENDPOINT_URL } from "./mcp/connect-copy";
import { MCP_SERVER_DISPLAY, MCP_SERVER_NAME } from "./mcp/guide";
import {
	OAUTH_ADVERTISED_MCP_SCOPES,
	resolveAuthorizationServerIssuer,
	resolveMcpResourceAudience,
} from "./oauth.constants";
import { MCP_SERVER_VERSION } from "./version";

export const AGENT_DISCOVERY_LINK_HEADER = [
	'</.well-known/api-catalog>; rel="api-catalog"; type="application/linkset+json"',
	'</docs/api>; rel="service-doc"; type="text/html"',
	'</api/openapi.json>; rel="service-desc"; type="application/vnd.oai.openapi+json"',
	'</.well-known/mcp/server-card.json>; rel="mcp-server-card"; type="application/json"',
	'</.well-known/agent-skills/index.json>; rel="agent-skills"; type="application/json"',
	'</auth.md>; rel="agent-auth"; type="text/markdown"',
].join(", ");

const SITE_DESCRIPTION =
	"Ration is a live kitchen system for pantry inventory, meal plans, shopping lists, private macros, multiple kitchens, and MCP agent control.";

export const AGENT_API_SCOPES = [
	"inventory",
	"galley",
	"supply",
	"mcp",
	"mcp:read",
	"mcp:inventory:write",
	"mcp:galley:write",
	"mcp:manifest:write",
	"mcp:supply:write",
	"mcp:preferences:write",
	"mcp:nutrition:read",
	"mcp:nutrition:write",
] as const;

export const MCP_TOOL_GROUPS = [
	{
		name: "Inventory",
		tools: [
			"search_ingredients",
			"list_inventory",
			"get_cargo_item",
			"add_cargo_item",
			"update_cargo_item",
			"search_foods",
			"set_nutrition_match",
			"list_nutrition_matches",
			"clear_nutrition_match",
			"adjust_cargo_item",
			"remove_cargo_item",
			"get_expiring_items",
			"get_expired_items",
			"get_kitchen_summary",
			"get_kitchen_events",
			"get_kitchen_stats",
			"preview_inventory_import",
			"apply_inventory_import",
			"preview_inventory_remove",
			"apply_inventory_remove",
			"import_inventory_csv",
		],
	},
	{
		name: "Meals",
		tools: [
			"list_meals",
			"get_meal",
			"match_meals",
			"create_meal",
			"update_meal",
			"delete_meal",
			"set_active_meals",
			"clear_active_meals",
			"consume_meal",
		],
	},
	{
		name: "Planning",
		tools: [
			"get_meal_plan",
			"propose_manifest_plan",
			"commit_manifest_plan",
			"add_meal_plan_entry",
			"update_meal_plan_entry",
			"cook_manifest_entries",
			"consume_manifest_entries",
			"remove_meal_plan_entry",
		],
	},
	{
		name: "Supply",
		tools: [
			"get_supply_list",
			"list_supply_lists",
			"create_supply_list",
			"duplicate_supply_list",
			"archive_supply_list",
			"transfer_supply_items",
			"manage_supply_staples",
			"save_receipt_as_supply_list",
			"add_supply_item",
			"update_supply_item",
			"remove_supply_item",
			"mark_supply_purchased_bulk",
			"sync_supply_from_selected_meals",
			"complete_supply_list",
		],
	},
	{
		name: "Account",
		tools: [
			"get_context",
			"get_billing_summary",
			"get_user_preferences",
			"update_user_preferences",
		],
	},
	{
		name: "Nutrition",
		tools: [
			"get_nutrition_summary",
			"list_nutrition_intakes",
			"set_nutrition_goal",
			"clear_nutrition_goal",
			"log_manifest_intake",
			"clear_manifest_intake",
			"quick_eat_cargo",
		],
	},
	{
		name: "Daily Fuel",
		tools: [
			"log_diary_food",
			"update_diary_food",
			"void_diary_food",
			"set_diary_layout",
			"save_diary_food_to_kitchen",
			"quote_food_log",
			"propose_food_log",
			"lookup_food_barcode",
			"list_saved_foods",
			"save_food",
			"delete_saved_food",
			"log_water",
			"void_water_log",
			"get_water_summary",
		],
	},
	{
		name: "Apple Health",
		tools: [
			"get_health_export_status",
			"set_health_export",
			"get_health_export_preview",
			"clear_health_export",
		],
	},
] as const;

/**
 * Every MCP tool name, as registered when every feature is on (Chef 1.12.0
 * item 5). The server card and docs list all of them; a signed-in person's
 * tools/list leaves out the ones switched off for them.
 */
export const MCP_ALL_TOOL_NAMES: readonly string[] = MCP_TOOL_GROUPS.flatMap(
	(group) => [...group.tools],
);

/** Groups Copilot adds only on request (Daily Fuel) or never (Apple Health). */
const COPILOT_OPTIONAL_GROUPS = new Set<string>(["Daily Fuel", "Apple Health"]);

/** Tools every Copilot turn gets: the MCP groups minus the optional ones. */
export const COPILOT_DEFAULT_MCP_TOOL_NAMES: readonly string[] =
	MCP_TOOL_GROUPS.filter(
		(group) => !COPILOT_OPTIONAL_GROUPS.has(group.name),
	).flatMap((group) => [...group.tools]);

export const AGENT_SKILLS = [
	{
		name: "Connect Ration MCP",
		slug: "connect-ration-mcp",
		type: "mcp-setup",
		description:
			"Configure an MCP-compatible AI client to connect to the Ration kitchen management server.",
	},
	{
		name: "Search Kitchen Inventory",
		slug: "search-kitchen-inventory",
		type: "tool-use",
		description:
			"Use semantic inventory search to answer what is available in Cargo.",
	},
	{
		name: "Plan Meals From Cargo",
		slug: "plan-meals-from-cargo",
		type: "workflow",
		description:
			"Match meals against pantry inventory and assemble a practical Manifest.",
	},
	{
		name: "Build Supply Lists",
		slug: "build-supply-lists",
		type: "workflow",
		description:
			"Generate shopping lists from planned meals and missing Cargo items.",
	},
	{
		name: "Check Kitchen Status",
		slug: "check-kitchen-status",
		type: "workflow",
		description:
			"Summarize expiring items, planned meals, credit balance, and supply gaps.",
	},
	{
		name: "Track Personal Macros",
		slug: "track-personal-macros",
		type: "workflow",
		description:
			"Read remaining UTC-day calories and macros, match cookable meals to the leftover budget, and log Quick Eat snacks. Not medical advice.",
	},
] as const;

function absoluteUrl(request: Request, path: string): string {
	const url = new URL(request.url);
	return new URL(path, url.origin).toString();
}

function mcpOrigin(request: Request): string {
	const url = new URL(request.url);
	const hostname = url.hostname.startsWith("mcp.")
		? url.hostname
		: `mcp.${url.hostname}`;
	return `${url.protocol}//${hostname}`;
}

export function wantsMarkdown(request: Request): boolean {
	const accept = request.headers.get("Accept") ?? "";
	return accept
		.split(",")
		.map((part) => part.trim().toLowerCase())
		.some(
			(part) => part === "text/markdown" || part.startsWith("text/markdown;"),
		);
}

function markdownTokens(markdown: string): string {
	return String(Math.ceil(markdown.length / 4));
}

export function markdownResponse(
	markdown: string,
	init: ResponseInit = {},
): Response {
	const headers = new Headers(init.headers);
	headers.set("Content-Type", "text/markdown; charset=utf-8");
	headers.set("Vary", "Accept");
	headers.set("x-markdown-tokens", markdownTokens(markdown));
	headers.set("Link", AGENT_DISCOVERY_LINK_HEADER);
	return new Response(markdown, { ...init, headers });
}

export function getPublicMarkdownForPath(pathname: string): string | null {
	if (pathname === "/" || pathname === "") return HOME_MARKDOWN;
	if (pathname === "/docs/api") return API_DOCS_MARKDOWN;
	return null;
}

export function getMarkdownResponseForRequest(
	request: Request,
): Response | null {
	if (!wantsMarkdown(request)) return null;
	const markdown = getPublicMarkdownForPath(new URL(request.url).pathname);
	return markdown ? markdownResponse(markdown) : null;
}

export function buildApiCatalog(request: Request) {
	const apiAnchor = absoluteUrl(request, "/api/v1");
	const mcpAnchor = `${mcpOrigin(request)}/mcp`;
	return {
		linkset: [
			{
				anchor: apiAnchor,
				"service-desc": [{ href: absoluteUrl(request, "/api/openapi.json") }],
				"service-doc": [{ href: absoluteUrl(request, "/docs/api") }],
				status: [{ href: absoluteUrl(request, "/api/status") }],
			},
			{
				anchor: mcpAnchor,
				"service-desc": [
					{ href: absoluteUrl(request, "/.well-known/mcp/server-card.json") },
				],
				"service-doc": [{ href: absoluteUrl(request, "/docs/api#mcp-server") }],
				status: [
					{
						href: `${mcpOrigin(request)}/.well-known/oauth-protected-resource`,
					},
				],
			},
		],
	};
}

export function buildProtectedResourceMetadata(
	request: Request,
	env?: Cloudflare.Env,
) {
	const origin = new URL(request.url).origin;
	const authEnv = env ?? ({ BETTER_AUTH_URL: origin } as Cloudflare.Env);
	const issuer = resolveAuthorizationServerIssuer(authEnv);
	const mcpAudience = resolveMcpResourceAudience(authEnv);

	return {
		resource: origin,
		resource_name: "Ration API",
		authorization_servers: [issuer],
		bearer_methods_supported: ["header"],
		authentication_methods_supported: ["api_key", "oauth2"],
		api_key_methods_supported: ["x-api-key", "authorization_bearer"],
		scopes_supported: [...AGENT_API_SCOPES, ...OAUTH_ADVERTISED_MCP_SCOPES],
		resource_documentation: `${origin}/docs/api`,
		agent_auth: `${origin}/auth.md`,
		mcp_resource: mcpAudience,
		note: "Ration REST API v1 uses organization-scoped API keys. MCP supports OAuth delegated access — see MCP protected resource metadata on the MCP host.",
	};
}

/** WorkOS / isitagentready auth.md-compatible agent_auth block — advertises only implemented flows. */
export function buildAgentAuthMetadata(request: Request, env?: Cloudflare.Env) {
	const origin = new URL(request.url).origin;
	const authEnv = env ?? ({ BETTER_AUTH_URL: origin } as Cloudflare.Env);
	const issuer = resolveAuthorizationServerIssuer(authEnv);

	return {
		skill: `${origin}/auth.md`,
		register_uri: `${origin}/api/agent/auth`,
		claim_uri: `${origin}/api/agent/auth/claim`,
		reissue_uri: `${origin}${AGENT_CLAIM_REISSUE_PATH}`,
		identity_types_supported: ["anonymous"],
		anonymous: {
			credential_types_supported: ["api_key"],
		},
		issuer,
		protected_resource_metadata: `${origin}/.well-known/oauth-protected-resource`,
		mcp_resource: resolveMcpResourceAudience(authEnv),
	};
}

/** Markdown auth discovery document served at /auth.md. */
export function buildAuthMarkdown(
	request: Request,
	env?: Cloudflare.Env,
): string {
	const origin = new URL(request.url).origin;
	const meta = buildAgentAuthMetadata(request, env);
	const claimCompleteUri = `${origin}/api/agent/auth/claim/complete`;
	const claimPage = `${origin}/connect/claim`;
	const reissueUri = `${origin}${AGENT_CLAIM_REISSUE_PATH}`;
	const scopesList = AGENT_API_KEY_SCOPES.join(", ");
	const slideDays = Math.round(CLAIM_TOKEN_SLIDE_MS / (24 * 60 * 60 * 1000));
	const orphanDays = Math.round(
		AGENT_ORPHAN_INACTIVITY_MS / (24 * 60 * 60 * 1000),
	);

	return `# Ration auth.md

Ration supports agent-first onboarding for MCP and REST API access. Human signup via Better Auth (Google + magic link) remains the primary path for browser users.

## Registration metadata

- Skill: \`${meta.skill}\`
- Register: \`${meta.register_uri}\` (POST; credential type: \`api_key\`)
- Claim: \`${meta.claim_uri}\`
- Reissue claim link: \`${reissueUri}\` (POST; Bearer agent API key)

## Issuer

\`${meta.issuer}\`

## Flows

### Tier 0 — Anonymous self-registration

Agents can provision a kitchen without human signup:

\`\`\`http
POST ${meta.register_uri}
Content-Type: application/json

{ "type": "anonymous", "client_hint": "cursor" }
\`\`\`

Returns (once): \`api_key\`, \`claim_token\`, \`claim_url\`, \`organization_id\`, \`mcp_endpoint\`, and \`scopes\` (${scopesList}).

Tier 0 keys have **full MCP write scopes** immediately. Claiming transfers ownership to a verified human — it does **not** widen scopes or unlock tier capacity.

### Tier 1 — User-claimed / verified email

Humans claim an agent kitchen via OTP email and Terms of Service acceptance:

1. \`POST ${meta.claim_uri}\` — send OTP to email
2. \`POST ${claimCompleteUri}\` — verify OTP, accept ToS (\`tos_accepted: true\`, \`tos_version\`), complete claim

Claim page: ${claimPage}

Scopes after claim: ${scopesList} (unchanged from Tier 0).

### Claim recovery

Users must always be able to claim an active unclaimed kitchen:

- **Option B (passive):** Each API/MCP authentication slides \`claimTokenExpiresAt\` forward by ${slideDays} days while \`pending_claim\`.
- **Option A (active):** \`POST ${reissueUri}\` with \`Authorization: Bearer <agent-api-key>\` returns a new \`claim_token\` and \`claim_url\` (invalidates the prior token).

If both the API key and claim URL are lost, recovery requires support contact.

## Time limits & retention

| Policy | Duration | Applies to |
|--------|----------|------------|
| Initial claim token validity | ${slideDays} days from registration | \`pending_claim\` only |
| Claim token slide (Option B) | Resets to ${slideDays} days from last auth | \`pending_claim\` only |
| Claim reissue (Option A) | Bearer agent API key; 3/hour per key | \`pending_claim\` only |
| Claim OTP validity | ${CLAIM_OTP_TTL_SEC / 60} minutes | Per OTP send |
| Claim OTP max attempts | ${CLAIM_OTP_MAX_ATTEMPTS} per OTP | Per registration |
| Orphan kitchen deletion | ${orphanDays} days idle (last auth or \`createdAt\`) | \`pending_claim\` only |
| Pre-claim MCP write rate limit | 10/min org + per key | \`preClaim: true\` |
| Agent registration rate limit | 5/min per IP | Registration |

Claimed kitchens are never purged by the orphan job.

## OAuth (recommended for interactive MCP clients)

Paste \`${MCP_ENDPOINT_URL}\` into a compatible client and complete browser OAuth sign-in.

- Authorization server metadata: \`${origin}/.well-known/oauth-authorization-server\`
- MCP protected resource: \`${meta.mcp_resource}\` (see MCP host PRM)
- REST protected resource: \`${meta.protected_resource_metadata}\`

## Discovery

- API catalog: \`${origin}/.well-known/api-catalog\`
- MCP server card: \`${origin}/.well-known/mcp/server-card.json\`
- Agent skills: \`${origin}/.well-known/agent-skills/index.json\`
- API docs: \`${origin}/docs/api\`
`;
}

/** RFC 9728 metadata for the MCP resource server (mcp.* domain). */
export function buildMcpProtectedResourceMetadata(
	request: Request,
	authorizationServerIssuer?: string,
) {
	const url = new URL(request.url);
	const mcpOrigin = url.hostname.startsWith("mcp.")
		? url.origin
		: `${url.protocol}//mcp.${url.hostname}`;
	const issuer =
		authorizationServerIssuer ??
		resolveAuthorizationServerIssuer({
			BETTER_AUTH_URL: `${url.protocol}//${url.hostname.replace(/^mcp\./, "")}`,
		} as Cloudflare.Env);

	return {
		resource: `${mcpOrigin}/mcp`,
		resource_name: "Ration MCP",
		authorization_servers: [issuer],
		bearer_methods_supported: ["header"],
		scopes_supported: [...OAUTH_ADVERTISED_MCP_SCOPES],
		resource_documentation: `${url.protocol}//${url.hostname.replace(/^mcp\./, "")}/docs/api#mcp-server`,
	};
}

/** SEP-2127 server card (#24): media type, schema and identifiers. */
export const MCP_SERVER_CARD_MEDIA_TYPE = "application/mcp-server-card+json";
export const MCP_SERVER_CARD_SCHEMA =
	"https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json";
/** Same name as mcp-registry/server.json. */
export const MCP_SERVER_CARD_NAME = "com.mayutic.ration/mcp";
export const AI_CATALOG_MEDIA_TYPE = "application/ai-catalog+json";
export const MCP_AI_CATALOG_IDENTIFIER =
	"urn:air:ration.mayutic.com:mcp:ration";
/** The card sits at the streamable-HTTP URL plus `/server-card`. */
export const MCP_SERVER_CARD_SUFFIX = "/server-card";

/**
 * The SEP-2127 server card, served at `<mcp origin>/mcp/server-card`. It
 * names the server and its endpoint only: cards do not list tools,
 * resources or prompts (clients list those at runtime). Name, title,
 * description and icons match mcp-registry/server.json and serverInfo.
 */
export function buildSep2127ServerCard(request: Request) {
	return {
		$schema: MCP_SERVER_CARD_SCHEMA,
		name: MCP_SERVER_CARD_NAME,
		version: MCP_SERVER_VERSION,
		title: MCP_SERVER_DISPLAY.title,
		description:
			"Control Ration inventory, meals, meal plans, shopping lists, and credits from an MCP client.",
		websiteUrl: MCP_SERVER_DISPLAY.websiteUrl,
		icons: MCP_SERVER_DISPLAY.icons,
		remotes: [
			{ type: "streamable-http" as const, url: `${mcpOrigin(request)}/mcp` },
		],
	};
}

/** `/.well-known/ai-catalog.json`: one entry pointing at the server card. */
export function buildAiCatalog(request: Request) {
	return {
		specVersion: "1.0",
		entries: [
			{
				identifier: MCP_AI_CATALOG_IDENTIFIER,
				type: MCP_SERVER_CARD_MEDIA_TYPE,
				url: `${mcpOrigin(request)}/mcp${MCP_SERVER_CARD_SUFFIX}`,
			},
		],
	};
}

/**
 * The older well-known card (`/.well-known/mcp/server-card.json`), kept for
 * clients that already read it. Since #24 it no longer lists tools: the
 * live tools/list is the source of truth (carry-over item 3).
 */
export function buildMcpServerCard(
	request: Request,
	opts?: {
		/** TOOLS_LIST_HASH (v1.13.1 finding 1). */
		toolsListFingerprint?: string | null;
	},
) {
	const mcpBase = mcpOrigin(request);
	return {
		schemaVersion: "2025-06-18",
		/**
		 * The server is stateless, so it cannot push list_changed across a
		 * deploy. Compare `fingerprint` with get_context versions.toolsList or
		 * your cached copy; if it changed, call tools/list again. It covers the
		 * list with flags off and with every flag on, and the server version,
		 * so it is the same for every caller and moves with every release.
		 */
		toolsList: {
			fingerprint: opts?.toolsListFingerprint ?? null,
			listChanged: true,
		},
		serverInfo: {
			name: MCP_SERVER_NAME,
			title: "Ration Kitchen Agent Server",
			version: MCP_SERVER_VERSION,
			description:
				"Control Ration inventory, meals, meal plans, shopping lists, and credits from an MCP-compatible AI client.",
		},
		transport: {
			type: "streamable-http",
			url: `${mcpBase}/mcp`,
			authentication: {
				type: "oauth2",
				resourceMetadata: `${mcpBase}/.well-known/oauth-protected-resource`,
			},
		},
		capabilities: {
			resources: [
				{ name: "ration_units", uri: "ration://units" },
				{ name: "ration_domains", uri: "ration://domains" },
				{
					name: "inventory_import_schema",
					uri: "ration://schemas/inventory-import",
				},
				{ name: "ration_capabilities", uri: "ration://capabilities" },
				{ name: "ration_connection_guide", uri: "ration://guides/connect" },
				{ name: "ration_guide", uri: "ration://guide" },
			],
			prompts: [
				{
					name: "parse_receipt",
					description:
						"Stepwise guide for parsing a receipt and submitting items via credit-free import tools.",
				},
				{
					name: "plan_week",
					description:
						"Suggest a meal plan for the next 7 days that minimizes waste from expiring items.",
				},
				{
					name: "fit_remaining_macros",
					description:
						"Suggest cookable meals that fit remaining UTC-day calories and macros. Not medical advice.",
				},
				{
					name: "import_recipe_from_text",
					description:
						"Extract a structured recipe from caption or page text, then create_meal. Ration MCP does not scrape URLs.",
				},
				{
					name: "quick_eat_snack",
					description:
						"Log a personal snack via quick_eat_cargo; missing pantry lines are created then eaten.",
				},
			],
		},
		documentationUrl: absoluteUrl(request, "/docs/api#mcp-server"),
	};
}

export async function buildAgentSkillsIndex(request: Request) {
	const skills = await Promise.all(
		AGENT_SKILLS.map(async (skill) => ({
			name: skill.name,
			type: skill.type,
			description: skill.description,
			url: absoluteUrl(
				request,
				`/.well-known/agent-skills/${skill.slug}/SKILL.md`,
			),
			sha256: await sha256Hex(buildAgentSkillMarkdown(skill.slug), 0),
		})),
	);
	return {
		$schema: "https://agentskills.io/schemas/skills-index-v0.2.json",
		skills,
	};
}

export function buildAgentSkillMarkdown(slug: string): string {
	const skill = AGENT_SKILLS.find((item) => item.slug === slug);
	if (!skill) return "";
	const toolList = MCP_TOOL_GROUPS.flatMap((group) => group.tools).join(", ");
	return `# ${skill.name}

${skill.description}

## When To Use

Use this skill when an AI agent needs to work with a user's Ration kitchen data through the MCP server or documented REST API.

## Connection

- App: https://ration.mayutic.com
- MCP endpoint: ${MCP_ENDPOINT_URL}
- Auth (recommended): OAuth 2.1 — paste the MCP URL into a compatible client, complete browser sign-in, select household, and approve scopes. Revoke grants in Hub → Settings → Developer → MCP.
- Auth (advanced): Organization API key with \`mcp:*\` scopes for manual header auth or REST v1.

## Connect Steps

${formatMcpConnectMarkdown()}

## Relevant Tools

${toolList}

## Safety

Only perform mutating actions when the user has clearly requested the change. Never expose API keys, session cookies, or private household data in logs or messages.
`;
}

export const HOME_MARKDOWN = `# Ration

${SITE_DESCRIPTION}

Ration keeps pantry inventory, recipes, meal plans, shopping lists, and private Daily Fuel macros in one closed loop. Run more than one kitchen. Use the built-in Ration Copilot, or paste the MCP URL into Claude, ChatGPT, Cursor, or any compatible client for scoped access to the same live kitchen context.

## Two AI Control Surfaces

- Ration Copilot: the live in-app kitchen assistant for asking, planning, and acting from current household data.
- MCP: external AI control through OAuth 2.1 or autonomous agent registration, with structured tools for the full kitchen loop.

## Connect Your Agent

${formatMcpConnectMarkdown()}

The MCP server card advertises \`oauth2\` transport auth at \`/.well-known/mcp/server-card.json\`.

## Core Loop

1. Cargo: pantry inventory with tags, expiry tracking, and semantic search.
2. Galley: meals and provisions matched against what is in stock — including recipes imported from TikTok, Instagram, YouTube, or the web.
3. Manifest: weekly meal planning with breakfast, lunch, dinner, and snack slots.
4. Supply: shopping lists generated from missing ingredients.
5. Dock: purchased items flow back into Cargo.
6. Daily Fuel (personal): optional calorie and macro log from meals you cook. Cook deducts household stock; logging a serving stays private. Not medical advice.

Ration for iOS is available on the App Store. The responsive web app and installable PWA are available now.

## Agent-Ready Surfaces

- MCP server: ${MCP_ENDPOINT_URL} (OAuth 2.1 primary)
- Agent auth discovery: /auth.md
- Connect landing: /connect
- API catalog: /.well-known/api-catalog
- MCP server card: /.well-known/mcp/server-card.json
- Agent skills: /.well-known/agent-skills/index.json
- API docs: /docs/api

## Pricing

Ration has a Free tier with lifecycle access and a Crew Member plan for unlimited capacity, household groups, member invites, credit transfers, and yearly credits. AI features use credits on both tiers.
`;

export const ABOUT_MARKDOWN = `# About Ration

Ration is built by Mayutic — an independent product studio focused on AI-native consumer software.

## Mission

Eliminate the everyday cognitive overhead of running a kitchen — what is in stock, what to cook, what to buy — by making the entire workflow operable by an AI agent that has real, current context about your pantry.

## Principles

- **Agent-first.** Every feature ships with an MCP equivalent and an API endpoint.
- **Edge-native.** Inventory and meal data sit at the edge so AI grounding requests are fast.
- **Browser-native.** Use Ration on desktop or mobile from any modern browser — no app store install required.
- **Privacy by default.** Your kitchen data is yours. No selling, no cross-user leaks, and exportable any time.

Contact: https://www.mayutic.com
`;

export const API_DOCS_MARKDOWN = `# Ration API and Agent Documentation

Ration exposes kitchen data to agents through two surfaces: a REST API for import/export workflows and an MCP server for conversational kitchen operations.

## REST API

The v1 API uses organization-scoped API keys. Send keys with \`X-Api-Key\` or \`Authorization: Bearer <key>\`.

- \`GET /api/v1/inventory/export\`: export Cargo inventory as CSV.
- \`POST /api/v1/inventory/import\`: import Cargo inventory from CSV.
- \`GET /api/v1/galley/export\`: export Galley meals as JSON.
- \`POST /api/v1/galley/import\`: import Galley meals as JSON.
- \`GET /api/v1/supply/export\`: export the active Supply list as CSV.

## MCP Server

Endpoint: \`${MCP_ENDPOINT_URL}\`

**Recommended:** OAuth 2.1 delegated access. Paste the URL into an MCP client — the user completes browser sign-in, selects a household, and approves granular \`mcp:*\` scopes. Revoke grants in Hub → Settings → Developer → MCP.

**Advanced:** Organization API keys with \`mcp:*\` scopes for manual Bearer header auth (CI, legacy clients).

The MCP server exposes tools for inventory search, meal matching, meal planning, supply list management, cooking/consumption deduction, and credit checks.

## Discovery

- Agent auth discovery: \`/auth.md\`
- Connect landing: \`/connect\`
- API catalog: \`/.well-known/api-catalog\`
- OpenAPI description: \`/api/openapi.json\`
- OAuth authorization server: \`/.well-known/oauth-authorization-server\`
- MCP protected resource metadata: \`/.well-known/oauth-protected-resource\` (on MCP host)
- REST protected resource metadata: \`/.well-known/oauth-protected-resource\` (on app domain; API keys)
- MCP server card: \`/.well-known/mcp/server-card.json\`
- Agent skills index: \`/.well-known/agent-skills/index.json\`
`;
