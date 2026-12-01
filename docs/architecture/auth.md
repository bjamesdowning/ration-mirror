# Auth: sessions, OAuth and MCP

All identity lives in the `ration` Worker through **Better Auth** (`app/lib/auth.server.ts`), mounted at `/api/auth/*`. The same Better Auth instance is the **OAuth authorization server** for MCP clients (`@better-auth/oauth-provider` plus the `jwt`, `organization` and `magicLink` plugins). `ration-mcp` is the **resource server**: it never issues tokens, it only validates them.

## 1. Sessions for web, iOS and Copilot

```mermaid
flowchart TB
    subgraph SignIn["Sign-in (ration Worker, Better Auth /api/auth/*)"]
        ML["Magic link (EMAIL binding, hashed token, 5 min)"]
        SOC["Google / Apple social providers"]
        SESS[("session row in D1 (authoritative)<br/>+ KV secondary storage cache")]
        ML --> SESS
        SOC --> SESS
    end

    Web["Web browser"] -->|session cookie| RRA["React Router loaders / actions<br/>getSession -> requireActiveGroup"]
    RRA --> SESS
    IOS["iOS app"] -->|"/api/mobile/v1/auth/*"| MOB["Mobile access token<br/>(verifyMobileAccessToken)"]

    subgraph Copilot["ration-copilot: authenticateCopilot()"]
        C1["1. Authorization: Bearer (iOS)<br/>verifyMobileAccessToken + org membership"]
        C2["2. ?handshakeToken= (web)<br/>single-use KV token, 60 s"]
        C3["3. Session cookie fallback<br/>getSession + active organization + membership"]
    end
    Web -->|"POST /api/copilot/token"| HT["createCopilotWebSessionToken<br/>(RATION_KV)"]
    HT -.-> C2
    IOS -.-> C1
    C3 --> SESS
```

- Sessions are stored in D1 (`storeSessionInDatabase: true`). KV (`RATION_KV`) is a read-through `secondaryStorage` cache, and D1 stays the source of truth for revoke and purge.
- Routes resolve the tenant with `requireActiveGroup`, which returns the session's active **organization** (group). Every query is scoped to that organization ID, never to client input.
- Copilot tries the iOS bearer token first, then the web handshake token, then the session cookie. After that it checks AI consent and the `ration-copilot` flag (see [request-flow.md](./request-flow.md)).

## 2. MCP OAuth: authorization_code + PKCE + refresh_token

```mermaid
sequenceDiagram
    autonumber
    participant C as MCP client
    participant M as ration-mcp<br/>mcp.ration.mayutic.com
    participant A as ration (Better Auth)<br/>ration.mayutic.com/api/auth
    participant U as User browser
    participant D as D1
    participant K as KV

    C->>M: POST /mcp (no token)
    M-->>C: 401 + WWW-Authenticate (resource_metadata)
    C->>M: GET /.well-known/oauth-protected-resource
    M-->>C: resource + authorization server (issuer .../api/auth)
    C->>A: GET /.well-known/oauth-authorization-server
    A-->>C: metadata (grant types: authorization_code, refresh_token, PKCE S256)
    C->>A: POST /oauth2/register (dynamic client registration, no auth needed)
    A->>D: insert oauthClient (redirect_uris, mcp:* scopes)
    A-->>C: client_id
    C->>U: open /oauth2/authorize (code_challenge S256, redirect_uri, resource)
    U->>A: GET /oauth2/authorize
    A->>A: before hook: isAuthorizeRedirectAllowed<br/>(exact match, loopback port-only for public clients)
    A-->>U: /oauth/sign-in -> /oauth/select-org -> /oauth/consent
    U->>A: approve scopes for one organization
    A->>D: oauthConsent (userId, clientId, organization)
    A-->>U: redirect_uri?code=...
    U-->>C: authorization code
    C->>A: POST /oauth2/token (code + code_verifier)
    A-->>C: access token (1 h, sub + org claim + scope) + refresh token
    C->>M: POST /mcp, Authorization: Bearer token
    M->>K: per-IP rate limit (mcp_http)
    alt JWT access token
        M->>K: get oauth:jwks (10 min cache)
        opt cache miss or unknown kid
            M->>A: GET /api/auth/jwks
        end
        M->>M: jwtVerify(issuer .../api/auth, audience https://mcp.ration.mayutic.com/mcp)
    else opaque access token (no RFC 8707 resource)
        M->>D: oauthAccessToken by hashed token (+ session expiry)
    end
    M->>D: org membership + active oauthConsent row
    M->>M: McpToolContext (organizationId, userId, mcp:* scopes)
    M-->>C: tool result
    C->>A: POST /oauth2/token (grant_type=refresh_token)
    A-->>C: new access token
```

