# MCP OAuth Operations Runbook

## JWKS key rotation

1. Deploy new Better Auth JWT keys via the `jwt` plugin (automatic on rotation trigger).
2. Call `invalidateJwksCache` on MCP worker KV (`oauth:jwks` key) or wait for TTL (10 minutes).
3. Verify MCP accepts tokens signed with new keys.

## Compromised OAuth client

1. Disable client in `oauthClient.disabled` or delete the row.
2. Revoke refresh tokens for `client_id` in `oauthRefreshToken`.
3. Delete related `oauthConsent` rows.

## Emergency grant revocation sweep

1. User self-service: Hub → Settings → Developer → MCP → Revoke.
2. Admin: delete `oauthConsent` + revoke `oauthRefreshToken` for `user_id`.

## DCR abuse

- Rate limit: `oauth_register` (10/min per IP).
- Monitor logs for `oauth_grant_revoked` and failed token validation spikes.
- Open DCR allows the supported granular `mcp:*` scopes; delegated actor-token scopes are no longer part of the provider vocabulary.
- Public `scopes_supported` in AS metadata (`advertisedMetadata.scopes_supported`) and MCP PRM (`OAUTH_ADVERTISED_MCP_SCOPES`) must stay aligned with `clientRegistrationAllowedScopes`.

## Consent loop / redirect_missing

- Requires `@better-auth/oauth-provider` >= 1.6.10 (Ration pins 1.6.16+) so consent-accept honors the `ba_pl` postLogin marker.
- Sign-in resume must use a **browser navigation** to `/api/auth/oauth2/authorize?{signed}` — do not replay authorize via internal `auth.handler()` sub-requests.
- If users still loop: revoke grant, remove MCP server in client, reconnect in a fresh tab within ~10 minutes.
- Check Worker logs for `event=oauth_flow` with `error_code=redirect_missing` at `step=select_org` or `step=consent`, or `event=mcp_oauth_verify_failed` on the MCP worker.

## Select-org stall (picks org, nothing happens)

- Symptom: sign-in works, user picks a household on `/oauth/select-org`, requests succeed (`step=select_org outcome=success`) but the page never advances to consent.
- Cause: `shouldOAuthPostLoginRedirect` returning `true` after household pick because Better Auth does not set `ba_pl` on the select-org redirect. Multi-household users need the short-lived `ration_oauth_org_selected` cookie merged into internal `oauth2Continue` so `shouldRedirect` returns `false`.
- Fix: `/oauth/select-org` sets `ration_oauth_org_selected`, merges it into continue headers, and rejects continue responses that still target `/oauth/select-org` (`error_code=flow_step_mismatch`). Fresh `GET /oauth2/authorize` strips the cookie.
- Confirm via logs: `event=oauth_flow step=select_org outcome=success detail=redirect_target=consent`. If `redirect_target=select_org` or `error_code=flow_step_mismatch`, the loop is still present.

## Silent consent failure / form-action block

- Symptom: Clicking **Authorize** on `/oauth/consent` does nothing; browser console shows `form-action 'self'` violation naming the consent URL (first hop in the redirect chain).
- Cause: Chrome/Safari block form-POST redirect chains to `http://localhost:PORT/callback` (mcp-remote) when CSP `form-action` is `'self'` only. Native schemes (`cursor://`, `warp://`) already route via `/oauth/return`.
- Fix: Consent success redirects localhost HTTP callbacks through `/oauth/return` (JS navigation bypasses `form-action`). Deploy >= v1.5.14. Do not relax global CSP to allow localhost.
- https callbacks (Claude `https://claude.ai/api/mcp/auth_callback`, ChatGPT): fixed in v1.13.4. Authorize posts to `/oauth/consent/submit` with fetch (same-origin check, JSON `{ ok, redirectTo }`), and the page calls `window.location.assign` with the server-built URL. A cross-origin POST gets 403. Confirm in DevTools: `POST /oauth/consent/submit` returns 200, then a top-level navigation to the callback with `?code=`. A 302 on `POST /oauth/consent` means the page is pre-v1.13.4.
- Deny (v1.13.5): `POST /oauth/consent/submit` returns 200 with `redirectTo` set to the client's callback with `error=access_denied&state=…` (native and loopback via `/oauth/return`). The client then shows its own "denied" or "No authorization code received" message; that is expected.
- Consent page errors (v1.13.4), all fixed strings that never echo the response or a URL:
  - 403 (Origin / Sec-Fetch-Site refused): "Your browser blocked this request. Try again in the same tab, or contact support@mayutic.com."
  - fetch rejected: "Couldn't reach Ration. Check your connection and try again, or contact support@mayutic.com."
  - 415, any other non-OK response or a refused response: "Something went wrong approving this connection. Please try again, or contact support@mayutic.com."
  - JavaScript off (`<noscript>`): "Approving a connection needs JavaScript. Turn it on and reload, or contact support@mayutic.com."
- Confirm: After Authorize, browser briefly shows `/oauth/return` then lands on the MCP client callback with `?code=`.

## CIMD client metadata document fails (v1.13.4)

- Logs: `event=oauth_cimd_lookup` with `cache`, `reason`, `httpStatus` and `metadataHost`.
- `cache=stale`: the publisher's server timed out, was unreachable, or answered 5xx or 429. Ration serves the last good document (at most 7 days old) and retries after the 60 s negative cache. Nothing to do unless it persists.
- 404, 410, or a fetched document that fails validation (`invalid_json`, `client_id_mismatch`, `redirect_uri_denied`, `invalid_metadata`): the cached copy is deleted and sign-in is refused with `invalid_client` for at least 60 s. The publisher has to fix or restore the document.
- Any other failure (other 4xx, `redirect`, `content_type`, `too_large`): refused without a stale copy; the cached copy is kept but not served.
- `reason=rate_limited_ip` / `rate_limited_host` (429 `temporarily_unavailable`): the per-IP limit (20/min) is checked first and the per-host bucket (30/min) is charged only after it passes (v1.13.5). A host-limit hit therefore means many different IPs, not one noisy client.

## Never log

- Access tokens, refresh tokens, client secrets, or magic link URLs.
