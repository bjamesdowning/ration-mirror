# Ration — AI-Powered Kitchen Management

> **Architecture:** React Router v7 (SSR) + Drizzle ORM + Better Auth | **Platform:** Cloudflare Workers | **Domain:** `ration.mayutic.com` | **AI connectivity:** MCP at `mcp.ration.mayutic.com`, Copilot at `copilot.ration.mayutic.com`

An AI-powered pantry, meal-planning, and macro-tracking application built as a Cloudflare Worker with SSR, AI-powered receipt scanning, semantic ingredient matching, meal generation, weekly meal planning, tiered subscriptions, and multi-tenant group sharing. **Ration Copilot** (Ask Ration) is the first-party assistant on web and iOS; external agents connect via **MCP** (Model Context Protocol) to operate inventory, recipes, meal plans, shopping lists, and (when enabled) personal nutrition from Claude, Cursor, ChatGPT, and other compatible clients. Built for the Cloudflare paid plan — design decisions prioritise correctness, latency, and scale over free-tier frugality.

---

## Table of Contents

- [1. Infrastructure Overview](#1-infrastructure-overview)
  - [1.2 Observability](#12-observability)
- [2. User Request Lifecycle](#2-user-request-lifecycle)
- [3. Core User Workflows](#3-core-user-workflows)
  - [3.1 Receipt Scan (Queue + AI Gateway + D1 + R2 + Vectorize)](#31-receipt-scan-queue--ai-gateway--d1--r2--vectorize)
  - [3.2 Credit Purchase (Stripe + D1 + KV)](#32-credit-purchase-stripe--d1--kv)
  - [3.3 Inventory Search (D1 + KV)](#33-inventory-search-d1--kv)
  - [3.4 Meal Generation (Queue + AI Gateway + Vectorize)](#34-meal-generation-queue--ai-gateway--vectorize)
  - [3.5 Supply Sync (D1 + Vectorize)](#35-supply-sync-d1--vectorize)
  - [3.6 Meal Plan Consume Flow (D1 + Vectorize)](#36-meal-plan-consume-flow-d1--vectorize)
  - [3.7 Plan Week (Queue + AI Gateway)](#37-plan-week-queue--ai-gateway)
  - [3.8 Recipe import (Queue + AI Gateway + Supadata)](#38-recipe-import-queue--ai-gateway--supadata)
- [4. Feature Reference](#4-feature-reference)
  - [4.1 Cargo (Inventory)](#41-cargo-inventory)
  - [4.2 Galley (Recipes & Provisions)](#42-galley-recipes--provisions)
  - [4.3 Manifest (Meal Plan Calendar)](#43-manifest-meal-plan-calendar)
  - [4.4 Supply List](#44-supply-list)
  - [4.5 Hub Dashboard](#45-hub-dashboard)
  - [4.6 Settings & Identity](#46-settings--identity)
  - [4.7 Nutrition (feature-flagged)](#47-nutrition-feature-flagged)
  - [4.8 Appearance & theming](#48-appearance--theming)
- [5. AI & Vector Systems](#5-ai--vector-systems)
  - [5.1 Embedding Pipeline](#51-embedding-pipeline)
  - [5.2 Meal Matching Engine](#52-meal-matching-engine)
  - [5.3 AI Operations & Credit Costs](#53-ai-operations--credit-costs)
  - [5.4 Queue Architecture](#54-queue-architecture)
- [6. Database Schema](#6-database-schema)
  - [6.1 Entity-Relationship Diagram](#61-entity-relationship-diagram)
  - [6.2 Table Reference](#62-table-reference)
- [7. Security Architecture](#7-security-architecture)
  - [7.1 Authentication Flow](#71-authentication-flow)
  - [7.2 Multi-Tenant Isolation (Organizations)](#72-multi-tenant-isolation-organizations)
  - [7.3 Route Access Control](#73-route-access-control)
  - [7.4 Defence in Depth Layers](#74-defence-in-depth-layers)
- [8. Tier & Capacity System](#8-tier--capacity-system)
- [9. Behaviour Under Load & At Scale](#9-behaviour-under-load--at-scale)
  - [9.1 Scalability Architecture](#91-scalability-architecture)
  - [9.2 Rate Limiting Matrix](#92-rate-limiting-matrix)
- [10. MCP Server](#10-mcp-server)
- [11. Public REST API (v1)](#11-public-rest-api-v1)
- [12. Testing](#12-testing)
- [13. Local Development & Deployment](#13-local-development--deployment)
  - [13.1 Feature flags (Flagship)](#131-feature-flags-flagship)
- [14. Ration Copilot](#14-ration-copilot)
- [15. Copilot knowledge hub (support)](#15-copilot-knowledge-hub-support)

---

## 1. Infrastructure Overview

The application runs on Cloudflare's edge network with the main Worker (`ration`) bound to D1, R2, KV, Queues, Workers AI, and Vectorize. A separate `ration-mcp` Worker exposes the pantry to AI agents via the Model Context Protocol, and `ration-copilot` powers the first-party Ask experience with Project Think, Workers AI, Durable Objects, and AI Search. These Workers share the same D1/KV/R2/AI/Vectorize resources in production where appropriate.

> **Verified architecture diagrams:** [request flow](docs/architecture/request-flow.md), [auth](docs/architecture/auth.md), [queue and AI pipeline](docs/architecture/queue-ai-pipeline.md) (index: [docs/architecture/](docs/architecture/README.md)).

#### 1.1 Traffic flow — Users and AI agents

```mermaid
flowchart LR
    subgraph Internet["Internet"]
        User["User — Browser / iOS"]
        AIAgent["AI Agent — MCP Client"]
    end

    subgraph DNS["Cloudflare DNS"]
        CustomDomain["ration.mayutic.com"]
        McpDomain["mcp.ration.mayutic.com"]
        CopilotDomain["copilot.ration.mayutic.com"]
    end

    subgraph Edge["Cloudflare Edge"]
        CDN["CDN — SSL/TLS"]
        SmartPlacement["Smart Placement"]
    end

    subgraph Workers["Workers"]
        Worker["ration"]
        McpHandler["ration-mcp"]
        CopilotHandler["ration-copilot"]
    end

    User -->|HTTPS| CustomDomain
    User -->|WebSocket| CopilotDomain
    AIAgent -->|HTTPS + OAuth / API key| McpDomain
    CustomDomain --> CDN --> SmartPlacement --> Worker
    McpDomain --> McpHandler
    CopilotDomain --> CopilotHandler
```

#### 1.2 Main Worker (ration) — internal stack

```mermaid
flowchart TB
    subgraph MainWorker["Cloudflare Worker: ration"]
        Worker["workers/app.ts"]
        ReactRouter["React Router v7 — SSR + Client Hydration"]
        BetterAuth["Better Auth — Session Management"]
        DrizzleORM["Drizzle ORM — Type-safe D1 Queries"]
        Worker --> ReactRouter
        ReactRouter --> BetterAuth
        ReactRouter --> DrizzleORM
    end

    subgraph External["External Services"]
        Google["Google OAuth 2.0"]
        Stripe["Stripe API + Webhooks"]
        Supadata["Supadata — web.scrape + metadata + transcripts"]
    end

    BetterAuth -->|OAuth| Google
    ReactRouter -->|Checkout / Portal| Stripe
    Stripe -->|POST /api/webhook| Worker
    Worker -->|Recipe import| Supadata
```

#### 1.3 MCP Worker (ration-mcp) — AI agent interface

```mermaid
flowchart TB
    subgraph McpWorker["Cloudflare Worker: ration-mcp"]
        McpHandler["workers/mcp.ts"]
        McpAuth["OAuth 2.1 + API Key fallback — mcp:* scopes"]
        McpTools["MCP Tools — search, list, supply, match, write"]
        McpHandler --> McpAuth
        McpHandler --> McpTools
    end
```

#### 1.4 Copilot Worker (ration-copilot) — first-party Ask experience

```mermaid
flowchart TB
    subgraph CopilotWorker["Cloudflare Worker: ration-copilot"]
        CopilotHandler["workers/copilot.ts"]
        CopilotAuth["Session / handshake token / mobile bearer"]
        ThinkDO["ProjectThinkAgent — @cloudflare/think Durable Object"]
        CopilotTools["Shared MCP tool runtime + search_docs"]
        CopilotHandler --> CopilotAuth
        CopilotHandler --> ThinkDO
        ThinkDO --> CopilotTools
    end
```

See [§14 Ration Copilot](#14-ration-copilot) for connection flow, billing, and client architecture.

#### 1.5 Shared Cloudflare bindings — storage and AI

```mermaid
flowchart TB
    subgraph Workers["Workers"]
        Worker["ration"]
        McpHandler["ration-mcp"]
        CopilotHandler["ration-copilot"]
    end

    subgraph Storage["Cloudflare Storage"]
        D1[("D1 — ration-db")]
        R2[("R2 — ration-storage")]
        KV[("KV — RATION_KV")]
        Assets["Static Assets"]
        Queues[("Queues — scan, meal-generate, plan-week, import-url")]
        ThinkDO[("Durable Object — ProjectThinkAgent")]
    end

    subgraph AI["Cloudflare AI"]
        AIBinding["Workers AI — Embeddings"]
        Vectorize[("Vectorize — ration-cargo")]
        AIGateway["AI Gateway → Google AI Studio"]
        AISearch["AI Search — ration-docs"]
    end

    Worker --> D1
    Worker --> R2
    Worker --> KV
    Worker --> Assets
    Worker --> Queues
    Worker --> AIBinding
    Worker --> Vectorize
    Worker --> AIGateway

    McpHandler --> D1
    McpHandler --> KV
    McpHandler --> AIBinding
    McpHandler --> Vectorize

    CopilotHandler --> D1
    CopilotHandler --> R2
    CopilotHandler --> KV
    CopilotHandler --> AIBinding
    CopilotHandler --> Vectorize
    CopilotHandler --> AISearch
    CopilotHandler --> ThinkDO
    CopilotHandler --> AIGateway
```

### Bindings Reference

| Binding | Service | Purpose |
|---------|---------|---------|
| `DB` | D1 (SQLite) | All persistent data: users, orgs, inventory, meals, plans, ledger, kitchen_event (Flight Recorder), API keys |
| `NUTRITION_DB` | D1 (SQLite) | USDA-shaped food composition (`ration-nutrition` / `ration-nutrition-dev`) — F0 nutrition spine; seed with `bun run db:nutrition:seed:local` |
| `RATION_KV` | KV Namespace | Rate limiting counters, webhook idempotency keys, tier cache, vector embedding cache |
| `STORAGE` | R2 Bucket | Object storage for scan images and data exports |
| `ASSETS` | Static Assets | Built client-side bundle (`./build/client`) served at the edge |
| `AI` | Workers AI | Embedding generation (`@cf/google/embeddinggemma-300m`, 768-dim) on `ration` / `ration-mcp`; Copilot Gemini 3.7 Flash via AI Gateway (`ration-gateway`) on `ration-copilot` |
| `VECTORIZE` | Vectorize Index | Semantic ingredient search (`ration-cargo`, cosine similarity) |
| `VECTORIZE_EG2` | Vectorize Index | Semantic search on `ration-cargo-eg2` when `cargo-embedding-gemma-2` is on |
| `AI_SEARCH` | AI Search namespace | Copilot-only — hybrid retrieval over `ration-docs` (support docs + blog) |
| `PROJECT_THINK` | Durable Object | Copilot-only — one `ProjectThinkAgent` isolate per `{org}:{user}:{tier}:{conversationId}` |
| `COPILOT_ANALYTICS` | Analytics Engine | Copilot-only — conversation, tool, and billing telemetry (`ration_copilot` dataset) |
| `RATION_ANALYTICS` | Analytics Engine | Main + MCP Workers — ops counters (`ration_ops` / `ration_ops_dev`): 503, 429, queue retries, Gemini invoke, credit deduct/refund, signup, credit purchase |
| `CF_VERSION_METADATA` | Version metadata | Worker version id/tag on logs (`ration`, `ration-mcp`, `ration-copilot`) |
| AI Gateway | External fetch | Proxied LLM calls to Google AI Studio — `gemini-3.5-flash-lite` for scan, generate, plan, import, nutrition estimate |
| `SCAN_QUEUE` | Queue producer | Enqueue scan jobs; consumer runs AI vision + D1/Vectorize |
| `MEAL_GENERATE_QUEUE` | Queue producer | Enqueue meal generation jobs; consumer runs LLM + Vectorize verification |
| `PLAN_WEEK_QUEUE` | Queue producer | Enqueue plan-week jobs; consumer runs Gemini for weekly meal schedule |
| `IMPORT_URL_QUEUE` | Queue producer | Enqueue URL import jobs; consumer fetches page, runs Gemini extraction, creates meal |

**Secrets (wrangler):** `SUPADATA_API_KEY` — recipe import web scrape + social metadata, native captions, and spoken-audio transcripts (ASR). Optional `YOUTUBE_DATA_API_KEY` for YouTube description metadata. `CF_BROWSER_RENDERING_TOKEN` is unused by the import path.

**R2 lifecycle (`scan-pending/*`):** Failed/abandoned scans can leave orphaned objects under `scan-pending/*` in the `ration-storage` bucket. Cleanup is a native, zero-code **R2 Object Lifecycle Rule** (not application code), applied once per bucket by an operator:

```bash
npx wrangler r2 bucket lifecycle add ration-storage \
  --prefix "scan-pending/" \
  --expire-days 1 \
  --id "expire-scan-pending-orphans"

**R2 lifecycle (`fuel-photo/*`):** Fuel photo jobs store objects at `fuel-photo/{userId}/{requestId}` and delete them after analysis, refund, or account purge. An operator rule expires anything left behind after one day:

```bash
npx wrangler r2 bucket lifecycle set ration-storage \
  --prefix "fuel-photo/" \
  --expire-days 1 \
  --id "expire-fuel-photo-orphans"
```
```

Apply the same rule to `ration-storage-dev` for dev/prod parity. Verify with `npx wrangler r2 bucket lifecycle list ration-storage`. This rule has not yet been applied in this environment — track it as an outstanding operator action, not a code deliverable.

### 1.2 Observability

Workers Logs, Analytics Engine, AI Gateway analytics, and sampled traces — all Cloudflare-native. Structured server logs emit JSON objects via [`app/lib/logging.server.ts`](app/lib/logging.server.ts) so fields (`level`, `msg`, `event`, `cfRay`) are indexed. Traces are enabled at 10% head sampling (`observability.traces` in Wrangler). Field dictionary, Query Builder recipes, redaction rules, and cost notes: [`docs/dev/logging.md`](docs/dev/logging.md). Launch SLOs: [`docs/fin/51-reliability-and-async-jobs.md`](docs/fin/51-reliability-and-async-jobs.md).

There is no Logpush, Tail Worker, or third-party APM. Invocation logs may still include `Authorization` headers (platform limitation); custom `log.*` lines must never add tokens.

**Ration Copilot:** Intercom/Fin has been replaced by the first-party **Ask Ration** experience. Web uses the hub header launcher and [`AskPanel`](app/components/support/AskPanel.tsx); iOS uses native [`AskView`](ios/Ration/Features/Ask/AskView.swift). Both stream over WebSocket to `ration-copilot` at `copilot.ration.mayutic.com`. See [§14 Ration Copilot](#14-ration-copilot) for architecture, auth, billing, tools, and deployment.

**Public splash experience:** `/` leads with the Ration crate mark + wordmark, the iOS App Store action, and a click-to-play YouTube explainer in a 9:16 phone frame. The page then explains the closed kitchen loop: Cargo → Galley → Manifest → Supply → Dock. Desktop uses a sticky device-frame stage proof; on mobile, each stage is a full-viewport chapter (copy, live kitchen UI, and signal together) with document proximity snap — no nested phone chrome or tab rail. Daily Fuel (`#fuel`) is the private overlay on cook — household stock deducts, personal macros stay private, not medical advice. `#kitchens` explains multiple kitchens (Free: one owned kitchen; Crew: invites and up to five). `#interfaces` still exists as a stable id and presents iOS + Copilot, Web + Copilot, then a compact MCP strip. A header light/dark control changes appearance for this page only (does not write the app theme cookie or hub settings). Motion (fuel dials, kitchen switcher, sticky mobile CTA, loop snap) is paused or reduced by `prefers-reduced-motion`. `#pricing` advertises Crew’s 1 free Ask Ration conversation per group per day and shares the full Free vs Crew feature matrix with `/hub/pricing` via [`PricingFeatureMatrix`](app/components/pricing/PricingFeatureMatrix.tsx); `#pricing` and `#signup` deep links remain stable. Public marketing URLs (`APP_STORE_URL`, help docs, YouTube channel, and explainer video) are centralized in [`app/lib/marketing.ts`](app/lib/marketing.ts).

**iOS App Store marketing (UK):** Paste-ready listing copy, screenshot storyboard, and framed 1320×2868 assets live under [`marketing/appstore/uk/`](marketing/appstore/uk/). Start with [`COPY.md`](marketing/appstore/uk/COPY.md) and [`UPLOAD.md`](marketing/appstore/uk/UPLOAD.md). Auto-renewable subscription listings must keep the Terms of Use (EULA) footer in the App Description (Guideline 3.1.2); the UK COPY includes Apple’s standard EULA URL plus Ration Terms/Privacy.

**Why AI Gateway instead of calling Google AI directly?** The gateway provides request logging, cost analytics, caching, guardrails, spend limits, retries/timeouts, model fallback, and unified billing — configurable from the Cloudflare dashboard and via per-request `cf-aig-*` headers. All four AI consumers (`scan`, `meal_generate`, `plan_week`, `import_url`) route through a centralized client ([`app/lib/ai-gateway.server.ts`](app/lib/ai-gateway.server.ts)) that applies feature-specific timeouts, retries, caching policy, and observability metadata. Copilot uses the same gateway with **google-ai-studio BYOK** (`transport: "gateway"`); it does not use prepaid Unified Billing credits. The Google API key stays on the gateway; Workers authenticate with `CF_AIG_TOKEN` only.

**AI Gateway configuration (dashboard — manual):** Roll out in monitor-first order on the `ration-gateway` instance:

1. **Guardrails** — enable on prompts + responses; start with content **flagged, not blocked**. Review analytics for false positives on food scans and recipe URLs before switching categories to block.
2. **Spend limits** — set generously above normal usage as a backstop behind app credits + KV rate limits. Scope by `cf-aig-metadata` dimensions (`userId`, `feature`, `organizationId`). Trips return HTTP 429.
3. **Model fallback (Dynamic Routing)** — primary `gemini-3.5-flash-lite` with a **Gemini-family** fallback that supports vision (for scan). Non-Gemini fallbacks require response-format changes and are out of scope.
4. **Analytics** — use metadata-tagged logs for per-feature/per-user cost visibility.

**Per-request control-plane headers** (set in code via [`GATEWAY_FEATURE_CONFIG`](app/lib/ai-config.server.ts)):

| Header | Purpose |
|--------|---------|
| `cf-aig-request-timeout` | Per-feature timeout (ms); scan uses the longest window |
| `cf-aig-max-attempts` / `cf-aig-retry-delay` / `cf-aig-backoff` | Automatic retries on transient provider errors |
| `cf-aig-skip-cache` | Scan, meal-generate, plan-week — always skip (live pantry/config state) |
| `cf-aig-cache-ttl` | Import-url only — 1 hour cache for repeated recipe domains |
| `cf-aig-metadata` | `{ organizationId, userId, feature, env }` for analytics and spend-limit scoping |

**Async credit refunds:** Credits are deducted at enqueue time via `withCreditGate`. If the queue consumer fails (AI timeout, guardrail block, parse error, etc.), `failAiJobWithRefund` returns credits automatically. Web and iOS share the same queue consumers and status payloads — no client changes required.

**Why Smart Placement?** Without it, a Worker isolate spun up at a PoP near the user (e.g. Tokyo) would make every D1 read across the Atlantic to the D1 primary (~100ms per query). Smart Placement relocates the isolate to the PoP closest to D1, reducing per-query latency to ~5ms at the cost of slightly higher initial connection time.

---

## 2. User Request Lifecycle

Every request follows this path from browser to response.

```mermaid
sequenceDiagram
    participant Browser as Browser
    participant Edge as Cloudflare Edge
    participant Worker as Worker (SSR)
    participant Auth as Better Auth
    participant D1 as D1 Database
    participant KV as KV Store

    Browser->>Edge: HTTPS GET /hub
    Edge->>Edge: SSL termination + Smart Placement
    Edge->>Worker: Route to nearest Worker isolate

    Worker->>Auth: getSession(headers)
    Auth->>D1: SELECT session, user WHERE token = ?
    D1-->>Auth: session + user row
    Auth-->>Worker: { session, user }

    alt No active organization
        Worker->>D1: SELECT personal org for user
        D1-->>Worker: org row
        Worker->>D1: UPDATE session SET active_organization_id
    end

    Worker->>D1: SELECT cargo, meals, plans WHERE org_id = ?
    D1-->>Worker: rows[]

    Worker->>Worker: React SSR render
    Worker-->>Edge: HTML + hydration payload
    Edge-->>Browser: Streamed response

    Note over Browser,Edge: Client hydrates React. Subsequent navigations use loader/action JSON calls.
```

**Key design decisions:**

- **Auth instance per request** — [`getAuth`](app/lib/auth.server.ts) builds one Better Auth instance per request scope (`runWithOpsEnv`: one fetch, queue message or cron run), keyed on `BETTER_AUTH_SECRET`, and reuses it for the rest of that request. It is never shared across requests: an instance holds promises created by the request that built it, and on Workers such a promise can never settle once that request ends, so an isolate-wide cache could fail later sign-ins with "This promise was created by a request that has since ended" (#41). Outside a scope (tests, scripts) each call builds a fresh instance.
- **Session secondary storage** — Better Auth `secondaryStorage` on `RATION_KV` (prefix `ba:ss:`) caches session lookups; D1 remains authoritative via `storeSessionInDatabase: true`. `getSession` retries transient D1 failures and maps exhausted contention to `503 server_busy` (not logout). Account revoke clears KV session keys alongside D1.
- **`ensureActiveOrganization()`** — Runs on every authenticated request. If no active org is set on the session, it falls back to the user's `defaultGroupId` preference, then to their personal group. This is transparent to the user and prevents a class of "missing group context" bugs on fresh sessions.
- **Bot-aware SSR** — The `entry.server.tsx` waits for `allReady` on bot user-agents, ensuring crawlers receive fully rendered HTML. For real users, streaming begins immediately.
- **`shouldRevalidate` on hub layout** — The `/hub` layout route forces revalidation when `?transaction=success` is in the URL so that tier and credit balance reflect a just-completed Stripe checkout without requiring a hard reload.

---

## 3. Core User Workflows

### 3.1 Receipt Scan (Queue + AI Gateway + D1 + R2 + Vectorize)

The scan workflow uses a queue to offload AI vision processing, avoiding Worker timeouts. It touches KV (rate limit), D1 (credits + queue job status), R2 (temporary image storage), Workers AI (embeddings), Vectorize (dedup), and AI Gateway (vision model).

```mermaid
sequenceDiagram
    participant User as User
    participant Worker as Worker (Producer)
    participant KV as KV (Rate Limit)
    participant D1 as D1 Database
    participant R2 as R2 Storage
    participant Queue as SCAN_QUEUE
    participant Consumer as Queue Consumer
    participant AIGateway as AI Gateway

    User->>Worker: POST /api/scan (image or PDF file)

    rect rgb(255, 243, 224)
        Note over Worker,KV: Step 1: Auth + Rate Limit
        Worker->>Worker: requireActiveGroup(session)
        Worker->>KV: checkRateLimit("scan", userId) — 20/min
        KV-->>Worker: { allowed: true, remaining: 19 }
    end

    rect rgb(232, 245, 233)
        Note over Worker,D1: Step 2: Credit Gate + Enqueue
        Worker->>D1: withCreditGate — deduct 2 credits
        Worker->>R2: put(scan-pending/{requestId}.jpg)
        Worker->>Queue: send({ requestId, organizationId, userId, imageKey, mimeType, cost })
        Worker->>D1: insertQueueJobPending(requestId, "scan", orgId)
        Worker-->>User: { status: "processing", requestId }
    end

    loop Poll until done
        User->>Worker: GET /api/scan/status/:requestId
        Worker->>D1: getQueueJob(requestId)
        D1-->>Worker: { status: "pending" | "completed" | "failed" }
        Worker-->>User: { status, items? | error? }
    end

    rect rgb(227, 242, 253)
        Note over Consumer,AIGateway: Consumer (async)
        Consumer->>R2: get(imageKey)
        Consumer->>AIGateway: POST gemini-3.5-flash-lite (vision)
        AIGateway-->>Consumer: { items: [...] }
        Consumer->>Consumer: Zod validate + ingest to D1 + Vectorize
        Consumer->>D1: updateQueueJobResult(requestId, "completed" | "failed")
        Consumer->>R2: delete(imageKey)
    end
```

**Refund policy** (in [`app/lib/ledger.server.ts`](app/lib/ledger.server.ts)): Every thrown error inside `withCreditGate()` triggers an automatic `addCredits` refund. The consumer calls `updateQueueJobResult` with status `failed` and the error is returned to the user on the next poll. Users never pay for failed AI operations.

**File pre-processing** (in the `CameraInput` component): For images, the browser resizes to a maximum of 1024px on either side at 0.8 JPEG quality on a canvas with a white background before upload. For PDFs (e.g. exported grocery receipts), the file is sent directly without canvas processing. Both types share a 5 MB client-side and server-side size limit. Accepted formats: JPEG, PNG, WebP, PDF.

**PDF receipts**: When a PDF is uploaded the consumer selects a receipt-specific prompt optimised for parsing grocery receipt line items (item name, weight/count columns, brand-name stripping). The metadata `source` field is set to `"pdf"` to distinguish PDF scans from image scans. Model output is parsed via `parseModelJson` (fence strip, balanced extract, trailing-comma / mid-array glitch repair, item-object reconstruction); on first parse failure the consumer retries once with `forceRefresh`. Parse/schema failures store customer-facing copy only — technical `JSON.parse` messages stay in server logs (with PII-light shape diagnostics).

**AI Gateway routing** (via [`callGemini`](app/lib/ai-gateway.server.ts)):
```
https://gateway.ai.cloudflare.com/v1/{ACCOUNT_ID}/{GATEWAY_ID}/google-ai-studio
  → /v1beta/models/gemini-3.5-flash-lite:generateContent
  + cf-aig-* headers (timeout, retries, cache, metadata)
```

---

### 3.2 Credit Purchase (Stripe + D1 + KV)

The payment flow uses Stripe Embedded Checkout with webhook fulfillment. KV provides idempotency guarantees for exactly-once credit delivery.

```mermaid
sequenceDiagram
    participant User as User
    participant Worker as Worker
    participant KV as KV
    participant Stripe as Stripe API
    participant D1 as D1 Database

    rect rgb(255, 243, 224)
        Note over User,Stripe: Phase 1: Checkout Session
        User->>Worker: POST /api/checkout { pack: "SUPPLY_RUN" }
        Worker->>KV: checkRateLimit("checkout", userId) — 10/min
        Worker->>Stripe: checkout.sessions.create({ mode: "payment", metadata: { orgId, credits: 65 } })
        Stripe-->>Worker: { client_secret }
        Worker-->>User: { clientSecret } — Stripe.js renders embedded form
    end

    rect rgb(232, 245, 233)
        Note over Stripe,D1: Phase 2: Webhook Fulfillment (async)
        User->>Stripe: Completes payment
        Stripe->>Worker: POST /api/webhook (Stripe-Signature header)
        Worker->>Worker: Verify signature + timestamp (reject if > 5 min old)
        Worker->>KV: checkStripeWebhookProcessed(eventId) — 24h TTL
        KV-->>Worker: { alreadyProcessed: false }
        Worker->>Stripe: sessions.retrieve(sessionId)
        Stripe-->>Worker: { payment_status: "paid", metadata }
        Worker->>D1: UPDATE org SET credits = credits + 65
        Worker->>D1: INSERT INTO ledger (amount: +65, reason: "Stripe Purchase:{sessionId}")
        D1-->>Worker: committed
        Worker-->>Stripe: 200 OK
    end
```

**Why webhook fulfillment instead of redirect-based confirmation?** Stripe can fire webhooks multiple times for the same event (network retries, timeouts). The KV idempotency key (event ID, 24h TTL) ensures credits are added exactly once regardless of how many times the webhook fires. The ledger's `reason:${sessionId}` provides a secondary guard inside `addCredits()`.

**Why reject events older than 5 minutes?** Stale replayed webhooks (e.g. from Stripe test mode or infrastructure issues) should not be processed. Signature verification alone does not protect against this.

**Credit packs** (from [`app/lib/stripe.server.ts`](app/lib/stripe.server.ts)):

| Pack | Credits | Price (EUR) | Price (USD / App Store US) | Notes |
|------|---------|-------------|----------------------------|-------|
| Taste Test | 12 | €1 | $1 | ~6 scans |
| Supply Run | 65 | €5 | $4 | Most Popular |
| Mission Crate | 165 | €10 | $9 | ~82 scans |
| Orbital Stockpile | 550 | €25 | $22 | Best Value |
| Crew Member (Annual) | — | €12/year | $12/year | Unlimited capacity — 1 free Copilot chat / group / day; no included credits |
| Crew Member (Monthly) | — | €2/month | $2/month | Unlimited capacity — 1 free Copilot chat / group / day; no included credits |

**Welcome credits:** New human accounts automatically receive **12 credits** on signup. Anonymous agent kitchens do not. No promo code is required.

EUR is the marketing primary currency. USD list prices match App Store Connect United States equalization (not a live FX conversion).

---

### 3.3 Inventory Search (D1 + KV)

Search demonstrates the simpler read-path pattern: auth → rate limit → scoped query → response.

```mermaid
sequenceDiagram
    participant User as User
    participant Worker as Worker
    participant KV as KV
    participant D1 as D1 Database

    User->>Worker: GET /api/search?q=milk
    Worker->>Worker: requireActiveGroup(session) → { userId, groupId }
    Worker->>KV: checkRateLimit("search", userId) — 30 per 10s
    KV-->>Worker: { allowed: true }
    Worker->>D1: SELECT * FROM cargo WHERE organization_id = ? AND name LIKE '%milk%' LIMIT 20
    D1-->>Worker: rows[]
    Worker-->>User: { results: [...] }
```

**Organization scoping:** Every D1 query includes `WHERE organization_id = ?` sourced from the session's `activeOrganizationId`. This is the fundamental tenant isolation mechanism — there is no way for a user to query another organization's data without being a verified member. The `groupId` is always sourced from `requireActiveGroup()`, never from client input.

---

### 3.4 Meal Generation (Queue + AI Gateway + Vectorize)

Meal generation uses a queue to offload the LLM and Vectorize verification (10–30s). The flow is two-phase: the consumer fetches pantry context, calls the LLM for recipe candidates, then Vectorize validates that proposed ingredients exist in the org's pantry before returning results.

```mermaid
sequenceDiagram
    participant User as User
    participant Worker as Worker (Producer)
    participant D1 as D1 Database
    participant Queue as MEAL_GENERATE_QUEUE
    participant Consumer as Queue Consumer
    participant AIGateway as AI Gateway
    participant AI as Workers AI
    participant Vectorize as Vectorize

    User->>Worker: POST /api/meals/generate { preferences, servings }
    Worker->>Worker: requireActiveGroup + checkRateLimit (10/min)
    Worker->>Worker: withCreditGate(cost=2)
    Worker->>Queue: send({ requestId, organizationId, userId, customization, cost })
    Worker->>D1: insertQueueJobPending(requestId, "meal_generate", orgId)
    Worker-->>User: { status: "queued", requestId }

    loop Poll until done
        User->>Worker: GET /api/meals/generate/status/:requestId
        Worker->>D1: getQueueJob(requestId)
        D1-->>Worker: { status, resultJson? }
        Worker-->>User: { status, meals? | error? }
    end

    rect rgb(232, 245, 233)
        Note over Consumer,Vectorize: Consumer (async)
        Consumer->>D1: Fetch cargo names + user allergens
        Consumer->>AIGateway: POST gemini-3.5-flash-lite (pantry + allergen prompt)
        AIGateway-->>Consumer: { recipes: [3 AI-generated meals] }
        Consumer->>Consumer: Zod validate + INJECTION_PATTERNS check
        loop For each recipe
            Consumer->>AI: embedBatch(ingredientNames)
            AI-->>Consumer: 768-dim vectors[]
            Consumer->>Vectorize: query(vectors, namespace=orgId, threshold=0.78)
            Vectorize-->>Consumer: matched cargo IDs
            Consumer->>Consumer: Filter out unresolvable meals
        end
        Consumer->>D1: updateQueueJobResult(requestId, "completed" | "failed")
    end
```

**Why verify against Vectorize after generation?** LLMs hallucinate. Without post-generation validation, the model might suggest "saffron" or "truffle oil" when the pantry contains only rice and chicken. Verification uses the same three-phase resolver (exact → head-noun token → Vectorize at 0.78) so generated recipes stay consistent with meal match and cook deduction.

**Prompt injection defence** (in [`app/lib/schemas/meal.ts`](app/lib/schemas/meal.ts)): All user-supplied text fields passed to the LLM (preferences, meal names) are checked against `INJECTION_PATTERNS` — a set of regexes targeting common prompt injection vectors — before being included in the AI prompt.

---

### 3.5 Supply Sync (D1 + Vectorize)

The supply list is generated by diffing what selected meals need against what cargo the org already has. Vectorize handles the gap between how an ingredient is named in a recipe vs. how it's labelled in the pantry.

```mermaid
sequenceDiagram
    participant User as User
    participant Worker as Worker
    participant D1 as D1 Database
    participant Vectorize as Vectorize

    User->>Worker: POST /hub/supply (intent: update-list)
    Worker->>D1: Fetch active meal selections + servings overrides
    Worker->>D1: Fetch ingredients for selected meals
    Worker->>D1: fetchOrgCargoIndex() — narrow projection (id, name, qty, unit)

    loop Phase 1: Exact match
        Worker->>Worker: normalizeForCargoDedup(ingredientName) → cargo index key lookup
    end

    loop Phase 2: Head-noun / leading-token match for unresolved names
        Worker->>Worker: resolveCargoBucketsForIngredient token phase (oil→olive oil, chicken→chicken breast)
    end

    loop Phase 3: Semantic match for remaining unresolved names
        Worker->>Vectorize: findSimilarCargoBatch(unresolved names, threshold=0.78)
        Vectorize-->>Worker: Map<name, SimilarCargoMatch[]>
    end

    Worker->>Worker: sumConvertedToTarget() via convertIngredientAmount() — canonical unit conversion
    Worker->>Worker: Compute delta: ingredient needed - cargo available
    Worker->>D1: Upsert supply items for gaps (param-budgeted db.batch chunks), skip snoozed items
    Worker-->>User: Updated supply list
```

**Why a three-phase exact → token → semantic match?** Exact matching is free and handles well-structured data (e.g. cargo named identically to the recipe ingredient). The head-noun / leading-token phase deterministically covers culinary specializations (`oil` → `olive oil`, `salt` → `rock salt`, `chicken` → `chicken breast`) with compound-food guards (`butter` ↛ `peanut butter`). Vectorize is only called for the unresolved remainder, minimising AI token cost and latency. The shared `resolveCargoBucketsForIngredient()` core (wrapped by `resolveIngredientsToCargo()` for async batching) is used by meal match, supply sync, cook deduction, readiness, and AI generation verification — ensuring consistent resolution across all ingredient→cargo decisions.

**Supply snooze:** If a user has previously snoozed an ingredient (e.g. "soy sauce" — already have it somewhere), a `supply_snooze` row suppresses it from appearing in newly synced supply lists until the snooze expires.

**Manifest planning horizon:** Which scheduled Manifest meals contribute to Supply is controlled separately from the Manifest page view. Org-scoped `organization.metadata.supplySettings.manifestHorizonDays` (1–30, default 7) defines a forward-looking window (`today` → `today + N - 1`). Owner/admin edit via Supply options or Group Settings (`PATCH /api/organization/supply-settings`); members see the active window read-only. Galley selections and Cargo restock toggles are not date-filtered.

**Kitchen time zone:** Manifest and Supply “today” use an IANA time zone on `organization.metadata.supplySettings.timeZone` (Kitchen tenancy, not a user setting). The web app and iOS capture it once from the device when an owner or admin opens a kitchen that has no zone yet. Until then the server keeps UTC, so existing plan and supply days do not move. A later visit does not overwrite a stored zone. Pantry expiry stays on UTC calendar days.

**Group display name:** Owner/admin rename the active group in Settings → Group (`PATCH /api/organization/profile` with `{ name }`). Slug and org id are unchanged — membership, cargo, and supply data are unaffected. Group and tag **create** flows accept a display name only; slugs are derived server-side.

---

### 3.6 Meal Plan Consume Flow (D1 + Vectorize)

When a user marks meal plan entries as "consumed", the system deducts those meals' ingredients from cargo — using the same Vectorize-backed resolution pipeline, but with a higher similarity threshold (0.80) to avoid over-subtracting real stock.

```mermaid
sequenceDiagram
    participant User as User
    participant Worker as Worker
    participant D1 as D1 Database
    participant Vectorize as Vectorize

    User->>Worker: POST /api/meal-plans/:id/entries/consume { entryIds: [...] }
    Worker->>D1: Fetch meal plan entries + their meals + ingredients
    Worker->>D1: fetchOrgCargoIndex()
    Worker->>Vectorize: findSimilarCargoBatch(ingredientNames, threshold=0.78)
    Vectorize-->>Worker: resolved cargo IDs + scores

    loop For each resolved ingredient
        Worker->>Worker: sumConvertedToTarget() — quantity to deduct
    end

    Worker->>D1: db.batch([UPDATE cargo SET quantity -= ? WHERE id = ?, ...])
    Worker->>D1: UPDATE meal_plan_entry SET consumed_at = NOW() WHERE id IN (...)
    D1-->>Worker: committed
    Worker-->>User: { success: true, deducted: [...] }
```

**Why aligned deduction and match thresholds (0.78)?** Subtracting from cargo is irreversible in normal flow. `CARGO_DEDUCTION` stays aligned with `INGREDIENT_MATCH` so any ingredient meal matching treats as available is also eligible for cook deduction — preventing "shows available, fails to cook" false positives. False positives are controlled by the conservative threshold plus the deterministic token-phase guards, not by a higher cook-only cutoff.

---

### 3.7 Plan Week (Queue + AI Gateway)

Plan Week uses a queue to offload Gemini-based weekly meal scheduling. The flow mirrors scan and meal-generate: producer enqueues, returns `requestId`; client polls D1-backed status; consumer runs the AI and writes the result.

```mermaid
sequenceDiagram
    participant User as User
    participant Worker as Worker (Producer)
    participant D1 as D1 Database
    participant Queue as PLAN_WEEK_QUEUE
    participant Consumer as Queue Consumer
    participant AIGateway as AI Gateway

    User->>Worker: POST /api/meal-plans/:id/plan-week { config }
    Worker->>Worker: requireActiveGroup + withCreditGate(cost=3)
    Worker->>Queue: send({ requestId, planId, organizationId, userId, config, cost })
    Worker->>D1: insertQueueJobPending(requestId, "plan_week", orgId)
    Worker-->>User: { status: "processing", requestId }

    loop Poll until done
        User->>Worker: GET /api/meal-plans/:id/plan-week/status/:requestId
        Worker->>D1: getQueueJob(requestId)
        D1-->>Worker: { status, schedule? | error? }
        Worker-->>User: { status, schedule? | error? }
    end

    rect rgb(232, 245, 233)
        Note over Consumer,AIGateway: Consumer (async)
        Consumer->>D1: Fetch meals, user allergens
        Consumer->>AIGateway: POST gemini-3.5-flash-lite (week plan prompt)
        AIGateway-->>Consumer: { schedule: [...] }
        Consumer->>Consumer: Validate mealIds against org whitelist
        Consumer->>D1: updateQueueJobResult(requestId, "completed" | "failed")
    end
```

User confirms the preview → bulk add via `POST /api/meal-plans/:id/entries/bulk`. Credits are deducted at enqueue; refund on failure.

---

### 3.8 Recipe import (Queue + AI Gateway + Supadata)

Recipe import uses a queue to offload content acquisition, Gemini extraction, and verify → confirm meal creation. Producer asserts parent + lane feature flags, validates input (SSRF for URLs, photo size/mime), and debits **3 credits** before enqueue. Consumer routes by `sourceKind`:

| Lane | Acquisition | Flag |
|------|-------------|------|
| Website | Plain fetch (Schema.org JSON-LD prefer) → Supadata `web.scrape` → client HTML | `ai-import-web` |
| Social | TikTok oEmbed / YouTube description → Supadata metadata → recipe-signal gate → native captions → **ASR generate** when still thin | `ai-import-social` |
| Photo | R2 upload → Gemini vision | `ai-import-photo` |

Parent flag: `ai-import-url`. Secret: `SUPADATA_API_KEY` (optional `YOUTUBE_DATA_API_KEY` for richer YouTube metadata).

**Completeness ladder (URL lanes):** Gemini returns full or skeleton recipes when possible (ingredient names without amounts, or steps-only, still count as a completed import). Link holders are the **last** resort after the evidence ladder is exhausted (JSON-LD / HTML / scrape for web; captions + native transcript + spoken-audio ASR for social). Holder/skeleton successes are not refunded. Photo lane without a durable HTTPS URL may still fail soft to retry.

Status polls include `progress` (`reading_page` | `listening_to_video` | `extracting`), `evidence` (caption / native captions / spoken audio / recipe card), and partial counts (`ingredientCount`, `stepCount`, `missingAmountCount`). Social jobs skip the 1-hour Gemini cache so thin extracts are not replayed.

Some publishers **block automated fetches**. Clients may still offer assisted HTML or screenshot recovery:

- **iOS** — Share Extension (`RationShare`) saves the link in the App Group and submits the import. The sheet then says Ration is importing the link and that AI keeps reading it after the sheet closes. It does not poll the model. **Open Ration** calls the public extension `open` API with `ration://galley/import` and no recipe URL. Apple does not let a share extension open its app that way; when iOS refuses, the sheet says to open Ration from the Home Screen. A successful open closes the sheet the same way **Done** does. Done returns to the app he shared from and leaves the App Group row in place. The phone keeps that row for 24 hours, and the import result stays readable for 24 hours, so the next open of Ration resumes the same job. A missing link, a signed-out session, a disabled flag, or a rejected submit keeps its own sentence and does not use the importing screen. The extension does not log the URL or the recipe text. Meal detail shows **View source**. On-device page capture remains available when the page needs the app. With `share-import-kitchen-picker` on (iOS 1.6.49+, Flagship, default off), the sheet asks which kitchen to charge and shows that kitchen’s balance next to the cost. Confirm is required, including when there is only one kitchen. A short balance disables Confirm and says the meal can be added by hand. An import that has not been charged is not kept on the first kitchen.
- **Web** — Import modal opens on the URL field (explainers behind Info). Paste-HTML recovery remains for power users. Soft social / photo misses may set **`softFailToPhoto`**.

Client HTML / photos are stored briefly in **R2** (`import-page/{requestId}`, `import-photo/{requestId}`); queue payloads never carry HTML/media/transcript blobs.

```mermaid
sequenceDiagram
    participant User as User
    participant Worker as Worker (Producer)
    participant D1 as D1 Database
    participant Queue as IMPORT_URL_QUEUE
    participant Consumer as Queue Consumer
    participant Acquire as Plain / Supadata / Social / Photo
    participant AIGateway as AI Gateway

    User->>Worker: POST /api/meals/import { url } or photo / pageHtml
    Worker->>Worker: flags + SSRF/dedup + withCreditGate(cost=3)
    Worker->>D1: insertQueueJobPending(requestId, "import_url", orgId)
    opt pageHtml or photo
        Worker->>Worker: R2 put artifact
    end
    Worker->>Queue: send({ requestId, url, cost, sourceKind, ... })
    Worker-->>User: { status: "processing", requestId }

    loop Poll until done
        User->>Worker: GET /api/meals/import/status/:requestId
        Worker->>D1: getQueueJob(requestId)
        D1-->>Worker: { status, extractedRecipe? | error? }
        Worker-->>User: { status, success?, extractedRecipe? | softFailToPhoto? }
    end

    rect rgb(232, 245, 233)
        Note over Consumer,AIGateway: Consumer (async)
        Consumer->>Acquire: lane acquire (web / social / photo)
        Acquire-->>Consumer: prompt text or SITE_BLOCKED
        Consumer->>AIGateway: POST gemini — JSON extraction
        AIGateway-->>Consumer: { title, ingredients, steps, ... }
        Consumer->>D1: updateQueueJobResult(requestId, "completed" | "failed")
    end
```

On success the client shows verification, then confirms via `POST /api/meals/import/confirm`. Duplicate URLs return `DUPLICATE_URL` (sync or from poll).

---

## 4. Feature Reference

### 4.1 Cargo (Inventory)

Cargo is the core inventory primitive. Each item belongs to an organization and carries: `name`, `quantity`, `unit`, `domain` (food / household / alcohol), `status`, optional `expiresAt`, and **tags** via the org-wide `tag` registry (see [Tagging](#tagging) below).

**Key workflows:**
- **Add / Merge** — When a new cargo item is submitted, the system checks Vectorize for a similar existing item (`CARGO_MERGE` threshold: 0.78). If a match is found, the user is offered a "merge" (increment quantity) or "add new" choice. This prevents duplicate pantry entries from OCR variations (e.g. "whole milk 2%" vs. "2% milk").
- **Bulk ingest (scan)** — After a receipt scan, `POST /api/cargo/batch` runs `ingestCargoItems` which applies the same dedup logic for each item in the scan result. When `nutrition-engine` is on, scan review can attach nutrition snapshots before batch add (see [§4.7](#47-nutrition-feature-flagged)).
- **Ingredient detail view** — `GET /hub/cargo/:id` shows full cargo metadata and all linked Galley meals. Links are **direct** (`cargoId`), **exact** (normalized name, including stripped prep words), **token** (e.g. `bread` ↔ `white bread`), or **vector** (semantic). Connected meal names link to Galley detail. Matching uses the same exact → token → vector resolver as cook/availability (`app/lib/ingredient-cargo-links.server.ts`); auto-matches are computed at read time and not written into `meal_ingredient.cargo_id`.
- **Cross-navigation** — Meal ingredient rows, supply list item names, hub expiring-cargo preview lines, and snoozed supply rows link to Cargo detail when an exact or token name match exists (`app/lib/cargo-links.ts`). Galley meal detail also resolves **vector** matches so a cookable ingredient is clickable. iOS mirrors this via `CargoLinkResolver` / `CargoTokenMatcher` and `resolvedCargoId` from the API. On iOS, opening a cargo detail always selects the Cargo tab (and meal detail selects Galley) so dock actions match the entity.
- **Promote to Galley** — A cargo item can be promoted to a single-ingredient Provision (see §4.2) for use in meal planning. The provision stores that cargo row’s quantity and unit, with one serving. An existing provision whose ingredient is still an invented household default (4 oz, 100 g, and the other unit defaults) is rewritten to the current cargo quantity the next time that cargo is promoted. A quantity edited away from the default is left as edited. Existing rows are not backfilled.
- **Quick Eat** (Flagship `cargo-quick-eat` + `nutrition-cook-log-split`) — `POST /api/cargo/:id/quick-eat` and `POST /api/mobile/v1/cargo/:id/quick-eat` ensure a linked provision, prepare today’s Manifest **snack**, best-effort pantry deduct (including when stock is 0), and optionally log **private intake for the acting user** (others still see Log serving / +). Clients preview scaled macros from the cargo nutrition snapshot and show the same planning-aid / not-medical-advice disclaimer as Manifest Eat; optional private notes (≤280) persist when `nutrition-intake-notes` is on. Count-unit pantry items keep household USDA servings when package mass is unknown, and meal recompute falls back to FDC household portion grams so Eat can attribute macros. When intake cannot be logged, web/iOS keep the sheet open with a skip reason (snack remains Prepared). iOS ships the yellow trailing **Eat** swipe + detail FAB (outline carrot); web Cargo card/list/detail expose **Eat** when `cargoQuickEat` is on (same API). When `planFuelActions` is on, those web actions post to `POST /api/mobile/v1/cargo/:id/add-to-fuel` instead and do not create a snack. Mark Empty remains detail-only.
- **USDA nutrition refresh** (Flagship `nutrition-engine`) — `POST /api/cargo/:id/nutrition/refresh` and `POST /api/mobile/v1/cargo/:id/nutrition/refresh` rematch the cargo row’s **server-side name** against USDA only (never AI), rate-limited (`cargo_nutrition_refresh`, 10/min fail-closed). Persists a USDA snapshot when matched; clears nutrition and returns a “none found” message when not. Web/iOS cargo detail show a refresh control next to the provenance chip (confirm before replacing a manual override). Manual create (web Add Item / iOS create) persists typed macros as `user_override` when the engine is on. A near-duplicate name asks on both web and iOS (Add to Existing or Create New Item) before that quantity is added to the existing row.
- **Mark Empty vs Delete** — Quantity may be **0** (out of stock); the row stays as a restock reminder for grocery-style Cargo management without meals. **Mark Empty** sets quantity to 0; **Delete** permanently removes the row (`jettisonItem`). Web exposes both in cargo menus/detail (amber soft vs red delete). iOS: Mark Empty on Cargo detail only; list trailing soft action is **Eat** when Quick Eat is enabled (else Delete-only). Galley uses yellow **Cook** + red **Delete**.
- **CSV import/export** — Via `POST /api/v1/inventory/import` and `GET /api/cargo/export`. Validated against `CargoCsvRowSchema` (max 500 rows per import).
- **Vectorize write-through** — Every cargo create/update triggers `upsertCargoVector`, keeping the Vectorize index in sync with D1. Deletes call `deleteCargoVectors`, which chunks `deleteByIds` at 100 IDs (Workers payload cap; `VECTOR_DELETE_ERROR` 40007).

**Expiry dates:** Pantry `expiresAt` values are **UTC calendar days** (stored at midnight UTC). An item expiring on 13 July is valid for the entire 13 July UTC day and becomes expired from 14 July UTC onward. Hub widgets, Copilot (`get_expiring_items` / `get_expired_items`), and meal matching all use this semantics.

#### Tagging

Tags are **organization-wide** labels stored in the `tag` registry (`drizzle/0036_tag_registry.sql`) and linked to cargo and meals via `cargo_tag` / `meal_tag` join tables. Each cargo item or meal supports up to **10 tags**. Create flows accept a display name only; slugs are normalized automatically (`gluten-free`) with optional color and category.

- **Create on use** — Assigning a tag on any cargo or meal form auto-creates the registry entry (`resolveTagIds` in `app/lib/tags.server.ts`).
- **Filter** — Cargo and Galley support multi-tag filters (OR by default; AND mode available for hub widgets via `tagFilterMode`). List filter chips load via distinct cargo/meal tag queries (`getDistinctCargoTags` / `getDistinctMealTagRecords`) so large registries stay under D1’s 100 bound-parameter limit.
- **Manage** — **Settings → Group → Tags** lists all org tags with usage counts. Owners/admins can rename, recolor, categorize, merge duplicates, delete unused tags, or run bulk unused cleanup. Count joins in `getOrganizationTags` chunk at 99 IDs (leaving a bind slot for `organization_id`).
- **API** — Web: `GET/POST /api/tags`, `PATCH/DELETE /api/tags/:id`, `POST /api/tags/:id/merge`. Mobile: `GET/POST /api/mobile/v1/tags` plus matching `:id` routes. Cargo and meal list/detail payloads include full tag records (`id`, `slug`, `name`, `color`, `category`) so clients can render chip colors. Mobile Hub tag enrichment is best-effort: tag query failures return empty filter lists instead of failing the whole Hub payload.

---

### 4.2 Galley (Recipes & Provisions)

The Galley holds two types: **Recipes** (full multi-ingredient meals) and **Provisions** (single-ingredient items, e.g. "a banana"). Both are stored in the `meal` table discriminated by `type`.

**Key workflows:**
- **Create** — Via `MealBuilder` form or AI generation. Ingredients can be linked to an existing cargo item (`cargoId`) or left as a free-text name. The link is optional — it enables quantity deduction on cook but is not required. Meal and provision names are stored trimmed, in the case that was typed. Older rows stay lowercase. Web CSS capitalization and the iOS meal-name display leave letters the person already capitalized (`BBQ` stays `BBQ`); all-lowercase older rows still get a capital on the first letter of each word. The Manifest meal picker sorts with SQLite `COLLATE NOCASE`, so `apple pie` and `Apple Pie` sit together. Ingredient lines stay lowercase.
- **AI generation** — `POST /api/meals/generate` (2 credits) sends pantry context to Gemini and returns 3 Vectorize-verified recipes.
- **URL import** — `POST /api/meals/import` (3 credits) accepts `{ url }`, `{ url, pageHtml }`, `{ url, userText }` (social), or `{ photoBase64, photoMimeType }` and returns `{ status: "processing", requestId }`; client polls `GET /api/meals/import/status/:requestId` (includes `completeness`: `full` | `skeleton` | `link_holder`, plus `progress`, `evidence`, and partial counts). Consumer routes by lane: website (JSON-LD including `@graph` → plain fetch → Supadata `web.scrape` → client HTML), social (platform meta → Supadata `/metadata` → recipe-signal → native `/transcript` → ASR `mode=generate` when still thin → Gemini), or photo (R2 → Gemini vision). URL lanes never-empty: thin/blocked/AI miss after the full evidence ladder → link-holder meal. Verify → `POST /api/meals/import/confirm`. Soft social / photo misses may set `softFailToPhoto`. Duplicate URLs return `DUPLICATE_URL`. HTTPS-only + SSRF guard for URL lanes. Requires `SUPADATA_API_KEY` for scrape/metadata/transcript escalation. Parent flag `ai-import-url` plus lane flags `ai-import-web` / `ai-import-social` / `ai-import-photo`.
- **Cook** — `POST /api/meals/:id/cook` deducts all ingredients from cargo via the Vectorize-backed resolver (updates both `quantity` and `base_quantity`). Accepts a `servings` override to scale quantities. A fraction of the recipe deducts that fraction of a clove, slice, sprig, or stalk, including through a count bridge (a quarter clove of garlic takes a quarter clove from a bulb or head). A can, egg, pack, head, bunch, or other whole count deducts at least one, never zero. The Galley ingredient line and the cookability check still round those counts up to at least one.
- **Match mode** — `GET /api/meals/match` returns meals ranked by how much of their ingredient list is already in the pantry, in either `strict` (100% match only) or `delta` (partial match, sorted by %) mode.
- **Tags** — Shared org-wide registry via `tag` + `meal_tag` junction (same tags as cargo). Used for filtering in Galley, Manifest, Supply, and MCP `list_meals`.
- **Dietary restriction indicators** — User allergen prefs (`user.settings.allergens`) are matched client-side against ingredient names (`detectAllergens` / iOS `AllergenDetector`, shared keyword map). Web Galley cards and meal detail show `AllergenWarningBadge`; iOS Galley list shows a compact warning glyph and meal detail shows a full banner. Safe meals render nothing.
- **Export/import** — JSON manifest format (`GalleyManifestSchema`) via `/api/galley/export` and `/api/galley/import`. Import is validated against a discriminated union of recipe and provision schemas.

---

### 4.3 Manifest (Meal Plan Calendar)

The Manifest is a calendar-style meal plan. Each organization has a single active `meal_plan`. Days are divided into four slots: breakfast, lunch, dinner, snack.

**Key workflows:**
- **Add entry** — `POST /api/meal-plans/:id/entries` places a meal in a specific date+slot. Entries support `servingsOverride` and `notes`.
- **Cargo lines** (flag `plan-fuel-actions`, default off) — iOS can plan a cargo item into a slot. The row opens that cargo item. Swipe Edit sends the existing PATCH for date, slot, and quantity. Cook sends one POST, then the Fuel amount sheet logs diary food and does not deduct again. Delete sends the existing DELETE and removes the plan row only. A slot with cargo lines and no meals does not show the empty meal button. Add entry still adds a meal.
- **Bulk add** — `POST /api/meal-plans/:id/entries/bulk` inserts up to 50 entries atomically via `db.batch()`. Used for "copy day" (duplicating an entire day's meals to other days) and AI plan-week.
- **AI plan-week** — `POST /api/meal-plans/:id/plan-week` (3 credits) returns `{ status: "processing", requestId }`; client polls `GET /api/meal-plans/:id/plan-week/status/:requestId`. Consumer runs Gemini with the org's meal library and allergen profile, returns a schedule for preview. User confirms → bulk add via `POST /api/meal-plans/:id/entries/bulk`. All `mealId` values are validated against the org's meal whitelist (RLS guard).
- **Consume / Cook** — Legacy **Eat/consume** marks selected entries as consumed and deducts ingredients from cargo when available. If required ingredients are missing, the API returns `{ requiresConfirmation: true, missingIngredients }` (HTTP 200); the client prompts **Consume anyway?** and retries with `confirmInsufficient: true` to mark eaten and deduct whatever cargo is available (partial deduction). When `nutrition-cook-log-split` is on, shared **Cook** deducts Cargo and marks *Prepared* without writing personal nutrition; private **Log my serving** / Eat uses a separate intake path (see §4.7).
- **Day supply inclusion** — Each manifest day can be included or excluded from Supply sync via toggles on day headers (`POST /api/meal-plans/supply-days/:date`). Default: all days included. Excluded days persist in `manifest_supply_day` and filter manifest entries by `meal_plan_entry.date` during sync.
- **Readiness signal** — Each Manifest meal card shows a subtle availability dot (green = all required ingredients available, amber = missing ingredients) based on current cargo inventory. **Expired cargo** (past `expiresAt`) is excluded from availability; items expiring soon still count as available.
- **Share** — Crew Member only. Generates a `shareToken` (URL-safe, unique). Public read-only at `/shared/manifest/:token`.
- **Week navigation** — The `?week=` query param shifts the visible window. **Calendar span** (`user.settings.manifestSettings.calendarSpan`: 3, 5, or 7 days) controls how many days appear on the Manifest page only (editable on Manifest, not Hub Settings). The Hub **manifest-preview** widget has its own per-user `daySpan` filter (Today / 3 / 7 / 14 days) via Customize Hub. When `nutrition-manifest` is on, tapping the center date range opens a **month calendar overlay** (green planned-meal dots; intake markers; dates older than ~13 months muted with “History kept for 13 months”). When both `nutrition-manifest` and `nutrition-goals` are on, day/week headers show the signed-in user’s preference-driven consumed/target strip (only set nutrients) or a **No goals** empty state linking to Settings. On **iOS**, calories stay a bolt + thin progress bar; protein / carbs / fat / fiber render as compact progress dials (warning color when over target). Web Manifest keeps the compact text strip. `GET /api/meal-plans/:id/planned-dates?from=&to=` returns `{ dates }` and optionally `{ consumedDates }`.

---

### 4.4 Supply List

The supply list bridges the Galley and Cargo — it holds ingredients needed to cook the selected meals that aren't already in the pantry.

**Key workflows:**
- **List library** (flag `supply-multi-lists`; registry default off, always on for iOS ≥ 1.5.0, Flagship decides web and MCP) — Each kitchen has exactly one Live list named Supply that keeps auto-syncing. Only Live can be checked off or docked (`/hub/supply`, with a Pull from rail). Saved lists are at `/hub/supply/lists` and `/hub/supply/lists/:id`; `/hub/supply?list=:id` redirects to the saved list. Templates and archived history pull items into Live and never auto-sync. Copy-to-Live inserts manual rows, skips lines already on Live or in the cart, and can be undone. Web saved-list rows store an optional note (⋯ → Quantity and Note); add-to-live copies it onto the new Live row, which does not display it. iOS does not decode supply notes. Supply lines do not store tags. Wide web Live shows up to three tags from a same-name Cargo item when that item has tags, otherwise from the source meal, and **Filter by tag** uses Cargo tags only. iOS Supply has no tag chips or tag filter. Quick add (`POST .../bulk-add`) accepts a comma or newline jot on Live even when the flag is off, and on Saved lists when it is on. Free includes 3 lists (Live included); Crew includes 25. Catalog APIs live at `/api/supply-lists/catalog` and `/api/mobile/v1/supply/lists`. Legacy `GET/POST /api/supply-lists` and `GET /api/mobile/v1/supply` remain Live-only `{ list }` contracts.
- **Sync** — Opening Supply auto-syncs on each visit; use **Refresh list** to recompute manually. `POST /hub/supply` (intent `update-list`) / mobile `POST /api/mobile/v1/supply/sync` materializes contributions from Manifest meals within the org **planning horizon** (see §3.5), Galley `active_meal_selection`, and Cargo `active_cargo_selection` (restock toggles with optional `quantity_override`). Meal rows use pantry gap math; cargo restock uses explicit buy quantity. Contributions merge by `normalizeForCargoDedup` name + domain into one row with multiple `sourceOrigins` badges. Sync is org-locked in KV to prevent duplicate lines from concurrent rebuilds; fractional count ingredients are summed across Manifest days then rounded once. Vectorize resolves fuzzy name matches for meal gaps. Snoozed items are excluded. Auto-sync runs only on Live. The web toast, Copilot card, and `sync_supply_from_selected_meals` report net shopping lines (`N new, N removed, N changed`), not rows the rebuild rewrote. `addedItems` is a deprecated alias of that new-line count. `coveredByCargo` counts meal lines the pantry already covers.
- **Planning horizon** — Owner/admin set how many days of Manifest meals feed the list (7/14/21/30 presets or 1–30 custom on web) in Supply options or Group Settings. Stored in `organization.metadata.supplySettings.manifestHorizonDays`. The window starts on the kitchen's local today (`supplySettings.timeZone`); a kitchen with no zone yet still starts on UTC.
- **Selection toggles** — Galley meals and Cargo items can be marked for Supply sync via toggle on cards/rows (web) or swipe actions (iOS). Adding cargo to Supply prompts for restock quantity (default 1 + cargo unit). Selection bars show counts + Clear all.
- **Unit normalization** — Global **unit display mode** (`user.settings.unitDisplayMode`: `original`, `metric`, `imperial`, or `cooking`) controls how quantities appear across Cargo, Galley, Supply, and Manifest via `presentQuantity()` (web) / `QuantityPresenter` (iOS). Set it in **Hub → System → Preferences** (iOS: Settings → Measurements). **original** shows authored units as entered (mixed systems by design). **metric** shopping uses g/kg and **l/ml** for liquids; **imperial** uses oz/lb and the US volume ladder (gal/qt/pt/cup/…); **cooking** prefers kitchen volumes when density is known. Conversion is **display-time only** — toggling preference never rewrites inventory rows. Cargo, meal ingredients, and supply items store **authored** `quantity`/`unit` plus canonical `base_quantity`/`base_unit` for matching, sync gap math, and mode-aware presentation. Supply list generation shapes display quantities with `chooseReadableUnitForMode` using the user's mode. Legacy `supplyUnitMode` is kept in sync for older clients. Liquids stay volume-based (`ml`) in base storage while volume-measured solids with density data canonicalize to weight. Run `bun run db:migrate:dev`, export row JSON, then generate reviewed SQL with `scripts/backfill-base-quantity.ts` after deploy. iOS density data is generated from the TypeScript table with `bun run ios:density`. Shared golden cases live in `app/lib/__fixtures__/quantity-presentation.json`. Culinary count nouns (`clove`, `slice`, `head`, `stalk`, `sprig`, `bunch`) do not share a base with `unit` / `piece` / `dozen`. Named count bridges, not grams, convert garlic (1 bulb or head ≈ 10 cloves; a pantry `unit` is that bulb), bread (1 loaf ≈ 20 slices; the word loaf and a pantry `unit` are that loaf), celery (1 head ≈ 8 stalks), and common herbs (1 bunch ≈ 10 sprigs). Cook keeps a fractional clove, slice, sprig, or stalk after that bridge; a whole can, egg, pack, head, or bunch still deducts at least one. A confirmed grams-per-unit link still supplies Eat weight. With no bridge, cookability treats matching stock above zero as on hand, and a partial cook skips that line.
- **From meal** — `POST /api/supply-lists/:id/from-meal` adds missing ingredients for a single specific meal.
- **Dock cargo** — `POST /api/supply-lists/:id/complete` (and Hub intent `dock`, mobile `POST /api/mobile/v1/supply/complete`, MCP `complete_supply_list`) moves all purchased items into cargo inventory with the dock merge rules (#9, `app/lib/supply-dock-match.ts`): an item merges into the Cargo line it came from (`sourceCargoId`), else the Cargo line with the same normalised name; a vector (similar-name) hit merges only when `stockNamesAgree` passes and the units are in the same family (no mass↔volume conversion). Anything else becomes a new Cargo line. The reply lists each item with `mergedInto {id, name}` and `matchedBy`, or `created {id, name}`. The dock is **one D1 batch** (one transaction, 1.12.2): a claim row per docked Supply Item in `supply_operation` (`dock-item:<id>`, unique per kitchen, so the same Supply Item can never be docked twice; a second dock fails as a whole with `dock_conflict`), the optional operation row (`dock:<operationKey>`, holding the reply for replays), the Cargo inserts/updates, ledger rows, `supply_docked` events, and the removal of the docked Supply Items. MCP passes an `operationKey` (the caller's, or one derived from `itemIds`); a retry with the same key returns the first reply with `replayed: true`. Over MCP the USDA lookup for new lines (and merge targets without nutrition) runs in `waitUntil` after the commit (`nutritionOutcome: pending`), writing only to lines that still have no nutrition; web and iOS still resolve inline. After the commit, **post-dock reconciliation** recomputes meal/manifest/galley gaps against the new stock and clears or reduces fulfilled cargo restock toggles (`quantity_override`), with D1 contention retries; a reconcile failure is logged and reported (`supplyResyncFailed`), not thrown, because the dock already happened. All dock entry points delegate to `completeSupplyList` in `supply.server.ts`.
- **Replenish (scan-from-Supply)** — The Supply hub **Replenish Cargo** action offers **Dock from Receipt** (combined credit intro + camera/photo library/**upload file** picker on one screen → server-side match via `GET /api/supply-lists/:id/scan-match` → editable review of dock fields (shared with Cargo photo-scan form: name/qty/unit/domain/expiry) with **manual Link to supply / Unlink** so unmatched receipt lines can be paired to leftover list rows (and auto-matches can be corrected) before confirm → `POST .../scan-complete` docks to Cargo with `matchType: "manual"` when the user set the link, runs the same post-dock reconciliation, then reconciles list rows) or **Dock from List** (same as dock cargo above). Accepted upload types: JPEG, PNG, WebP, PDF (max 5MB). Complete accepts `supplyItemId` as uuid, null, or omitted for receipt-only lines. iOS mirrors the combined receipt sheet, AI consent gate, Files upload, searchable supply link picker, unlink, and the shared `ScanItemEditSheet` for per-line edits before docking.
- **Snooze** — An item can be snoozed for a duration (via `supply_snooze` table, keyed on `normalizedName + domain`). Snoozed items are silently excluded from all future syncs until the snooze expires or is manually dismissed. Useful for items that are always on hand.
- **Share** — Crew Member only. Public URL at `/shared/:token`. On Live, any visitor can toggle purchased state via `PATCH /api/shared/:token/items/:itemId` (rate-limited by IP, no session required). Saved and archived share links are read-only. Shared rows show origin badges; the page refreshes when the tab regains focus. Live share links work with the library flag off. Saved-list tokens additionally require `supply-multi-lists`; Template tokens are not issued. Neither app has UI for saved-list share links.
- **Export** — `GET /api/supply-lists/:id/export?format=text|markdown` for clipboard/note-app sharing.
- **Mobile shopping UI** — Live Supply stays the Supply tab: stacked rows, title-case names, tap-to-edit quantity pills, one-tap check-off, sticky progress/sort/domain bar, and hide-bought toggle. With `supply-multi-lists`, Lists is a pushed library and a saved list is its own screen that adds into Live. Pull from list is a sheet over Live. iOS list actions live in bottom-right menus: **Supply actions** (Add to Supply, Lists, Pull from list, Dock from Receipt, Dock bought items to Cargo), **Lists actions** (New saved list…, Save Live Supply as a list…), and **List actions** on a saved list (Add to list, Add missing to Live, Duplicate this list / Restore this list, Archive this list, Delete this list). Quantities display via mode-aware `presentQuantity()` / iOS `QuantityPresenter` (readable units, vulgar fractions where appropriate).

---

### 4.5 Hub Dashboard

The Hub (`/hub`) is a customisable widget dashboard giving an at-a-glance view of the pantry's state.

**Widgets:**

| Widget | Data Source | Notes |
|--------|-------------|-------|
| `hub-stats` | D1 cargo/meal/list counts | Summary numbers (iOS: centered 2×2 segmented quad) |
| `meals-ready` | Vectorize meal match (strict) | Meals cookable right now |
| `meals-partial` | Vectorize meal match (delta) | Meals with most ingredients available |
| `snacks-ready` | Vectorize provision match (strict) | Quick snacks available |
| `cargo-expiring` | D1 UTC calendar-day window (`expirationAlertDays`, default 7) | Items to use soon |
| `supply-preview` | D1 supply list | Shopping summary |
| `manifest-preview` | D1 meal plan entries | Next 7 days |
| `flight-recorder` | D1 `kitchen_event` (7d stats + recent) | Cooks, docks, expiries, jettisons — included in the `full` preset on web and iOS; add via Customize Hub on other profiles |
| `nutrition-today` | Nutrition summary (today) | Daily Fuel — intake vs goals; tap opens Nutrition Goals in Preferences; gated by `nutrition-manifest` / `nutrition-goals` |
| `nutrition-trends` | Nutrition summary (7/14/30d) | Fuel Trends — range averages vs goals; same Goals deep-link and flag gating |

**Why deferred loaders on the Hub?** Meal matching involves an AI embedding call (or KV cache lookup) plus a Vectorize query. These are deferred via React Router's `defer()` so the page skeleton loads instantly and the matching widget fills in asynchronously, keeping the hub under 100ms for the initial paint.

**Layout customisation:** Users can customise the widget grid by choosing a profile preset (`full`, `cook`, `shop`, `minimal`) or dragging widgets. The layout is persisted in `user.settings.hubLayout` (JSON). The `LayoutEngine` component renders a 12-column CSS grid where widgets map to `sm` (4 cols), `md` (6 cols), or `lg` (12 cols) widths. On viewports below 768px, tapping "Customize" opens a mobile-optimized edit mode with a bottom sheet for widget size/filter settings; the widget drawer respects the app theme (light/dark).

**Hub actions:** The Hub plus menu lists the existing AI entry points that are on for this client: Log to Fuel, Scan to Cargo, Generate Meal, Plan Week, and Dock from Receipt. Each row opens that feature's current flow. Cargo and meal detail actions put Delete, then Edit, ahead of the actions that belong only to that page.

**FAB padding:** Cargo, Galley, Supply, and Manifest routes use `pb-36 md:pb-0` on the main content area to reserve space for the floating action bar on mobile.

**Onboarding:** New users on **web** get Welcome (brand + capability pitch: pantry/recipes/shopping/macros loop, scan, import, multi-kitchen, private macros, Copilot) → **Feature enablement** (AI Features + Macro Tracking, defaults on) → spotlight tour (`OnboardingTour`, steps 0–7; spotlights teach Cargo/Galley/Manifest/Supply). Progress is persisted to `user.settings.onboardingStep` / `onboardingCompletedAt`. Settings includes **Restart Tutorial** (skips re-consent). **New human accounts** (web + iOS) receive a starter **Hot Chocolate** Galley recipe at personal-org creation (`app/lib/starter-meal.server.ts` — milk, cocoa powder, sugar + steps; idempotent `seedKey`; skipped for agent kitchens). **iOS** first-login is **Welcome → Feature enablement → Ask Ration briefing** (Concept E — single-item kitchen seed). On iOS ≥ 1.5.0, Feature enablement toggles start **off** and the button reads **Agree & Continue** only when one is on. When `copilot-onboarding-free` is on (always for iOS ≥ 1.5.0), new users get a live Fast intro (“What is Ration?” via `search_docs`) then an inline **Suggested** bubble — tap runs a single `add_cargo_item` for milk (expiry + dairy tag). Briefing turns use a **60s** client timeout with retry; if tools already succeeded when the watchdog fires, the seed is treated as success (soft-success). **Get Started** remains available after intro. When the free briefing is unavailable, iOS shows static welcome copy plus **See in Cargo** / **Get Started** chips (never a dead-end). Settings → Tutorial replays static briefing only (no extra LLM grant). See `app/lib/copilot/onboarding-briefing.server.ts` and `ios/Ration/Features/Onboarding/`.

---

### 4.6 Settings & Identity

The Settings page (`/hub/settings`) supports profile identity management across collaborative groups:

- **Editable display name** — users can add or update their name directly in the profile card.
- **Avatar upload** — users can upload a JPEG/PNG/WebP profile photo (max 2MB), stored in R2 under `users/{userId}/avatar` (single object key, overwritten on update).
- **Fallback identity rendering** — when no name is available, the UI falls back to email for display labels and avatar initials.
- **Group member clarity** — member rows and role-change confirmations now consistently use `name || email || "Unknown"` so magic-link users remain identifiable.

**Developer** (`/hub/settings#developer`) — sub-tabs for agent and API integration:

- **Overview** — path cards for OAuth MCP vs REST/automation, quick MCP URL copy, links to `/docs/api`
- **MCP** (`#connected-agents`) — connect steps, OAuth grant list, agent-registered kitchen status, troubleshooting accordion; public `/connect` landing with one-click install deep links
- **API Keys** (`#api`) — create/revoke org-scoped keys with scope presets; REST quick reference

Avatars are served via `GET /api/user/avatar/:userId` and updated via `POST /api/user/avatar`.

---

### 4.7 Nutrition (feature-flagged)

Nutrition is behind Flagship flags (registry default **off**): `nutrition-engine`, `nutrition-ai-estimate`, `nutrition-manifest`, `nutrition-goals`, `nutrition-cook-log-split`, `nutrition-async-recompute`, `nutrition-intake-notes`, `nutrition-cross-org-diary`, `nutrition-fast-log`, `nutrition-saved-food`, `nutrition-barcode-diary`, `nutrition-photo-log`, `nutrition-health-export`, `nutrition-water`, `share-extension-import`, `share-import-kitchen-picker`. All but `nutrition-async-recompute`, `nutrition-fast-log`, `nutrition-saved-food`, `nutrition-barcode-diary`, `nutrition-photo-log`, `nutrition-health-export`, `share-extension-import`, and `share-import-kitchen-picker` are always on for iOS ≥ 1.5.0. `nutrition-fast-log` (`nutritionFastLog`) stays off, is not `iosAlwaysOn`, and fails closed for iOS below 1.6.0. `nutrition-fuel-page` (`nutritionFuelPage`) is the Fuel page: a personal daily log cap of 3 for free accounts, Crew unlimited, and the `ration-fuel-photo` queue. It stays off, is not `iosAlwaysOn`, fails closed below iOS 1.6.0, and is on only when `nutrition-fast-log` is on. The Fuel count sits above the date rocker, right-aligned. One delete removes that Fuel log. Add, Scan, and Barcode open even when the day on screen has 3 logs. Save checks the date in the form. That date at 3 logs opens Crew, and closing Crew leaves what was typed. A Fuel-only log stays off Manifest. `plan-fuel-actions` (`planFuelActions`) stays off, is not `iosAlwaysOn`, and is on only when `nutrition-fast-log` and `nutrition-fuel-page` are on. iOS below 1.6.16 fails closed even if Flagship says on. When it is on, Cargo can plan a line or log a chosen amount to Fuel, Galley can log a meal to Fuel and asks before a short pantry, and Cook on a planned line deducts the planned servings once before asking what to log. The one-step Eat widget, web Cargo Eat, and `quick_eat_cargo` then call `POST /api/mobile/v1/cargo/:id/add-to-fuel` (deduct once and log Fuel; no provision and no Manifest snack). The iOS app writes that flag into the widget snapshot. A snapshot without the bit, or with it false, stays on Quick Eat. Flag off Quick Eat is unchanged. Add to Fuel deducts that cargo amount or that Galley cook once, then writes the diary row. The diary write does not deduct. If the diary write throws, that deduction is put back. Cargo logs scale per 100 g, converting ounces and pounds at 28.3495 g per ounce, and store `carbG` as `carbsG`. A meal logs its per-serving snapshot times the requested servings, without dividing by the recipe yield again. Web Supply, dock rebuilds, and MCP supply sync then keep uncooked cargo plan lines. Flag off, those rebuilds leave the list without them. On that path the empty Manifest and the add sheet say Add to Manifest, the plate-up title is Fuel, its amount header is Amount, and Log to Fuel uses the flame. Flag off keeps Add to plan, Eat, and Cook meal. Do not enable it with `FEATURE_FLAG_OVERRIDES`. When the Fuel page is on, iOS opens on a Hub page over Fuel. The dock is Cargo, Galley, Fuel, Manifest, Supply. The day loads from `GET /api/mobile/v1/nutrition/fuel?date=`. The root title is the system large title. Fuel’s day control is the one-day rocker, in Manifest’s type and carbon, labeled like Nov 13, 2026, with Today in the right pill. The day summary is a remaining calorie ring over protein, carb, and fat cards, and a tap on that summary opens Nutrition Goals. iOS Fuel, under the rings and bars, shows seven shades for protein, carbs, and fat. Fuel has no Timeline / Slots control. A row swipe edits or deletes, and a tap opens that log. Note text on the day item is present only when `nutrition-intake-notes` is on. The plus menu is Add, Scan, and Barcode. Manifest’s plus menu is Plan week and Add entry and does not log to Fuel. A planned meal still logs from its row. Saving that cooked meal to Fuel, after Cook or from Log my serving, sends that line's Manifest day as `fuelDate`. The row and the free 3-log count use that day, not the clock, including near midnight. A real future Manifest day is allowed, the same rule as Add Fuel. The save opens Crew when that Manifest day already has 3 logs. The meal stays cooked, nothing is logged, and closing Crew leaves the amount. Other save errors stay as they are. With the Fuel page off, the Intake log stays visible and cannot be edited there. A Fuel write stores the device IANA zone. Add Fuel and the scan result include a date, defaulting to the day the Fuel page is showing, and saving writes that fuel date. A write without a chosen date still stamps the day from the server clock. `share-extension-import` (`shareExtensionImport`) defaults off, is not `iosAlwaysOn`, and gates the Share Extension together with the existing `ai-import-web` or `ai-import-social` lane. When it is on, the extension signs in from the shared Keychain, binds the link to the verified person and kitchen, and runs the import in the extension: consent, credits, and live progress stay in that sheet, and Done waits until the server has the job. An interrupted job resumes that same `clientRequestId` on the import screen and is not charged again, including after switching back to the kitchen the share belongs to. A page the extension could not read uses the existing in-app capture. The extension sends `X-Ration-Client: ios/<version>` on every request, including session, so the shipped import lanes stay on. A row from a signed-out or previous session is dropped once the session is known, before any import UI. A cold launch waits through session restore, so the same signed-in person can still continue. Continue is offered only for a row from the current signed-in session. Flag off does not start that extension flow. It keeps today's in-app import: the link is saved for the app to open from the Home Screen, with no charge from the extension. The person does not type a zone. Flag off does not write that zone. Manifest can show 1, 3, or 7 days; a stored span of 5 still renders. Do not enable it with `FEATURE_FLAG_OVERRIDES` in production. After Macro Tracking is on, and when `nutrition-fast-log` or `nutrition-goals` is on, onboarding can offer empty personal targets. The sentence is “Enter targets you already use,” plus the existing not-medical-advice line. Skip writes nothing. There is no calculator and no suggested number. iOS below 1.6 stays closed. `nutrition-health-export` (`nutritionHealthExport`) is its child: default off, `iosAlwaysOn` false, and it fails closed below iOS 1.6.39 (`NUTRITION_HEALTH_EXPORT_IOS_MIN`): the client flag is false and the routes return `FEATURE_DISABLED`. When it is on and the person turns on Apple Health, the iPhone asks for HealthKit write (share) permission only and copies every live Fuel log: typed, USDA, barcode, saved-food, Cargo, Galley/Manifest meals logged to Fuel, and Quick Eat. An AI estimate is copied only after the person accepts it, and only when Apple Health export is on. Skipping or dismissing keeps the log in Ration and does not copy it. The food name is not prefixed. Logs with missing or implausible numbers (energy not above 0 or over 5000 kcal, a macro outside 0–500 g, fiber outside 0–200 g, or 4p + 4c + 9f above 3× kcal + 100) are kept out and any copy Ration wrote is deleted; `pending` returns `excluded` counts and Settings says so. A Manifest cook or plan with no Fuel log copies nothing. This rule applies from iOS 1.6.41 (`HEALTH_EXPORT_RULES_IOS_MIN`), which runs one full sync after the upgrade; the first iOS 1.6.41 pull gives older logs without a sync id one (person-scoped, live rows only). iOS 1.6.39/1.6.40 keep the earlier rule (confirmed non-estimate, non-meal lines) and never delete a sample the newer rule writes. The iPhone syncs when the session is ready, when the app comes to the foreground (at most every 30 s), after each diary write from the app, on Sync now, and in a best-effort background refresh (`com.mayutic.ration.health-export`). `GET /api/mobile/v1/nutrition/health-export/pending?since=` returns only rows written or voided since the last `syncedThrough` (500 rows at most, otherwise `truncated` and the device pulls the whole window). An edit keeps the sync id with a higher sync version, so Health replaces the samples and never deletes the live food; a removed food is deleted. `scope=all` is a delete-only purge of every Ration sample for the person (turn off and remove, account deletion) and works without intake consent. `clear` asks for a purge on the next sync, and the device sends `clear` with `completed: true` when it is done. The server does not write HealthKit, nothing is imported, and a free account and a Crew account take the same path. Flag off returns `FEATURE_DISABLED` and hides the switch. `nutrition-saved-food` (`nutritionSavedFood`) is its child: default off, `iosAlwaysOn` false, on only when the parent is on, and the same iOS 1.6 fail-closed rule. It stores person-owned saved foods with no kitchen id. Starring a recent or saving custom macros lets that person log the food by id. The log copies the name and nutrients onto the intake row, so a later edit or delete of the saved food does not change past intake. Another member's list is empty. Account purge deletes the saved-food rows. `nutrition-barcode-diary` and `nutrition-photo-log` are further children of the same parent: default off, `iosAlwaysOn` false, and the same iOS 1.6 fail-closed rule. Barcode lookup is USDA Branded Foods with an exact `gtinUpc` match, then an editable custom add. Open Food Facts is not called, and a branded text hit whose code does not match is a miss. Photo propose stores a draft, not intake; the diary log is the commit. Scan to Fuel stays behind `nutrition-photo-log` (default off, not `iosAlwaysOn`, fail-closed below iOS 1.6.0 including 1.5.12, and not enabled with `FEATURE_FLAG_OVERRIDES`). The explainer comes before the camera: a plate, ingredients, one item, or a drink. What happens next: A photo is taken, analyzed by AI, you can edit what it finds, then add it to Fuel. Not medical advice. The scan sheet stays up through analyzing and a review of date, name, amount, unit, calories, protein, carbs, and fat, then Add to Fuel. Add Fuel is the manual path: it has a date, searches Cargo and Galley, filters by tag display name, scales servings including ounces and pounds, and also takes a typed name, macros, and tags. It does not read nutrition-photo-log. The existing AI consent gate runs before the camera. The client downscales the frame the way Scan to Cargo does, so the 3 MiB check is not the camera's failure mode. The screen shows queued and analyzing. `photo_too_large`, consent, `FEATURE_DISABLED`, rate limit, and insufficient credits stay those errors. `fuel_daily_limit` stays the Crew paywall, presented when Save is tapped for a date that already has 3 logs. Opening Add, Scan, or Barcode does not check the cap, and closing Crew leaves the entry. A failed job refunds the 2 credits and the poll returns `failed`. The prompt asks for one portion from the visible size and stores one draft. Approve edits the date, name, amount, unit, and calories, protein, carbs, and fat, stamps `fuelTimeZone`, writes the chosen fuel date, and writes one diary row. Approve does not debit again and does not change Cargo or Supply. Try again returns to the explainer. A new photo is a new 2 credits. A model call debits 2 credits after the operation row exists. Typed, recent, custom-amount, and barcode-only lookups debit zero. Shutter and barcode stay disabled while their child flags are off. Neither path writes Supply or Cargo. Under the same parent flag, a household unit such as cup scales per 100 g only when that food already stores a gram weight. Typed macros are stored as given and are not converted. A unit with no stored gram weight returns `amount_unit_unavailable` and the units that food allows. Gram weights are never invented. Its API (`POST /api/nutrition/diary` and the mobile twin, plus update, void, save-to-kitchen, a 0-credit quote, and a caller-only JSON export) writes personal intake with a null plan entry. Flag off does not change navigation. When the flag is on, the existing capture control offers Add to Cargo and Log to Fuel, and Daily Fuel opens that day. iOS below 1.6 stays on the current scan action and Goals link. Typed saves do not write Cargo or Supply. When the flag is on, the day header and Settings offer a person-scoped diary layout, timeline by default or slots. A food with no slot stays in Other, still ordered by time. Flag off hides that control, and another member's layout does not change. The iOS **Macros** page (Manifest → chart icon: Week / Month / Custom up to 93 days, Include today, logged-day averages vs goal for kcal/P/C/F/fiber, previous equal-length period deltas for kcal/P/C/F, per-day rows and the energy sparkline still include today when Include today is off, intake notes that also drop today when Include today is off; notes are optional private ≤280 characters written on Log my serving / Quick Eat and persist only when `nutrition-intake-notes` is on; no tags on the page; no web Macros page; `GET /api/mobile/v1/nutrition/macros`) ships unflagged in 1.5.x and requires effective `nutrition-manifest`. See [Feature flags](docs/dev/feature-flags.md), [DPIA/consent notes](docs/dev/nutrition-dpia-notes.md), [rollout](docs/dev/nutrition-rollout.md), [tenancy classes](docs/dev/tenancy-classes.md), and help articles [`24`](docs/fin/24-nutrition-overview.md)–[`26`](docs/fin/26-editing-nutrition.md).
- **Resolve** — USDA-shaped self-hosted `NUTRITION_DB` with curated `food_alias` short-circuit, FTS top-N + primary-prefix bank, JS re-rank (matcher `1.4.0`); optional live FDC search miss fallback when `USDA_FDC_API_KEY` is set. Blank on true miss/low for manual/CSV. Cargo ingest also rejects USDA hydrates with missing/empty/Atwater-inconsistent energy (treat as miss → AI when allowed). Cargo photo scan and Supply dock **review** call `POST /api/nutrition/resolve` (mobile twin) in the background after review opens (chunked for progressive kcal): medium+ USDA attaches; labelled **AI Estimate** when `nutrition-ai-estimate` is on and `ingestSource` is `scan_review`. Review shows **Looking up nutrients…** plus per-row calorie placeholders until batches return. Snapshots carry into cargo ingest; confirm still AI-fills lines without a preview snapshot. Merge into a cargo row with null nutrition backfills USDA/AI from the incoming name. Manual cargo create (web + mobile) persists client macros as `user_override` when `nutrition-engine` is on for the request’s Flagship platform context. Cargo detail USDA rematch uses `POST /api/cargo/:id/nutrition/refresh` (mobile twin) — USDA-only, writes the row, never AI.
- **Cargo overrides → meals** — Meal recompute prefers org cargo density (`user_override` → `usda` → `ai_estimate`) when linked by `cargoId` or the nutrition identity key; otherwise re-resolves USDA. That key keeps cooked, raw, and dried distinct, leaves ground coriander and coriander seeds off leaf cilantro, and treats "beef mince" as ground beef. `minced` is a prep word on this key only. Cook, meal match, Supply coverage, and the cargo card use `cargoMatchKey` (last-token stem, trailing pack size removed, token order ignored). Snooze rows and store profiles still store `normalizeForCargoDedup` and are compared with `cargoMatchKey` when read. Saved snooze strings are not rewritten. The next meal recompute can change kcal where a line previously inherited the wrong cargo density. Package qty/unit edits can still rescale override package totals for density derivation.
- **UI** — Cargo panels show **Per 100 g** (density) or household **Per serving** — never package totals; Meal/Galley shows **Per recipe serving** (scaled recipe totals). Source chip: `USDA` / `AI Estimate` / `Override` / `Blank`.
- **Cook/Log split UI** (`nutrition-cook-log-split`) — When on, Manifest replaces the shared Eat/consume action with **Cook** (deducts Cargo once, marks the entry *Prepared*; never writes personal nutrition). Prepared entries with no personal log show a **Log my serving** button; entries you've logged show "You logged ½ serving" / "You logged 180 g" (stored unit) + **Edit serving**. Eat sheet: typed quantity (0.01–100 servings) with a stepper, and g/oz when recipe-ingredient mass (`gramsPerServing`) is known — not cooked plated weight. After a successful first Cook, web and iOS both prompt Eat/plate-up. **Galley** (same flag): **Cook meal** bridges onto today’s Manifest (Prepared + optional Eat when `nutrition-manifest` is on); **Add to Manifest** opens the add sheet with meal/day prefilled. That sheet title stays Add to plan unless `plan-fuel-actions` is on, when it says Add to Manifest. Galley `POST /api/meals/:id/cook` accepts optional `date` / `localHour` / `slotType` for the bridge. `PlateUpDialog` / iOS Eat sheet show scaled kcal + protein/carbs/fat when the meal snapshot exists (Cargo Quick Eat scales from cargo density). Optional private intake notes (≤280 chars) when `nutrition-intake-notes` is on — stored on `nutrition_intake.notes`, never logged, exposed on MCP `list_nutrition_intakes` / `log_manifest_intake` for later personalization (no embeddings yet). Client: `POST /api/meal-plans/:id/entries/cook` (shared Cook, `{ entryIds, confirmInsufficient }`); `POST|DELETE /api/meal-plans/:id/entries/:entryId/intake` (private Eat upsert/clear; body `servings` and/or `amount`+`unit`, plus optional `fuelDate` for the line's day). Consent is granted only through the versioned privacy API. Every mutation has a UUID operation key; responses include stable replay semantics and commit-time authoritative day totals. Day/week "consumed" counts and the ✓-done label switch to *Prepared* semantics (`cookedAt ?? consumedAt`) in this mode. Legacy **Consume** (flag off or plate-up without cook-log-split) deducts Cargo only — it never writes `nutrition_intake`; personal calories require Eat. Flags off → no **Log my serving** button (`e2e/journeys/nutrition.spec.ts`); Galley Cook stays cargo-only.
- **Mobile decode hardening** — Hub `nutritionToday` / `nutritionTrends` coerce D1 string aggregates to JSON numbers and soft-null invalid summaries so Hub still loads. Persisted Hub layouts and match cards are validated against iOS integer fields; a malformed optional card is omitted instead of rejecting the entire Hub. Shared golden fixture `app/lib/__fixtures__/mobile/hub-populated.json` (mirrored under `ios/RationTests/Fixtures/`) is asserted by Vitest (`MobileHubResponseSchema`) and XCTest (`HubResponse`). Manifest `personalIntake.occurredAt` is always ISO-8601, and a cold Manifest load failure presents a retry state rather than an empty-plan prompt. iOS DEBUG diagnostics report JSON paths and numeric kinds only—never response values, tokens, or other PII.
- **APIs / MCP** — Summary and goals routes use nullable macros and require ≥1 nutrient on upsert; consent must already be active through `/api/privacy/nutrition`. Calendar dates are strict Gregorian; summary includes `goalAsOf` and additive `nutritionV2` (`carbsG` canonical). Flagship uses trusted web/ios/mcp/copilot/system surfaces (Copilot Ask tools inherit web/ios); effective capability policy gates child flags on parents. When `nutrition-cross-org-diary` is on, personal intake **summary/history is user-global** across kitchens (writes still stamp active-org provenance + name snapshots; org delete uses `SET NULL` — see [tenancy-classes.md](docs/dev/tenancy-classes.md)). MCP/Copilot tools: `get_nutrition_summary` (additive `vsGoal` remaining/overage), `list_nutrition_intakes`, `set_nutrition_goal`, `clear_nutrition_goal`, `cook_manifest_entries`, `log_manifest_intake`, `clear_manifest_intake`, `quick_eat_cargo` (explicit `mcp:nutrition:read|write` — legacy broad `mcp` never grants nutrition). Agent personal nutrition reads are value-free audited (fail closed). Tools return `structuredContent` + text with `outcome` / `timeout_ambiguous` on mutation timeouts. Nutrition mutators require request-level `operationKey`; bulk Eat/clear is one D1 transaction for 1–50 items with per-item idempotency keys. When `nutrition-cook-log-split` is on, `consume_manifest_entries` is refused for agents — Cook then Eat. Intake retention ~396 days; erased on account purge.
- **Water** (`nutrition-water`, child of `nutrition-fuel-page`, enforced server-side) — Person-scoped `nutrition_water_log` (one row per tap, whole ml, 1–5,000 per log, 10,000 per Fuel day, soft-void undo, idempotency key) and nullable `nutrition_goal.water_ml`. Free; never counts toward the Fuel cap. `GET/POST /api/(mobile/v1/)nutrition/water`, `DELETE …/water/:id`; Fuel day adds `water` and a weekly `waterMl`. MCP `log_water`, `void_water_log` (`confirm: true`), `get_water_summary`; `set_nutrition_goal.waterMl` (absent keeps, `null` clears). Uses the intake consent (option A). Apple Health `dietaryWater` in ml for iOS ≥ 1.7.3 only. Retention ~396 days with a batched purge; erased with intake; included in the diary export.
- **Dogfood / release** — One API serves App Store builds (last approved `1.5.12`, see `ios/LAST_APPROVED_VERSION`; the 426 floor `IOS_MIN_SUPPORTED_VERSION` is `1.4.31`), TestFlight (`1.6.x`), and web. iOS ≥ 1.5.0 gets every `iosAlwaysOn` registry flag without asking Flagship; the rules below still apply to web, MCP, and 1.4.x. Flags stay registry-default **off**; enable via Flagship platform rules (no `userId` allowlist required): iOS = `clientPlatform` `ios` **and** `clientVersion` ≥ **`1.4.x`**; web = `clientPlatform` `web` on; MCP = `mcp` on. First-party Copilot Ask inherits the originating iOS/web client (no separate `copilot` platform rule). After App Review, keep the same version floor so updaters get nutrition without a second backend cut. Never turn nutrition **on** with `FEATURE_FLAG_OVERRIDES`. Full phases: [nutrition-rollout.md](docs/dev/nutrition-rollout.md).

---

### 4.8 Appearance & theming

Ration uses an explicit **Light / Dark** preference (default **dark**). Web persists via the `theme` cookie + `user.settings.theme` and applies a `.dark` class on `<html>` ([`app/lib/theme.ts`](app/lib/theme.ts), [`app/root.tsx`](app/root.tsx)). iOS uses `ThemeStore` + `.preferredColorScheme` ([`ios/Ration/Core/Preferences/ThemeStore.swift`](ios/Ration/Core/Preferences/ThemeStore.swift)). There is no “System” option. The public splash can toggle appearance **for that page only** without writing the app cookie.

**Token contract** (web [`app/app.css`](app/app.css), iOS [`Theme.swift`](ios/Ration/Core/Design/Theme.swift)):

| Token | Role | Light | Dark |
|-------|------|-------|------|
| `ceramic` | Primary background | `#F8F9FA` | `#0D0D0D` |
| `platinum` | Secondary / cards | `#E6E6E6` | `#1A1A1A` |
| `carbon` | Primary **text** | `#111111` | `#F8F9FA` |
| `muted` | Secondary text | gray | lighter gray |
| `hyper-green` / `on-hyper-green` | Accent + label on green fills | fixed | fixed |

Brand names are **semantic slots that invert**. Rules:

1. Never use `carbon` as a dark fill, scrim, or modal shell (`bg-carbon`, `bg-carbon/30`, `dark:bg-carbon`, `backdrop:bg-carbon`).
2. Modal overlays use `.modal-scrim` / `.modal-scrim-heavy` (fixed near-black) or `backdrop:bg-black/50`. Panels use `.modal-surface` (ceramic / dark `#1A1A1A`).
3. Copy / secondary actions: Hyper-Green Copy ([`CopyField`](app/components/settings/developer/CopyField.tsx)) or `.btn-secondary` — never bare `bg-white` + light text.
4. AI waits share one orbital scan: iOS [`AIProcessingView`](ios/Ration/Core/Design/AIProcessingView.swift) and web [`AiWait`](app/components/ai/AiWait.tsx). The field is fixed `#111111` (the `carbon` utility still inverts, so it is not the fill). Each feature keeps its headline, one line, credit pill, and center mark. Reduced motion holds a static ring.
5. Guardrail test: `app/lib/__tests__/theme-class-guardrails.test.ts`. Audit log: [docs/dev/appearance-audit.md](docs/dev/appearance-audit.md).

---

## 5. AI & Vector Systems

### 5.1 Embedding Pipeline

All semantic search and matching is built on Cloudflare's native AI stack — no external embedding API calls.

**Flag off (default):** `@cf/google/embeddinggemma-300m`, KV prefix `vec:`, index `ration-cargo`.
**Flag `cargo-embedding-gemma-2` on:** `@cf/google/embeddinggemma-2` at 768 (`input`, `dimensions`, `encoding_format: float`), a separate KV key, and index `ration-cargo-eg2` (dev `ration-cargo-dev-eg2`) on binding `VECTORIZE_EG2`. The new path prefixes `task: clustering | query: ` and never reads `vec:` keys.
**Dimensions:** 768. Cosine. Namespace is the kitchen id.
**Thresholds:** unflagged kitchens stay at 0.78 (match, merge, and cook deduction) and 0.6 recall. The new-path floors start at those same numbers and are replaced after a kitchen probe, before any global flip. Cook deduction is 0.78, not 0.80.

```mermaid
flowchart LR
    subgraph Ingestion["Cargo Ingestion"]
        NewItem["New cargo item name"]
        Embed1["embed() — AI binding"]
        Upsert["VECTORIZE.upsert(id, vec, namespace=orgId)"]
        NewItem --> Embed1 --> Upsert
    end

    subgraph Query["Ingredient Resolution"]
        Names["Ingredient names[]"]
        CacheCheck["KV cache check — vec:{hash} — 7 day TTL"]
        AIMiss["embedBatch() — AI binding — 100 texts/request max"]
        CacheWrite["KV.put(vec:{hash}) — async, fire-and-forget"]
        VectorQuery["VECTORIZE.query(vec, topK, namespace=orgId, threshold)"]
        Results["SimilarCargoMatch[]"]

        Names --> CacheCheck
        CacheCheck -->|"hit"| VectorQuery
        CacheCheck -->|"miss"| AIMiss
        AIMiss --> CacheWrite
        AIMiss --> VectorQuery
        VectorQuery --> Results
    end
```

**Why cache embeddings in KV?** Ingredient names are highly stable — "chicken breast" will always embed to the same 768-dim vector. Without caching, every supply sync or meal match would re-embed the same names. The KV cache with a 7-day TTL eliminates redundant AI calls for repeat queries, which is the common case.

**Why namespaced Vectorize vectors?** The Vectorize index is shared across all organizations. Using `namespace = organizationId` ensures that a query for org A never returns results from org B, providing the same tenant isolation at the vector layer as the `WHERE organization_id = ?` clause at the SQL layer.

**Similarity thresholds** (in [`app/lib/vector.server.ts`](app/lib/vector.server.ts)):

| Context | Threshold | Reasoning |
|---------|-----------|-----------|
| `INGREDIENT_MATCH` | 0.78 | Universal threshold for supply sync, meal match, and AI generation verification. Balanced for breadth. |
| `CARGO_MERGE` | 0.78 | Dedup on ingest — same threshold for consistency with matching. |
| `CARGO_DEDUCTION` | 0.78 | Aligned with `INGREDIENT_MATCH` so cook deduction matches preparedness checks. |
| MCP search | 0.60 | Recall for `search_ingredients`. Each hit includes `cookMatch` when the score is at least 0.78. `adjust_cargo_item` and `quick_eat_cargo` first resolve a name against the pantry itself (exact after folding case, accents and spacing; then singular/plural; then the pantry key), before any vector search. A semantic hit applies only at or above 0.78, only when the names agree lexically (`stockNamesAgree` in `app/lib/mcp/name-match.ts`), and only when no other agreeing hit is within 0.03 (`STOCK_NAME_SCORE_GAP`; live scores bunch, e.g. Eggs 0.989 vs Honey 0.950). |

---

### 5.2 Meal Matching Engine

The matching engine (in [`app/lib/matching.server.ts`](app/lib/matching.server.ts)) determines which meals can be cooked with the current pantry contents.

**Two modes:**

- **Strict match** (`strictMatch`) — Returns only meals where every non-optional ingredient is fully covered by the pantry. `matchPercentage = 100`. Used for the "Meals Ready" hub widget.
- **Delta match** (`deltaMatch`) — Returns meals above a configurable `minMatch` percentage, sorted descending. Used for the "Meals Partial" widget and the Galley match view.

**Resolution pipeline inside `matchMeals()`:**

1. KV cache check (10s TTL, key `match:<orgId>:mode:...`) — absorbs repeated calls during page load.
2. Fetch meals ordered by `updatedAt DESC` with optional tag/type/domain filters; candidate pool defaults to `MEAL_MATCH_CANDIDATE_CAP` (200).
3. Batch-fetch ingredients and tags in parallel.
4. `fetchOrgCargoIndex()` — narrow 5-column projection.
5. Phase 1: exact key lookup against normalised cargo names.
6. Phase 2: one `findSimilarCargoBatch()` call for all unresolved names.
7. Unit conversion via `sumConvertedToTarget()` — delegates to `convertIngredientAmount()`, the canonical conversion helper used by all product surfaces (matching, cook deduction, supply sync). Handles same-family and cross-family weight ↔ volume conversion via `lookupDensity()` (e.g. 500 g rice satisfies a recipe requiring 1 cup rice).
8. Apply scale factor if servings override given.
9. Write result to KV cache, return capped to `limit`.

---

### 5.3 AI Operations & Credit Costs

Credits belong to the **organization**, not the user. All members of a group draw from the same pool. Credits are deducted atomically via a SQL-level overdraft check (`UPDATE ... WHERE credits >= cost RETURNING id`) — a deduction only succeeds if the balance is sufficient. There is no race condition.

| Operation | Cost | Route | AI Service |
|-----------|------|-------|------------|
| Receipt Scan | 2 cr | `POST /api/scan` | AI Gateway → Gemini 3.5 Flash-Lite |
| Meal Generate | 2 cr | `POST /api/meals/generate` | AI Gateway → Gemini 3.5 Flash-Lite |
| URL Recipe Import | 3 cr | `POST /api/meals/import` | AI Gateway → Gemini 3.5 Flash-Lite |
| Weekly Meal Plan | 3 cr | `POST /api/meal-plans/:id/plan-week` | AI Gateway → Gemini 3.5 Flash-Lite |
| Organize Cargo | 2 cr | *(reserved — not yet implemented)* | — |

**Queue pattern (Scan, Meal Generate, Plan Week, Import URL):** All four AI features use the same queue + D1 status pattern. Producer: `withCreditGate` → enqueue → `insertQueueJobPending` → return `requestId`. Client polls `getQueueJob` until `completed` or `failed`. Consumer runs the AI and calls `updateQueueJobResult`. Credit costs unchanged; timeouts avoided.

**`withCreditGate()` pattern:** All credit-gated routes use this wrapper from `ledger.server.ts`:
1. Pre-flight `checkBalance` (cheap SELECT).
2. `deductCredits` (atomic UPDATE + ledger INSERT).
3. Execute the AI operation.
4. On any error: `addCredits` refund with matching ledger entry.

The pre-flight read is an optimistic guard — it won't stop a race condition, but it surfaces an early, friendly error for users with zero balance without burning a round-trip for the deduction. The actual deduction is atomic at the SQL level.

---

### 5.4 Queue Architecture

All AI-heavy operations use Cloudflare Queues with a central **registry** in `app/lib/ai-queue-registry.server.ts`. Adding a new queue requires: (1) create a consumer module, (2) register it in `AI_QUEUE_HANDLERS`. The worker's queue handler dispatches by queue name — no manual switch logic.

| Queue | Job Type | Consumer | AI Service |
|-------|----------|----------|------------|
| `ration-scan` | `scan` | `runScanConsumerJob` | AI Gateway → Gemini 3.5 Flash-Lite |
| `ration-meal-generate` | `meal_generate` | `runMealGenerateConsumerJob` | AI Gateway → Gemini 3.5 Flash-Lite |
| `ration-plan-week` | `plan_week` | `runPlanWeekConsumerJob` | AI Gateway → Gemini 3.5 Flash-Lite |
| `ration-import-url` | `import_url` | `runImportUrlConsumerJob` | AI Gateway → Gemini 3.5 Flash-Lite |

**Flow:** Producer → enqueue + `insertQueueJobPending(DB, requestId, jobType, orgId)` → return `requestId`. Client polls `GET /api/.../status/:requestId` which calls `getQueueJob(DB, requestId)`. Consumer runs the AI, writes `updateQueueJobResult(DB, requestId, status, result)`. D1 provides strong read-after-write consistency for status; no KV eventual consistency.

---

## 6. Database Schema

### 6.1 Entity-Relationship Diagram

The schema centres on the `organization` table. All domain data (cargo, meals, plans, supply lists) is owned by an organization, not a user directly. This is intentional — it enables group-shared pantries where any member can add/consume without each member having a personal silo.

```mermaid
erDiagram
    user {
        text id PK
        text name
        text email UK
        boolean is_admin
        text tier
        timestamp tier_expires_at
        boolean welcome_voucher_redeemed
        text stripe_customer_id
        json settings
    }

    session {
        text id PK
        text token UK
        timestamp expires_at
        text user_id FK
        text active_organization_id FK
    }

    account {
        text id PK
        text account_id
        text provider_id
        text user_id FK
    }

    verification {
        text id PK
        text identifier
        text value
        timestamp expires_at
    }

    organization {
        text id PK
        text name
        text slug UK
        json metadata
        integer credits
    }

    member {
        text id PK
        text organization_id FK
        text user_id FK
        text role
    }

    invitation {
        text id PK
        text organization_id FK
        text token UK
        text role
        text status
        timestamp expires_at
        text inviter_id FK
    }

    cargo {
        text id PK
        text organization_id FK
        text name
        real quantity
        text unit
        text domain
        text status
        timestamp expires_at
    }

    ledger {
        text id PK
        text organization_id FK
        text user_id FK
        integer amount
        text reason
    }

    meal {
        text id PK
        text organization_id FK
        text name
        text type
        text domain
        text description
        text directions
        json equipment
        integer servings
    }

    meal_ingredient {
        text id PK
        text meal_id FK
        text cargo_id FK
        text ingredient_name
        real quantity
        text unit
    }

    meal_tag {
        text id PK
        text meal_id FK
        text tag UK
    }

    active_meal_selection {
        text id PK
        text organization_id FK
        text meal_id FK
        integer servings_override
    }

    supply_list {
        text id PK
        text organization_id FK
        text name
        text kind
        timestamp archived_at
        text created_from
        integer revision
        integer quota_slot
        text share_token UK
        timestamp share_expires_at
    }

    supply_item {
        text id PK
        text list_id FK
        text name
        real quantity
        text unit
        boolean is_purchased
        text note
        text category
        integer sort_order
        text source_meal_id FK
        json source_meal_ids
    }

    supply_snooze {
        text id PK
        text organization_id FK
        text normalized_name
        text domain
        timestamp snoozed_until
    }

    supply_staple {
        text id PK
        text organization_id FK
        text name
        text domain
    }

    supply_store_profile {
        text id PK
        text organization_id FK
        text name
    }

    supply_store_aisle {
        text id PK
        text store_profile_id FK
        text category
        integer sort_order
    }

    supply_operation {
        text id PK
        text organization_id FK
        text list_id FK
        text operation_id
    }

    meal_plan {
        text id PK
        text organization_id FK
        text name
        text share_token UK
        boolean is_archived
    }

    meal_plan_entry {
        text id PK
        text plan_id FK
        text meal_id FK
        text date
        text slot_type
        integer order_index
        timestamp consumed_at
    }

    api_key {
        text id PK
        text organization_id FK
        text user_id FK
        text key_hash
        text key_prefix
        text name
        text scopes
    }

    queue_job {
        text request_id PK
        text job_type
        text organization_id FK
        text status
        text result_json
        timestamp created_at
        timestamp expires_at
    }

    user ||--o{ session : "has sessions"
    user ||--o{ account : "has OAuth accounts"
    user ||--o{ member : "joins groups"
    user ||--o{ invitation : "creates invitations"

    organization ||--o{ member : "has members"
    organization ||--o{ invitation : "has invitations"
    organization ||--o{ cargo : "owns cargo"
    organization ||--o{ meal : "owns meals"
    organization ||--o{ active_meal_selection : "selects meals"
    organization ||--o{ supply_list : "owns supply lists"
    organization ||--o{ supply_staple : "has staples"
    organization ||--o{ supply_store_profile : "has store layouts"
    organization ||--o{ supply_snooze : "has snoozes"
    organization ||--o{ meal_plan : "owns meal plans"
    organization ||--o{ ledger : "has ledger entries"
    organization ||--o{ api_key : "has API keys"
    organization ||--o{ queue_job : "scan/generate job status"

    session }o--|| organization : "active org context"

    meal ||--o{ meal_ingredient : "has ingredients"
    meal ||--o{ meal_tag : "has tags"
    meal ||--o{ active_meal_selection : "can be selected"
    meal ||--o{ meal_plan_entry : "appears in plan"

    meal_ingredient }o--o| cargo : "links to inventory item"

    supply_list ||--o{ supply_item : "contains items"
    supply_list ||--o{ supply_operation : "records operations"
    supply_store_profile ||--o{ supply_store_aisle : "has aisles"
    supply_item }o--o| meal : "sourced from meal"

    meal_plan ||--o{ meal_plan_entry : "has entries"

    api_key }o--|| user : "created by"
```

### 6.2 Table Reference

| Table | Owner | Purpose | Key Indexes |
|-------|-------|---------|-------------|
| `user` | — | Authenticated users, tier info, allergen settings, and legal acceptance metadata (`tos_accepted_at`, `tos_version`) | `email` (unique) |
| `session` | user | Active auth sessions with org context | `token` (unique) |
| `account` | user | OAuth provider links (Google, email/password) | — |
| `verification` | — | Auth verification tokens (email confirm) | `identifier` |
| `organization` | — | Groups/teams with pooled credit balance | `slug` (unique) |
| `member` | org + user | Membership join table with roles (owner/admin/member) | `(org_id, user_id)` unique |
| `invitation` | org | Shareable group invitation tokens (7-day expiry) | `token` (unique), `org_id` |
| `cargo` | org | Pantry/inventory items with quantity, unit, domain | `(org_id, domain)` |
| `tag` | org | Org-wide tag registry (slug, name, color, category) | `(org_id, slug)` unique |
| `cargo_tag` | cargo + tag | Junction: cargo ↔ tag | `(cargo_id, tag_id)` PK |
| `ledger` | org | Immutable credit transaction log (debits + credits) | `org_id`, `user_id` |
| `kitchen_event` | org | Flight Recorder append-only activity log (cooks, docks, expiries, jettisons); 13-month raw retention | `(org_id, occurred_at)`, `(org_id, event_type, occurred_at)` |
| `meal` | org | Recipes and provisions; `type` discriminates them | `(org_id, domain)`, `(org_id, type)` |
| `meal_ingredient` | meal | Ingredient list with optional soft FK to cargo | `meal_id`, `ingredient_name` |
| `meal_tag` | meal + tag | Junction: meal ↔ tag | `(meal_id, tag_id)` PK |
| `active_meal_selection` | org + meal | Currently "selected" meals for supply list generation | `(org_id, meal_id)` unique |
| `supply_list` | org | Shopping lists: exactly one Live (`kind=live`) plus Saved/Template; Archived = Saved + `archived_at` | `org_id`, `share_token`, unique Live per org, `(org_id, quota_slot)` |
| `supply_item` | supply_list | Individual items; `source_meal_ids` (JSON) tracks multiple sources; optional `note`/`category` | `list_id`, `(list_id, domain)` |
| `supply_staple` | org | Kitchen staples used to seed Saved lists | `(org_id, normalized_name, domain)` |
| `supply_store_profile` | org | Named store layouts for aisle grouping | `org_id` |
| `supply_store_aisle` | store | Ordered aisle/category rows for a store profile | `store_profile_id` |
| `supply_operation` | org | Idempotent offline shopping operations | `(org_id, operation_id)` unique |
| `supply_snooze` | org | Items suppressed from auto-generation; keyed on `normalizedName + domain` | `(org_id, name, domain)` unique |
| `meal_plan` | org | Singleton active meal plan per org with optional share | `org_id`, `share_token` |
| `meal_plan_entry` | meal_plan | Single date+slot+meal assignment with `consumed_at` tracking | `(plan_id, date)`, `(plan_id, date, slot_type)` |
| `api_key` | org + user | Programmatic API keys (SHA-256 hashed, prefix-indexed) | `key_prefix`, `org_id` |
| `queue_job` | — | Scan and meal-generate job status for polling; D1-backed for strong consistency | `expires_at`, `(organization_id, status)` |

**Flight Recorder:** Kitchen mutations emit typed events via [`app/lib/kitchen-events.server.ts`](app/lib/kitchen-events.server.ts) (`KITCHEN_EVENT_REGISTRY`). New metrics plug in by adding a registry entry + one emit at the call site. Query via MCP/Copilot (`get_kitchen_events`, `get_kitchen_stats`) or the Hub `flight-recorder` widget. Shared event payloads are logistics-only (plan/entry IDs, Cargo deductions, servings) — personal kcal / plate-up fields are never written and are stripped on read/purge (`app/lib/kitchen-event-privacy.ts`). Operator backfill: `scripts/redact-legacy-nutrition-events.ts`. Daily cron detects `cargo_expired` and purges rows older than 13 months (`KITCHEN_EVENT_RETENTION_DAYS`).

**D1 parameter limit:** D1 enforces a hard limit of 100 bound parameters per statement (vs. SQLite's 999). Dense multi-row writes (especially Supply sync materialize) also budget binds **across** a `db.batch()` call via `packByBindBudget`, because D1 may reject the batch script with `too many SQL variables`. Every bulk write is chunked using constants from [`app/lib/query-utils.server.ts`](app/lib/query-utils.server.ts):

| Constant | Value | Columns | Table |
|----------|-------|---------|-------|
| `D1_MAX_INGREDIENT_ROWS_PER_STATEMENT` | 10 | 10 | `meal_ingredient` |
| `D1_MAX_TAG_ROWS_PER_STATEMENT` | 50 | 2 | `cargo_tag` / `meal_tag` |
| `D1_MAX_TAG_INSERT_ROWS_PER_STATEMENT` | 14 | 7 | `tag` |
| `D1_MAX_PLAN_ENTRY_ROWS_PER_STATEMENT` | 12 | 8 | `meal_plan_entry` |
| `D1_MAX_SUPPLY_ROWS_PER_STATEMENT` | 5 | 17 | `supply_item` (explicit copy/sync rows bind 17 columns; 5 × 17 = 85 ≤ 99) |
| `D1_MAX_KITCHEN_EVENT_ROWS_PER_STATEMENT` | 11 | 9 | `kitchen_event` (Flight Recorder) |
| `D1_MAX_NUTRITION_INTAKE_ROWS_PER_STATEMENT` | 2 | 34 | `nutrition_intake` (2 × 34 = 68 ≤ 100) |

**Supply sync concurrency:** `createSupplyListFromSelectedMeals` takes an org-scoped KV lock (`supply_sync_lock:{organizationId}`, TTL 60s) so concurrent mobile/web/MCP syncs cannot race clear→insert and duplicate lines. Contended callers get `429` `supply_sync_busy` with `Retry-After`. Insert batches are not retried on D1 timeouts (avoids double-insert after a committed write). Fractional count ingredients (e.g. `0.5 unit`) are scaled exactly per Manifest day, summed, then rounded once for shopping.

**Why `db.batch()` for multi-statement writes?** D1 is accessed over HTTP (not a local socket). Each `await db.insert(...)` is a separate HTTP round-trip. `db.batch([stmt1, stmt2, ...])` is a single round-trip regardless of statement count, and executes the statements atomically server-side. Sequential `await` loops are explicitly forbidden in the codebase for independent writes.

---

## 7. Security Architecture

### 7.1 Authentication Flow

Authentication is handled by Better Auth with the `organization` and `magicLink` plugins. Primary sign-in is via **magic link** (passwordless): users enter their email, receive a one-time link, land on an inert `/auth/magic-link/continue` page, then submit **Continue sign-in** (POST) to consume the token — email scanners cannot burn the link by prefetching a GET verify URL. **Google OAuth** is available when `GOOGLE_CLIENT_ID` is configured. **Sign in with Apple on web** is available when Apple web secrets are configured and the `apple-web-login` Flagship flag is enabled (default off — see [Feature flags](docs/dev/feature-flags.md)). Unauthenticated users are redirected to `/` (root) by `requireAuth()`.

**Sign In vs Create Account:** These are separate intents. **Sign In** never creates a user row — Google and Apple use `disableImplicitSignUp`, and magic-link / social creation is blocked unless a short-lived ToS signup intent exists in `RATION_KV`. **Create Account** requires an unchecked clickwrap for Terms of Service + Privacy Policy; the client sends `requestSignUp` (social) or `metadata.requestSignUp` (magic link) with `tosAccepted: true`, and the server stores a signup intent before Better Auth may create the user. `databaseHooks.user.create.before` consumes that intent and stamps `tosAcceptedAt` / `tosVersion` only from verified consent (never fabricated on Sign In auto-provision). Unknown Sign In identities get `404 account_not_found` (“No account found. Create an account instead.”) **before** a magic-link email is sent. Mobile social Sign In uses the **same envelope**: if the ID token includes an email, the Worker checks D1 and returns that 404 **without calling Better Auth**; Hide-My-Email / missing-email Sign In still calls Better Auth and maps `signup_disabled` / `USER_NOT_FOUND` to the same 404 — never `401 authentication_failed` (App Store **1.3.x** drops the error `code` on 401, so the Create Account tab never appears). Apple `fullName` is forwarded to Better Auth only with `intent: signUp` (1.3.x always sends `fullName` on Sign In). On newer iOS, that code is also stored on `AuthManager` (process-level) so Sign in with Apple on iPad can recreate the login view without losing the **Create Account** tab + prompt. Sign In never retries D1 `server_busy`; only Create Account does. When mobile social auth returns `401 authentication_failed`, the Worker first logs why (`event: mobile_social_auth_failed` with `stage`, provider, intent, the Better Auth error name, code and status, and the message and stack with every email masked); the response is unchanged.

**Cross-platform identity:** One Ration account per person. Google and magic link unify by verified email. Apple (including Hide My Email on iOS) unifies by Apple `sub` when the user signs in with the **same Apple ID** on web via Sign in with Apple.

| Mobile sign-up | Web sign-in | Same account when |
|----------------|-------------|-------------------|
| Apple (incl. Hide My Email) | Sign in with Apple | Same Apple ID |
| Google | Google or magic link | Same verified email |
| Magic link | Magic link | Same email |

**Native iOS (v1.4.49+):** The SwiftUI app supports **Sign in with Apple** and **Google Sign-In** via native SDKs. The app sends provider ID tokens to `POST /api/mobile/v1/auth/social`; the server verifies them through Better Auth and returns the same mobile JWT + refresh token pair as magic-link auth. Tokens are minted only after a readable org `member` row exists; `GET /session` and refresh **repair** a missing personal-org membership instead of 401 (which App Store **1.3.x** treats as forced logout). Concurrent refresh that loses the atomic claim returns `503 server_busy` or the KV grace pair — it does not revoke the refresh-token family. Required Worker secrets: `GOOGLE_IOS_CLIENT_ID` (GCP iOS OAuth client), `APPLE_APP_BUNDLE_IDENTIFIER` (`com.mayutic.ration`), plus existing `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` for web and ID-token audience verification. App Store Guideline 4.8 requires Sign in with Apple whenever Google social login is offered on iOS.

**App Review demo login:** For Guideline 2.1, Apple needs Username/Password in App Store Connect — not SSO alone. When Flagship `app-review-login` is enabled for a **web** request, typing the review email on web Sign In reveals a Password field and `POST /auth/review-login` creates a Better Auth session cookie for that pre-seeded account. Other emails stay on the magic link. The same account on iOS still uses `POST /api/mobile/v1/auth/review-login`, which issues mobile JWTs and is unchanged. Keep the demo user on **Free** tier (seed always forces Free) so reviewers see the full Crew subscribe paywall. See [`plans/app-review-notes.md`](plans/app-review-notes.md).

**Web Apple (operator setup):** All OAuth client config lives in **[Apple Developer](https://developer.apple.com/account)** (Certificates, Identifiers & Profiles) — **not** App Store Connect. App Store Connect Sandbox testers are only for Hide My Email QA accounts.

1. **Membership** → copy **Team ID** (`M2KJH5GDGH`) → `APPLE_TEAM_ID`.
2. **Identifiers → App IDs** → `com.mayutic.ration` → enable **Sign in with Apple** as a **primary** App ID → `APPLE_APP_BUNDLE_IDENTIFIER`.
3. **Identifiers → + → Services IDs** → e.g. `com.mayutic.ration.web` → enable Sign in with Apple → **Configure**:
   - Primary App ID: **`com.mayutic.ration`** (required for the same Apple `sub` on iOS + web / Hide My Email continuity)
   - Domains: `ration.mayutic.com` (no `https://`)
   - Return URL: `https://ration.mayutic.com/api/auth/callback/apple`
   - Save → value is `APPLE_SERVICES_ID`.
4. **Keys → +** → enable **Sign in with Apple** (primary App ID `com.mayutic.ration`) → download `.p8` once → `APPLE_KEY_ID` + `APPLE_PRIVATE_KEY` (PEM; `\n` escapes OK).
5. Set Worker secrets (`wrangler secret put` on production; add `--env dev` for `ration-dev`):

```bash
wrangler secret put APPLE_APP_BUNDLE_IDENTIFIER   # com.mayutic.ration
wrangler secret put APPLE_SERVICES_ID             # e.g. com.mayutic.ration.web
wrangler secret put APPLE_TEAM_ID                 # M2KJH5GDGH
wrangler secret put APPLE_KEY_ID
wrangler secret put APPLE_PRIVATE_KEY
```

6. Cloudflare **Flagship** → boolean flag key **`apple-web-login`** (see [Feature flags](docs/dev/feature-flags.md)). Enable only after secrets exist. Auth is signed-out, so **`userId` targeting will not show the button** — use the `ration-dev` Flagship app, `FEATURE_FLAG_OVERRIDES` `{"apple-web-login":true}`, or set the production default variation to `on` (e.g. `wrangler flagship flags set <APP_ID> apple-web-login --variation on`). Emergency kill: Flagship disable, or override `{"apple-web-login":false}`.
7. Apple does **not** support `localhost` return URLs — validate OAuth on production/staging HTTPS. Web UI shows Continue with Apple only when **secrets and** the flag are on. Do not register web Apple secrets without `APPLE_APP_BUNDLE_IDENTIFIER` (Worker treats that as misconfig: button stays hidden and the Apple provider is not registered).

**Hide My Email QA:** App Store Connect → Users and Access → Sandbox → Testers → create a Sandbox Apple ID → iOS Sign in with Apple (Hide My Email) → web **Continue with Apple** with the same Apple ID (not magic link / Google with a real email).

**Local development:** When `BETTER_AUTH_URL` contains `localhost`, the **Dev Login** button appears (credentials: `dev@ration.app` / `ration-dev`). This uses email/password auth enabled only in dev. Transactional emails (magic link, welcome, agent OTP, 30-day inactivity re-engagement) are skipped locally when the `EMAIL` send binding is unavailable.

```mermaid
sequenceDiagram
    participant User as User
    participant App as Worker
    participant Auth as Better Auth
    participant Google as Google OAuth
    participant D1 as D1

    User->>App: Enter email (magic link) or "Continue with Google"
    App->>Auth: POST /api/auth/sign-in/magic-link or /api/auth/signin/google
    Auth->>Google: OAuth 2.0 authorization redirect
    Google-->>User: Consent screen
    User->>Google: Grant access
    Google-->>Auth: Authorization code
    Auth->>Google: Exchange code for tokens
    Google-->>Auth: { id_token, access_token }

    Auth->>D1: Upsert user + account
    Auth->>D1: Create session (token, expires_at)

    rect rgb(232, 245, 233)
        Note over Auth,D1: Post-signup hook (new users only)
        Auth->>D1: INSERT organization (personal group)
        Auth->>D1: INSERT member (owner role)
    end

    Auth-->>User: Set-Cookie: better-auth.session_token
```

*Diagram shows Google OAuth flow. Magic link flow: user enters email → server sends link via Cloudflare Email Service → user clicks link → Better Auth verifies token → session created. New users also receive a welcome email after account creation. Users inactive for 30+ days (no Hub session, API key, or MCP activity) receive a daily cron re-engagement reminder (max 50 per run); verified human accounts only — agent stub kitchens and unverified emails are excluded.*

**Post-signup provisioning** (in [`app/lib/auth.server.ts`](app/lib/auth.server.ts)): Every new user automatically receives a personal organization with `owner` role. Legal acceptance (`tosAcceptedAt`, `tosVersion`) is stamped only when a verified ToS signup intent was consumed at create time — Sign In never fabricates consent. Failures in the org-provisioning hook are non-fatal — the user can manually create a group. This ensures every user always has a valid group context for queries without requiring a separate onboarding step.

---

### 7.2 Multi-Tenant Isolation (Organizations)

Ration uses an **organization-based multi-tenancy** model for **Kitchen** data (Cargo, Galley, Manifest plan, Supply, credits). Access is mediated through the `member` join table. **Person** and **Person-in-context** data (nutrition goals, consent, personal intake) are user-owned; intake may aggregate across kitchens when `nutrition-cross-org-diary` is on. Canonical classes: [docs/dev/tenancy-classes.md](docs/dev/tenancy-classes.md).

```mermaid
flowchart TB
    subgraph UserLayer["Users"]
        Alice["Alice — tier: crew_member"]
        Bob["Bob — tier: free"]
        Carol["Carol — tier: free"]
    end

    subgraph OrgLayer["Organizations"]
        PersonalAlice["Alice Personal Group — owner: Alice"]
        SharedHome["Shared Home — owner: Alice"]
        PersonalBob["Bob Personal Group — owner: Bob"]
    end

    subgraph DataLayer["Data Isolation"]
        DataPA["cargo, meals, plans, credits — Alice Personal"]
        DataSH["cargo, meals, plans, credits — Shared Home"]
        DataPB["cargo, meals, plans, credits — Bob Personal"]
    end

    Alice -->|"owner"| PersonalAlice
    Alice -->|"owner"| SharedHome
    Bob -->|"member"| SharedHome
    Bob -->|"owner"| PersonalBob
    Carol -.->|"invitation pending"| SharedHome

    PersonalAlice --- DataPA
    SharedHome --- DataSH
    PersonalBob --- DataPB
```

**Isolation guarantees:**

| Layer | Mechanism | Implementation |
|-------|-----------|----------------|
| **Session context** | `session.active_organization_id` | Only organizations the user is a verified `member` of can be activated. Switchable via the `GroupSwitcher` UI. |
| **Query scoping** | `WHERE organization_id = ?` | Every query in `cargo.server.ts`, `meals.server.ts`, `supply.server.ts`, etc. uses `groupId` from `requireActiveGroup()` — never from client input. |
| **Role-based access** | `member.role` (owner / admin / member) | Invitation creation requires `owner` or `admin`. Credit transfers require `owner` on the source org. |
| **Tier-based gating** | Owner's `user.tier` determines group limits | Capacity checks in `capacity.server.ts` look up the **organization owner's** tier, not the current user's. This prevents a free-tier member joining a crew member's group from being subject to free-tier limits — the group's capacity is determined by who owns and subscribes to it. |
| **Credit isolation** | `organization.credits` counter | Credits belong to the org. A user purchasing credits adds to their active org's pool; all members draw from it. |
| **Vectorize namespacing** | `namespace = organizationId` | Vector queries are scoped to the org's namespace, matching the D1 tenant isolation at the semantic layer. |
| **API key isolation** | `api_key.organization_id` | Programmatic keys are scoped to a single org. `verifyApiKey()` returns the `organizationId` which is used as the RLS anchor for all subsequent queries. |

**Account deletion and ownership transfer:** Account delete is blocked while Crew is still set to auto-renew; after cancel-at-period-end (Stripe portal, App Store manage sheet, RevenueCat `CANCELLATION` webhook, or RevenueCat REST reconcile of `unsubscribe_detected_at`), users may delete with a warning that remaining paid access ends immediately. Stripe is cancelled **before** access is revoked. A KV purge-pending tombstone blocks re-login and mobile JWTs while hard purge runs in the background; durable purge jobs are retried by daily cron (after bounded session/queue_job deletes, not in parallel with unbounded D1 hygiene) and can also be started or retried from `/admin`. Failures email help@mayutic.com with flattened D1/Drizzle cause text. Before `DELETE FROM user`, wipe nulls leftover shared-kitchen user FKs (`cooked_by_user_id`, `reviewed_by_user_id`, `voided_by_user_id`, and similar) that SQLite treats as `ON DELETE NO ACTION`. Groups the user owns are handled as follows: if other members have joined, ownership auto-transfers to the first admin or first member. If the owner is the sole member (including when invitations are pending and not yet accepted), the group and all its data are permanently deleted. **Personal groups cannot be deleted standalone** (exact `personal-{userId}` slug or `metadata.isPersonal`) — the Danger Zone explains that account deletion is required to remove them. Owners can proactively transfer ownership to another member via the "Transfer ownership" option in group settings (Danger Zone) before deleting their account. Failed transfers show an inline error banner and toast with the specific reason (e.g. free recipients need Crew to own another group, or Crew recipients already at their owned-group limit). Members who cannot take ownership are disabled in the picker with an explanatory label.

---

### 7.3 Route Access Control

```mermaid
flowchart TB
    Request["Incoming Request"] --> RouteMatch{"Route Match"}

    RouteMatch --> Public["Public Routes — no auth"]
    RouteMatch --> AuthRequired["Auth Required — session cookie"]
    RouteMatch --> GroupRequired["Group Required — session + active org"]
    RouteMatch --> AdminRequired["Admin Required — user.is_admin"]
    RouteMatch --> ApiKeyRequired["API Key Required — Bearer or X-Api-Key"]

    Public --> P1["/ (landing)"]
    Public --> P2["/api/auth/* (login/signup)"]
    Public --> P3["/api/webhook (Stripe — signature verified)"]
    Public --> P4["/shared/:token (supply list)"]
    Public --> P5["/shared/manifest/:token (meal plan)"]
    Public --> P6["/legal/*"]

    AuthRequired --> A1["/select-group"]
    AuthRequired --> A2["/api/groups/create"]
    AuthRequired --> A3["/api/user/purge"]

    GroupRequired --> G1["/hub/* (all dashboard pages)"]
    GroupRequired --> G2["/api/meals/*"]
    GroupRequired --> G3["/api/cargo/*"]
    GroupRequired --> G4["/api/supply-lists/*"]
    GroupRequired --> G5["/api/scan"]
    GroupRequired --> G6["/api/search"]
    GroupRequired --> G7["/api/checkout"]
    GroupRequired --> G8["/api/meal-plans/*"]

    AdminRequired --> AD1["/admin"]
    AdminRequired --> AD2["/api/admin/*"]

    ApiKeyRequired --> K1["/api/v1/inventory/export"]
    ApiKeyRequired --> K2["/api/v1/inventory/import"]
    ApiKeyRequired --> K3["/api/v1/galley/export"]
    ApiKeyRequired --> K4["/api/v1/galley/import"]
    ApiKeyRequired --> K5["/api/v1/supply/export"]
```

**Admin dashboard (`/admin`):** God-mode metrics for `user.is_admin = true`. The page loader fetches critical counts, the first user page, and failed background purge jobs; heavy engagement metrics load progressively from `GET /api/admin/metrics` (KV-cached, rate-limited). Operators can start the standard account wipe from the Users table (type the account email to confirm; `admin_account_purge`, fail-closed) — the same `beginAccountPurge` pipeline as Settings/iOS, including Stripe cancel before lockout. Grant Admin / Revoke Admin updates `user.is_admin` in place and does **not** re-run the dashboard metrics loader. Failed account/group wipes can be retried from the **Failed purges** panel (confirm by typing the account email or organization id; `admin_purge_retry`, fail-closed). The user table is paged on `user` then hydrated for the current page's session, mobile-token, and API-key activity — do not `GROUP BY` those tables in full. Grant admin with `bun run grant-admin -- user@example.com` (remote D1 `is_admin`). If `/admin` fails in production, tail worker logs (`bunx wrangler tail`) and smoke-test D1 query shapes with `bun run verify:admin-d1` (remote prod DB).

**Guard functions** (all in `app/lib/auth.server.ts` / `app/lib/api-key.server.ts`):

| Function | Returns | Redirects/throws on fail |
|----------|---------|--------------------------|
| `requireAuth()` | `session` (with user) | Redirect `→ /` |
| `requireActiveGroup()` | `{ session, groupId }` | Redirect `→ /select-group` |
| `requireAdmin()` | `user` (with isAdmin) | Redirect `→ /` |
| `requireApiKey()` | `{ organizationId, scopes }` | 401 / 403 JSON response |

**SEO & Discovery** — Public indexable pages (`/`, `/about`, `/legal/*`, `/blog`, `/blog/:slug`, `/tools/*`) include canonical URLs, Open Graph and Twitter Card meta tags, and JSON-LD structured data via [`app/lib/structured-data.ts`](app/lib/structured-data.ts) (`Organization`, `WebSite`, `SoftwareApplication`, `FAQPage`, `BreadcrumbList`, `Blog`, `BlogPosting`, `WebApplication`, `WebPage`, `Person`).

The discovery surface comprises:

- [`/robots.txt`](app/routes/robots-txt.ts) — explicit `Allow` rules for major AI crawlers (GPTBot, ClaudeBot, PerplexityBot, Google-Extended, etc.). Cloudflare's managed AI bot block must also be set to **Allow** for these bots in the dashboard; see [`docs/seo/ai-crawlers.md`](docs/seo/ai-crawlers.md).
- [`/sitemap.xml`](app/routes/sitemap.xml.ts) — every public route plus all blog posts with `<lastmod>` derived from each post's `dateModified` (see [`app/lib/sitemap.server.ts`](app/lib/sitemap.server.ts) for the canonical URL list).
- [`/llms.txt`](app/routes/llms-txt.ts) and [`/llms-full.txt`](app/routes/llms-full-txt.ts) — markdown index and full-content companion per the [llmstxt.org](https://llmstxt.org) spec, used by AI answer engines for grounding.
- [`/blog/rss.xml`](app/routes/blog.rss.xml.ts) — RSS 2.0 feed of all blog posts. Surfaced from the blog index head as `<link rel="alternate" type="application/rss+xml">`.

Blog frontmatter should include `title`, `description`, `date`, `dateModified`, `authorName`, optional `authorUrl`, optional `image` (1200x630 PNG/WebP under `public/static/og/<slug>.png`; see [`public/static/og/README.md`](public/static/og/README.md)), and optional `tags` so new posts automatically inherit sitemap, social, structured-data, RSS, and llms-full.txt coverage. Hub, API, admin, auth, and shared routes are disallowed from indexing for all crawlers (including AI).

Manual operator follow-ups (Search Console, Bing Webmaster, IndexNow, OG image generation) are tracked in [`docs/seo/checklist.md`](docs/seo/checklist.md).

Published blog posts include category education such as [Pantry App vs Recipe Manager vs Meal Planner](/blog/pantry-app-vs-recipe-manager-vs-meal-planner), the connected-loop nutrition piece [Macro tracking that starts from dinner, not a second diary](/blog/macro-tracking-meal-planning-grocery), the sourced roundup [Best all-around kitchen apps](/blog/best-all-around-kitchen-apps), the iOS launch outline [Ration for iOS: One Kitchen, Every Surface](/blog/ration-ios-one-kitchen-every-surface), MCP onboarding guides such as [Your Kitchen Has an API Now](/blog/mcp-kitchen-assistant) (OAuth-first) and [Agent-First MCP Onboarding](/blog/agent-first-mcp-onboarding) (autonomous self-registration + claim-when-ready), plus Copilot coverage in [Agentic App Control Is the Next Interface](/blog/agentic-app-control-copilot) and [Building Ration Copilot on Cloudflare Think](/blog/building-ration-copilot-cloudflare-think). Blog posts with a `## FAQ` section emit `FAQPage` JSON-LD automatically for rich results and agent grounding.

---

### 7.4 Defence in Depth Layers

```mermaid
flowchart LR
    subgraph L1["Layer 1 — Edge"]
        SSL["SSL/TLS Termination"]
        CSP["Content Security Policy"]
        HSTS["Strict-Transport-Security — 1 year"]
        XFO["X-Frame-Options: DENY"]
        XCTO["X-Content-Type-Options: nosniff"]
    end

    subgraph L2["Layer 2 — Authentication"]
        SessionAuth["Session Cookie Verification"]
        OAuthFlow["Google OAuth 2.0"]
        ApiKeyAuth["SHA-256 Hashed API Keys"]
        TimingAttack["Constant-time Comparison"]
    end

    subgraph L3["Layer 3 — Authorization"]
        OrgMembership["Organization Membership Check"]
        RoleCheck["Role-based Gate — owner/admin/member"]
        TierGate["Tier-based Feature Gating"]
        VectorNS["Vectorize Namespace Scoping"]
    end

    subgraph L4["Layer 4 — Rate Limiting"]
        DistributedRL["KV-backed Sliding Window — global"]
        PerUserLimits["Per-user limits on authenticated endpoints"]
        PerIPLimits["Per-IP limits on public endpoints"]
        TwoTierRL["L1 in-memory + L2 KV — fail-closed on spend buckets"]
    end

    subgraph L5["Layer 5 — Data Integrity"]
        AtomicTx["db.batch() — atomic multi-statement writes"]
        IdempotencyKV["KV idempotency keys — Stripe webhooks"]
        ZodValidation["Zod schema validation at API boundary"]
        CreditGuard["SQL-level overdraft prevention — RETURNING id guard"]
        InjectionFilter["INJECTION_PATTERNS — prompt injection defence"]
        SSRFGuard["HTTPS-only URL validation — recipe import"]
    end

    L1 --> L2 --> L3 --> L4 --> L5
```

**HTTP security headers** (set in [`app/root.tsx`](app/root.tsx)):
- `Content-Security-Policy` — Restrictive policy allowing only self, Stripe JS (`js.stripe.com`), and Google Fonts
- `Strict-Transport-Security: max-age=31536000; includeSubDomains`
- `X-Frame-Options: DENY` — Prevents clickjacking
- `X-Content-Type-Options: nosniff`
- `Referrer-Policy: strict-origin-when-cross-origin`

**API key security** (in [`app/lib/api-key.server.ts`](app/lib/api-key.server.ts)):
- Format: `rtn_live_<32 hex chars>`. First 17 chars used as the lookup prefix (avoids full-table scans on lookup).
- Only the SHA-256 hash is stored in D1; the raw key is shown to the user exactly once.
- Lookups use `secureCompare()` — constant-time XOR comparison — to prevent timing attacks that could leak key validity via response latency differences.

**Rate limiter architecture** (in [`app/lib/rate-limiter.server.ts`](app/lib/rate-limiter.server.ts)):
- **L1 (in-memory `LOCAL_CACHE`):** Per-isolate, 5s TTL. Absorbs burst traffic within the same isolate with zero KV reads.
- **L2 (Cloudflare KV):** Global, eventually consistent. `cacheTtl: 60` at the PoP reduces read latency.
- On KV failure: **fails open** with a `log.warn`. A KV outage will not cause a service outage — it will temporarily disable rate limiting.

---

### 7.5 Transitive dependency overrides (supply chain)

[`package.json`](package.json) defines Bun **`overrides`** to pin patched versions of transitive packages that would otherwise stay vulnerable through optional peer chains (for example Prisma-related tooling pulled via `drizzle-orm`’s optional `@prisma/client` peer, the MCP SDK’s Express stack, or a nested `vite` copy under `vite-node`). After major dependency upgrades, run **`bun audit`** and trim overrides when upstream packages adopt the same floor.

---

## 8. Tier & Capacity System

The tier system controls resource limits per organization. Limits are determined by the **organization owner's** tier — not the current viewer's. This design is deliberate: if a free-tier user joins a crew member's household group, that group's capacity should reflect the crew member's subscription, not the joining member's tier.

**Personal subscription ownership is separate.** Household Crew capacity does **not** grant the member a personal Crew subscription. Mobile billing (`GET /api/mobile/v1/billing/status`) and Settings “Your plan” use the viewer’s `accountTier` / personal entitlements so free members can still purchase Crew while enjoying household capacity. Session exposes both: `tier` (organization effective) and `accountTier` (personal).

```mermaid
flowchart TB
    subgraph FreeTier["Free Tier"]
        F1["35 Inventory Items"]
        F2["15 Meals"]
        F3["3 Supply Lists"]
        F4["1 Owned Group"]
        F5["No Invitations"]
        F6["No List or Plan Sharing"]
        F7["3 Fuel logs"]
    end

    subgraph CrewTier["Crew Member — 12/year"]
        C1["Unlimited Inventory"]
        C2["Unlimited Meals"]
        C3["25 Supply Lists"]
        C4["5 Owned Groups"]
        C5["Invite Members"]
        C6["Share Lists and Plans publicly"]
        C7["65 Credits on Signup and Annual Renewal (Annual plan only)"]
        C8["Unlimited Fuel logs"]
    end

    CheckRequest["API Write Request"] --> GetTier["getGroupTierLimits() — KV cached 60s"]
    GetTier --> FindOwner["SELECT owner via member table"]
    FindOwner --> CheckExpiry["getEffectiveTier(tier, tierExpiresAt, now)"]

    CheckExpiry -->|"crew_member — not expired"| CrewTier
    CheckExpiry -->|"free — OR — crew_member expired"| FreeTier

    FreeTier --> Enforce["checkCapacity() — allow or throw CapacityExceededError"]
    CrewTier --> Enforce
```

**Tier enforcement mechanics** (in [`app/lib/capacity.server.ts`](app/lib/capacity.server.ts)):

1. `getGroupTierLimits()` checks KV for a cached tier result (key `tier:<orgId>`, 60s TTL). Cache miss → DB query for the org owner's `user.tier` + `tierExpiresAt`.
2. `getEffectiveTier()` checks expiry: a `crew_member` with an expired `tierExpiresAt` is treated as `free`.
3. `checkCapacity()` compares the current count against the tier limit. Throws `CapacityExceededError` with `resource`, `current`, `limit`, `tier`, `isExpired`, and `canAdd` fields — surfaced on web via `UpgradePrompt` and on iOS via contextual `PaywallView` (plus soft `CapacityMeter` cues near the Free limit).
4. **Cargo batch ingest** (photo scan confirm, dock-from-receipt, supply complete) is **all-or-nothing** for new creates: if the batch would exceed remaining slots, nothing is written and both web and iOS show a capacity explanation plus **Upgrade to Crew**. Dock-from-receipt must not clear supply rows on capacity failure.
5. After a Stripe webhook processes a subscription, `invalidateTierCache()` deletes the KV key so the next request picks up the new tier immediately.

**Tier-gated features beyond capacity limits:**
- `canInviteMembers` — creating group invitations requires Crew Member
- `canShareGroceryLists` — supply list and meal plan share tokens require Crew Member

---

## 9. Behaviour Under Load & At Scale

### 9.1 Scalability Architecture

Ration runs entirely on Cloudflare's serverless edge. There are no fixed servers, no auto-scaling groups, and no cold-start containers. Each request is handled by a V8 isolate that is reused across requests (warm) within the same PoP.

```mermaid
flowchart TB
    subgraph Users["Concurrent Users — Global"]
        U1["User A — Dublin"]
        U2["User B — London"]
        U3["User C — New York"]
        U4["User N — Tokyo"]
    end

    subgraph Edge["Cloudflare Edge — 330+ PoPs"]
        PoP1["Dublin PoP"]
        PoP2["London PoP"]
        PoP3["New York PoP"]
        PoP4["Tokyo PoP"]
    end

    subgraph SmartPlace["Smart Placement"]
        SP["Isolate relocated to D1 region — ~5ms to D1"]
    end

    subgraph Storage["Central Storage"]
        D1Main[("D1 Primary — single region writer")]
        KVGlobal[("KV — globally replicated — eventual consistency")]
        VectorizeIdx[("Vectorize — distributed query layer")]
    end

    U1 --> PoP1
    U2 --> PoP2
    U3 --> PoP3
    U4 --> PoP4

    PoP1 --> SP
    PoP2 --> SP
    PoP3 --> SP
    PoP4 --> SP

    SP -->|"~5ms"| D1Main
    SP -->|"~10-50ms"| KVGlobal
    SP -->|"~20-50ms"| VectorizeIdx
```

**How each service behaves under load:**

| Service | Scaling Model | Bottleneck | Mitigation |
|---------|--------------|------------|------------|
| **Worker** | Auto-scales to thousands of isolates. V8 isolate reuse — no cold starts within a PoP. | CPU time per request. | Heavy AI work offloaded to Queues. One Better Auth instance per request, never shared across requests. |
| **Queues** | Batch processing; consumer invokes per message. | AI vision/LLM latency (5–30s). | Scan and meal-generate offloaded; no Worker timeout. `queue_job` TTL cleanup via CRON. Consumers use `runIdempotentAiJob` (terminal skip + `pending`→`processing` claim) so retries after a successful write do not re-invoke Gemini. |
| **D1 (SQLite)** | Single-region writer with read replicas. Drizzle batch for atomicity. | Write throughput to single leader. | Compound indexes on hot paths. `WHERE org_id = ?` narrows scan windows. Smart Placement co-locates Worker with D1. |
| **KV** | Globally replicated reads (eventually consistent). Low-latency reads from every PoP. | 1,000 writes/sec per namespace; 60s eventual consistency on reads. | Rate limit windows use TTL-expiring keys (self-cleaning). Spend-sensitive buckets fail closed on KV errors; read-light buckets fail open. |
| **Workers AI** | Metered per token, Workers-native. | Embedding throughput (100 texts per batch). | KV embedding cache eliminates repeat calls. Batch embedding for all ingredients in a single AI call. |
| **Vectorize** | Distributed ANN index. Namespaced per org. | Parallel query concurrency limits. | Ingredient misses go through `findSimilarCargoBatch` with embeddings batched (≤100) and Vectorize queries capped at `VECTORIZE_QUERY_CONCURRENCY` (12) per chunk. |
| **AI Gateway** | Managed proxy with queuing, retry, caching, guardrails, spend limits. | Upstream Google AI Studio rate limits. | Centralized `callGemini` client with per-feature `cf-aig-*` headers. Credit system + KV rate limits. Async consumer failures refund credits via `failAiJobWithRefund`. |
| **R2** | S3-compatible, globally distributed. | Not a hot-path service. | Used only for exports and scan image storage. |
| **Stripe** | Stripe's infrastructure (99.999% SLA). | Webhook delivery latency. | KV idempotency ensures exactly-once processing. Timestamp validation rejects stale replays. |
| **Analytics Engine** | Account-scoped datasets; `writeDataPoint` is fire-and-forget. | Query quota / cardinality. | Main+MCP: `RATION_ANALYTICS` → `ration_ops` (503/429/queue/Gemini/credits/signup/credit_purchase). Copilot: `COPILOT_ANALYTICS` → `ration_copilot`. No PII in points. Sibling `monitor` queries these aggregates via the Analytics Engine SQL API. Launch SLOs in [`docs/fin/51`](docs/fin/51-reliability-and-async-jobs.md). Indexed JSON logs + sampled traces: [`docs/dev/logging.md`](docs/dev/logging.md). |

---

### 9.2 Rate Limiting Matrix

All rate limits use a **sliding window counter** algorithm implemented in [`app/lib/rate-limiter.server.ts`](app/lib/rate-limiter.server.ts). Limits are enforced globally via KV (not per-isolate). The L1 in-memory layer absorbs burst traffic within the same isolate within the same 5s window before touching KV.

**KV failure policy:** buckets with `failClosed: true` (AI spend / embedding / Vectorize) **deny** the request with a short `Retry-After` when KV get/put fails. Other buckets (including `status_poll`) still **fail open** so auth, polls, and ordinary mutations stay available during a KV incident.

| Endpoint | Identifier | Window | Max | Purpose |
|----------|------------|--------|-----|---------|
| `POST /api/scan` | userId | 60s | 20 | AI cost control (fail-closed) |
| `POST /api/meals/generate` | userId | 60s | 10 | AI cost control (fail-closed) |
| `POST /api/meals/import` | userId | 60s | 10 | AI cost control (fail-closed) |
| `POST /api/meal-plans/:id/plan-week` | userId | 60s | 5 | AI cost control (fail-closed) |
| Meal match (`meal_match`) | userId | 60s | 20 | Match / Vectorize cost (fail-closed) |
| Mobile hub (`hub_read`) | userId | 60s | 60 | Hub fan-out / match (fail-closed) |
| MCP supply sync (`mcp_supply_sync`) | userId/key | 60s | 8 | Supply rebuild (fail-closed) |
| Inventory batch (`inventory_batch`) | userId | 60s | 20 | Bulk cargo ingest (fail-closed) |
| `GET /api/search` | userId | 10s | 30 | Prevent D1 abuse (fail-open) |
| `POST /api/checkout` | userId | 60s | 10 | Payment spam prevention |
| `POST /api/groups/create` | userId | 60s | 5 | Spam prevention |
| `POST /api/groups/invitations/create` | userId | 60s | 10 | Invitation spam |
| `POST /api/groups/ownership/transfer` | userId | 60s | 5 | Ownership transfer abuse |
| Leave / remove member (`group_membership_exit`) | userId | 60s | 20 | Membership exit abuse |
| `POST /api/groups/credits/transfer` | userId | 60s | 10 | Transfer abuse |
| `POST /api/cargo/batch` | userId | 60s | 20 | Bulk write protection |
| `POST /api/user/purge` | userId | 300s | 1 | Destructive action guard |
| `POST /api/auth/*` | IP | 60s | 20 | Brute force protection |
| `GET /shared/:token` | IP | 60s | 60 | Public page abuse |
| `PATCH /api/shared/:token/items/:itemId` | IP | 60s | 30 | Public toggle abuse |
| `GET /api/v1/*/export` | orgId | 60s | 30 | API export throttle |
| `POST /api/v1/*/import` | orgId | 60s | 20 | API import throttle |
| Inventory mutations | userId | 60s | 60 | Write storm protection |
| Meal mutations | userId | 60s | 30 | Write storm protection |
| Supply list mutations | userId | 60s | 60 | Write storm protection (Hub Supply → Update list, REST) |
| `GET /api/mobile/v1/hub` | userId | 60s | 60 | `hub_read` — 10-way parallel fan-out per call; same tier class as `cargo_list`/`meal_list` |
| `GET /api/mobile/v1/supply` | userId | 60s | 60 | `supply_read` — read-only, same tier class as `cargo_list` |
| MCP `search_ingredients`, `match_meals` | orgId | 60s | 20 | AI cost `mcp_search` (fail-closed) |
| MCP read tools (list_inventory, get_supply_list, get_meal_plan, list_meals, get_expiring_items, get_kitchen_events, get_kitchen_stats, get_user_preferences, get_context, preview_inventory_import) | orgId | 60s | 30 | D1 read throttle (mcp_list) |
| MCP write tools | orgId | 60s | 15 | Mutation throttle (mcp_write) |
| MCP write tools, per-credential | apiKeyId / OAuth client | 60s | 15 | Compromised-key cap (`mcp_write_per_key`; includes `mcp_supply_sync`) |
| MCP `sync_supply_from_selected_meals` | orgId | 60s | 8 | Heavy sync (D1 + Vectorize); separate from mcp_write |
| Copilot WebSocket connect (`/copilot/*`) | userId | 60s | 20 | Connection abuse `copilot_connect` (fail-closed) |
| Copilot turns (inside Durable Object) | userId | 60s | 30 | Per-message throttle `copilot` (fail-closed) |
| Status poll (`status_poll`) | userId | 60s | 60 | Poll storm guard (fail-open — avoid false UI timeouts on KV outage) |
| `POST /api/automation/trigger` | userId | 60s | 10 | Automation abuse |

---

## 10. MCP Server

A separate Cloudflare Worker (`ration-mcp`) exposes the Ration pantry to AI agents via the **Model Context Protocol (MCP)**. It runs at `mcp.ration.mayutic.com` and shares all storage bindings with the main Worker.

**Authentication:** The MCP Worker accepts **OAuth 2.1 bearer tokens** (delegated user consent via Better Auth on the app domain) or **organization API keys** (`rtn_live_*`). OAuth access tokens last **1 hour** (refresh via `offline_access`) and are bound to a single household (`https://ration.mayutic.com/org` claim) with granular `mcp:*` scopes; the resource server validates signatures via JWKS (cached in KV for **10 minutes**, with a one-shot refetch on signing-key rotation), then re-checks org membership **and an active consent grant** on every request — so revoking a grant takes effect immediately rather than waiting out the token TTL. API keys use `authenticateMcp()` → `verifyApiKey()` with legacy `mcp` or fine-grained `mcp:*` scopes. Set `MCP_OAUTH_ENABLED=false` to disable OAuth and require API keys only.

**OAuth discovery (MCP 2025-06-18):** `GET /.well-known/oauth-protected-resource` on the MCP host advertises `authorization_servers`; clients complete browser login at `/oauth/sign-in`, household selection at `/oauth/select-org` (`oauth2Continue`), then consent at `/oauth/consent`. After sign-in, the browser resumes via native `/api/auth/oauth2/authorize`. Better Auth (`@better-auth/oauth-provider` 1.6.16+) holds authorization state via the signed `oauth_query`, session, and `ba_pl` postLogin marker; Ration adds a short-lived `ration_oauth_org_selected` cookie so multi-household users advance past the picker after Continue (stripped on fresh authorize). OIDC-compatible discovery aliases live at `/.well-known/openid-configuration` (+ `/api/auth` issuer-path variant). Dynamic client registration defaults to all granular `mcp:*` scopes; consent pre-checks read, with write scopes optional. Revoke grants in Hub → Settings → Developer → MCP. See [plans/oauth-flow-contract.md](plans/oauth-flow-contract.md).

**Agent-first onboarding (v1.3.8):** Agents can self-register without human signup via `POST /api/agent/auth` (`{ "type": "anonymous" }`), receiving a **full-write** pre-claim API key (`AGENT_API_KEY_SCOPES`) and a human claim URL. Tier 1 claim verifies email via OTP plus mandatory ToS acceptance (`/api/agent/auth/claim` + `/claim/complete`); claim transfers ownership (scopes unchanged) and merges stub org data when the email matches an existing user. Claim recovery: Option B slides `claimTokenExpiresAt` on each API/MCP auth; Option A reissues via `POST /api/agent/auth/claim/reissue` with the agent API key. Unclaimed idle kitchens purge after 180 days (cron). Discovery: [`/auth.md`](/auth.md) (retention table + recovery), WorkOS/isitagentready `agent_auth` block (`skill`, `register_uri`, `claim_uri`, `reissue_uri`, …), enriched app-domain PRM. Public connect landing: [`/connect`](/connect); claim UI: [`/connect/claim`](/connect/claim). Blog walkthrough: [/blog/agent-first-mcp-onboarding](/blog/agent-first-mcp-onboarding). Contract: [plans/agent-onboarding-contract.md](plans/agent-onboarding-contract.md).

**Why a new server instance per request?** MCP server state must be strictly isolated per request to prevent cross-request data leakage (analogous to the CVE consideration for stateful servers). `createMcpHandler` creates a fresh `McpServer` on every fetch.

**Code layout:** [`workers/mcp.ts`](workers/mcp.ts) is the Worker entry. Shared logic lives under [`app/lib/mcp/`](app/lib/mcp/): [`tool-runtime.ts`](app/lib/mcp/tool-runtime.ts) (`makeTool`, `registerMcpTool`, rate limits), domain modules in [`tools/`](app/lib/mcp/tools/) (`read`, `inventory`, `galley`, `manifest`, `supply`, `preferences`), [`transport.server.ts`](app/lib/mcp/transport.server.ts) (body/batch limits), and [`worker-response.server.ts`](app/lib/mcp/worker-response.server.ts) (500 sanitization, CORS). Org membership checks are centralized in [`org-membership.server.ts`](app/lib/org-membership.server.ts).

**Version:** MCP server identity (`McpServer` metadata, `get_context.versions.mcp`, server card) uses `MCP_SERVER_VERSION` from [`app/lib/version.ts`](app/lib/version.ts), which tracks `package.json` — bump both together on every release.

**Transport hardening:** POST bodies are capped at **4 MB**; JSON-RPC batches are capped at **10** requests (enforced even when `Content-Length` is absent). HTTP rate limiting keys on **`CF-Connecting-IP`** only (not spoofable `X-Forwarded-For`).

**Tool envelope:** Every tool returns one `text` content item containing a uniform JSON envelope. Success: `{ ok: true, tool, data, warnings?, meta? }`. Error: `{ ok: false, tool, error: { code, message, details?, retryAfter?, recoveryHint? } }`. Error codes include `rate_limited`, `invalid_input`, `validation_error`, `not_found`, `unauthorized`, `insufficient_scope`, `capacity_exceeded`, `conflict`, `idempotency_replay`, `internal_error`, `insufficient_cargo`, and `feature_disabled`. List tools support cursor pagination via `args.cursor` and `meta.nextCursor`. Model-facing MCP and Copilot results use a slim agent profile. No MCP tool can turn the supply list library on.

**Audit logging:** Every mutating tool call emits a structured `mcp_audit` log line with **redacted** identifiers (`organizationId`, `userId`, `apiKeyId`, `keyPrefix`, delegation subjects), plus `tool`, `outcome`, `durationMs`, and optional `errorCode` — for security review without logging raw IDs.

**Available tools (grouped by domain):**

| Tool | Type | Scope | Description | Rate Category |
|------|------|-------|-------------|---------------|
| `search_ingredients` | Read | `mcp:read` | Semantic pantry search (recall threshold 0.60). An exact pantry name (case-insensitive) always comes first, then pantry names containing every query word that agree (`contained_name`), then semantic hits; hits for deleted Cargo are skipped. Each hit includes `matchScore`, `reason` and `cookMatch` (true at ≥ 0.78 when the name agrees) | mcp_search (20/min) |
| `list_inventory` | Read | `mcp:read` | Cursor-paginated cargo list (default 100, max 200), `meta.nextCursor` for next page | mcp_list (30/min) |
| `get_cargo_item` | Read | `mcp:read` | One pantry item (name, quantity, unit, domain, tags, expiresAt, nutrition when present) | mcp_list (30/min) |
| `get_supply_list` | Read | `mcp:read` | Live Supply, cursor-paginated (default 50, max 100). Each row has `sourceCargoId` (or `null`). `sourceMeals` only when `includeSourceMeals` is true. Optional `listId` when the supply list library is on. No MCP tool can turn that library on. | mcp_list (30/min) |
| `list_supply_lists` | Read | `mcp:read` | Catalog of Live/Saved/Template/Archived lists. Flag-gated (`supply-multi-lists`). | mcp_list (30/min) |
| `get_meal_plan` | Read | `mcp:read` | Meal plan entries. `days` defaults to 7 (inclusive, max 14). Omitted `startDate` is today UTC. `status` is `planned` or `cooked` (household). `loggedByYou` is the caller's plate-up and is omitted without `mcp:nutrition:read`, `nutrition-manifest`, and intake consent | mcp_list (30/min) |
| `list_meals` | Read | `mcp:read` | Galley index. Ingredients omitted unless `includeIngredients` is true. Directions are on `get_meal`. | mcp_list (30/min) |
| `get_meal` | Read | `mcp:read` | One recipe by id, including directions, ingredients, and nutrition attributions. | mcp_list (30/min) |
| `match_meals` | Read | `mcp:read` | Meals cookable from pantry (strict or delta); compact `nutrition.perServing` + optional `maxEnergyKcal`. Meals with no required ingredients never rank (strict omits them; delta lists them last with `needsIngredients`). Additive `nutritionWarnings` | mcp_search (20/min) |
| `get_expiring_items` | Read | `mcp:read` | Items expiring within a given number of days (default 7) | mcp_list (30/min) |
| `get_kitchen_events` | Read | `mcp:read` | Flight Recorder timeline (filter by type/date; paginated, max 100) | mcp_list (30/min) |
| `get_kitchen_stats` | Read | `mcp:read` | Flight Recorder aggregates (7d/30d/90d/365d counts + top cooked meals) | mcp_list (30/min) |
| `get_user_preferences` | Read | `mcp:read` | Allergens, expiration alert days, theme, default unit mode | mcp_list (30/min) |
| `get_context` | Read | `mcp:read` | Returns org/key context, onboarding state, kitchen tier/usage/credits/lastActivityAt, capabilities, and suggested next actions | mcp_list (30/min) |
| `preview_inventory_import` | Write | `mcp:inventory:write` | Validates parsed receipt items, returns `previewToken` (15-min KV TTL) | mcp_write (15/min) |
| `apply_inventory_import` | Write | `mcp:inventory:write` | Applies a confirmed preview; idempotent via `idempotencyKey` (24h KV TTL). MCP: `destructiveHint` + `idempotentHint`. Copilot: chat confirmation by default; host Approve/Deny card when `copilot-confirm-scope` is on | mcp_write (15/min) |
| `preview_inventory_remove` | Write | `mcp:inventory:write` | Dry-run bulk Cargo deletes (2+); returns `previewToken` | mcp_write (15/min) |
| `apply_inventory_remove` | Write | `mcp:inventory:write` | Applies a confirmed remove preview; idempotent. MCP: `destructiveHint` + `idempotentHint`. Copilot: chat confirmation by default; host Approve/Deny card when `copilot-confirm-scope` is on | mcp_write (15/min) |
| `import_inventory_csv` | Write | `mcp:inventory:write` | Parse a CSV string and apply directly | mcp_write (15/min) |
| `add_cargo_item` | Write | `mcp:inventory:write` | Add a single pantry item, qty > 0 (skips embedding, no credit cost). Implausible nutrition is saved but flagged in `nutritionWarnings`. Prefer import for bulk. | mcp_write (15/min) |
| `update_cargo_item` | Write | `mcp:inventory:write` | Set absolute fields; quantity may be 0 (restock reminder; item kept) | mcp_write (15/min) |
| `adjust_cargo_item` | Write | `mcp:inventory:write` | Relative `delta` (e.g. -2); floors at 0; keeps the row. Exact name (case, accents and spacing ignored), the same words singular or plural, a single line with the same food name, or a semantic match at ≥ 0.78 whose name agrees and leads other agreeing matches by 0.03. Anything else returns candidates (highest score first) with a `reason` and does not change quantity. Pantry used/wasted only — personal eating uses `quick_eat_cargo` | mcp_write (15/min) |
| `remove_cargo_item` | Write | `mcp:inventory:write` | Permanently delete a pantry line (requires `confirm: true`; Copilot host Approve binds confirm) | mcp_write (15/min) |
| `create_meal` | Write | `mcp:galley:write` | Create a new Galley recipe (structured data) | mcp_write (15/min) |
| `update_meal` | Write | `mcp:galley:write` | Update any aspect of a Galley recipe | mcp_write (15/min) |
| `delete_meal` | Write | `mcp:galley:write` | Delete a recipe (requires `confirm: true`) | mcp_write (15/min) |
| `consume_meal` | Write | `mcp:galley:write` + `mcp:inventory:write` | Cook a meal and deduct ingredients | mcp_write (15/min) |
| `set_active_meals` | Write | `mcp:galley:write` | Set Galley active selection; host approval only when `syncSupply: true` | mcp_write (15/min) |
| `clear_active_meals` | Write | `mcp:galley:write` | Clear all active meal selections (requires `confirm: true`) | mcp_write (15/min) |
| `add_meal_plan_entry` | Write | `mcp:manifest:write` | Schedule a meal on a date/slot | mcp_write (15/min) |
| `commit_manifest_plan` | Write | `mcp:manifest:write` | Commit a confirmed multi-entry schedule (optionally sync supply) | mcp_write (15/min) |
| `update_meal_plan_entry` | Write | `mcp:manifest:write` | Patch date/slot/servings/notes/order; cannot edit consumed | mcp_write (15/min) |
| `remove_meal_plan_entry` | Write | `mcp:manifest:write` | Remove a meal plan entry by id | mcp_write (15/min) |
| `add_supply_item` | Write | `mcp:supply:write` | Add a line to Live Supply (optional `listId` for a saved list when the library is enabled; optional `cargoId` links it to a Cargo item so docking merges into that item) | mcp_write (15/min) |
| `update_supply_item` | Write | `mcp:supply:write` | Update a Live Supply line; quantity may be 0 (buy reminder). No note field. | mcp_write (15/min) |
| `remove_supply_item` | Write | `mcp:supply:write` | Remove item from the supply list | mcp_write (15/min) |
| `mark_supply_purchased_bulk` | Write | `mcp:supply:write` | Mark one or many supply items purchased/unpurchased | mcp_write (15/min) |
| `sync_supply_from_selected_meals` | Write | `mcp:supply:write` | Rebuild supply from manifest + Galley selections. Summary is net lines (new, removed, changed), not rows rewritten. `addedItems` aliases `newLines`. | mcp_supply_sync (8/min) |
| `complete_supply_list` | Write | `mcp:supply:write` + `mcp:inventory:write` | Dock purchased Live Supply items into Cargo with the dock merge rules and remove them from the list; reply `items[]` with `matchedBy` (`linked_item`, `exact_name`, `contained_name`, `similar_name`, or null for a new line) and `mergedInto {id, name}` or `created {id, name}`. Optional `itemIds` docks only those purchased lines (`skippedItemIds` lists the rest). One transaction; optional `operationKey` (else derived from `itemIds`) makes a retry return the first reply (`replayed: true`); new lines report `nutritionOutcome: pending` while USDA runs after the commit. Requires `confirm: true` | mcp_write (15/min) |
| `create_supply_list` | Write | `mcp:supply:write` | Create a Saved or Template list. Flag-gated. | mcp_write (15/min) |
| `duplicate_supply_list` | Write | `mcp:supply:write` | Duplicate a list into an independent Saved/Template copy. Flag-gated. | mcp_write (15/min) |
| `archive_supply_list` | Write | `mcp:supply:write` | Archive a Saved list. Flag-gated. | mcp_write (15/min) |
| `transfer_supply_items` | Write | `mcp:supply:write` | Copy or move items between lists. Flag-gated. | mcp_write (15/min) |
| `manage_supply_staples` | Write | `mcp:supply:write` | List, upsert, or delete kitchen staples. Flag-gated. | mcp_write (15/min) |
| `save_receipt_as_supply_list` | Write | `mcp:supply:write` | Save reviewed receipt lines as a Saved list (no second AI credit). Flag-gated. | mcp_write (15/min) |
| `update_user_preferences` | Write | `mcp:preferences:write` | Patch allergens, expiration alert days, theme | mcp_write (15/min) |
| `quick_eat_cargo` | Write | `mcp:inventory:write` + `mcp:manifest:write` + `mcp:nutrition:write` | Personal eat. Exact name (case, accents and spacing ignored), the same words singular or plural, or a semantic match at ≥ 0.78 whose name agrees and leads other agreeing matches by 0.03. Anything else returns candidates (highest score first) with a `reason` and does not eat or create. Otherwise creates a missing line. Flag off: Manifest snack and optional private intake. Flag on (`plan-fuel-actions`): deduct once and log Fuel, no provision and no snack | mcp_write (15/min) |

**Rate limits:** Read tools use `mcp_list` (30/min) or `mcp_search` (20/min). Write tools use `mcp_write` (15/min), except `sync_supply_from_selected_meals` which uses `mcp_supply_sync` (8/min) because it is heavier (D1 + Vectorize). A separate `mcp_write_per_key` (15/min per API key or OAuth client) caps **all mutation categories** including `mcp_supply_sync` from any single compromised credential. Writes do not consume **AI credits**. Hub Supply → Update list uses `grocery_mutation` (60/min per user); MCP sync is org-scoped and separate. Bulk recipe import remains `POST /api/v1/galley/import` (galley scope).

**Tests:** MCP security and behavior are covered by unit tests under `app/lib/mcp/__tests__/` (worker fetch, transport, scopes, auth, OAuth RS, delegation, tools). Run `bun run test:unit`.

**MCP resources & prompts:** The server also publishes static resources (`ration://units`, `ration://domains`, `ration://schemas/inventory-import`, `ration://capabilities`, connection guide) and prompts (`parse_receipt`, `plan_week`, `fit_remaining_macros`, `import_recipe_from_text`, `quick_eat_snack`) so agents can fetch canonical reference data and instruction templates without scraping documentation.

**No-credit default:** MCP tools are credit-free (rate-limited). Cargo writes set `skipVectorPhase: true` and backfill embeddings asynchronously so tool returns are not blocked. Billed Gemini jobs (Scan, URL import, Galley Generate, Plan Week) stay on native web/iOS only — not MCP or Copilot tools. Copilot fulfills “invent a meal / plan my week” with `create_meal` and `propose_manifest_plan` → `commit_manifest_plan`. Camera OCR scan and recipe URL extraction remain native deep-link flows (text receipt lists use preview/apply). The `get_credit_balance` tool was intentionally removed in favor of `get_billing_summary`.

**Integration example (OAuth — recommended):**

Paste the MCP URL into Cursor, Claude Desktop, ChatGPT desktop, or any client with OAuth 2.1 discovery. No config snippet required — the client discovers auth via the MCP server card and protected-resource metadata:

```
https://mcp.ration.mayutic.com/mcp
```

Complete browser sign-in, select your household, and approve scopes. Manage or revoke grants in **Hub → Settings → Developer → MCP**.

**Integration example (Advanced — API key, Cursor `~/.cursor/mcp.json`):**

```json
{
  "mcpServers": {
    "ration": {
      "url": "https://mcp.ration.mayutic.com/mcp",
      "headers": { "Authorization": "Bearer rtn_live_<your-key>" }
    }
  }
}
```

**Integration example (Advanced — mcp-remote bridge):**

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

Only `/mcp` requires authentication; discovery endpoints under `/.well-known/...` are intentionally public.

**Deploy (MCP OAuth):** Deploy the main `ration` worker first, then `ration-mcp`. After deploy, users with stuck grants should revoke in Developer → MCP and reconnect from the MCP client.

**Troubleshooting MCP connections:**

- **Browser shows "No authorization code received":** The MCP client callback opened without `?code=` — usually **Deny** was clicked, the flow expired (~10 minutes), or a stale browser tab was reused. Remove and re-add the MCP server in Cursor, then complete **sign-in → select household → Authorize** in one fresh tab. Prefer native URL config (`url` only) over `mcp-remote` when Cursor supports it.
- **Authorize does nothing (console `form-action` on `/oauth/consent`):** CSP `form-action 'self'` blocks the consent form's redirect to a client callback. `/oauth/return` finishes that hop with a script navigation. That covers `http://localhost` and `127.0.0.1` (mcp-remote, since v1.5.14), native schemes (`cursor://`, `warp://`, `vscode://`, `windsurf://`), and Cursor's hosted callbacks `https://www.cursor.com/agents/mcp/oauth/callback` and `https://cursor.com/agents/mcp/oauth/callback` when the URL contains an authorization code (v1.9.45). Since v1.13.4 the consent page submits to `/oauth/consent/submit` with fetch and navigates with `window.location.assign` to the server-built callback URL, so any https callback (for example `https://claude.ai/api/mcp/auth_callback`) works; native, loopback and Cursor-hosted callbacks still go through `/oauth/return`. Do not relax CSP.
- **OAuth authorization failed / reconnect loop:** Revoke the grant in Hub → Settings → Developer → MCP, remove and re-add the MCP server in your client, then complete **sign-in → select household → authorize** in a single browser tab within ~10 minutes. Ensure the client supports OAuth 2.1 / protected-resource discovery (`oauth2` on the server card).
- **Observability:** Production Worker logs emit structured `oauth_flow` events (`step`, `outcome`, `error_code`, `correlation_id`) and MCP RS `mcp_oauth_verify_failed` events — no tokens or `oauth_query` payloads.
- **ServerError / Connection closed (API key):** Ensure `Authorization` is exactly `Bearer ` + your full key (e.g. `Bearer rtn_live_xxxxx`).
- **Wrong key format:** The env var must be exactly `Bearer ` + your key. Do not pass the key alone.
- **Debug logging:** Add `--debug` to mcp-remote args; logs are written to `~/.mcp-auth/{server_hash}_debug.log`.

**Agent discovery endpoints:** The main Worker publishes RFC-style discovery surfaces so AI agents can find the REST API, MCP server, auth metadata, and markdown content without scraping the HTML UI.

| Path | Content Type | Purpose |
|------|--------------|---------|
| `/.well-known/api-catalog` | `application/linkset+json` | RFC 9727 API catalog with REST and MCP anchors. |
| `/api/openapi.json` | `application/vnd.oai.openapi+json` | OpenAPI 3.1 for agent auth, REST v1 import/export (Zod-derived JSON Schema). |
| `/.well-known/oauth-protected-resource` | `application/json` | MCP host: OAuth protected-resource metadata with authorization servers and `mcp:*` scopes. App domain metadata documents API-key auth for REST. |
| `/.well-known/oauth-authorization-server` | `application/json` | Better Auth OAuth 2.1 authorization-server metadata (issuer includes `/api/auth`). |
| `/.well-known/openid-configuration` | `application/json` | OIDC-compatible alias of the authorization-server metadata. |
| `/.well-known/mcp/server-card.json` | `application/json` | Older MCP server card with transport (auth: `oauth2`) and the `tools/list` fingerprint; since 1.13.0 it lists no tools (the live `tools/list` is the source of truth). |
| `/.well-known/ai-catalog.json` | `application/ai-catalog+json` | AI catalog (app and MCP host) with one entry, `urn:air:ration.mayutic.com:mcp:ration`, pointing at the SEP-2127 server card. |
| `/mcp/server-card` (MCP host) | `application/mcp-server-card+json` | SEP-2127 server card for `com.mayutic.ration/mcp`: name, version, description, icons and the streamable-HTTP remote. No tool list. |
| `/.well-known/apple-app-site-association` | `application/json` | Apple App Site Association for iOS Universal Links (auth handoff path `/auth/mobile-callback/open`). |
| `/.well-known/agent-skills/index.json` | `application/json` | Agent skills discovery index with SHA-256 digests. |
| `/.well-known/agent-skills/:skill/SKILL.md` | `text/markdown` | Individual agent skill instructions. |
| `/auth.md` | `text/markdown` | WorkOS/isitagentready agent registration discovery (Tier 0 anonymous + Tier 1 claim). H1 contains `auth.md`. |
| `/setup.md` | `text/markdown` | Short imperative agent setup. OAuth MCP, or one anonymous kitchen, then stop. |
| `/` and `/docs/api` with `Accept: text/markdown` | `text/markdown` | Markdown versions of the splash page and API docs for agents. |

The OAuth authorization-server metadata at `/.well-known/oauth-authorization-server` merges an **`agent_auth`** block (`skill`, `register_uri`, `claim_uri`, `identity_types_supported`, `anonymous.credential_types_supported`) alongside standard RFC 8414 fields. App-domain PRM links to `/auth.md` via `agent_auth`.

**DNS-AID (DNS discovery):** Production publishes [DNS for AI Discovery](https://datatracker.ietf.org/doc/html/draft-mozleywilliams-dnsop-dnsaid) HTTPS records in the **`mayutic.com`** Cloudflare zone (authoritative DNS). DNSSEC is enabled in Cloudflare with the DS record at the AWS registrar. Records: `_index._agents.ration.mayutic.com` → `ration.mayutic.com`, `_mcp._agents.ration.mayutic.com` → `mcp.ration.mayutic.com` (priority `1`, `alpn="h2,http/1.1"`, port `443`). Verify with `dig -t TYPE65 _mcp._agents.ration.mayutic.com @1.1.1.1 +dnssec`. HTTP discovery (Link headers, api-catalog, MCP card) remains primary; DNS-AID complements it for validating resolvers.

The MCP server now supports OAuth 2.1, so Better Auth publishes real authorization-server metadata at `/.well-known/oauth-authorization-server` (issuer `https://<app-domain>/api/auth`, including the `/api/auth` basePath). The issuer identifier embedded in the JWT `iss` claim therefore also includes `/api/auth`; the MCP resource server must verify tokens against that exact issuer (not the bare origin) while fetching JWKS from `<issuer>/jwks`. The public REST API continues to authenticate with Ration API keys.

---

## 11. Public REST API (v1)

Ration exposes a programmatic REST API for external integrations, authenticated with API keys. Keys are created and managed at `/hub/settings` and are scoped to specific capabilities.

**Authentication:** Include the key as either `Authorization: Bearer rtn_live_...` or `X-Api-Key: rtn_live_...`. All v1 endpoints enforce scope requirements and per-org rate limits.

**Key scopes:**

| Scope | Grants access to |
|-------|-----------------|
| `inventory` | `GET /api/v1/inventory/export`, `POST /api/v1/inventory/import` |
| `galley` | `GET /api/v1/galley/export`, `POST /api/v1/galley/import` |
| `supply` | `GET /api/v1/supply/export` |
| `mcp` | All MCP Worker tools (legacy/full access) |
| `mcp:read` | All MCP read tools (no mutation) |
| `mcp:inventory:write` | MCP cargo writes + receipt import |
| `mcp:galley:write` | MCP recipe and meal-selection writes |
| `mcp:manifest:write` | MCP meal-plan writes |
| `mcp:supply:write` | MCP supply list writes |
| `mcp:preferences:write` | MCP `update_user_preferences` |

**Endpoints:**

| Method | Path | Scope | Description |
|--------|------|-------|-------------|
| `GET` | `/api/v1/inventory/export` | `inventory` | Export all cargo as CSV |
| `POST` | `/api/v1/inventory/import` | `inventory` | Bulk import cargo from CSV body (max 500 rows, ≤1MB) |
| `GET` | `/api/v1/galley/export` | `galley` | Export full recipe library as JSON (`GalleyManifestSchema`) |
| `POST` | `/api/v1/galley/import` | `galley` | Import recipes from JSON manifest (≤1MB) |
| `GET` | `/api/v1/supply/export` | `supply` | Export active supply list as CSV |

**Key security model:** Keys use the format `rtn_live_<32 hex chars>`. Only the SHA-256 hash is stored in D1. The raw key is shown exactly once at creation. Lookups use a prefix index (first 17 chars) then constant-time comparison. On successful use, `lastUsedAt` is updated via `ctx.waitUntil` (non-blocking — does not add latency to the response).

### 11.1 Mobile REST API (v1)

Bearer-authenticated REST surface for the **iOS app** at `/api/mobile/v1/*`. Web hub routes (`/api/*` with cookies) are unchanged.

**Authentication:** `Authorization: Bearer <access_jwt>`. Obtain tokens via a **PKCE-protected** magic link: the app generates a `code_verifier`, sends its S256 `codeChallenge` (`POST /api/mobile/v1/auth/magic-link { email, codeChallenge, intent, tosAccepted? }`) → email → continue page (POST verify) → `/auth/mobile-callback?client=ios&pending=...` → Universal Link handoff → `POST /api/mobile/v1/auth/token` with `grantType: authorization_code` **and `codeVerifier`** (server verifies `S256(verifier)`, rejecting a mismatch with `invalid_grant`). Refresh with `grantType: refresh_token`. PKCE binds the one-time code to the originating app so a hijacked `ration://` redirect cannot be redeemed. Magic-link **Sign In** rejects unknown emails with `404 account_not_found` before sending mail. Social auth (`POST /api/mobile/v1/auth/social`) uses the same `404 account_not_found` contract on Sign In (D1 email pre-check, then Better Auth `signup_disabled` / `USER_NOT_FOUND` mapped to 404 — never 401 for unknown users) so App Store **1.3.x** can switch to Create Account. Sign Up requires `tosAccepted: true` and may create an account; Sign In never auto-provisions. **`DELETE /api/mobile/v1/account`** and **`DELETE /api/mobile/v1/auth/session`** use user-only JWT auth (no active-org membership required) so account deletion and sign-out work even when the access token references a stale group.

**Minimum iOS version:** `workers/app.ts` returns **426** `{ code: "upgrade_required", error, minimumVersion, appStoreUrl }` for any `/api/mobile/v1/*` request whose `X-Ration-Client: ios/<version>` is below the `IOS_MIN_SUPPORTED_VERSION` wrangler var (`app/lib/mobile/minimum-version.server.ts`). `session`, `settings`, `client-flags`, `account`, and `auth/*` stay reachable so an old build can start, sign out, and delete its account. iOS ≥ 1.5.11 swaps the whole UI for **Update Ration** with **Open the App Store**; older builds show the server message in place of each tab's content. Raise the var only after the newer build is Ready for Sale.

**OpenAPI:** [`GET /api/openapi/mobile-v1.json`](/api/openapi/mobile-v1.json)

**Representative endpoints:**

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/api/mobile/v1/auth/magic-link` | Request sign-in email |
| `POST` | `/api/mobile/v1/auth/token` | Exchange code or refresh token |
| `DELETE` | `/api/mobile/v1/auth/session` | Revoke all mobile refresh tokens |
| `GET` | `/api/mobile/v1/session` | User, org, credits, org `tier` + personal `accountTier`, `aiCosts` |
| `GET` | `/api/mobile/v1/hub` | Widget grid data + resolved layout |
| `GET` / `POST` | `/api/mobile/v1/cargo` | Paginated inventory / create item |
| `GET` | `/api/mobile/v1/cargo/tags` | Distinct cargo tag slugs (filter picker; org registry) |
| `GET` / `POST` | `/api/mobile/v1/tags` | List org tags with usage counts / create tag |
| `PATCH` / `DELETE` | `/api/mobile/v1/tags/:id` | Update or delete registry tag |
| `POST` | `/api/mobile/v1/tags/:id/merge` | Merge tag into target |
| `GET` | `/api/mobile/v1/cargo/tag-index` | Cargo name→tag index (supply filter) |
| `GET` / `PATCH` / `DELETE` | `/api/mobile/v1/cargo/:id` | Cargo detail / update / delete |
| `POST` | `/api/mobile/v1/cargo/batch` | Batch add cargo (scan confirm) |
| `GET` | `/api/mobile/v1/search` | Cargo keyword search |
| `GET` / `PATCH` | `/api/mobile/v1/settings` | User preferences, AI consent, hub layout |
| `DELETE` | `/api/mobile/v1/account` | Permanently delete account |
| `GET` / `POST` | `/api/mobile/v1/manifest` | Meal plan week / add entry |
| `POST` | `/api/mobile/v1/manifest/consume` | Consume planned entries |
| `POST` | `/api/undo` | Reverse cook, manifest consume, or private intake within 5s (session; intake tokens are D1-backed) |
| `POST` | `/api/mobile/v1/undo` | Reverse cook, manifest consume, or private intake within 5s (intake tokens are D1-backed) |
| `POST` | `/api/mobile/v1/manifest/plan-week` | AI plan week (3 credits) |
| `GET` | `/api/mobile/v1/manifest/plan-week/:requestId` | Poll plan-week job |
| `POST` | `/api/mobile/v1/manifest/bulk` | Bulk add plan entries |
| `DELETE` | `/api/mobile/v1/manifest/entries/:entryId` | Remove manifest entry |
| `GET` | `/api/mobile/v1/groups/members` | List active group members |
| `POST` | `/api/mobile/v1/groups` | Create group (`{ name }`; slug auto-generated) |
| `PATCH` | `/api/mobile/v1/organization/profile` | Rename active group display name (`{ name }`, owner/admin) |
| `GET` | `/api/mobile/v1/orgs` | List user groups (user-only auth; org recovery) |
| `POST` | `/api/mobile/v1/orgs/:id/activate` | Switch active group (user-only auth; org recovery) |
| `POST` | `/api/mobile/v1/groups/delete` | Delete group (owner; `{ organizationId, acknowledgeCreditForfeit? }`). Positive remaining credits require `acknowledgeCreditForfeit: true` (credits are forfeited, not refunded); returns remaining `organizations` |
| `POST` | `/api/mobile/v1/groups/invitations/create` | Create invite link (owner/admin, Crew tier) |
| `PATCH` | `/api/mobile/v1/groups/members/:memberId/role` | Change member role (`{ role: "admin" \| "member" }`) |
| `DELETE` | `/api/mobile/v1/groups/members/:memberId` | Owner removes a non-owner member |
| `POST` | `/api/mobile/v1/groups/leave` | Non-owner leaves active group; returns remaining `organizations` |
| `POST` | `/api/mobile/v1/groups/ownership/transfer` | Transfer group ownership (`{ newOwnerMemberId }`) |
| `POST` | `/api/mobile/v1/groups/credits/transfer` | Transfer credits between orgs (source owner, dest member) |
| `GET` / `POST` | `/api/mobile/v1/meals` | List/create meals |
| `POST` | `/api/mobile/v1/provisions` | Create provision (single-item snack/staple) |
| `POST` | `/api/mobile/v1/cargo/:id/promote` | Add Cargo item to Galley using the cargo quantity and unit |
| `POST` | `/api/mobile/v1/cargo/:id/quick-eat` | Quick Eat snack (Manifest + best-effort deduct + optional intake). Flag off only |
| `POST` | `/api/mobile/v1/cargo/:id/add-to-fuel` | Flag-on Fuel deduct-once-and-log. No provision, no Manifest snack. Bearer for iOS and the widget; session cookie for web |
| `POST` | `/api/mobile/v1/cargo/:id/nutrition/refresh` | USDA-only nutrition rematch for cargo detail (persist or clear) |
| `GET` / `PATCH` / `DELETE` | `/api/mobile/v1/meals/:id` | Meal detail / update / delete |
| `GET` | `/api/mobile/v1/meals/tags` | Distinct meal tags |
| `GET` | `/api/mobile/v1/meals/match` | Match meals to cargo (optional `q` name filter) |
| `POST` | `/api/mobile/v1/meals/generate` | AI meal ideas (2 credits) |
| `GET` | `/api/mobile/v1/meals/generate/:requestId` | Poll generate job |
| `POST` | `/api/mobile/v1/meals/import` | Recipe import URL / social / photo (3 credits) |
| `GET` | `/api/mobile/v1/meals/import/:requestId` | Poll import job |
| `POST` | `/api/mobile/v1/meals/import/confirm` | Confirm imported recipe |
| `POST` | `/api/mobile/v1/meals/:id/cook` | Cook meal (deduct cargo) |
| `POST` | `/api/mobile/v1/meals/:id/toggle-active` | Toggle meal for supply sync (optional `{ servings }` body) |
| `GET` | `/api/mobile/v1/billing/status` | Personal entitlements, `accountTier` / `organizationTier`, purchase eligibility, credits |
| `POST` | `/api/mobile/v1/scan` | Multipart receipt upload |
| `GET` | `/api/mobile/v1/supply` | Live supply list + items |
| `GET` / `POST` | `/api/mobile/v1/supply/lists` | List catalog / create a saved list (`supply-multi-lists`) |
| `GET` / `PUT` / `DELETE` | `/api/mobile/v1/supply/lists/:listId` | Saved list detail / update / delete; `.../items`, `.../bulk-add`, `.../barcode`, `.../complete` (Live only) |
| `POST` | `/api/mobile/v1/supply/lists/:listId/:action` | `copy-to-live`, `undo-add-to-live`, `duplicate`, `archive`, `reset-purchased`, `transfer`, `operations` |
| `POST` | `/api/mobile/v1/supply/lists/from-receipt` | Save reviewed receipt lines as a saved list (no second AI credit) |
| `GET` | `/api/mobile/v1/nutrition/macros?from&to` | Macros page: daily averages, previous period, per-day rows, intake notes (≤ 93 days) |
| `GET` | `/api/mobile/v1/widgets/home?date=&tag=` | Home Screen widget snapshot. `date` is the device-local `YYYY-MM-DD`. Optional `tag` limits Eat to one food-domain cargo tag slug; Supply and Today ignore it. Kcal and macros are omitted without goals and intake consent. |
| `POST` / `DELETE` | `/api/mobile/v1/supply/items` / `.../:id` | Add / remove supply items; `POST .../:id` snoozes item (`{ duration: "24h" \| "3d" \| "1w" }`) |
| `GET` / `DELETE` | `/api/mobile/v1/supply/snoozes` / `.../:snoozeId` | List active snoozes / unsnooze |
| `GET` | `/api/mobile/v1/hub` | Hub widgets; `latestSupplyList` includes `itemCount`, `uncheckedCount`, `purchasedCount` before sliced `items`. Aggregates are coerced to Ints; a malformed optional widget is omitted without zeroing the rest of Hub. |
| `GET` / `POST` | `/api/mobile/v1/manifest` | Meal plan week / add entry. Entries serialize ISO timestamps + numeric macros/`personalIntake` for iOS Codable. |
| `POST` | `/api/mobile/v1/supply/sync` | Rebuild supply from selected meals |
| `POST` | `/api/mobile/v1/supply/complete` | Dock purchased items to cargo |
| `GET` / `POST` / `DELETE` | `/api/mobile/v1/manifest/share` | Share state / create / revoke manifest link (Crew) |
| `GET` / `POST` / `DELETE` | `/api/mobile/v1/supply/share` | Share state / create / revoke supply link (Crew) |
| `POST` | `/api/mobile/v1/user/avatar` | Multipart profile avatar upload (≤2MB, JPEG/PNG/WebP) |
| `POST` | `/api/mobile/v1/organization/avatar` | Multipart group logo upload (owner/admin, ≤2MB) |

`GET /api/organization/avatar/:orgId` accepts **cookie session or mobile Bearer** (membership required).

**PWA (web):** `public/manifest.webmanifest` and a shell-only service worker (`public/sw.js`) support Add to Home Screen on mobile browsers without the native app.

**Native iOS client:** A SwiftUI app consuming this API lives in [`ios/`](ios/README.md). Home Screen widgets — **Supply** (small / medium / large + Lock Screen), **Eat** and **Today** (small / medium / large) — show Live Supply, one-tap Eat for count units, and a read-only Today glance via `GET /api/mobile/v1/widgets/home`. Requests below `IOS_MIN_SUPPORTED_VERSION` get **426** `upgrade_required`; 1.5.x shows a full-screen **Update Ration** view with **Open the App Store** (see [`ios/README.md`](ios/README.md)). Tabs: Hub, Cargo, Galley, Manifest, Supply. Global chrome: org switcher (avatar + credits), profile avatar, per-page filter sheet, conditional offline/stale sync indicator, and icon-only bottom FAB menus (v1.4.5). Hub uses customizable widget grid with layout presets, per-widget Configure (item count / day span / stats density), and filters (`GET /hub`, shared `hubLayout` with web). Galley renders structured recipe steps; AI flows use single-screen intro+input. Manifest week navigation uses fetch-then-commit with an edge rocker, toolbar Today, and a native graphical calendar jump sheet (tap the range label; `nutrition-manifest`); hub widgets push cargo/meal detail on the Hub navigation stack. Features include PKCE auth, onboarding, AI consent gating, org-scoped offline snapshots, supply sync/dock, scan-to-cargo confirm, profile/group image uploads, Crew-gated manifest & supply share links, cargo detail with connected meals, Galley meal ingredient-availability + servings scaler, dietary-restriction warning indicators on Galley list/detail (client-side match against `user.settings.allergens`, same keyword map as web), and RevenueCat subscriptions + credit packs. Auth handoff uses **Universal Links** (`applinks:ration.mayutic.com` → `/auth/mobile-callback/open`) with the `ration://` custom scheme as a PKCE-bound fallback; the AASA is served at [`/.well-known/apple-app-site-association`](app/routes/well-known.apple-app-site-association.ts). App Review notes: [`plans/app-review-notes.md`](plans/app-review-notes.md).

**Feature enablement (AI + Macro Tracking):** Gated by Flagship `feature-enablement-consent` (default off). When on, product UX uses two toggles — **AI Features** (`aiConsentAt` + Copilot auto-deduct) and **Macro Tracking** (grants nutrition purposes `goals` / `intake` / `agent_processing`). Collected during onboarding (web + iOS) and managed in Settings → Feature enablement (`GET`/`POST /api/privacy/features` and mobile twin). Server gates: web AI consent only when the flag is on (`requireWebAIConsentIfEnabled`); mobile keeps `requireMobileAIConsent`; nutrition asserts unchanged. Withdraw/erase remain available; inline goals/Eat consent UI removed when using Feature enablement.

**Forced-logout full wipe (v1.4.9):** A forced sign-out (401 from an expired/revoked refresh token, handled in `APIClient.swift` and `AuthManager.bootstrap()`) now runs the exact same full wipe as the explicit "Sign out" action, via `AuthManager.onSignedOut`, wired once in `AppEnvironment.init()`: `SnapshotStore.clearAll()` (offline pantry/meal snapshots), `BillingManager.logOut()`, `SessionStore.clear()` (in-memory session + AI-consent cache), and `AuthImageLoader.clearAll()` (cached authenticated images). This closes a shared-device cross-account data leakage gap — previously a forced logout left offline snapshots and cached images on disk for the next person signing in on the same device to read. `signOutLocal()` also deletes any orphaned PKCE verifier from Keychain on every sign-out (bundled fix, closes an abandoned-magic-link Keychain leak).

### 11.2 RevenueCat billing (setup & safe rollout)

Cross-platform entitlements use **RevenueCat** as the product/subscriber authority. Ration materializes `user.tier` and org credits from **RevenueCat webhook events** when fulfillment is enabled. Until then, **Stripe webhooks remain authoritative** (no behavior change for existing subscribers).

#### Step 1 — Create the RevenueCat project

1. Sign in at [app.revenuecat.com](https://app.revenuecat.com).
2. **Create project** → name it `Ration` (or match your App Store app name).
3. Note your **Project ID** (Settings → General).

#### Step 2 — Connect App Store Connect (iOS)

1. RevenueCat → **Apps** → **+ New** → **Apple App Store**.
2. Link your App Store Connect app (Bundle ID: `com.mayutic.ration` or your production ID).
3. Upload **In-App Purchase Key** (.p8) from App Store Connect → Users and Access → Integrations → In-App Purchase.
4. Enter **Issuer ID** and **Key ID** from Apple.

#### Step 3 — Connect Stripe (two different places in RevenueCat)

RevenueCat has **two** Stripe integrations. Ration uses **your own** embedded Stripe Checkout on `/hub/pricing`, so you need the **Stripe app** (`strp_` key) — **not** the Web Billing `rcb_` key.

##### 3a — Account-level Stripe link (one-time)

1. RevenueCat → **Account settings** (avatar, top-left) → **Connect Stripe**
2. In Stripe: install **RevenueCat** from the [Stripe App Marketplace](https://marketplace.stripe.com/apps/revenuecat)
3. In the Stripe app → **Sign in with RevenueCat**
4. Confirm the account appears connected in RevenueCat account settings

This alone does **not** produce `REVENUECAT_STRIPE_PUBLIC_API_KEY`.

##### 3b — Add a **Stripe app** inside your Ration **project** (this is the key you need)

Ration syncs via `POST /v1/receipts` ([track external purchases](https://www.revenuecat.com/docs/web/integrations/stripe/track-external-purchases)). That uses the **Stripe app public key** (`strp_…`), created when you add Stripe under **Apps & providers** — not when you create a **Web** billing config.

1. Open your **Ration** project in RevenueCat
2. **Apps & providers** (left sidebar) → **+ New** / **New app configuration**
3. Choose **Stripe** (not “Web Billing”, not “Apple”)
4. Name it e.g. `Ration Web (Stripe)`
5. Open that app → copy **App public API key** (prefix **`strp_`**) → `REVENUECAT_STRIPE_PUBLIC_API_KEY`

| You set up… | Key you see | Used for Ration Worker? |
|-------------|-------------|-------------------------|
| Account → Connect Stripe only | (none) | No |
| Project → **Web** → Stripe config | `rcb_` / `rcb_sb_` | **No** — RC-hosted checkout |
| Project → **Apps & providers** → **Stripe app** | **`strp_`** | **Yes** |

If you only created a **Web** Stripe configuration, add a **Stripe app** under **Apps & providers**.

##### 3c — Stripe → RevenueCat server notifications (recommended)

On the **same Stripe app** (3b):

1. Stripe app settings → **Webhook configuration** → copy RevenueCat’s **Stripe Webhook Endpoint**
2. [Stripe Dashboard → Webhooks](https://dashboard.stripe.com/webhooks) → **Add endpoint** → paste URL
3. Events only: `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `checkout.session.completed`, `invoice.updated`, `charge.refunded`
4. Copy Stripe signing secret → RevenueCat Stripe app → **Stripe Webhook Secret**
5. Enable **Track new purchases from server-to-server notifications**
6. **App User ID** metadata field: **`app_user_id`**

**Not the same as** Ration’s webhook `https://ration.mayutic.com/api/webhook/revenuecat` (Step 6) — that is RevenueCat → Ration.

#### Step 4 — Define entitlements & products (catalog lives in RC)

Create in RevenueCat dashboard — **not in Ration code**:

| RevenueCat entitlement | Meaning in Ration |
|------------------------|-------------------|
| `crew_member` | `user.tier = crew_member` |

| RevenueCat product ID | Type | Grants | Attach stores |
|-----------------------|------|--------|---------------|
| `crew_monthly` | Subscription | `crew_member` | Stripe Price + App Store sub |
| `crew_annual_1yr` | Subscription | `crew_member` (no included credits) | App Store annual SKU (ASC); RC may also alias `crew_annual` |
| `credits_s` | Consumable | 12 credits | Stripe + App Store |
| `credits_m` | Consumable | 65 credits | Stripe + App Store |
| `credits_l` | Consumable | 165 credits | Stripe + App Store |
| `credits_xl` | Consumable | 550 credits | Stripe + App Store |

Map each RC product to the matching Stripe Price ID and App Store product ID in the RC product editor.

#### Step 5 — Stripe server notifications → RevenueCat

1. RevenueCat → Stripe app → **Server Notifications** → enable.
2. Set **App User ID detection** to read metadata field **`app_user_id`** (fallback: `userId` — Ration sends both).
3. Ensure metadata is on **both** Checkout Session and Subscription (Ration checkout already sets this).

Alternatively, configure Stripe Dashboard → Webhooks to forward to RevenueCat per [RC Stripe docs](https://www.revenuecat.com/docs/platform-resources/server-notifications/stripe-server-notifications).

#### Step 6 — RevenueCat webhook → Ration Worker

1. RevenueCat → **Integrations** → **Webhooks** → **+ New**.
2. **URL:** `https://ration.mayutic.com/api/webhook/revenuecat` (use your production hostname).
3. **Authorization:** generate a strong random secret (e.g. `openssl rand -hex 32`). This becomes `REVENUECAT_WEBHOOK_SECRET`.
4. Enable events: `INITIAL_PURCHASE`, `RENEWAL`, `CANCELLATION`, `EXPIRATION`, `NON_RENEWING_PURCHASE`, `UNCANCELLATION`, `PRODUCT_CHANGE`.
5. Send a test event; expect `200 OK` after secrets are deployed.

#### Step 7 — Cloudflare secrets

```bash
# Subscriber API (Project Settings → API keys → Secret key)
wrangler secret put REVENUECAT_API_KEY

# Stripe app public key (Stripe app in RC dashboard)
wrangler secret put REVENUECAT_STRIPE_PUBLIC_API_KEY

# Same value you configured as Bearer token in RC webhook
wrangler secret put REVENUECAT_WEBHOOK_SECRET

# DO NOT set until backfill + sandbox verification complete:
# wrangler secret put REVENUECAT_FULFILLMENT_ENABLED
# Enter: true
```

Add to local `.dev.vars` for testing:

```env
REVENUECAT_API_KEY=sk_...
REVENUECAT_STRIPE_PUBLIC_API_KEY=sk_...
REVENUECAT_WEBHOOK_SECRET=whsec_...
# REVENUECAT_FULFILLMENT_ENABLED=true
```

#### Step 8 — Deploy (phase 1: additive, safe)

1. Deploy Worker **v1.3.34+** with secrets above.
2. Leave `REVENUECAT_FULFILLMENT_ENABLED` **unset** — Stripe still grants tier/credits; RC webhooks are acknowledged only; Stripe events sync to RC in the background.
3. Confirm existing subscribers still have Crew Member on web.

#### Step 9 — Backfill existing Stripe subscribers

```bash
STRIPE_SECRET_KEY=sk_live_... \
REVENUECAT_STRIPE_PUBLIC_API_KEY=sk_... \
bun run scripts/revenuecat-backfill-stripe.ts
```

This posts each active Stripe subscription to RevenueCat with `app_user_id = user.id` so iOS `Purchases.logIn(userId)` sees entitlements without re-purchase.

#### Step 10 — Verify in sandbox

1. Sandbox Apple purchase → RC webhook → (with fulfillment off) check RC dashboard subscriber has `crew_member`.
2. Stripe test checkout → confirm RC subscriber updates.
3. `GET /api/mobile/v1/billing/status` with Bearer token → personal `entitlements.crew_member.active` (not household-only access) plus `accountTier` / `organizationTier`.

#### Step 11 — Enable RevenueCat fulfillment

```bash
wrangler secret put REVENUECAT_FULFILLMENT_ENABLED
# Enter: true
```

When enabled:

- **RevenueCat webhooks** become the **sole** tier/credit grant path (idempotency key: `rc:{event.id}`).
- **Stripe webhooks** only **sync** purchases to RC (no duplicate tier/credit grants).
- Purchase guards **fail closed** if RC API is unreachable (checkout returns 503).

#### Identity rule (critical)

`app_user_id` in RevenueCat **must equal** Ration `user.id`:

- iOS: `Purchases.logIn(user.id)` after auth
- Stripe: checkout metadata `app_user_id` + `userId`
- Same user on web and iOS shares one `crew_member` entitlement

#### Credit-pack organization routing

RevenueCat credit-pack webhooks (`NON_RENEWING_PURCHASE`) credit an organization, not a user. Resolution order (each candidate must be a current membership):

1. RevenueCat subscriber attribute `organization_id` (iOS active group; also set on Stripe → RC sync from checkout metadata)
2. KV `billing:lastActiveOrg:{userId}` (mobile token issue/refresh and web checkout)
3. Most recent non-expired web session with `active_organization_id`
4. First owner membership, else any membership

#### Cross-store subscription management (iOS)

- App Store–managed Crew: iOS shows Apple’s manage-subscriptions sheet.
- Stripe/web-managed Crew: iOS shows plain informational copy pointing users to `ration.mayutic.com` → Settings (no external purchase link). When RevenueCat has no store on the entitlement but D1 has `stripeCustomerId`, the API reports `management.store: "stripe"` so older app builds also hide the empty Apple sheet.
- Active Stripe Crew blocks a second App Store Crew purchase (`canPurchaseSubscription: false`).

#### API reference

| Endpoint | Auth | Purpose |
|----------|------|---------|
| `POST /api/webhook/revenuecat` | Bearer `REVENUECAT_WEBHOOK_SECRET` | RC → Ration fulfillment |
| `GET /api/mobile/v1/billing/status` | Bearer JWT | Personal entitlements + purchase eligibility (`accountTier` vs `organizationTier`) |
| `POST /api/checkout` | Cookie session | Stripe checkout (guarded) |

OpenAPI: [`GET /api/openapi/mobile-v1.json`](/api/openapi/mobile-v1.json) includes `MobileBillingStatus`.

---

## 12. Testing

The test suite uses **Vitest** with co-located `__tests__/` directories. The `AI` binding, `DB`, `KV`, `VECTORIZE`, and `R2` are all stubbed via `app/test/helpers/mock-env.ts` — no real Cloudflare bindings are required to run unit tests.

**Run tests:**

```bash
bun run test:unit     # Vitest unit tests
bun run test:e2e      # Playwright E2E (starts dev server)
bun run test:e2e:ui   # Playwright UI mode
bun run test:e2e:headed # Playwright headed (visible browser)
bun run test:e2e:report # Open last HTML report
bun run test:mcp-e2e  # MCP e2e: real JSON-RPC against the MCP worker in Miniflare (no secrets)
bun run typecheck     # cf-typegen + react-router typegen + tsc -b
bun run verify:admin-d1 # Smoke-test admin D1 queries against remote ration-db
bun run grant-admin -- user@example.com # Set user.is_admin on remote ration-db
bun run lint          # Biome v2 lint check
bun run lint:fix      # Biome v2 auto-fix
```

**Vitest startup errors (`Cannot find package .../esbuild/lib/main.js` or similar):** Usually a corrupted or incomplete `node_modules` tree. `pretest:unit` runs [`scripts/verify-test-deps.ts`](scripts/verify-test-deps.ts) before Vitest. If tests still fail to start, see [Dependency install issues](#dependency-install-issues) below.

**E2E testing:** After upgrading `@playwright/test`, run `bunx playwright install` (or `bunx playwright install chromium`) so browser binaries match the installed version; otherwise tests fail with “Executable doesn't exist”. Playwright uses `bun run dev:local` (local D1/KV/R2, fast startup). `pretest:e2e` and `bun run db:migrate:local` run [`scripts/e2e-prep-local.ts`](scripts/e2e-prep-local.ts), which applies `drizzle/*.sql` through Miniflare D1 (same persist path as `wrangler dev`) and auto-resets corrupted state (`SQLITE_IOERR`); manual recovery: `bun run db:reset:local`. This avoids the wrangler CLI `d1 migrations apply --local` confirm prompt, which hangs in non-interactive TTY wrappers. If a dev server is already running on port 5173, Playwright reuses it. Dev Login (`dev@ration.app`). Auth state saved in `e2e/.auth/user.json`. Public smoke tests run without auth state; journeys reuse the saved authenticated session. To scale local runs, set workers explicitly (for example `PLAYWRIGHT_WORKERS=4 bun run test:e2e`). Fixtures: `e2e/fixtures/avatar.png`, `e2e/fixtures/sample-scan.png`. Scan tests mock the API to avoid AI/credits. **Stability:** use `CI=true bun run test:e2e` to match CI retries/reporter, and `bun x playwright test --repeat-each=3` to hunt flakes. Spec inventory and triage notes live in [`plans/e2e-review.md`](plans/e2e-review.md). Magic-link UI tests mock **POST** `/api/auth/sign-in/magic-link` (Better Auth 1.6), not a `magic-link/send` path.

**MCP e2e testing:** `bun run test:mcp-e2e` bundles the `ration-mcp` worker, runs it in Miniflare with local D1/KV/R2 (migrations applied, one seeded kitchen, a test API key), and calls each covered tool over JSON-RPC. Every reply is checked for ISO dates, no internal ids, and a size budget. CI runs it as the `mcp-e2e` merge request job. Design and how to add a tool case: [docs/dev/mcp-e2e.md](docs/dev/mcp-e2e.md).

**What is tested:**

| Category | Location | Examples |
|----------|----------|---------|
| Core lib utilities | `app/lib/__tests__/` | `rate-limiter` (incl. `hub_read`/`supply_read` tiers), `ledger`, `capacity`, `vector`, `matching`, `query-utils`, `error-handler`, `api-key`, `idempotency`, `supply-pagination` |
| Zod schemas | `app/lib/schemas/__tests__/` | `scan`, `meal`, `supply`, `week-plan`, `manifest`, `units`, `recipe-import`, `api-import` |
| Mobile route logic | `app/lib/mobile/__tests__/`, `app/routes/api/mobile/__tests__/` | `ai-consent.server`, `hub.server`, `v1.hub`, `v1.supply`, `v1.meals.match` |
| Native iOS | `ios/RationTests/` | XCTest suite, run via `bun run ios:check`; includes `AuthManagerSignOutTests`, `AppEnvironmentForcedLogoutWipeTests`, `AIConsentGateSymmetryTests` |

**What is not tested (by design):**
- React components — UI layer, deferred to a separate initiative
- Route loaders/actions with full D1/KV/Vectorize dependencies — integration tier, deferred
- Config files, constants, type-only files

**Test conventions:**
- Time-dependent logic injects `now` as a parameter; tests use `vi.useFakeTimers()` + `vi.setSystemTime()`
- Mock bindings from `app/test/helpers/mock-env.ts` replace all Cloudflare runtime APIs (`vi.fn()` stubs)
- Shared data shapes use factories from `app/test/helpers/fixtures.ts`
- Prefer `toBe()` / `toEqual()` over `toBeTruthy()`. Test boundary conditions, not just happy paths

**Definition of done:** A change is not complete until `bun run test:unit`, `bun run typecheck`, and `bun run lint` all pass without errors.

---

## 13. Local Development & Deployment

### Dependency install issues

Symptoms: `bun install` fails in postinstall, or `bun run test:unit` fails at startup with `MODULE_NOT_FOUND` for packages such as **esbuild**, **undici**, or **obug** (often `Cannot find module './lib/dispatcher/client'` from undici).

This usually means `node_modules` is corrupted or incomplete.

**Recovery:**

```bash
rm -rf node_modules
bun install --ignore-scripts
bun run cf-typegen
bun run test:unit
```

`postinstall` runs [`scripts/postinstall.ts`](scripts/postinstall.ts): it skips `cf-typegen` with recovery instructions if Wrangler dependencies are incomplete (so install can still finish), and runs `wrangler types --include-runtime=false` when the tree is healthy. That still writes Env bindings. It skips the workerd runtime fetch, which exits 1 on Bun with `getaddrinfo ENOTFOUND dummy.invalid`. `pretest:unit` runs [`scripts/verify-test-deps.ts`](scripts/verify-test-deps.ts) before Vitest.

### Local dev server

| Command | Config | Bindings |
|---------|--------|----------|
| `bun run dev:local` | [`wrangler.local.jsonc`](wrangler.local.jsonc) via `RATION_DEV_MODE=local` | Local Miniflare (D1/KV/R2/queues). AI and Vectorize are unavailable — use `dev:remote` for scan/semantic search. |
| `bun run dev:remote` | [`wrangler.dev.jsonc`](wrangler.dev.jsonc) | Remote Cloudflare resources (`remote: true` on D1/KV/R2/AI/Vectorize). |
| `bun run dev:copilot` | [`wrangler.copilot.jsonc`](wrangler.copilot.jsonc) | Remote D1/KV/R2/AI/Vectorize/AI Search bindings for the Think Durable Object worker. |

`dev:local` sets `remoteBindings: false` in [`vite.config.ts`](vite.config.ts) so Wrangler does not open an edge-preview proxy (required for remote AI). Do **not** set `CLOUDFLARE_ENV=local` for local dev — the Cloudflare Vite plugin maps that variable to `wrangler --env local`, which expects an `env.local` section and duplicates binding config.

### Merge-request pipeline

GitLab runs [`.gitlab-ci.yml`](.gitlab-ci.yml) on merge requests only. One install (`bun install --frozen-lockfile --ignore-scripts`) plus a checksummed Node.js 22.23.5 linux-x64 binary is shared by `lint`, `typecheck`, `unit`, `flag-check`, and `e2e`. `lint` applies Biome's safe fixes in the job workspace, then runs `biome check .`. `typecheck` runs `wrangler types` on that Node (runtime types included), then `react-router typegen` and `tsc -b`. `unit` runs Vitest on Node. `e2e` prepares local D1 with Bun and starts the dev server with Node when `CI=true`, because Miniflare's workerd dispatcher is a real DNS lookup under Bun. A push to `main` does not start this pipeline and does not deploy from it. Workers Builds deploys `ration`, `ration-mcp`, and `ration-copilot`. Xcode Cloud builds iOS.

### Cloudflare Workers Builds

All three Workers share this repo and `package.json`. Configure build commands in the Cloudflare dashboard (Workers Builds has no repo-side config file):

**Main HTTP worker (`ration`, [`wrangler.jsonc`](wrangler.jsonc)):**

```bash
bun install --frozen-lockfile && bun run build && bunx wrangler deploy
```

**MCP worker (`ration-mcp`, [`wrangler.mcp.jsonc`](wrangler.mcp.jsonc)):**

```bash
bun install --frozen-lockfile && bunx wrangler deploy --config wrangler.mcp.jsonc
```

Before deploy (or when billing tools need cross-store subscription data), set the RevenueCat secret on the MCP worker (per-Worker; does not inherit from `ration`):

```bash
wrangler secret put REVENUECAT_API_KEY --config wrangler.mcp.jsonc
```

**Copilot worker (`ration-copilot`, [`wrangler.copilot.jsonc`](wrangler.copilot.jsonc)):**

```bash
bun install --frozen-lockfile && bunx wrangler deploy --config wrangler.copilot.jsonc
```

Set RevenueCat on the Copilot worker for live `get_billing_summary` store and management URLs:

```bash
wrangler secret put REVENUECAT_API_KEY --config wrangler.copilot.jsonc
```

`ration-copilot` already requires `BETTER_AUTH_SECRET` (see [`wrangler.copilot.jsonc`](wrangler.copilot.jsonc)). `STRIPE_SECRET_KEY` stays on the main `ration` worker only.

`postinstall` runs [`scripts/postinstall.ts`](scripts/postinstall.ts) (cf-typegen via `wrangler types` when dependencies are intact). The MCP and Copilot workers do not need `bun run build` — Wrangler bundles `workers/mcp.ts` and `workers/copilot.ts` directly.

### 13.1 Feature flags (Flagship)

Gradual rollouts use [Cloudflare Flagship](https://developers.cloudflare.com/flagship/) via the `env.FLAGS` Worker binding. Flag keys live in [`app/lib/feature-flags/registry.ts`](app/lib/feature-flags/registry.ts); values are toggled in the Cloudflare dashboard.

**Trunk-based solo ship:** push to `main` deploys via Workers Builds. Prefer **local-first** verification (Miniflare / Vitest / local D1); use `bun run dev:remote` only when AI, Vectorize, live Flagship, email, or Stripe test webhooks require it. Do not rely on per-MR Cloudflare preview environments for D1/billing — Preview URLs do not isolate bindings by default. Dogfood on production by enabling Flagship for your `userId` only after push.

- **Developer guide:** [`docs/dev/feature-flags.md`](docs/dev/feature-flags.md)
- **Add a flag to a feature:** `/add-feature-flag` Cursor command
- **Full local review → flag gate → test → commit/push:** `/long-commit` Cursor command (requires Flagship for user-visible work; ships flags **off**)
- **Validate registry:** `bun run flag:check`
- **Setup:** Flagship apps `ration` (production) and `ration-dev` (local/remote dev) are wired in `wrangler.jsonc`, `wrangler.dev.jsonc`, `wrangler.local.jsonc`, and `wrangler.copilot.jsonc`; run `bun run cf-typegen` after changing `app_id`

**AI ops kill switches** (permanent; registry default off / fail closed): `ai-import-url` (parent), `ai-import-web`, `ai-import-social`, `ai-import-photo`, `ai-scan-receipt`, `ai-dock-from-receipt`, `ai-generate-meal`, `ai-plan-week`. Server asserts **403** `FEATURE_DISABLED` before credit debit. Web + iOS hide entry points via `clientFlags` (mobile: `GET /api/mobile/v1/session`). All eight are always on for iOS ≥ 1.5.0, so the iOS kill path is `FEATURE_FLAG_OVERRIDES` (`{"ai-scan-receipt":false}` turns it off for every platform); Flagship still decides web, MCP, and 1.4.x. For already-live AI, create Flagship flags with default **ON** before deploy; emergency kill via dashboard or `FEATURE_FLAG_OVERRIDES`. See [`docs/dev/feature-flags.md`](docs/dev/feature-flags.md) § AI ops kill switches.

**Nutrition flags** (F0 spine; registry default off): `nutrition-engine`, `nutrition-ai-estimate`, `nutrition-manifest`, `nutrition-goals`, `nutrition-cook-log-split`, `nutrition-async-recompute`, `nutrition-intake-notes` (`clientKey: nutritionIntakeNotes`). Bind `NUTRITION_DB` to `ration-nutrition` / `ration-nutrition-dev`. Local smoke seed: `bun run db:nutrition:seed:local` (`nutrition-db/schema.sql` + `nutrition-db/seed-minimal.sql`) — **never** promote the smoke seed to production/reviewers. Verified Foundation + SR Legacy (+ optional FNDDS) import: pin `nutrition-db/releases/current.json`, then `bun run db:nutrition:import:generate` (remote apply requires archive SHA pins; promote via binding change). After food rows exist, apply curated aliases with `bun run db:nutrition:alias:remote`. Matcher/KV keys are versioned by dataset snapshot + matcher (`1.4.0`); automated name matches are quality `high`, never `verified`. Main D1 stores cargo/meal snapshots plus `ingredient_nutrition_match`, `nutrition_consent`, `nutrition_goal`, `nutrition_intake` (optional private `notes` ≤280), request-level `nutrition_operation`, value-free `nutrition_access_audit`, and the `nutrition_recompute_job` outbox/lease ledger. Migrations `0045_*`–`0051_*` add release-hardening columns, indexes, ledgers, consent-withdrawal idempotency, stable committed operation results, durable intake-undo consumption, user-scoped operation keys, one open goal, deletion-safe recompute context, and intake notes; they are operator-applied before hardening code is enabled. Operator order: [nutrition-rollout.md](docs/dev/nutrition-rollout.md).

**Nutrition APIs:** `GET|POST /api/privacy/nutrition` and mobile `GET|POST /api/mobile/v1/privacy/nutrition` expose the user-global, versioned consent ledger and grant/withdraw/erase actions even while nutrition flags are off. Goal and Eat writes reject embedded consent booleans/timestamps and require active purpose consent; goals/intake rows retain the consent-row ID. `GET /api/nutrition/summary?from=&to=` reads private totals; `GET|POST|PATCH|DELETE /api/nutrition/goals` manages goals when enabled; mobile mirrors under `/api/mobile/v1/nutrition/*`. The canonical `NutritionService` owns scope, consent, flag, tenant, idempotency, conflict, audit, undo, and response semantics. Request-level UUID operation keys plus per-item keys make 1–50 item Eat/clear batches atomic and replayable; operation rows retain commit-time authoritative day totals and summaryGeneratedAt so later writes cannot change a replayed response. Intake undoTokens are the operationId and are consumed atomically in D1 (`undone_at`) within the same five-second window as cook/consume tokens; stale undo returns `409 undo_conflict`. `DELETE` goal/intake routes require `operationKey` in the query (or `Idempotency-Key`). When `nutrition-cook-log-split` is on, `POST /api/meal-plans/:id/entries/cook` is shared Cook and `POST|DELETE /api/meal-plans/:id/entries/:entryId/intake` is private Eat. Legacy Manifest Consume never creates personal intake, regardless of legacy `portions` or `logNutrition` payloads. MCP/Copilot nutrition access requires the narrow OAuth scope plus active underlying-purpose and `agent_processing` consent. Intake retention (~13 months) and completed/failed recompute-job retention run on the daily 03:00 D1 hygiene chain (bounded DELETEs). A 5-minute sweeper recovers missed nutrition recompute queue wakes (25 keys); queue `retry_delay` owns the hot path (`max_concurrency` 2). `POST /api/nutrition/resolve` and its mobile mirror propose nutrition snapshots when enabled.

**App Review login** (`app-review-login` / `appReviewLogin`): Flagship-gated email+password for the pre-seeded `app-review@mayutic.com` account. Default **off**. Enable only during App Store / TestFlight / web review windows; disable afterward (no redeploy). On web, the flag is evaluated with `buildWebFlagContext`. Sign In shows Password only when that flag is on and the typed email is the review address; `POST /auth/review-login` then sets a Better Auth session cookie. The field stays hidden for every other account and whenever the flag is off. iOS 1.5.x reveals Password whenever that email is typed; the server still refuses `POST /api/mobile/v1/auth/review-login` unless the flag is on for the mobile context, and that route still issues mobile JWTs. `GET /api/mobile/v1/client-flags` stays only for 1.4.31, which reads it before showing Password; remove it once `IOS_MIN_SUPPORTED_VERSION` is at least 1.5.11. Seed (local-only, gitignored): `bun scripts/seed-account/seed-app-review-demo.ts --remote`. Secrets: `APP_REVIEW_DEMO_EMAIL`, `APP_REVIEW_DEMO_PASSWORD`, `APP_REVIEW_DEMO_USER_ID`. Full checklist: [`plans/app-review-notes.md`](plans/app-review-notes.md).

**Manual deploy (local):**

```bash
bun run db:migrate:prod   # run before schema-dependent releases
bun run deploy            # main worker
bun run deploy:mcp        # MCP worker
bun run deploy:copilot    # Copilot worker
```

---

## 14. Ration Copilot

A dedicated Cloudflare Worker (`ration-copilot`) powers the first-party **Ask Ration** assistant on web and iOS. It runs at `copilot.ration.mayutic.com`, shares D1/KV/R2/Vectorize with the main Worker, and uses a **Project Think** Durable Object (`ProjectThinkAgent`) for persistent multi-turn streaming. Copilot reuses the MCP tool runtime for kitchen mutations and adds Copilot-only tools for docs retrieval and billing.

**Clients:** Web — hub header **Ask Ration** → [`AskPanel`](app/components/support/AskPanel.tsx). iOS 26+ — [`AskView`](ios/Ration/Features/Ask/AskView.swift) sheet with native growing composer, scroll, and dock layout. Assistant replies use [Textual](https://github.com/gonzalezreal/textual) `StructuredText` (structured markdown + native text selection). Both support explicit **Stop**, **Fast / Deep** model presets, collapsed-by-default **thinking** disclosure, and local session persistence keyed by organization.

**Send (web v1.13.7, iOS 1.7.1, #40):** Send commits on the tap. The composer clears, the user bubble appears with a short fade and a small move up (fade only under Reduce Motion / `prefers-reduced-motion`), iOS plays a light haptic, and the thinking state shows before the token request, the WebSocket open, the socket write and the session save. If the send fails before it reaches the socket, the bubble is removed and the text goes back into the composer only if the composer is still empty. When the AI consent sheet or a billing block (Crew allowance, credits, session limit) is about to stop the send, the draft is left as typed. Helpers: [`optimistic-send.ts`](app/lib/copilot/optimistic-send.ts) (web), `CopilotComposerSendPolicy` and `CopilotMessageEntrance` (iOS).

**Session resume:** Closing the Ask UI (web sheet X or iOS sheet dismiss) **backgrounds** the conversation — cancels any in-flight turn, drops the WebSocket (iOS also discards the socket client so resume cannot reuse a poisoned event stream), and keeps the transcript + `conversationId` for up to **20 minutes** of idle. Reopening or sending within that window reconnects and resumes. After idle expiry, the next open starts a fresh chat. On iOS, sending from the **collapsed dock** (sheet closed) with an existing transcript **starts a new conversation**; sends from the open sheet continue the same thread.

**Session token meter:** Cumulative tokens for the chat are persisted on the KV conversation charge (`totalTokens`) and in Think `configure()` state so Durable Object hibernation cannot reset the bar. Clients also snapshot usage locally and apply non-decreasing merges on `session_usage_update`. The worker rebroadcasts usage on WebSocket connect.

**Version:** Copilot worker identity uses `COPILOT_SERVER_VERSION` from [`app/lib/version.ts`](app/lib/version.ts), which tracks `package.json` — bump both together on every release.

### 14.1 Connection and turn lifecycle

```mermaid
sequenceDiagram
    participant Client as Web / iOS client
    participant Ration as ration worker
    participant Copilot as ration-copilot worker
    participant DO as ProjectThinkAgent (DO)
    participant KV as RATION_KV
    participant D1 as D1

    Client->>Ration: GET /api/copilot/status (or /api/mobile/v1/copilot/status)
    Ration->>KV: allowance, auto-deduct consent, onboarding state
    Ration->>D1: credit balance
    Ration-->>Client: tier, allowance, credits, session limits

    alt Web client
        Client->>Ration: POST /api/copilot/token
        Ration->>KV: store 60s handshake token (single-use)
        Ration-->>Client: { token, expiresAt }
    end

    Client->>Copilot: WebSocket wss://copilot.ration.mayutic.com/copilot/{conversationId}
    Note over Client,Copilot: Web: ?handshakeToken=… · iOS: Authorization Bearer mobile JWT

    Copilot->>Copilot: authenticateCopilot + ration-copilot flag
    Copilot->>KV: copilot_connect rate limit
    Copilot->>KV: ensureCopilotConversationOpen (allowance / credits / onboarding)
    Copilot->>DO: routeAgentRequest → /agents/project-think/{org}:{user}:{tier}:{conversationId}

    loop Multi-turn chat
        Client->>DO: user message (+ optional modelPreset)
        DO->>DO: beforeTurn — intent guard, native hints, rate limit, session caps
        DO->>D1: MCP tools via shared tool-runtime (Vectorize on search)
        DO->>KV: reconcile token usage → credit brackets
        DO-->>Client: stream text, reasoning, tool events, approvals, session_usage_update
    end
```

**WebSocket URL:** `wss://copilot.ration.mayutic.com/copilot/{conversationId}` (override locally with `VITE_COPILOT_WS_URL`). Conversation IDs match `/^[A-Za-z0-9_-]{1,80}$/`; clients default to `default`.

**Durable Object identity:** Agent name `{organizationId}:{userId}:{tier}:{conversationId}` (URL-encoded). The Worker routes via `routeAgentRequest` to `/agents/project-think/…` — the path segment must match the `PROJECT_THINK` binding name (`project-think`), not the class name.

### 14.2 Authentication

| Client | Handshake | Validation |
|--------|-----------|------------|
| **Web** | `POST /api/copilot/token` → single-use KV token (60s TTL) passed as `?handshakeToken=` on WebSocket upgrade | [`consumeCopilotWebSessionToken`](app/lib/copilot/web-session-token.server.ts) |
| **iOS** | Mobile access JWT in `Authorization: Bearer` | [`verifyMobileAccessToken`](app/lib/mobile/token.server.ts) + org membership |
| **Fallback (web)** | Better Auth session cookies on WebSocket upgrade | [`authenticateCopilot`](app/lib/copilot/auth.server.ts) → active org membership |

CORS allows trusted origins only (`https://ration.mayutic.com`, local dev hosts, `BETTER_AUTH_URL`). The `ration-copilot` Flagship flag must be enabled or the Worker returns **404** (fail closed).

### 14.3 Code layout

| Path | Role |
|------|------|
| [`workers/copilot.ts`](workers/copilot.ts) | Worker entry, `ProjectThinkAgent` Think hooks, WebSocket routing |
| [`wrangler.copilot.jsonc`](wrangler.copilot.jsonc) | Bindings, `copilot.ration.mayutic.com` route, DO migration |
| [`app/lib/copilot/`](app/lib/copilot/) | Auth, billing gate, tools, system prompt, session usage, client helpers |
| [`app/lib/copilot/tools.server.ts`](app/lib/copilot/tools.server.ts) | Wraps shared MCP defs + `search_docs` → AI SDK tools |
| [`app/lib/mcp/tool-runtime.ts`](app/lib/mcp/tool-runtime.ts) | Shared `runTool`, rate limits, approval metadata, audit |
| [`app/components/support/AskPanel.tsx`](app/components/support/AskPanel.tsx) | Web UI — socket, approvals, session meter, presets |
| [`ios/Ration/Features/Ask/`](ios/Ration/Features/Ask/) | Native Ask UI, WebSocket client, scroll/dock policies |

### 14.4 Model, presets, and inference

- **Model:** hardcoded `google/gemini-3.7-flash` via **AI Gateway** `ration-gateway` (Think `LanguageModel` from [`model.server.ts`](app/lib/copilot/model.server.ts); the Copilot worker `AI` binding is transport only — there is no separate AI Gateway binding). Copilot forces `transport: "gateway"` so requests use **google-ai-studio BYOK** (the stored Google key, same as scan) — not the catalog `env.AI.run` path, which bills prepaid Unified Billing credits and fails with `Insufficient balance` when the gateway has none. The google plugin parses native `generateContent` (required for `thinkingConfig` / thoughts); openai stays registered as a run-path safety net. Kill switch is Flagship `ration-copilot` (404). Missing `AI_GATEWAY_ID` fails closed.
- **Presets** ([`model-profiles.ts`](app/lib/copilot/model-profiles.ts)):

| Preset | thinkingLevel | maxSteps | maxOutputTokens | stall | Use case |
|--------|---------------|----------|-----------------|-------|----------|
| **Fast** (default) | `low` | 8 | 8192 | 45s | Quick answers, lower token use |
| **Deep** | `high` | 16 | 16384 | 90s | Multi-step planning |

Fast/Deep use the same Gemini 3.7 Flash model. `providerOptions.google.thinkingConfig` sets `thinkingLevel` and `includeThoughts: true`. Think `sendReasoning: true` on **Ask and onboarding** streams `reasoning-*` frames into the Show thinking UI. Temperature / topP are omitted (Gemini 3+). Temporal context (today's UTC date) is appended each turn via [`formatCopilotTemporalContextAppend`](app/lib/agent/temporal-context.server.ts).

**System prompt:** [`getCopilotSystemPrompt`](app/lib/copilot/system-prompt.server.ts) — kitchen scope only, declines code/general knowledge, mandates `search_docs` for product questions, remaining-macros + Quick Eat workflows, URL/scan native redirects only, expired-is-expired expiry guidance, bulk import/remove rules (≥2 items), and post-mutation action reporting. Copilot kitchen tools are credit-free; the Ask conversation meter is the only Copilot charge.

### 14.5 Tools

Copilot exposes **shared MCP tools** through the shared tool runtime (including purpose-built `propose_manifest_plan` / `commit_manifest_plan` / `set_active_meals` / `mark_supply_purchased_bulk` / `preview_inventory_remove` / `apply_inventory_remove`, nutrition Cook/Eat tools `cook_manifest_entries` / `log_manifest_intake` / `clear_manifest_intake` / `list_nutrition_intakes` / `get_nutrition_summary` / `set_nutrition_goal` / `clear_nutrition_goal` / `quick_eat_cargo`), and Copilot-only `search_docs`. There are **no** billed Gemini tools on Copilot (`start_generate_meal` / `start_plan_week` were removed). Invent a meal with `create_meal`; fill a week with `propose_manifest_plan` → `commit_manifest_plan`. Each turn uses **intent-scoped `activeTools`** ([`active-tools.server.ts`](app/lib/copilot/active-tools.server.ts)) so only relevant write domains are enabled (`create_meal` and `propose_manifest_plan` stay in the core set; calorie/kcal/macro/nutrition/goal/ate/tonight/eat keywords unlock nutrition tools; multi-domain turns open nutrition hands too).

**Flagship:** Copilot product flags (nutrition, Quick Eat, native scan/import kill switches) inherit the Ask client's identity — iOS Ask evaluates as `ios` + marketing version from `X-Ration-Client`; web Ask evaluates as `web` + `APP_VERSION`. External MCP stays `mcp` + `APP_VERSION`. `agentSurface` remains `copilot` for kitchen-event source.

| Tool | Source | Purpose |
|------|--------|---------|
| `search_docs` | Copilot-only | Hybrid AI Search over `ration-docs` (`docs/fin`, `content/blog`, `docs/dev`, `docs/legal`, root `README.md`) |
| `get_billing_summary` | Shared MCP | Live tier, credits, renewal, store/management URLs |
| `get_expired_items` | Shared MCP | All expired pantry lines (before today UTC); no lookback wall by default. `meta.expiredTotal` is the all-time count. |
| `get_nutrition_summary` | Shared MCP | Personal UTC-day totals plus additive `vsGoal` remaining/overage (defaults to today) |
| `quick_eat_cargo` | Shared MCP | Personal eat — exact name (case, accents and spacing ignored), the same words singular or plural, or a semantic match at ≥ 0.78 whose name agrees and leads other agreeing matches by 0.03; anything else asks. Flag off creates cargo, a Manifest snack, and optional intake. Flag on logs Fuel and does not insert a snack |

**Expiry semantics:** expired = `expiresAt` calendar date before today (UTC). `get_expiring_items` is the future window only (today onward). Per-item `status` (`expired`/`today`/`soon`) is display nuance, never a filter.

MCP scopes granted to Copilot: `mcp:read`, `mcp:inventory:write`, `mcp:galley:write`, `mcp:manifest:write`, `mcp:supply:write`, `mcp:preferences:write`, `mcp:nutrition:read`, `mcp:nutrition:write`. Tool calls inherit MCP rate categories (`mcp_list`, `mcp_search`, `mcp_write`, `mcp_supply_sync`) keyed on the synthetic credential `copilot:{userId}`.

**Not available as camera/URL tools in Copilot:** Receipt image scan and recipe URL import (including Instagram, TikTok, YouTube, and bare `https://` pastes) remain hard-blocked (use native Scan / Galley Import, or text → `preview_inventory_import` / MCP `create_meal` from extracted text). Credit-free scheduling uses `propose_manifest_plan` → `commit_manifest_plan`. Native Galley Generate / Manifest Plan Week stay on web/iOS HTTP only. See [§14.6 Intent guards](#146-intent-guards-and-native-feature-hints).

**Destructive / high-impact tools:** AI SDK `needsApproval` mirrors MCP for single deletes, one-shot CSV import, clearing selections, completing Supply, and insufficient-cargo overrides. When approval is required, the stream emits `tool-approval-request` and web/iOS show an Approve/Confirm card (tool name on the card); chat “Yes” is not a substitute for that host card. After Approve, clients keep the turn open until the autoContinue summary arrives (ignore pause-stream finish/done). Preview→`apply_inventory_import` / `apply_inventory_remove` do **not** use a second host approval card — chat confirmation of the preview is the consent step. `set_active_meals` only requires host approval when `syncSupply: true`. With the `copilot-confirm-scope` flag on (default off), Copilot calls the apply tool in the same turn as the preview and the host Approve/Deny card is the consent step; after a successful preview, Cargo/Manifest write tools stay in scope for 15 minutes so a short reply like “yes” can still apply. With `copilot-recovery-tuning` on (default off), a stalled live turn gets one retry within 60s, 429/5xx errors are retried, and the last step must answer in text. See [docs/architecture/copilot-turn.md](docs/architecture/copilot-turn.md).

### 14.6 Intent guards and native feature hints

```mermaid
flowchart TD
    UserMsg["User message"]
    Onboarding{"Onboarding briefing mode?"}
    Blocked{"detectBlockedCopilotIntent"}
    Tools["Full tool loop"]

    UserMsg --> Onboarding
    Onboarding -->|yes| Briefing["Tools disabled — single welcome response"]
    Onboarding -->|no| Blocked
    Blocked -->|scan / import_url| Block["Tools disabled — deep link to native Scan or Galley Import"]
    Blocked -->|no| Tools
```

- **Hard blocks** ([`intent-guard.server.ts`](app/lib/copilot/intent-guard.server.ts)): scan/OCR and recipe URL import (bare HTTPS, Instagram/TikTok/YouTube, social recipe phrasing) — emits `blocked_feature` with `ration://` deep links. These cannot continue in chat; `activeTools` is empty that turn.
- **No billed-AI upsell:** invent recipes with `create_meal`; plan a week with `propose_manifest_plan` → `commit_manifest_plan`. Scan and URL import remain the only native redirects.
- **Deflection metric:** zero-tool actionable turns emit `copilot_deflection` via Analytics Engine ([`deflection.server.ts`](app/lib/copilot/deflection.server.ts)).

### 14.7 Billing and conversation gate

Billing is **per conversation**, not per message. Constants live in [`constants.ts`](app/lib/copilot/constants.ts); gate logic in [`gate.server.ts`](app/lib/copilot/gate.server.ts).

| Rule | Value |
|------|-------|
| Crew daily allowance | **1** free conversation per org per UTC day (KV `copilot:allowance:{orgId}`) |
| Free tier allowance | **0** — first conversation charges credits |
| Floor cost | **1** credit (`AI_COSTS.COPILOT_TURN`) preauthorized at open |
| Token reconciliation | **1 credit per 20,000 tokens** (linear, minimum 1 per chat) |
| Session token cap | **256,000** tokens — billing hard stop, start new chat (max **13** credits/chat at 1/20k) |
| Session message cap | **240** messages |
| Session idle TTL | **20 minutes** on KV conversation charge records and client session snapshots |
| Cumulative token meter | Persisted on KV charge + Think config; restored on DO wake / client reconnect |
| Crew after allowance | Requires **auto-deduct consent** (`POST /api/copilot/consent`) or returns **402** `copilot_consent_required` |

Usage reconciles after each agent step (`onStepFinish`), persisting cumulative `totalTokens` alongside credit brackets. Insufficient credits mid-conversation sets `billingBlocked` — further tool calls are blocked and the user must add credits and start a new chat.

**Status API** (`GET /api/copilot/status`, `GET /api/mobile/v1/copilot/status`): returns `freeConversationsRemaining`, `allowanceResetAt`, `creditBalance`, `autoDeductConsent`, `conversationFloorCost`, `sessionIdleMs`, `tokensPerCredit`, `sessionMaxTokens`, and iOS onboarding briefing eligibility.

### 14.8 Client session persistence

- **Web:** [`session-storage.client.ts`](app/lib/copilot/session-storage.client.ts) — `sessionStorage` keyed by org (conversationId, messages, model preset, session usage), hydrated on open, pruned after `sessionIdleMs`. Close/X backgrounds without refreshing idle activity.
- **iOS:** Ask snapshots include optional `sessionUsage`; dock-new-chat and resume policies live in [`CopilotSessionPolicies.swift`](ios/Ration/Features/Ask/CopilotSessionPolicies.swift). Onboarding briefing uses server-enforced two-turn mode (`copilot-onboarding-free` flag, always on for iOS ≥ 1.5.0; Fast preset, intro allows `search_docs`, seed allows `add_cargo_item`).
- **Continuation:** [`continuation.ts`](app/lib/copilot/continuation.ts) — copy transcript / draft follow-up prompts.
- **Lifecycle helpers:** [`session-lifecycle.client.ts`](app/lib/copilot/session-lifecycle.client.ts) — background-on-close, resume window, dock-new-chat policy (shared with iOS semantics).

WebSocket event types consumed by clients include streamed messages, `session_usage_update`, `session_limit_warning` (soft at 50% tokens / 30 messages; urgent at 85% / 36 messages), `blocked_feature`, tool approval requests, and structured errors (`rate_limited`, `insufficient_credits`, `session_limit_reached`, `onboarding_briefing_exhausted`).

### 14.9 AI Search (docs grounding)

Copilot grounds product answers through Cloudflare **AI Search** — not custom embeddings in app code. The `search_docs` tool queries instance `ration-docs` (R2-backed, shared `ration-copilot-docs` bucket for `docs/fin`, `content/blog`, `docs/dev`, `docs/legal`, and root `README.md`). Setup, sync jobs, and verification commands: [`docs/dev/copilot-ai-search.md`](docs/dev/copilot-ai-search.md).

### 14.10 Telemetry, purge, and GDPR

- **Analytics Engine:** `COPILOT_ANALYTICS` dataset (`ration_copilot` / `ration_copilot_dev`) — events include `conversation_open`, `tool_start`/`tool_end`, `usage_reconciled`, `blocked_feature`, onboarding briefing lifecycle. Indexed by redacted org id.
- **User deletion:** [`purge.server.ts`](app/lib/copilot/purge.server.ts) — lists KV conversation indexes, POSTs `/internal/purge` on each Durable Object (authenticated via `COPILOT_PURGE_SECRET` or `BETTER_AUTH_SECRET` fallback), clears allowance/auto-deduct keys. Called from [`user-purge.server.ts`](app/lib/user-purge.server.ts).

### 14.11 API routes (main Worker)

| Route | Method | Purpose |
|-------|--------|---------|
| `/api/copilot/status` | GET | Allowance, credits, consent, session limits (web) |
| `/api/copilot/consent` | POST | Set auto-deduct consent (web) |
| `/api/copilot/token` | POST | Issue 60s WebSocket handshake token (web) |
| `/api/mobile/v1/copilot/status` | GET | Same status payload (mobile JWT) |
| `/api/mobile/v1/copilot/consent` | POST | Same consent mutation (mobile JWT) |

WebSocket traffic hits `ration-copilot` directly — not proxied through `ration`.

### 14.12 Feature flags

| Flag | Default | Purpose |
|------|---------|---------|
| `ration-copilot` | off (on for iOS ≥ 1.5.0) | Master kill switch — server returns 404 when disabled; exposed to clients as `rationCopilot` (web root loader + iOS `GET /api/mobile/v1/session` `clientFlags`; iOS hides Ask dock/sheet when false). iOS ≥ 1.5.0 is always on unless `FEATURE_FLAG_OVERRIDES` sets it false. |
| `copilot-onboarding-free` | off (on for iOS ≥ 1.5.0) | One-time iOS welcome briefing (intro + single-item milk seed, Fast preset, no credit charge). Flagship still decides 1.4.x. |

Registry: [`app/lib/feature-flags/registry.ts`](app/lib/feature-flags/registry.ts). Flagship binding on `ration-copilot`: see [`wrangler.copilot.jsonc`](wrangler.copilot.jsonc).

### 14.13 Tests

Copilot logic is covered by unit tests under:

- [`app/lib/copilot/__tests__/`](app/lib/copilot/__tests__/) — tools, system prompt, model profiles, native hints
- [`app/lib/__tests__/copilot-*.test.ts`](app/lib/__tests__/) — gate, auth token, session usage, intent guard, turn lifecycle, exhaustion, onboarding
- [`app/lib/schemas/__tests__/copilot.test.ts`](app/lib/schemas/__tests__/copilot.test.ts) — Zod schemas

Run `bun run test:unit`. iOS Copilot UI policies have XCTest coverage under [`ios/RationTests/`](ios/RationTests/).

### 14.14 Local development and deploy

| Command | Config | Notes |
|---------|--------|-------|
| `bun run dev:copilot` | [`wrangler.copilot.jsonc`](wrangler.copilot.jsonc) `--env dev` | Remote D1/KV/R2/AI/Vectorize/AI Search/Flagship |
| `bun run deploy:copilot` | production | No `bun run build` — Wrangler bundles `workers/copilot.ts` directly |

**Secrets (Copilot worker):** `BETTER_AUTH_SECRET` (required), `COPILOT_PURGE_SECRET` (optional dedicated purge token), `REVENUECAT_API_KEY` (live billing URLs in `get_billing_summary`). `STRIPE_SECRET_KEY` stays on `ration` only.

See [§13 Local Development & Deployment](#13-local-development--deployment) for Workers Builds CI commands.

---

## 15. Copilot knowledge hub (support)

**Product how-to SoT:** [`docs/fin/`](docs/fin/) — same Markdown for Ask Ration (`search_docs`) and human reading at **[`/help`](https://ration.mayutic.com/help)** ([`DIRECTORY.md`](docs/fin/DIRECTORY.md)). Settings (web + iOS) and this README link there.

| Resource | Role |
|----------|------|
| [`docs/fin/DIRECTORY.md`](docs/fin/DIRECTORY.md) | Public TOC → `/help` |
| [`docs/fin/README.md`](docs/fin/README.md) | Maintainer guide |
| [`docs/fin/INDEX.md`](docs/fin/INDEX.md) | Golden-question table |
| [`docs/fin/QA-CHECKLIST.md`](docs/fin/QA-CHECKLIST.md) | Release spot-checks |
| [`docs/dev/copilot-ai-search.md`](docs/dev/copilot-ai-search.md) | AI Search sync (also indexes `docs/dev`, `docs/legal`, root README, blog) |
| [`docs/legal/`](docs/legal/) | Terms / Privacy SoT → `/legal/*` |

Keep `docs/fin` articles aligned with sections 3–14 of this README when user-visible behavior changes. After edits, sync AI Search.
