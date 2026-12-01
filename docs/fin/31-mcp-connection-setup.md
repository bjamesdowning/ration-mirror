# Connecting to MCP

## Recommended: OAuth 2.1 (standard clients)

Ration is AI-agent-ready out of the box. No API key required for Cursor, Claude Desktop, ChatGPT desktop, or other clients that support OAuth discovery.

### Steps

1. In your MCP client, add server URL **`https://mcp.ration.mayutic.com/mcp`**.
2. When prompted, sign in to Ration in your browser.
3. Select the **household** (organization) this agent may access.
4. Review and **approve** permissions: **read** is pre-selected; optionally enable write scopes (`mcp:inventory:write`, `mcp:galley:write`, etc.).
5. Manage or revoke the grant anytime in **Hub → Settings → Connected Agents**.

### Cursor

Open MCP settings → add a **remote** server → paste `https://mcp.ration.mayutic.com/mcp`. Your browser opens for OAuth automatically. After authorization, Ration tools (e.g. `list_inventory`, `match_meals`) appear in the agent tool list.

### Claude Desktop / Claude Code

Add the same MCP URL in your Claude MCP configuration. On first connect, complete browser sign-in and consent. To verify, ask: *"List my Ration pantry."*

### Common OAuth failures

| Symptom | Check |
|---------|--------|
| Browser shows **"No authorization code received"** | MCP client callback opened without `?code=` — usually **Deny** clicked, expired flow (~10 min), or stale browser tab. Remove MCP server in Cursor, re-add URL, complete **sign-in → household → Authorize** in one fresh tab. Prefer native URL config (`url` only) over `mcp-remote` in Cursor. |
| **Authorize** does nothing; console `form-action 'self'` on `/oauth/consent` | CSP blocks redirect to `http://localhost:PORT/callback` (mcp-remote). Deploy >= v1.5.14 (routes via `/oauth/return`). Do not change CSP manually. |
| Browser opens but consent fails | Authorization window ~10 minutes — revoke grant, remove MCP server in client, re-add URL, complete **sign-in → household → authorize** in one tab |
| Agent listed in Settings but tools fail | Incomplete grant (household not linked) — revoke and reconnect; you must pass **Select household** before consent |
| Wrong pantry data | Revoke and reconnect; pick the correct household at selection |
| Client reconnect loop | Client must support OAuth 2.1 / protected-resource discovery; restart connection from client (not an old browser tab) |
| **Unable to complete authorization** after household pick | Usually a stale OAuth tab or pre-1.6.10 consent loop — revoke grant, remove MCP server, reconnect in one fresh tab |
| Consent screen says **Unverified app** | Expected for AI clients that register themselves (Cursor, Claude, Warp, CLIs). Approve only if you started the connection from that client and the "sent to" host matches it. |
| Browser shows **Connection stopped** | The client asked to return to an address it never registered. Remove the MCP server in the client and add the URL again. If it keeps happening, email support@mayutic.com with the host shown. |
| Client registration fails with `invalid_redirect_uri` | The `error_description` says which rule failed. Since v1.13.3, new registrations refuse `javascript:`, `data:`, `file:` and other script or browser-internal schemes, plain `http` outside `localhost`/`127.0.0.1`/`[::1]`, and fragments. Any app scheme (`cursor:`, `warp:`, `goose:` ...) is accepted when it has a path, for example `goose://oauth/callback`. Existing connections are not affected. New Cursor and Warp registrations, refused since about 18 Oct 2026, work again from v1.13.3. |
| Client requests an unknown `mcp:*` scope | Remove and re-add the MCP server after deploy; public discovery advertises only currently supported scopes. |

### First-party Copilot

Ask Ration is first-party and does not use delegated MCP actor tokens. Native app and web copilot traffic authenticates as the signed-in user, then uses the same organization-scoped server logic as MCP tools.

Support can correlate OAuth failures via Worker logs: `event=oauth_flow`, fields `step`, `outcome`, `error_code` (no tokens or signed query payloads). Refused registrations log `event=oauth_register_redirect_rejected` with `rule` and `redirectHost` only.

---

## Advanced: API key auth (manual setup)

Use organization API keys when OAuth is unavailable (CI pipelines, custom headers, legacy bridges).

### API key format

Keys look like: `rtn_live_` followed by **32 hexadecimal characters**. Example shape: `rtn_live_` + `a1b2c3d4…` (do not share real keys).

Create keys in **Hub → Settings → API Keys** with one or more **`mcp:*`** scopes (or legacy **`mcp`**).

### Authorization header

```http
Authorization: Bearer rtn_live_<your-full-key>
```

Include the word **`Bearer`** and a **space** before the key.

### Cursor (API key)

```json
{
  "mcpServers": {
    "ration": {
      "url": "https://mcp.ration.mayutic.com/mcp",
      "headers": {
        "Authorization": "Bearer rtn_live_<your-key>"
      }
    }
  }
}
```

### mcp-remote bridge

```json
{
  "mcpServers": {
    "ration": {
      "command": "npx",
      "args": [
        "mcp-remote",
        "https://mcp.ration.mayutic.com/mcp",
        "--header",
        "Authorization:${RATION_AUTH_HEADER}"
      ],
      "env": {
        "RATION_AUTH_HEADER": "Bearer rtn_live_<your-key>"
      }
    }
  }
}
```

### Common API key failures

| Symptom | Check |
|---------|--------|
| Connection closed / ServerError | `Authorization` is exactly `Bearer ` + full key |
| 401 / forbidden | Key has **`mcp`** or **`mcp:*`** scope; key not revoked |
| Wrong pantry | Key is tied to a **different organization** than you expect |

---

## Discovery: what the agent sees

Successful MCP responses include an [RFC 8288 `Link` header](https://datatracker.ietf.org/doc/html/rfc8288) with relations including:

- **`api-catalog`** → `/.well-known/api-catalog`
- **`service-doc`** → `/docs/api`
- **`mcp-server-card`** → `/.well-known/mcp/server-card.json` (transport auth: `oauth2`)
- **`agent-skills`** → `/.well-known/agent-skills/index.json`
- **`agent-auth`** → `/auth.md` (markdown agent registration discovery)

OAuth metadata:

- **`/.well-known/oauth-authorization-server`** — authorization server (app domain); includes merged **`agent_auth`** block (`skill`, `register_uri`, `claim_uri`, `identity_types_supported`, `anonymous.credential_types_supported`)
- **`/.well-known/oauth-protected-resource`** — MCP resource metadata (MCP host); app-domain PRM links `agent_auth` → `/auth.md`

Agent self-registration (no human signup):

- **`POST /api/agent/auth`** — `{ "type": "anonymous" }` → pre-claim API key (full MCP write scopes) + claim URL
- **`POST /api/agent/auth/claim`** + **`/claim/complete`** — OTP email claim (Tier 1)
- Full flow documented at **`/auth.md`**

DNS-AID (optional bootstrap): `_mcp._agents.ration.mayutic.com` HTTPS record points to `mcp.ration.mayutic.com` (DNSSEC-signed `mayutic.com` zone). HTTP Link headers remain the primary discovery path.

MCP **resources**:

- `ration://units`, `ration://domains`, `ration://schemas/inventory-import`, `ration://capabilities`
- `ration://guides/connect` — connection guide (OAuth-first)

MCP **prompts**: `parse_receipt`, `plan_week`

## Rotation

**OAuth:** Revoke the grant in Connected Agents and reconnect.

**API keys:** Create a new key, update the client, delete the old key in Settings.
