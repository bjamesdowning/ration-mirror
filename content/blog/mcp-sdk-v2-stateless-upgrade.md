---
title: "How Ration Moved Its MCP Server to SDK v2 and the 2026-07-28 Protocol"
description: "How Ration moved its MCP server on Cloudflare Workers to SDK v2 and the 2026-07-28 spec: a stateless legacy lane, server/discover, cache hints, confirm forms and server cards."
date: 2026-12-01
dateModified: 2026-12-01
authorName: "Ration"
image: "/static/ration-logo.png"
tags:
  - MCP
  - MCP server
  - model context protocol
  - MCP SDK v2
  - cloudflare workers
  - technical architecture
  - AI agent tools
  - OAuth
  - CIMD
---

**On 30 November 2026, Ration's MCP server at `https://mcp.ration.mayutic.com/mcp` moved from the v1 TypeScript SDK to `@modelcontextprotocol/server` 2.3.1 and started speaking the `2026-07-28` revision of the Model Context Protocol. Clients built for 2025-era MCP keep working on the same endpoint with no new sign-in. Clients that speak `2026-07-28` get `server/discover` without signing in, cache hints on list results, and a confirm form before anything destructive runs. The upgrade was smaller than it sounds, because Ration's server was already stateless.**

> **Update, 1 December 2026 (v1.13.4):** Ration's authorization server now supports Client ID Metadata Documents (CIMD), so an agent can sign in with an https URL as its client ID instead of registering first. Dynamic client registration still works, unchanged. The same release fixes a connection issue that affected some users connecting Claude or ChatGPT. Details in [Update: CIMD and a consent fix](#update-cimd-and-a-consent-fix-v1134).

This post walks through how we did it, with code from the repository, and is honest about what we didn't change. It covers Ration v1.13.0 and its follow-up, v1.13.1, both released on 30 November 2026.

## TL;DR

- **SDK:** the MCP worker now builds its server with `@modelcontextprotocol/server` 2.3.1 (SDK v2) and serves it through `createMcpHandler` from Cloudflare's `agents/mcp/server`, with `legacy: "stateless"`.
- **Two protocol eras, one endpoint:** 2025-era clients (`initialize`, then `tools/list` and `tools/call`) are served statelessly, with a `tools/list` that the SDK swap left byte-identical. `2026-07-28` clients get the new stateless protocol. The v1.13.1 follow-up changed the confirm contract and a few output fields on purpose (details below).
- **Discovery:** `server/discover` is the only method that works without credentials, and it lists no tools. There's also a SEP-2127 server card at `/mcp/server-card` and an AI Catalog at `/.well-known/ai-catalog.json`.
- **New in v1.13.4:** CIMD sign-in, with "Published by <host>" on the consent screen, and a fix for a connection issue that affected some Claude and ChatGPT users.
- **New on the modern lane:** `resultType` on every result, `ttlMs`/`cacheScope` cache hints, server identity in `_meta`, and a confirm form (Multi Round-Trip Requests) for every destructive tool.
- **What didn't change:** the stateless Workers design, OAuth 2.1 with PKCE, and dynamic client registration (now alongside CIMD), and the rule that every call is scoped to one kitchen. The SDK swap itself left the tool schemas unchanged.

## What changed in MCP

### The 2026-07-28 specification