- **Grant types**: `OAUTH_GRANT_TYPES = ["authorization_code", "refresh_token"]`. `client_credentials` is not offered, so every MCP token comes from a user's consent.
- **PKCE**: Ration's code doesn't set this. `@better-auth/oauth-provider` 1.7.10 requires PKCE by default: `isPKCERequired` returns true for public clients and for `requirePKCE ?? true`, and the plugin accepts only `S256`.
- **Dynamic client registration**: `allowDynamicClientRegistration: true` and `allowUnauthenticatedClientRegistration: true`. Registered clients may only request the MCP resource and the scopes in `OAUTH_REGISTRATION_SCOPES`.
- **Registration redirect denylist**: `hooks.before` on `/oauth2/register` runs `findRejectedRegistrationRedirectUri` (`app/lib/oauth-registration-redirect.ts`) on every `redirect_uris` entry. A URI is refused only if it doesn't parse with `new URL`, has a fragment or userinfo, is `https:` without a host, is `http:` on anything but the exact parsed hostnames `localhost`, `127.0.0.1` or `[::1]`, or uses a scheme in `REGISTRATION_DENIED_REDIRECT_SCHEMES` (`javascript:`, `vbscript:`, `data:`, `file:`, `blob:`, `filesystem:`, `about:`, `view-source:`, `ws:`, `wss:`, `ftp:`, `mailto:`). Any other app scheme (`cursor:`, `warp:`, `goose:`, `zed:`, `com.example.app:` ...) is allowed. The scheme and host are always read from the parsed URL, so case changes, leading whitespace or percent-encoding can't sneak `javascript:` past it. A refusal is a 400 `invalid_redirect_uri` (RFC 7591) whose `error_description` names the rule in plain words and never echoes the URI (`REGISTRATION_REDIRECT_ERROR_DESCRIPTIONS`): "http redirect URIs are only allowed for localhost, 127.0.0.1 or [::1]; use https", "<scheme>: redirect URIs are not allowed" (for example "javascript: redirect URIs are not allowed"), "redirect URIs must be absolute and must not contain a fragment or user info", or "https redirect URIs must include a host". It also logs one `oauth_register_redirect_rejected` warn line with the rule name and the redirect host only. The check runs at registration only: clients registered before v1.13.3 keep their stored redirect URIs, and `/oauth2/authorize` and `/oauth2/token` still accept them.
- **application_type**: `clientRegistrationDefaultApplicationType: "infer"`. Cursor, MCP SDK 1.x and older Claude Code omit `application_type`; Better Auth's default (`web`) refuses their app-scheme and loopback callbacks. That default shipped with Better Auth 1.7.10 (about 18 Oct 2026), and no `cursor://` or `warp://` client registered in prod after 15 Oct until v1.13.3. `oauth-existing-client.integration.test.ts` registers these clients without `application_type` and fails without `infer`. With `infer`, a registration that omits it is native when any redirect URI is an app scheme or loopback http, and web otherwise. A sent value is never overridden. Better Auth's native rules still apply after the denylist: an app scheme needs `scheme://host/path` (so `goose://callback` without a path is refused) or the reverse-domain form `com.example.app:/path`.
- **Loopback redirects (RFC 8252)**: redirect URIs must match exactly. The one exception is a public client (`token_endpoint_auth_method: none`) using `http://127.0.0.1`, `http://[::1]` or `http://localhost`, where only the port may differ. The URLs are compared as parsed URLs, never as prefixes or regexes. `NATIVE_MCP_CALLBACK_PROTOCOLS` (`cursor:`, `warp:`, `vscode:`, `windsurf:`) only drives the native handoff after consent; it does not limit registration.
- **Client ID Metadata Documents (CIMD, v1.13.4)**: a client may use an https URL as its `client_id` instead of registering. `createCimdClientDiscovery` (`app/lib/oauth-cimd.server.ts`) is a Better Auth `ClientDiscovery`, wired through `oauthProvider({ extensions: [{ clientDiscovery }] })`; Better Auth's `getClient()` calls it at `/oauth2/authorize`, `/oauth2/consent` and `/oauth2/token` for any `client_id` starting with `https://`, and for any row whose `client_discovery_id` is `cimd`. It fetches the document, validates it and persists it with Better Auth's own `registerClientMetadataDocument` (`@better-auth/oauth-provider/internal`) as a public client (`token_endpoint_auth_method: none`, no secret, `client_discovery_id = 'cimd'`, the default MCP resource link). The row is only rewritten when the document changed. Discovery metadata gains `client_id_metadata_document_supported: true` (`none` was already in `token_endpoint_auth_methods_supported`). DCR is untouched: rows without `client_discovery_id` are returned as stored and never fetched.
  - **URL rules** (`checkCimdClientIdUrl`, on the parsed URL, before any network call): https only, default port, no user info, no fragment, a path other than `/`, canonical form (`url.href === client_id`). The parsed hostname may not be an IPv4 or IPv6 literal (so `0x7f.1`, `2130706433`, `127.1` and `[::ffff:…]` are caught after WHATWG normalisation), `localhost`, a single label, or end in `.localhost`, `.local` or `.internal`, and may not be `mayutic.com` or any subdomain.
  - **Fetch** (`fetchCimdDocument`): one GET with `redirect: "manual"` (any 3xx is refused), `AbortSignal.timeout(3000)`, `accept: application/json`, no proxy. The response must be 2xx with media type `application/json`, and the body is read as a stream with a hard 5 KB cap regardless of `Content-Length`.
  - **Validation** (`validateCimdDocument`): the document's `client_id` must equal the URL exactly; `redirect_uris` must be 1 to 20 entries that each pass the registration denylist (`checkRegistrationRedirectUri`). Only `client_name`, `client_uri`, `logo_uri`, `redirect_uris`, supported `grant_types` and `application_type` are kept; secrets, keys, auth methods, scopes and logout targets are ignored. Authorize still needs an exact redirect match, with the same RFC 8252 loopback port exception as other public clients. The `hooks.before` loopback guard skips CIMD ids because the freshly resolved document, not a possibly stale row, must decide.
  - **Cache** (KV `RATION_KV`, key `oauth:cimd:doc:<sha256(client_id)>`): fresh for the response's `Cache-Control` `max-age` clamped to 5 minutes to 24 hours, kept for 7 days. A failed fetch is cached for 60 s (`oauth:cimd:fail:…`). When a refetch times out, hits a network error, a 5xx or a 429 and a cached document no more than 7 days old exists, it is served and a warning is logged (`cache: stale`). A 404, a 410 or a fetched document that fails validation (invalid JSON, `client_id` mismatch, a denied redirect URI, invalid metadata) deletes the cached copy and is refused; any other failure (another 4xx, a redirect, a wrong content type, an oversized body) is refused without a stale copy. At most one fetch per incoming request (per-request memo), and only on a cache miss, so a change to `redirect_uris` is enforced at the first lookup after the cache lifetime.
  - **Rate limits**: cache misses count against `oauth_cimd_host` (30 per metadata host per minute) and `oauth_cimd_ip` (20 per client IP per minute) in the existing KV rate limiter. The per-IP limit is checked first; the host bucket is charged only when the IP is within its limit (v1.13.5), so one IP spraying fake paths cannot use up a real publisher's host quota. A hit returns 429 `temporarily_unavailable` with a plain-words `error_description`; other failures return 400 `invalid_client` with a plain-words reason (`CIMD_ERROR_DESCRIPTIONS`) that never echoes the URL or document.
  - **Logs**: one `oauth_cimd_lookup` line per lookup with `client_id_type: cimd`, `cache` (`hit`, `miss`, `stale`, `negative`, `refused`), `ok`, `reason`, `httpStatus`, `durationMs` and `metadataHost`, never the document body. Every authorize request logs `oauth_authorize_client` with `client_id_type` (`cimd` or `dcr`).
  - **Consent**: a CIMD client is not labelled "Unverified app". The screen shows **Published by `<client_id host>`** prominently and shows `client_name` only next to that host, never alone. If an https redirect goes to a different host than the publisher, a warning is shown. The label is driven by `client_discovery_id`, so an https-looking id without CIMD provenance is never shown as published.
  - **Prune**: a CIMD row always has the default MCP resource link and, once consented, consent and refresh-token rows, so `pruneUnconsentedOAuthClients` keeps it (tests cover consent-only and tokens-only).
