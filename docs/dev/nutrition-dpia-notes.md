# Nutrition features — DPIA / consent notes

Short processing notes for personal nutrition goals and Manifest Eat intake (GDPR Art. 9 special-category risk). Not a substitute for a formal DPIA when broadening rollout beyond dogfood.

`nutrition-fast-log` (default off) can write a personal intake row with a null plan entry. It uses the existing intake-consent check and does not change the consent sentence. Do not enable it broadly until counsel accepts that sentence or a new statement version.

## Data processed

| Data | Storage | Purpose | Legal basis |
|------|---------|---------|-------------|
| Personal daily goals (kcal + macros) | D1 `nutrition_goal` (versioned, user-global / Person tenancy) | Goals vs reality on Manifest / summary API | Explicit, versioned goals-purpose consent recorded through the privacy API |
| Intake from Manifest Eat (plate-up / Log my serving) | D1 `nutrition_intake` (Person-in-context: owned by `user_id`; `organization_id` nullable `ON DELETE SET NULL` + name snapshots) | Day totals, calendar history — **user-global diary** when `nutrition-cross-org-diary` is on; otherwise active-org filtered | **Explicit, versioned** intake-purpose consent recorded through the privacy API after the full statement is shown; not implied by Cook, Prepared status, or goals alone; survives shared-kitchen delete via SET NULL; erase with account; never copied into shared `kitchen_event` payloads |
| Water logs in Daily Fuel (`nutrition-water`) | D1 `nutrition_water_log` (Person tenancy, no organization id; whole ml, time, source) and optional `nutrition_goal.water_ml` | Water bar, weekly Water row, MCP water tools, Apple Health `dietaryWater` (iOS ≥ 1.7.3) | Part of food tracking: the existing intake-purpose consent (consent option A, statement version unchanged); goal uses the goals-purpose consent. Retention ~396 days, erased with intake and on account purge, included in the diary export |
| Food composition snapshots on cargo/meals | JSON on `cargo` / `meal` | Pantry + recipe display | Legitimate interest / contract — USDA-shaped reference, not clinical advice |
| AI nutrient estimates | Same snapshots (`source=ai_estimate`) | Fill USDA misses on AI ingest only | Same as AI ingest; labelled unverified. Copied to Apple Health only after the person accepts them, and only when Health export is on. |
| Live FDC search queries (optional) | Ephemeral HTTP to api.nal.usda.gov | Miss fallback after local alias/FTS | Food **names only** — no user ids/emails; results cached in KV / NUTRITION_DB |

## Controls

- Feature flags default **off**; production dogfood via Flagship `userId` allowlist only (see [feature-flags.md](feature-flags.md)), plus compound `ios` + `clientVersion` ≥ `1.3.25` for Cook/Eat split — see [nutrition-rollout.md](nutrition-rollout.md).
- Goal and intake upserts require active ledger consent and reject legacy inline consent fields; clear/erase controls remain available separately.
- Cook never writes personal intake. Nutrition mutations use request-level operation records for atomic, idempotent replay without storing nutrient values in audit rows.
- Intake retention **~396 days** (aligned with kitchen events); purge on account erase. Shared org delete does not purge the user’s intake rows (nullable org + snapshots) — see [tenancy-classes.md](tenancy-classes.md).
- This note is not counsel-approved. Apple Health export (opt-in, iPhone only, flag nutrition-health-export, iOS ≥ 1.6.39) requests HealthKit share (write) permission only. It writes every live Fuel log (typed, USDA, barcode, Cargo, and Galley/Manifest meal) with sync identifiers. An AI estimate is copied only after the person accepts it. It skips and removes logs with missing or implausible numbers, and updates or removes them on edit/void. Cooking or planning without a Fuel log writes nothing. Applies from iOS 1.6.41; older builds keep the earlier rule. On turn-off-and-remove, clear, or account deletion, it removes the copies it can reach (identifiers still inside the ~396-day retention window, on a signed-in iPhone). Copies it cannot reach stay in Apple Health until the user deletes them there. No HealthKit read, no import, no clinical advice, no two-way sync. UI and help copy still state estimates are not medical advice.
- Self-hosted USDA-shaped `NUTRITION_DB` is the hot path (curated `food_alias` + FTS). Optional live FDC API (`USDA_FDC_API_KEY`) is miss-only and name-only.
## Operator checklist before broaden

1. Confirm Flagship defaults remain off until intentional percent/default-on rollout.
2. Confirm privacy policy + help articles (`docs/fin/24`–`26`) are live.
3. Sync Copilot AI Search after help article deploy.
4. Prefer `clientVersion` targeting if cutting over mixed iOS fleets (see `buildFlagContext` / `X-Ration-Client`).