The [`2026-07-28` specification](https://modelcontextprotocol.io/specification/2026-07-28) is the newest dated revision of MCP. Its [changelog](https://modelcontextprotocol.io/specification/2026-07-28/changelog) and the [release post on the MCP blog](https://blog.modelcontextprotocol.io/posts/2026-07-28/) describe the biggest change since remote MCP launched: the protocol is now stateless. The changes that mattered for Ration were these:

- **No handshake and no sessions.** `initialize`/`notifications/initialized` and the `Mcp-Session-Id` header are gone. Every request carries its protocol version and client capabilities in `_meta` (`io.modelcontextprotocol/protocolVersion`, `io.modelcontextprotocol/clientCapabilities`), and servers should identify themselves in each result's `_meta` (`io.modelcontextprotocol/serverInfo`). (SEP-2575, SEP-2567)
- **`server/discover`.** Servers must implement it to advertise supported versions, capabilities and identity. Clients may call it first, but don't have to.
- **Multi Round-Trip Requests (MRTR).** Instead of the server pushing `elicitation/create` over a held-open stream, it returns `resultType: "input_required"` with `inputRequests`, and the client retries the original call with `inputResponses`. (SEP-2322)
- **`resultType` on every result**: `"complete"` or `"input_required"`.
- **Cacheable list results.** `tools/list`, `prompts/list`, `resources/list`, `resources/read` and `resources/templates/list` carry `ttlMs` and `cacheScope` (SEP-2549). Servers should also return tools in a deterministic order.
- **Header-based routing.** Streamable HTTP POSTs carry `Mcp-Method` and `Mcp-Name` (SEP-2243).
- **Authorization hardening.** RFC 9207 `iss` validation (SEP-2468), credentials bound to their issuer (SEP-2352), and the deprecation of Dynamic Client Registration in favour of Client ID Metadata Documents (CIMD). DCR keeps working for backwards compatibility.

The [Streamable HTTP transport page](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http) covers the transport side, including the removal of the GET stream endpoint.

### SDK v2 for TypeScript

The official TypeScript SDK shipped v2 alongside the spec. The [`@modelcontextprotocol/server@2.0.0` release](https://github.com/modelcontextprotocol/typescript-sdk/releases/tag/%40modelcontextprotocol/server%402.0.0) was published on 27 July 2026, after a beta announced on the MCP blog in [Beta SDKs for the 2026-07-28 MCP Spec Release Candidate](https://blog.modelcontextprotocol.io/posts/sdk-betas-2026-07-28/). The [repository README](https://github.com/modelcontextprotocol/typescript-sdk) and [v2 docs](https://ts.sdk.modelcontextprotocol.io/v2/) set out what's new:

- The single `@modelcontextprotocol/sdk` package is split into `@modelcontextprotocol/server` and `@modelcontextprotocol/client`.
- Schemas use Standard Schema, so Zod v4 works as-is.
- `createMcpHandler()` speaks web-standard `Request`/`Response`, so it runs on Workers.
- One server can serve `2026-07-28` and 2025-era clients side by side.

v1.x stays on its own branch with bug fixes and security updates for at least six months after the v2 release. Two official guides cover the move: [Upgrading from v1.x to v2](https://ts.sdk.modelcontextprotocol.io/v2/migration/upgrade-to-v2) and [Supporting protocol revision 2026-07-28](https://ts.sdk.modelcontextprotocol.io/v2/migration/support-2026-07-28).

### Cloudflare's Agents SDK

On the Cloudflare side, the [Agents SDK changelog for 27 July 2026](https://developers.cloudflare.com/changelog/post/2026-07-27-agents-sdk-v0.20.0-mcp-sdk-v2/) added `2026-07-28` support, and `createMcpHandler` now takes a factory that returns an SDK v2 server. The [`createMcpHandler` reference](https://developers.cloudflare.com/agents/model-context-protocol/apis/handler-api/) describes it as stateless: one fresh server per request, with no Durable Object, protocol session or WebSocket. Its default `legacy: "stateless"` option also serves ordinary 2025-era tools, prompts and resources. [Migrate to MCP SDK v2](https://developers.cloudflare.com/agents/model-context-protocol/guides/migrate-to-mcp-sdk-v2/) gives the migration path for a v1 server with no sessionful dependencies: move the definition into an SDK v2 factory and pass the factory to `createMcpHandler`. That was exactly Ration's case.

## How Ration upgraded, step by step

### 1. Pin the packages

The first commit bumped Ration to 1.13.0 and added the v2 packages at exact versions. `@modelcontextprotocol/client` is a dev dependency, used only by tests:

```diff
 		"@modelcontextprotocol/sdk": "1.32.1",
+		"@modelcontextprotocol/server": "2.3.1",
 ...
 		"@cloudflare/vite-plugin": "1.64.0",
+		"@modelcontextprotocol/client": "2.3.1",
```

`agents` stayed at 0.28.1, and that decided the version: `agents` 0.28.1 lists `@modelcontextprotocol/server` and `@modelcontextprotocol/client` as peer dependencies at exactly 2.3.1, and `bun.lock` already resolved them. Moving to 2.4.0 needs `agents` 0.34.1, which also moves Copilot's runtime, so it was out of scope for this upgrade. Cloudflare's migration guide installs `@modelcontextprotocol/server@2.3.1` too, and recommends keeping the v2 version exact and upgrading it with the Agents release that supports it. `@modelcontextprotocol/sdk` 1.32.1 stays in `package.json` only because it's `agents` 0.28.1's exact peer dependency. No MCP code imports it any more.

### 2. Freeze the tool surface before touching it

Before swapping anything, we committed a golden copy of every `tools/list` schema: 50 tools with every feature flag off and 76 with every flag on. The SDK swap then had to leave the listed bytes unchanged. The swap commit records that the wire output matched main exactly (42,564 and 60,911 bytes).

This mattered more than usual because SDK v2 converts schemas differently. The v1 SDK emitted draft-07 JSON Schema, while v2's own conversion emits draft 2020-12. Ration keeps its own `tools/list` handler, so the listed schemas stay draft-07 and strict clients such as ChatGPT see no change (`app/lib/mcp/tool-surface.ts`):

```ts
/**
 * JSON Schema for `tools/list`. Draft-07, exactly as SDK 1.x produced it
 * (`toJsonSchemaCompat` called zod's `toJSONSchema` with `target: "draft-7"`),
 * so the SDK v2 move (#22) does not change a single listed byte. SDK v2's own
 * conversion would emit draft 2020-12; this handler replaces it.
 */
function toListedSchema(schema, io) {
	if (!schema) return undefined;
	return compactJsonSchema(
		toJSONSchema(schema as unknown as ZodType, { target: "draft-7", io }),
	) as Record<string, unknown>;
}
```

The same handler sorts the list by name (`listed.sort(...)`). We added that in v1.12.1, and it already meets the new spec's advice to return tools in a deterministic order.

### 3. Swap the server, keep the factory

Here's the core of the change. Before, `workers/mcp.ts` built a v1 `McpServer` and handed the instance to the Agents handler. It needed a cast, because `agents` bundled its own copy of the v1 SDK:

```ts
// Before (v1.12.2)
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createMcpHandler } from "agents/mcp";

// A new server instance per request (see GHSA-345p-7cg4-v4c7)
const server = await createServer(envWithCtx);
const handler = createMcpHandler(
	server as unknown as Parameters<typeof createMcpHandler>[0],
	{ route: "/mcp" },
);
```

After, the handler takes a factory, and the cast is gone:

```ts
// After (v1.13.0)
import { isLegacyRequest, McpServer, type McpServerFactory } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";

function mcpHandler(factory: McpServerFactory) {
	return createMcpHandler(factory, {
		route: "/mcp",
		legacy: "stateless",
		allowedOriginHostnames: "*",
	});
}

// A new server instance per request (see GHSA-345p-7cg4-v4c7).
rawResponse = await mcpHandler(() => createServer(envWithCtx))(request, envWithCtx, ctx);
```

`legacy: "stateless"` is the part that keeps every existing connection working. A 2025-era `initialize` gets a normal reply from a fresh server instance, and HTTP GET and DELETE answer `405`, as they did before. `allowedOriginHostnames: "*"` is deliberate: browser clients such as claude.ai and chatgpt.com send an `Origin`, and access is decided by the bearer credential, which is checked before the handler runs.

Tools, resources and prompts now register through v2's `registerTool`, `registerResource` and `registerPrompt`. Ration passes the raw Zod shape, as it did with SDK 1.x (`app/lib/mcp/tool-runtime.ts`). A boot-time guard (`assertCompatibleMcpServer` in `workers/mcp.ts`) checks that those methods, `validateToolInput` and the low-level `server.server.setRequestHandler` exist, so a future SDK upgrade that removes one fails at startup, not on the first tool call.

### 4. Let `server/discover` through, and nothing else

In the `2026-07-28` protocol, `server/discover` is how a client learns versions and capabilities before doing anything else. Ration answers it without credentials, but from a separate server that registers no tools. The worker only takes that path for a single JSON-RPC object, not a batch, that the SDK classifies as modern:

```ts
async function isModernDiscover(request: Request): Promise<boolean> {
	if (request.method !== "POST") return false;
	let body: unknown;
	try {
		body = JSON.parse(await request.clone().text());
	} catch {
		return false;
	}
	if (!body || typeof body !== "object" || Array.isArray(body)) return false;
	if ((body as { method?: unknown }).method !== "server/discover") return false;
	const probe = request.clone() as unknown as Parameters<typeof isLegacyRequest>[0];
	return !(await isLegacyRequest(probe, body));
}

/** Answers `server/discover` only: no tools, resources or prompts. */
function createDiscoverServer(): McpServer {
	const server = new McpServer(SERVER_INFO, SERVER_OPTIONS);
	server.server.registerCapabilities(MCP_DISCOVER_CAPABILITIES);
	return server;
}
```

The discover server declares the same capabilities as the signed-in server (`tools`, `resources` and `prompts`, each with `listChanged`), and a test keeps the two equal. Every other method still goes through `authenticateMcp` first and gets a `401` with a `WWW-Authenticate` challenge if the token is missing or bad.

### 5. Cache hints and lean identity

SDK v2 always emits `ttlMs` and `cacheScope` on `2026-07-28` results. If you set nothing, it defaults to `ttlMs: 0` and `private`. Ration sets real values through `ServerOptions.cacheHints` (`app/lib/mcp/constants.ts`):

```ts
export const MCP_CACHE_HINTS = {
	"tools/list": { ttlMs: 300_000, cacheScope: "private" },
	"resources/list": { ttlMs: 3_600_000, cacheScope: "private" },
	"resources/read": { ttlMs: 3_600_000, cacheScope: "private" },
	"server/discover": { ttlMs: 3_600_000, cacheScope: "public" },
} as const;
```

`tools/list` stays private and short because it depends on the caller: tools switched off for a caller are left out of the list. `server/discover` holds no user data, so it's public. 2025-era replies never carry these fields.

Modern `tools/call` results also carry a lean `_meta["io.modelcontextprotocol/serverInfo"]` with just `{ name, version }`. The full identity stays on `server/discover`.

### 6. Confirm by form, using MRTR

Before this upgrade, the Ration tools that took a `confirm` argument, such as `remove_cargo_item`, `delete_meal` and `complete_supply_list`, refused to run without `confirm: true`. MRTR lets the server ask the person directly. In v1.13.0, the form was tied to that `confirm` argument: if a `2026-07-28` client declared form elicitation and calls such a tool without `confirm`, it gets an `input_required` result with an `elicitation/create` form (`app/lib/mcp/confirm-elicitation.ts`):

```ts
return inputRequired({
	inputRequests: {
		[CONFIRM_INPUT_KEY]: {
			method: "elicitation/create",
			params: {
				mode: "form",
				message: `Ration: ${title}. ${firstSentence(description)} Go ahead?`,
				requestedSchema: {
					type: "object",
					properties: {
						confirm: { type: "boolean", title: "Confirm",
							description: "Tick to go ahead. Nothing changes otherwise." },
					},
					required: ["confirm"],
				},
			},
		},
	},
});
```

When the client retries with the box ticked, the tool runs. Decline, cancel or an unticked box returns `consent_required` with `outcome: "no_effect"`, so nothing changes. Clients without form elicitation, and every 2025-era client, still have to pass `confirm: true`, and `confirm: true` always skips the form. The form is modern-only because of how the SDK serves old clients: its [legacy-clients guide](https://ts.sdk.modelcontextprotocol.io/v2/serving/legacy-clients.html) explains that the stateless legacy lane builds a fresh server per request, with no handshake and no return path for server-to-client requests, and the [2026-07-28 support guide](https://ts.sdk.modelcontextprotocol.io/v2/migration/support-2026-07-28) notes that the elicitation shim degrades to a clean refusal there.

In v1.13.1, we made this one contract for all 18 tools marked `destructiveHint: true`, and marked four more tools as destructive: `remove_meal_plan_entry`, `remove_supply_item`, `delete_saved_food` and `set_health_export`. Four tools that didn't need `confirm` before now do: `remove_meal_plan_entry`, `remove_supply_item`, `apply_inventory_import` and `apply_inventory_remove`. Each destructive tool takes an optional `confirm` argument and ends its description with "Destructive: needs confirm:true after the person agrees." Without the form or `confirm: true`, every one returns the same `confirmation_required` error with `outcome: "no_effect"`. Before v1.13.1, that refusal was an `invalid_input` error. A registry-derived test checks that no new destructive tool can skip the contract.

### 7. Publish a server card

MCP Server Cards ([SEP-2127](https://modelcontextprotocol.io/seps/2127-mcp-server-cards), now Final on the Extensions Track) give out-of-band discovery: a public, cacheable document that tells a client where to connect before it opens a connection. SEP-2127 recommends `/server-card` relative to the Streamable HTTP endpoint, with an AI Catalog for domain-level discovery. Ration now serves both:

- [`https://mcp.ration.mayutic.com/mcp/server-card`](https://mcp.ration.mayutic.com/mcp/server-card) (`application/mcp-server-card+json`, name `com.mayutic.ration/mcp`)
- [`https://ration.mayutic.com/.well-known/ai-catalog.json`](https://ration.mayutic.com/.well-known/ai-catalog.json), which points to that card

Both are served with CORS and a one-hour cache. The older `/.well-known/mcp/server-card.json` stays, but no longer lists tools.

### 8. Test both eras with the official client

The merge-request pipeline runs `lint`, `typecheck`, `unit`, `flag-check`, `e2e` and `mcp-e2e` in parallel. For this upgrade, `mcp-e2e` gained a modern lane (`e2e/mcp/modern-client.mcp-e2e.ts`) that uses `@modelcontextprotocol/client` pinned to `2026-07-28`, next to the existing 2025-era cases. For v1.13.0, the suite passed 110 of 110 cases (99 legacy, 11 modern), and the merge-request pipeline was green. The v1.13.1 merge request ran 118 of 118 in its pipeline. The unit suite also gained protocol tests for both eras through the real handler (`mcp-worker-protocol.test.ts`). Those tests can't load on the old main at all, because there's no v2 server there.

We also checked the `confirm` fallback live while signed in, on the 2025-era lane: `remove_supply_item` without `confirm` returned `confirmation_required` with `outcome: "no_effect"`. The confirm form on the modern lane and `resultType` on `tools/call` are covered by unit tests and the modern lane of `mcp-e2e` in CI, not by a live signed-in run.

## Update: CIMD and a consent fix (v1.13.4)

The `2026-07-28` spec deprecates dynamic client registration in favour of Client ID Metadata Documents. In v1.13.4, released on 1 December 2026, Ration supports both.

**How CIMD works in Ration.** A client can use an https URL as its `client_id`, for example `https://vscode.dev/oauth/client-metadata.json`. Ration fetches that document, checks it, and treats the client as public, with no client secret. Discovery metadata now advertises `client_id_metadata_document_supported: true`. The checks are strict:

- The URL must be https on the default port, with a real path. IP addresses, local names and Ration's own domains are refused before any fetch.
- The fetch follows no redirects, times out after 3 seconds and reads at most 5 KB.
- The document's `client_id` must match the URL exactly, and it needs 1 to 20 allowed redirect URIs. Any secret or key in it is ignored.
- Documents are cached for their `Cache-Control` max-age, between 5 minutes and 24 hours. If the publisher has a timeout, an outage or rate-limits us, the last good copy is used for up to 7 days. If the document is withdrawn (404 or 410) or turns invalid, the cached copy is dropped straight away.

**Who published it.** On the consent screen, a CIMD client shows **Published by `<host>`** instead of "Unverified app", and the app's name only ever appears next to that host. If a web redirect goes to a different host than the publisher, the screen warns you.

**DCR is unchanged.** Clients that register dynamically, such as Cursor, keep working, and nobody has to sign in again.

**Claude already uses it.** When we connected Claude after the release, it signed in with CIMD on its own, and the consent screen showed its publisher.

**The consent fix.** Before this release, clicking Authorize for a client with an https callback, such as Claude or ChatGPT, could do nothing for some users. The consent page submitted a form that redirected to the client's site, and our Content Security Policy (`form-action 'self'`) could cause the browser to block that redirect without telling anyone. Clients that return through Ration's own `/oauth/return` page, such as Cursor and native apps, weren't affected. The consent page now approves the connection in the background and then sends you to a destination Ration builds on the server. The security policy didn't change. That issue is fixed in v1.13.4, and if something does go wrong, the consent page says so in plain words instead of failing silently.

## What it adds for people and agent builders

- **No new sign-in needed.** Existing connections in Claude, ChatGPT, Cursor, Grok Bot and other clients keep their OAuth grant or API key. Clients that cache tools should re-list to pick up v1.13.1's confirm changes.
- **Safer destructive actions.** On a client that supports form elicitation, deleting a Meal or removing Cargo asks the person in the client's own UI, instead of relying on the model to pass `confirm: true` only after asking.
- **Cheaper discovery.** A client can learn what the server supports with one public, cacheable call, or from the server card, without signing in.
- **Fewer refetches.** Cache hints tell clients how long a tool list or the `ration://guide` resource stays fresh. The tool list is sorted and stable, which keeps prompt caches steady.
- **One SDK in the MCP code.** MCP code no longer imports the v1 SDK, and there's no cast between two copies.

We haven't measured latency or token changes for this upgrade, so this post doesn't claim any.

## What didn't change

**Ration's MCP server was already stateless.** Ration runs on Cloudflare Workers, and the MCP worker has always built a fresh `McpServer` for every request. The v1.12.2 code calls this a "standard stateless MCP handler". A per-request server is also what the SDK's security advisory [GHSA-345p-7cg4-v4c7](https://github.com/modelcontextprotocol/typescript-sdk/security/advisories/GHSA-345p-7cg4-v4c7) asks for: reusing one server or transport across clients could leak responses between them (fixed in `@modelcontextprotocol/sdk` 1.26.0). The v2 equivalent, [GHSA-jm63-cq47-j5jp](https://github.com/modelcontextprotocol/typescript-sdk/security/advisories/GHSA-jm63-cq47-j5jp), was fixed in `@modelcontextprotocol/server` 2.3.0, so 2.3.1 is patched, and the advisory lists `createMcpHandler()` with a per-request factory as not affected. There were no protocol sessions, Durable Objects or sticky routing to remove. Cross-call state was already explicit: entity ids, pagination cursors and `operationKey` values for safe retries travel as ordinary tool arguments, which is the pattern the new spec recommends. That's why the migration was a factory swap, not a redesign. The flip side is that the server can't push `notifications/tools/list_changed` after a deploy, even though it declares `tools.listChanged`. Agents compare `get_context` `versions.toolsList` with the value they cached and list tools again when it changes. Since v1.13.1, that value is a build-time hash of the full published tool list.

**Auth is the same.** Ration's Better Auth instance is the OAuth 2.1 authorization server, and the MCP worker is only the resource server. It validates tokens and never issues them. Clients still find it through protected-resource metadata, register with dynamic client registration or, since v1.13.4, a Client ID Metadata Document, and sign in with the authorization code flow, using PKCE (S256 only) and refresh tokens. There's no `client_credentials` grant, so every token comes from a person's consent. Access tokens last one hour. API keys (`rtn_live_…`, stored only as a SHA-256 hash) still work as a Bearer header. The new spec deprecates DCR in favour of Client ID Metadata Documents but keeps DCR working for backwards compatibility. Ration's authorization server advertises RFC 9207 `iss` support in its metadata, and since v1.13.4 it supports and advertises CIMD too (see above).

**The SDK swap left the tool surface alone.** In v1.13.0 the listed tool schemas didn't change: same names, titles, draft-07 input schemas, annotations and sort order. Tool results keep the same `{ ok, … }` envelope, ISO 8601 dates and `invalid_input` errors with `details.field` for bad arguments. The v1.13.1 follow-up did change some things on purpose:

- Four tools now require `confirm`: `remove_meal_plan_entry`, `remove_supply_item`, `apply_inventory_import` and `apply_inventory_remove`.
- The refusal without `confirm` changed from `invalid_input` to `confirmation_required`.
- In Meal nutrition attributions, `contribution` is now `contributionPerServing` and `grams` is now `gramsInRecipe`.
- `create_meal` and `update_meal` now return `nutritionWarnings`, and `get_meal_plan` gained `gramsPerServing` and `energyKcalPerServing`.

No new sign-in needed; clients that cache tools should re-list to pick up v1.13.1's confirm changes.

MCP tool calls still don't use Ration credits. The one exception is `propose_food_log`, which drafts a Daily Fuel entry from a photo and costs 2 credits per model call. Some smaller fixes in the same release changed a few read outputs on purpose. For example, `list_inventory` nutrition now has the same `serving` block as `get_cargo_item`.

**Tenancy is the same, with one tightening.** Every MCP call runs against one kitchen. For OAuth, the person picks the kitchen at consent, and the token carries it in an organization claim. For an API key, the key belongs to one kitchen. The MCP worker builds `McpToolContext` (`organizationId`, `userId`, scopes) from the verified credential and never from client input. It rejects a token whose kitchen claim is missing, whose holder is no longer a member, or whose consent has been deleted. From v1.13.0, a person's keys for a kitchen are deleted when they leave, are removed, or are demoted below owner or admin.

**Other layers are unchanged too:** per-IP rate limits in KV, request size limits, the discovery `Link` header, the protected-resource metadata routes, and Copilot. Ask Ration runs the same shared tool runtime in-process rather than over MCP HTTP, and its system prompt is unchanged.

## How to connect

Add this URL to any MCP client that supports remote servers with OAuth:

```
https://mcp.ration.mayutic.com/mcp
```

Sign in in the browser, pick your kitchen, and approve the scopes you want. `mcp:read` is the only one ticked by default. Then ask something like *"What's in my Cargo that expires this week?"* MCP is included on Ration's free tier, along with 35 Cargo items, 15 Meals and 3 Supply Lists. You don't need a credit card. Step-by-step setup for each client is at [ration.mayutic.com/connect](https://ration.mayutic.com/connect), and the full tool reference is in the [API docs](https://ration.mayutic.com/docs/api#mcp).

Writing your own `2026-07-28` client? Call `server/discover` first. It needs no token and tells you the supported versions and capabilities.

## FAQ

**Do I need to reconnect Ration in Claude, ChatGPT or Cursor after this upgrade?**

No new sign-in needed; clients that cache tools should re-list to pick up v1.13.1's confirm changes. Your OAuth grant or API key keeps working, and 2025-era clients are served on a stateless legacy lane on the same endpoint.

**Which MCP protocol versions does Ration support?**

Versions up to `2025-11-25` through `initialize`, and `2026-07-28` through `server/discover` and the per-request `_meta` envelope, all on the same `/mcp` endpoint.

**Is Ration's MCP server stateful now?**

No. It was stateless before the upgrade and still is. Each request gets a fresh server instance on Cloudflare Workers, and anything that has to last between calls is passed explicitly as a tool argument.

**Can an agent see my kitchen without signing in?**

No. Only `server/discover` and the public server card work without credentials, and neither lists tools or returns kitchen data. Every other method needs an OAuth token or API key for one kitchen.

**What happens when an agent tries to delete something?**

Every destructive tool needs `confirm: true`, and the instructions tell the agent to pass it only after you agree. On a `2026-07-28` client with form elicitation, Ration asks you directly with a confirm form instead, and nothing changes unless you tick the box.

**Can I connect Ration to Claude or ChatGPT?**

Yes. Add `https://mcp.ration.mayutic.com/mcp` as a custom connector, sign in, pick your kitchen and approve. If clicking Authorize did nothing for you before v1.13.4, that issue is fixed, so please try again.

**What is a Client ID Metadata Document?**

An https URL that an agent uses as its OAuth client ID. Ration fetches the document at that URL to learn the app's name and allowed redirects, so the agent doesn't have to register first, and the consent screen shows which site published it.

## Sources

**Model Context Protocol (official)**

- [Specification, revision 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28)
- [2026-07-28 changelog (Key Changes)](https://modelcontextprotocol.io/specification/2026-07-28/changelog)
- [Streamable HTTP transport, 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http)
- [Multi Round-Trip Requests pattern](https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/mrtr)
- [Authorization, 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization)
- [MCP blog: The 2026-07-28 Specification](https://blog.modelcontextprotocol.io/posts/2026-07-28/)
- [MCP blog: Beta SDKs for the 2026-07-28 MCP Spec Release Candidate](https://blog.modelcontextprotocol.io/posts/sdk-betas-2026-07-28/)
- [SEP-2127: MCP Server Cards](https://modelcontextprotocol.io/seps/2127-mcp-server-cards)
- [TypeScript SDK repository](https://github.com/modelcontextprotocol/typescript-sdk) and [v2 documentation](https://ts.sdk.modelcontextprotocol.io/v2/)
- [`@modelcontextprotocol/server@2.0.0` release notes](https://github.com/modelcontextprotocol/typescript-sdk/releases/tag/%40modelcontextprotocol/server%402.0.0) and [`@modelcontextprotocol/server@2.3.1`](https://github.com/modelcontextprotocol/typescript-sdk/releases/tag/%40modelcontextprotocol/server%402.3.1)
- [Upgrading from v1.x to v2](https://ts.sdk.modelcontextprotocol.io/v2/migration/upgrade-to-v2)
- [Supporting protocol revision 2026-07-28](https://ts.sdk.modelcontextprotocol.io/v2/migration/support-2026-07-28)
- [Support legacy clients](https://ts.sdk.modelcontextprotocol.io/v2/serving/legacy-clients.html)
- [Advisory GHSA-345p-7cg4-v4c7](https://github.com/modelcontextprotocol/typescript-sdk/security/advisories/GHSA-345p-7cg4-v4c7) (SDK v1, fixed in 1.26.0) and [GHSA-jm63-cq47-j5jp](https://github.com/modelcontextprotocol/typescript-sdk/security/advisories/GHSA-jm63-cq47-j5jp) (`@modelcontextprotocol/server`, fixed in 2.3.0)

**Cloudflare**

- [Changelog: Agents SDK adds MCP Specification 2026-07-28 support](https://developers.cloudflare.com/changelog/post/2026-07-27-agents-sdk-v0.20.0-mcp-sdk-v2/)
- [`createMcpHandler` (MCP Server API)](https://developers.cloudflare.com/agents/model-context-protocol/apis/handler-api/)
- [Migrate to MCP SDK v2](https://developers.cloudflare.com/agents/model-context-protocol/guides/migrate-to-mcp-sdk-v2/)
- [Build a Remote MCP server](https://developers.cloudflare.com/agents/model-context-protocol/guides/remote-mcp-server/)

**Ration**

- [Ration MCP listing](https://ration.mayutic.com/mcp.md) and [API docs](https://ration.mayutic.com/docs/api#mcp)
- [Ration MCP server card](https://mcp.ration.mayutic.com/mcp/server-card)

## Related reading

- [Designing a Consumer App for AI Agents: Ration's MCP Architecture](/blog/mcp-consumer-app-architecture)
- [Building Ration Copilot on Cloudflare Think](/blog/building-ration-copilot-cloudflare-think)
- [Agent-First MCP Onboarding](/blog/agent-first-mcp-onboarding)