- **Consent screen**: `/oauth/consent` reads the client, scopes and redirect URI only from the signed `oauth_query` that Better Auth put on the URL, after `verifySignedOAuthQuery` checks its signature and expiry. Raw `client_id` or `scope` parameters next to it are ignored. A missing or invalid signed query shows an error card; there is no fallback. A client with no owner, no organization and no `skip_consent` (that is, one that registered itself) gets an "Unverified app" label, and the screen shows where approval will send the browser (`formatRedirectDestination`: the host for `https`/`http`, `scheme://host` for app schemes). All values are plain React text.
- **Unregistered redirect on authorize**: when a browser (`Accept: text/html`) hits `/oauth2/authorize` with a redirect URI the client never registered, Better Auth answers 400 `invalid_redirect`. `toAuthorizeRedirectErrorPage` turns that into a 302 to `/oauth/error`, carrying only the parsed host of the requested redirect URI (`?host=`). The page shows that host as escaped text only if it re-parses as exactly a host (`displayableHost`), otherwise nothing, and always points to support@mayutic.com. No other text from the page URL is rendered. API callers still get the JSON error, and the support address is never put in `error_description`.
- **Pruning never-consented clients**: the 03:00 UTC hygiene cron calls `pruneUnconsentedOAuthClients` (`app/lib/oauth-client-prune.server.ts`). A client is a candidate only if it is older than 24 hours, has never been stamped (`updated_at` is null or equals `created_at`), has no owner, organization, `skip_consent` or `disabled` flag, and has no consent, access token, refresh token (live or expired), resource link or nutrition audit row. Consent (`/oauth/consent` accept) and revoke (`revokeConnectedAgentGrant`) stamp `updated_at`, so a client that was ever consented after v1.13.3 is never a candidate even once its consent and tokens are gone. Deletes run 50 per batch, oldest first, up to 300 per run, and each batch re-checks the conditions in the same statement. Every run logs one `oauth_client_prune` line with `candidates`, `deleted`, `kept` and `dryRun`. `OAUTH_CLIENT_PRUNE_DRY_RUN` is `true`, so for now it only counts; switching it to `false` is a one-line change.
- **Organization binding**: `/oauth/select-org` sets the active organization. `consentReferenceId` stores it on the consent, and `customAccessTokenClaims` puts it in the token under the `https://ration.mayutic.com/org` claim. `ration-mcp` rejects a token if that claim is missing, the user is no longer a member, there are no `mcp:*` scopes, or the consent row has been deleted. Deleting the consent revokes access immediately.
- **Scopes**: `mcp:read`, `mcp:inventory:write`, `mcp:galley:write`, `mcp:manifest:write`, `mcp:supply:write`, `mcp:preferences:write`, `mcp:nutrition:read`, `mcp:nutrition:write`. Only `mcp:read` is checked by default on the consent screen.

## 3. API keys and tool gates in ration-mcp

```mermaid
flowchart TB
    REQ["POST /mcp<br/>Authorization: Bearer ... or X-Api-Key"] --> TYPE{"starts with rtn_live_?"}
    TYPE -->|yes| AK["verifyApiKey: lookup by prefix,<br/>compare SHA-256 hash in D1"]
    AK --> AKS{"has mcp or mcp:* scope?"}
    AKS -->|no| E401["401 + WWW-Authenticate"]
    AKS -->|yes| CTX
    TYPE -->|no, MCP_OAUTH_ENABLED| OT["verifyMcpOAuthToken (section 2)"]
    OT -->|fail| E401
    OT --> CTX["McpToolContext<br/>organizationId, userId, scopes, authMethod"]
    CTX --> SRV["new McpServer per request, registerTools"]
    SRV --> RT["runTool: requireScope -> org / key rate limits -> handler -> audit"]
    RT --> DEST{"destructive tool?"}
    DEST -->|"confirm != true"| REF["error envelope: pass confirm:true<br/>(nothing written)"]
    DEST -->|"confirm: true"| WRITE["write to D1 (and Vectorize for Cargo)"]
```

- **API keys** are organization-scoped, start with `rtn_live_`, and are stored only as a SHA-256 hash (`app/lib/api-key.server.ts`). A legacy blanket `mcp` scope is expanded into the granular scopes and written back.
- **Tool annotations**: `registerSharedMcpTool` sets `destructiveHint` and `readOnlyHint` for hosts. Destructive tools also take a `confirm` argument and refuse to run without `confirm: true`. For example, `remove_cargo_item` in `app/lib/mcp/tools/inventory.ts`. The full list of `confirm`-gated tools is in [docs/mcp/README.md](../mcp/README.md).

## Verified against

- `app/lib/auth.server.ts`: `betterAuth({ secondaryStorage, session.storeSessionInDatabase, hooks.before (isAuthorizeRedirectAllowed, findRejectedRegistrationRedirectUri), plugins: [jwt(), oauthProvider({ loginPage, consentPage, resources, grantTypes, validateRedirectUri, allowDynamicClientRegistration, allowUnauthenticatedClientRegistration, clientRegistrationDefaultApplicationType: "infer", postLogin, customAccessTokenClaims }), organization(), magicLink()], socialProviders })`.
- `app/lib/oauth.constants.ts`: `OAUTH_MCP_SCOPES`, `OAUTH_GRANT_TYPES`, `OAUTH_ACCESS_TOKEN_TTL_SEC = 3600`, `RATION_ORG_CLAIM`, `MCP_RESOURCE_AUDIENCE_PROD`, `resolveAuthorizationServerIssuer` (`/api/auth`), `isApiKeyCredential` (`rtn_live_`), `NATIVE_MCP_CALLBACK_PROTOCOLS`, `buildMcpWwwAuthenticate`.
- `app/lib/oauth-loopback-redirect.ts`: `LOOPBACK_HOSTS`, `matchesRegisteredRedirectUri`, `isAuthorizeRedirectAllowed`.
- `app/lib/oauth-registration-redirect.ts`: `REGISTRATION_DENIED_REDIRECT_SCHEMES`, `checkRegistrationRedirectUri`, `findRejectedRegistrationRedirectUri`, `REGISTRATION_REDIRECT_ERROR_DESCRIPTIONS`.
- `app/lib/oauth-query.server.ts`: `getSignedOAuthQuery`, `verifySignedOAuthQuery` (`verifyOAuthQueryParams` from `@better-auth/oauth-provider`).
- `app/lib/oauth-cimd.server.ts`: `createCimdClientDiscovery`, `checkCimdClientIdUrl`, `fetchCimdDocument`, `validateCimdDocument`, `lookupCimdDocument`, `CIMD_ERROR_DESCRIPTIONS`, `clientIdType`.
- `app/lib/oauth-consent-display.ts`: `buildOAuthConsentDisplay`, `formatRedirectDestination`, `isUnverifiedOAuthClient`, `cimdPublisherHost`; `app/components/oauth/OAuthConsentSummary.tsx`; `app/routes/oauth.consent.tsx`.
- `app/lib/oauth-consent-submit.server.ts`: `submitOAuthConsent`, `isSameOriginConsentPost`; `app/routes/oauth.consent.submit.ts` (accepts `application/json` only, 415 otherwise; returns JSON `{ ok, redirectTo }`, where `redirectTo` comes from Better Auth's `oauth2Consent` result, never the request body); `app/lib/oauth-consent-client.ts`: `postOAuthConsent`, `toNavigableConsentRedirect`. Authorize/Deny post here with fetch and the page navigates with `window.location.assign`, because CSP `form-action 'self'` blocks a form POST that 302s to an https callback. Since v1.13.5, Deny returns `{ ok: true, redirectTo }` with Better Auth's RFC 6749 §4.1.2.1 response: the registered `redirect_uri` with `error=access_denied` and the original `state`, through the same `/oauth/return` handoff for native and loopback callbacks. `/oauth/return` accepts a code or `error=access_denied` and nothing else.
- `app/lib/oauth-authorize-error.server.ts`: `toAuthorizeRedirectErrorPage`, `redirectUriHost`, `displayableHost`; `app/routes/oauth.error.tsx`; `app/routes/api.auth.$.ts`.
- `app/lib/oauth-client-prune.server.ts`: `OAUTH_CLIENT_PRUNE_DRY_RUN`, `OAUTH_CLIENT_PRUNE_BATCH_SIZE = 50`, `OAUTH_CLIENT_PRUNE_MAX_PER_RUN = 300`, `pruneUnconsentedOAuthClients`, `markOAuthClientConsented`; called from `runDailyD1HygieneThenPurgeRetry` in `app/lib/cron-hygiene.server.ts`.
- `node_modules/@better-auth/oauth-provider` 1.7.10 (version pinned in `package.json`): `isPKCERequired`, `code_challenge_methods_supported: ["S256"]`, `/oauth2/token` and `/oauth2/register` endpoints.
- `workers/mcp.ts`: protected-resource metadata, `authenticateMcp`, 401 with `WWW-Authenticate`, `mcp_http` rate limit.
- `app/lib/mcp/auth.ts`: `authenticateMcp`, `authenticateApiKey`, `authenticateOAuthToken`, `MCP_AUTH_ERRORS`, `McpToolContext`.
- `app/lib/mcp/oauth-token.server.ts`: `verifyMcpOAuthToken`, `verifyJwtMcpAccessToken` (KV `oauth:jwks`, 600 s, refetch on unknown `kid`), `verifyOpaqueMcpAccessToken`, `finalizeVerifiedToken` (membership, scopes, `hasActiveConsent`).
- `app/lib/api-key.server.ts`: `KEY_PREFIX`, `hashApiKey`, `verifyApiKey`.
- `app/lib/mcp/tool-runtime.ts`: `runTool` (`requireScope`, `checkRateLimit`, `auditMcpWrite`), `registerSharedMcpTool` annotations.
- `app/lib/mcp/tools/inventory.ts`: `remove_cargo_item` with `confirm` and `destructiveHint: true`.
- `app/lib/copilot/auth.server.ts`, `app/lib/copilot/web-session-token.server.ts`, `app/routes/api/copilot.token.ts`.
- `app/routes.ts`: `api/auth/*`, `oauth/sign-in`, `oauth/consent`, `oauth/select-org`, `oauth/error`, `.well-known/oauth-authorization-server`, `.well-known/oauth-protected-resource`, `api/mobile/v1/auth/*`.

**Not covered**: how the iOS mobile access token is built and verified (`app/lib/mobile/token.server.ts`) beyond the fact that `verifyMobileAccessToken` checks it. The REST API v1 (`/api/v1/*`, API-key auth) is also out of scope.
