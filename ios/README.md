# Ration iOS (Stream C + Post-MVP Polish)

Native SwiftUI client for Ration, talking to the `/api/mobile/v1/*` Bearer-token API.
Entitlements are owned by RevenueCat; the app reads `user.tier`/credits from the
server and purchases via the RevenueCat SDK.

## Requirements

- Xcode 26+ (iOS 26 deployment target)
- [XcodeGen](https://github.com/yonyz/XcodeGen) to generate the `.xcodeproj` from `project.yml`:
  ```bash
  brew install xcodegen
  ```

## Generate & run

```bash
cd ios
xcodegen generate      # writes Ration.xcodeproj from project.yml
open Ration.xcodeproj
```

Set your **Apple Developer Team ID** in `project.yml` (`DEVELOPMENT_TEAM`) before
building to a device, then re-run `xcodegen generate`.

**Versioning:** User-facing app version is `MARKETING_VERSION` in `project.yml`
(must stay above `LAST_APPROVED_VERSION`, which `ci_scripts/ci_post_clone.sh` checks; currently **1.6.54**, build **205**). `CURRENT_PROJECT_VERSION` is the monotonic build number for
TestFlight / App Store uploads. Follow the same patch/minor rules as the web app
(`1.X.1`–`1.X.49`, then `1.(X+1).0`); see `.cursor/rules/ration-master.mdc`.
After editing `project.yml`, run `bun run ios:generate`.

With `share-import-kitchen-picker` on (iOS 1.6.49+, Flagship, default off), the share sheet names the kitchen and shows that kitchen’s balance next to the import cost. Confirm stays off when the balance is short. An import that has not been charged is not kept on the first kitchen, so Galley Add, Generate, and Import stay usable without buying credits or force-quitting.

## Home Screen widgets

The `RationWidgets` extension ships three widgets, unflagged in 1.5.x:

- **Supply** — small (count + first item), medium (2 rows), large (5 rows), and Lock Screen circular / rectangular / inline (read-only). A tap marks the row purchased (**Bought**) and leaves it on the list until you dock in the app. On medium and large, “+” (**Add items**) opens the Live jot sheet.
- **Eat** — small glance, medium (2 rows), large (4 rows). One tap takes a single count (slice, can, pack, unit) and shows **Eaten**. Edit Widget can limit the list to one **Cargo tag**. Grams, millilitres, and dozen show **Choose amount** and open Quick Eat.
- **Today** — small (next meal, **Nothing planned**, or **All cooked**), medium and large (up to 4 meals with slot and **Cooked**). Remaining **Calories**, and **Protein** / **Carbs** / **Fat** on large, appear only with a goal and nutrition consent.

Add them from the Home Screen widget gallery. Signed out, each widget shows **Open Ration to sign in** and no kitchen data. Timelines refresh hourly, when the app moves to the background, and after a widget tap. The widget process reads the refresh token from the shared keychain access group and never deletes it. Sign out, or signing in as a different account, clears the widget tokens and snapshot.

## Apple Health export

Behind `nutrition-health-export` and iOS 1.6.39+. `HealthExportCoordinator` (Features/Nutrition) runs one sync at a time when the session is ready, when the app becomes active (30 s debounce), after each diary write (`Notification.Name.rationDiaryDidChange`), on **Sync now**, and from a best-effort background refresh. It pulls `nutrition/health-export/pending?since=` (the stored `syncedThrough` less 10 minutes), deletes first, then saves in batches of 50 with `HKMetadataKeySyncIdentifier` / `HKMetadataKeySyncVersion`. An unaccepted AI estimate is not copied. Accepting, or editing the nutrient amounts, restamps the row as a user override and then it can be copied. `HKMetadataKeyFoodType` stays the food name. From 1.6.41 the server sends every usable Fuel log except an unaccepted AI estimate, and `HealthExportSyncState.rulesVersion` below `HealthExportPolicy.exportRulesVersion` (2) forces one full pull (not a repair: nothing is deleted first); the version is stored only after a full, non-purge sync with no failed saves. Ration requests HealthKit share (write) permission only. Per-person state (`ration.health.<userId>.*` in `UserDefaults`, timestamps and counts only) is cleared on sign-out and when export is turned off.

The background task id is `com.mayutic.ration.health-export` (`UIBackgroundModes` `fetch` + `BGTaskSchedulerPermittedIdentifiers`). It is scheduled when the app goes to the background with export on. iOS decides when it runs, and it only helps while the app process is alive and signed in. To force it on a device, pause in the debugger after backgrounding and run:

```
e -l objc -- (void)[[BGTaskScheduler sharedScheduler] _simulateLaunchForTaskWithIdentifier:@"com.mayutic.ration.health-export"]
```

Water (`nutrition-water`, iOS 1.7.3+) is written as `dietaryWater` in millilitres (`HKUnit.literUnit(with: .milli)`), never grams. Export rules version 3. Water is optional: a person who turned export on before 1.7.3 is asked for water permission once, after their first water log (`HealthKitExporter.needsWaterAuthorization`), then a full sync runs. An unasked water type is not counted as "turned off in Health", and Remove all still succeeds without it.

## Fuel water bar

`FuelWater.swift` (bar, Undo caption, `WaterSheet`) and `FuelWaterModel.swift` (pure state, tap memory, goal field) behind `nutrition-water`. Tap adds the last amount (default 250 ml / 8 fl oz from `WaterUnits`); long-press or the plus badge opens the sheet. Hyper-Green on the platinum track, Reduce Motion respected, one light haptic when the day first reaches the goal. Taps are off offline. Units follow `unitDisplayMode` (Imperial and Cooking show US fl oz).

## Minimum supported version

The server returns **426** `upgrade_required` to any iOS build below the `IOS_MIN_SUPPORTED_VERSION` wrangler var (see the root README, *Minimum iOS version*). `APIClient` turns that into `AppUpdateRequirement`, and `RootView` replaces the app with `UpdateRequiredView`: **Update Ration**, the server message, and **Open the App Store**. To test, point a debug build at a dev Worker with `IOS_MIN_SUPPORTED_VERSION` above `MARKETING_VERSION`.


### First-class repo commands

Run these from the repository root:

```bash
bun run ios:generate  # regenerate Ration.xcodeproj after Swift file/project.yml changes
bun run ios:build     # xcodebuild app build
bun run ios:test      # XCTest target
bun run ios:check     # generate + build + test
```

Builds use `generic/platform=iOS Simulator` for portability. XCTest cannot run on
that abstract destination, so `ios:test`/`ios:check` auto-resolve a concrete
simulator — the first **Booted** iPhone if one is running, otherwise the first
available iPhone. To pin a specific simulator (used for both build and test):

```bash
IOS_DESTINATION="platform=iOS Simulator,name=iPhone 17" bun run ios:check
```

If Xcode reports `Cannot find 'SomeView' in scope` after adding a Swift file,
the generated project is stale. Run `bun run ios:generate`, then build again
with **⌘R** in Xcode.

### Archive & TestFlight signing

Simulator builds (`bun run ios:build`) skip code signing. **Archive** requires
Apple Developer signing on a physical device or **Any iOS Device (arm64)**.

**One-time setup (do these before Product → Archive):**

1. **Register the App ID** at [developer.apple.com](https://developer.apple.com/account) →
   Certificates, Identifiers & Profiles → Identifiers → `com.mayutic.ration` with
   **Sign in with Apple** and **Associated Domains**.
2. **Register a device (optional for TestFlight, but fixes automatic signing errors)** —
   Xcode's automatic signing often fails with *"Your team has no devices…"* until at
   least one device is on the account. **TestFlight itself does not require this** once
   you have a valid App Store distribution profile, but registering one device unblocks
   automatic signing.

   **Without a working USB port**, register the UDID wirelessly:
   - On the iPhone, open Safari → [Apple's register-device flow](https://developer.apple.com/account/resources/devices/list) or a trusted UDID checker (e.g. install a temporary config profile, then remove it after).
   - Copy the 40-character UDID.
   - [developer.apple.com](https://developer.apple.com/account) → **Devices** → **+** → enter name + UDID.

   **Alternative (no device registration at all):** use **manual signing** with an App
   Store distribution profile (step 3b below). Apple confirms distribution profiles do
   not include a device list.
3. **Create an Apple Distribution certificate** — Xcode → **Settings → Accounts**
   → select your Apple ID → **Manage Certificates…** → **+** → **Apple
   Distribution**. Archive uploads need this; an **Apple Development** cert alone
   is not enough.

   **3b. Manual App Store profile (recommended if USB is unavailable):**
   - [developer.apple.com](https://developer.apple.com/account) → **Profiles** → **+**
   - Type: **App Store Connect** (or **App Store**)
   - App ID: `com.mayutic.ration` → select your **Apple Distribution** certificate → name it → **Download**
   - Double-click the `.mobileprovision` file to install it
   - In Xcode: **Ration** target → **Signing & Capabilities** → **uncheck** Automatically manage signing → under **Release**, set **Provisioning Profile** to the profile you downloaded

4. **Enable automatic signing (skip if using manual signing above)** — select the **Ration** target → **Signing & Capabilities** → check **Automatically manage signing**, team `M2KJH5GDGH`. After `bun run ios:generate`, `project.yml` sets `CODE_SIGN_STYLE: Automatic`.
5. **Create the App Store Connect app** (if not done) with bundle ID
   `com.mayutic.ration`.

**Archive steps:**

1. Destination: **Any iOS Device (arm64)** — not a simulator.
2. **Product → Archive**.
3. **Distribute App → App Store Connect → Upload**.

**Common errors:**

| Error | Fix |
| ----- | --- |
| *Your team has no devices…* | Register device UDID wirelessly (Safari on iPhone → developer portal → Devices), **or** switch to manual App Store distribution profile (see step 3b). |
| *No profiles for 'com.mayutic.ration'* | Confirm App ID exists; enable automatic signing; retry after Distribution cert exists. |
| *Communication with Apple failed* | Sign out/in under Settings → Accounts; confirm paid Developer Program membership is active. |

### Xcode Cloud (GitLab → TestFlight)

Pushes to `main` on GitLab trigger **Xcode Cloud** (Apple CI), not `.gitlab-ci.yml`.
The GitLab repo is connected under **App Store Connect → Ration by Mayutic → Xcode Cloud → Settings → Repositories** (`mayutic/ration/application`).

`Ration.xcodeproj` is **not** committed — it is generated from `project.yml` via XcodeGen.
Xcode Cloud runs [`ci_scripts/ci_post_clone.sh`](ci_scripts/ci_post_clone.sh) after clone to install XcodeGen, generate the project, and copy the pinned [`swiftpm/Package.resolved`](swiftpm/Package.resolved) into the generated workspace (Xcode Cloud does not auto-resolve SPM).

When SPM dependencies in `project.yml` change, resolve locally (`xcodebuild -resolvePackageDependencies -project ios/Ration.xcodeproj -scheme Ration`) and commit the updated `ios/swiftpm/Package.resolved`.

**Workflow (configure in App Store Connect → Xcode Cloud → Manage Workflows):**

| Setting | Value |
| ------- | ----- |
| Start condition | Branch Changes → `main` |
| Project | `ios/Ration.xcodeproj` |
| Scheme | `Ration` |
| Action | Archive - iOS |
| Post-action | **TestFlight Internal Testing** |

Every TestFlight / App Store upload needs a new `CURRENT_PROJECT_VERSION` in `project.yml`.
Archive alone uploads to App Store Connect; the TestFlight post-action distributes to internal testers.

**Local sanity check** (simulates the Xcode Cloud post-clone step):

```bash
rm -rf ios/Ration.xcodeproj
(cd ios/ci_scripts && ./ci_post_clone.sh)
test -d ios/Ration.xcodeproj
```

**Production:** TestFlight auto-uploads from `main` do not publish to the public App Store.
When live, submit a tested build manually under **Distribution → + Version → Submit for Review**.

**Export archive exit code 70** (archive succeeds, export/signing fails):

This is an Apple **managed signing** issue in Xcode Cloud, not a compile error. In the detailed export log, look for `No signing certificate "iOS Distribution" found` or similar.

1. [developer.apple.com → Certificates](https://developer.apple.com/account/resources/certificates/list) — revoke **Distribution Managed (Xcode Cloud)** and **Development Managed (Xcode Cloud)** (revoked certs are recreated on the next build).
2. Confirm App ID `com.mayutic.ration` has **Sign in with Apple** and **Associated Domains** enabled (matches `Ration.entitlements`).
3. Confirm App Store Connect **agreements** are active and the workflow Archive action targets **App Store Connect** (not Development only).
4. Rebuild in Xcode Cloud after revoking certs.

### Pointing at a local backend

The app defaults to `https://ration.mayutic.com/api/mobile/v1`. To test against a
local `bun run dev`, add a `RATION_API_BASE` environment variable to the Run scheme
(e.g. `http://localhost:5173/api/mobile/v1`). Note the `ration://` magic-link
callback requires the universal-link/redirect to reach the device.

## Architecture

```
Ration/
├── App/            # @main entry, DI container, auth-gated root, tab shell
├── Core/
│   ├── Design/     # Theme, Typography (Space Mono), ListCountHeader, ListRowViews, VisualLanguage.md
│   ├── Filters/    # PageFilterState, FilterOptionsSheet, TagMultiSelectPicker, ActiveFilterChipRail, DismissibleFilterChip (Cargo/Galley/Supply)
│   ├── Session/    # SessionStore — global org context + credits + AI consent
│   ├── Consent/    # AIConsentCoordinator — shared "proceed" gate for all 4 AI entry points
│   ├── Persistence/# SnapshotStore — org + private user+org offline cache
│   ├── Nutrition/  # NutritionStore — private summaries, Eat day-total patches
│   ├── Networking/ # APIClient (auto token refresh), RationAPI facade, config
│   ├── Auth/       # AuthManager (token lifecycle), Keychain wrapper
│   ├── Billing/    # RevenueCat SDK boundary
│   └── Models/     # Codable types matching mobile API responses
└── Features/
    ├── Auth/       # Magic-link + Apple/Google social sign-in
    ├── Dashboard/  # Hub widget grid (GET /hub), customize layout
    ├── Cargo/      # Paginated list + filters + FAB
    ├── Supply/     # Live Supply, Lists library, saved lists, Pull from sheet, dock
    ├── Scan/       # Camera capture → resize → POST /scan
    ├── Galley/     # Meals CRUD, AI generate/import, match mode; Share → Import URL + optional caption
    │               # RationShare: App Group + auto-start Import (iOS 1.4.5+)
    ├── Manifest/   # Edge week rocker + toolbar Today, plan-week AI, Cook/Eat, Macros page (MacrosHistory.swift)
    ├── Settings/   # Account settings (profile, tier, appearance, privacy, sign out)
    │               # GroupSettingsView — org switch, members, invite, credits transfer
    │               # TagsSettingsView — edit name/category/color, merge, delete (with confirm)
    └── Billing/    # Paywall (RevenueCat SDK)
```

### Global shell (all tabs)

- **Leading:** `OrgSwitcherBar` — org avatar, credits, CREW pill; tap pushes **Group Settings** (rename group, members, invite, create group, transfer credits, danger zone).
- **Trailing:** `PageOptionsButton` (filters/options sheet) + `ProfileAvatarButton` (tap opens **Account Settings** sheet).
- **Org switch:** invalidates org-scoped snapshots and reloads all tabs via `orgGeneration`.

### Auth flow

**Social sign-in (v1.4.49+):** Sign in with Apple (`AuthenticationServices`) and
Google (`GoogleSignIn-iOS` SPM) obtain provider ID tokens natively. The app calls
`POST /auth/social` with the token (and Apple nonce) plus `intent: signIn | signUp`;
the server verifies via Better Auth and returns the same JWT pair as magic-link auth.
**Sign In** never creates an account (`account_not_found` prompts switching to Create Account for magic link and social — before any email is sent on magic-link Sign In).
**Create Account** requires ToS acceptance (`tosAccepted: true`) before provisioning.
Configure:

- **Apple:** Enable Sign in with Apple on App ID `com.mayutic.ration` in the Apple
  Developer portal (entitlement `com.apple.developer.applesignin` is in `project.yml`).
- **Google:** Set `GOOGLE_IOS_CLIENT_ID` and `GOOGLE_IOS_URL_SCHEME` in `project.yml`
  (or scheme env vars). `GOOGLE_IOS_URL_SCHEME` is the reversed client ID
  (`com.googleusercontent.apps.<prefix>` — see `AppConfig.googleIOSURLScheme`).
  This populates `GIDClientID` and the Google callback URL scheme in `Info.plist`.

**Cross-platform sign-in:** One Ration account per person. After signing up on iOS with
Apple (including Hide My Email), sign in on [ration.mayutic.com](https://ration.mayutic.com)
with **Sign in with Apple** using the same Apple ID — not Google or a different email.
Google and magic link unify by verified email when the addresses match.

**Magic link (PKCE):** The flow uses **PKCE** so the one-time code is bound to this app — an app that
hijacks the `ration://` scheme cannot redeem an intercepted code without the
verifier.

1. App generates a PKCE `verifier` (saved in the Keychain) and
   `POST /auth/magic-link { email, codeChallenge, intent, tosAccepted? }` (S256 challenge) → user taps the email link.
2. Link opens `/auth/mobile-callback?client=ios&code_challenge=…` → the challenge
   is bound to a one-time KV code (60s TTL) → redirects to `ration://auth/callback?code=…`.
3. `RationApp.onOpenURL` extracts the code → `POST /auth/token { grantType: "authorization_code", code, codeVerifier }`.
   The server recomputes `S256(verifier)` and rejects a mismatch with `invalid_grant`.
4. Access (15 min) + refresh (90 day) tokens are stored in the Keychain.
   `APIClient` auto-refreshes on 401 via single-flight rotation.

**Org switching** calls `POST /orgs/:id/activate`, which returns a **new** org-scoped
token pair (prior refresh families are revoked server-side); the app adopts it via
`SessionStore.activateOrg` then reloads all tabs.

**Post-delete group selection (iOS 1.1.24, web v1.5.57):** Deleting the active group
returns `{ success, organizations }` from `POST /groups/delete`. The app clears org-scoped
snapshots and presents **Select Mission Control** (`SelectGroupView`) — matching web
`/select-group`. Recovery endpoints (`GET /orgs`, `POST /orgs/:id/activate`, `POST /groups`)
accept user-only auth so a stale JWT org does not block switching. A global `forbidden_org`
handler also opens the picker when access is lost remotely.

## Mobile API routes (v1.3.48+)

### Existing (MVP)

| Route | Method | Purpose |
|-------|--------|---------|
| `/auth/social` | POST | Apple/Google ID token → mobile JWT pair |
| `/auth/magic-link` | POST | Request magic link (PKCE challenge) |
| `/auth/token` | POST | Exchange auth code or refresh token |
| `/session` | GET | User, org, credits, tier, `aiCosts` |
| `/cargo`, `/cargo/:id`, `/cargo/batch` | GET/POST/PATCH/DELETE | Inventory CRUD |
| `/meals`, `/meals/:id`, `/meals/match` | GET | Galley browse + match |
| `/meals/:id/cook`, `/meals/:id/toggle-active` | POST | Cook + supply selection |
| `/supply`, `/supply/items`, `/supply/sync`, `/supply/complete` | various | Supply list |
| `/manifest`, `/manifest/consume` | GET/POST | Meal plan (legacy Eat/consume) |
| `/manifest/cook` | POST | Shared Cook → Prepared (`nutrition-cook-log-split`) |
| `/manifest/entries/:entryId/intake` | POST/DELETE | Atomic private Eat log / clear (operation key; versioned privacy consent) |
| `/nutrition/summary`, `/nutrition/goals` | GET/… | Nutrition summary + goals (goals GET accepts `asOf`) |
| `/nutrition/macros` | GET | Macros history (from/to, previous period, notes) |
| `/scan`, `/scan/:requestId` | POST/GET | Visual scan AI |
| `/settings` | GET/PATCH | User preferences |
| `/orgs` | GET | List groups for org picker / recovery |
| `/orgs/:id/activate` | POST | Org switch |

### New (post-MVP polish)

| Route | Method | Purpose |
|-------|--------|---------|
| `/hub` | GET | Widget grid data + layout |
| `/cargo/tags`, `/cargo/tag-index` | GET | Filter tag sources |
| `/meals/tags` | GET | Galley tag picker |
| `/meals` | POST | Create meal(s) |
| `/meals/:id` | PATCH/DELETE | Edit/delete meal |
| `/meals/generate`, `/meals/generate/:requestId` | POST/GET | AI meal ideas (2 credits) |
| `/meals/import`, `/meals/import/:requestId`, `/meals/import/confirm` | POST/GET/POST | Recipe import URL / social / photo (3 credits); Share → App Group + auto-start Import processing |
| `/manifest/plan-week`, `/manifest/plan-week/:requestId` | POST/GET | AI week plan (3 credits) |
| `/manifest/bulk` | POST | Bulk add plan entries |
| `/manifest/entries/:entryId` | DELETE | Remove manifest entry |
| `/groups/members` | GET | List group members |
| `/groups` | POST | Create group (`{ name }`; slug auto-generated) |
| `/organization/profile` | PATCH | Rename active group display name (`{ name }`, owner/admin) |
| `/groups/delete` | POST | Delete group (owner); returns remaining `organizations` |
| `/groups/invitations/create` | POST | Create invite link |
| `/groups/members/:memberId/role` | PATCH | Change member role |
| `/groups/ownership/transfer` | POST | Transfer group ownership |
| `/groups/credits/transfer` | POST | Transfer credits between owned groups |

Settings PATCH accepts `hubProfile` and `hubLayout` for customizable Hub widgets. Per-widget filters include meal tags, manifest day span (1/3/7/14), supply cargo tags, slot/domain, and item limits — synced with web `hubLayout`. In Hub edit mode (toolbar slider), reorder widgets with the system List grip (`EditMode` + `onMove`); tap a widget row to open **Configure** (one density control + filters). List widgets use **Show up to N** (2–12) as the sole density control (`filters.limit`); Manifest uses **Days to show**; Quick Stats uses Compact/Standard/Expanded. Size (`sm`/`md`/`lg`) is auto-synced for web grid parity and no longer caps item count on iOS. Layout changes autosave. Copilot dock is hidden while Hub edit is open (other tabs keep Copilot). Exit with **Done** or by re-tapping the Hub tab to return to the rendered custom hub. Hub item taps push meal/cargo detail on the Hub `NavigationStack` (not a sheet) so Copilot FAB actions stay reachable. **Appearance** (Settings → Light/Dark segmented control) updates `user.settings.theme` and syncs with the web app; choice is cached in UserDefaults for instant cold start.

**Hub edit native list reorder (iOS 1.2.18):** Replaces custom long-press/ScrollView drag (which blocked scrolling). Edit Hub uses the same `List` + `onMove` pattern as Galley meal directions; Copilot is hidden only while the Hub edit screen is visible.

**Hub Quick Stats (iOS 1.2.15):** `hub-stats` uses a centered 2×2 segmented quad (Cargo / Expiring / Meals ready / Supply) with hairline cross dividers; counts stay tappable to the same destinations. Compact (`sm`) size omits labels.

**Copilot Textual markdown (iOS 1.2.16):** Assistant replies (Ask + onboarding briefing) render with Textual `StructuredText` — structured lists/headings/code, Hyper-Green links, native text selection. Requires iOS 26. MarkdownUI removed.

**Manifest date chrome (iOS 1.3.25+):** Week navigator uses edge chevrons (≥44pt), a
tappable range label that opens a **Go to date** month grid with planned (Hyper-Green) and
intake (muted) dots when `nutrition-manifest` is on (~13-month history retention), day pills,
and toolbar **Today** (only when away from today’s window). When `nutrition-goals` is on,
the day strip shows kcal progress (`ThinProgressBar` + `consumed / target`) instead of
absolute macros only; fiber appears on the strip only when day totals include known fiber.

**Nutrition Cook/Eat split:** Manifest **Cook** deducts Cargo and marks *Prepared* (no personal nutrition). **Log my serving**
opens `ManifestPlateUpSheet` for private intake; first use requires an **explicit** intake-consent
affirmation after displaying the versioned privacy statement, followed by a separate privacy-API
grant — not an inline Eat field and not implied by Cook or goals. Galley **Cook meal** bridges
onto today’s Manifest and may offer the same Eat sheet; **Add to Manifest** deep-links to
Add-to-plan with meal + day prefilled (`ration://manifest/add?mealId=&date=`). Day view shows
an Intake log derived from personal intake on entries. That log is not editable, and Manifest does not offer Log to Fuel. Saving a cooked meal to Fuel from the plate-up sheet sends that line's Manifest day. Fuel stores and counts that day, not the phone's clock. A cooked cargo line does the same. The save opens Crew when that Manifest day already has 3 logs. The meal stays cooked, the serving is not logged, and dismissing Crew leaves the amount. Settings → Nutrition goals remain a
separate explicit consent path (in-form Save; grant must leave goals consent **active** before upsert).

**Cross-org personal diary:** NutritionStore cache is user-global across kitchen switches. Manifest `dayIntakeRows` powers the day intake log (kitchen name chips); per-entry `personalIntake` markers stay active-kitchen scoped.

**Eat macros + optional notes (iOS 1.4.9 / quantity 1.4.29):** Shared `IntakeMacroPreview` on Manifest Eat and Cargo Quick Eat. Eat amount is a decimal field plus system `Stepper` (0.01–100 servings; g/oz when recipe mass is known) — no fraction chips. Optional private notes (≤280). Hub/Manifest decode hardened for string aggregates and ISO `personalIntake.occurredAt`. Galley Cook → Eat reads live Macro Tracking consent from `NutritionConsentStore`.

**Nutrition goals + cargo override (iOS):** Nutrition Goals uses in-form Save (enabled when ≥1 target and Macro Tracking is on). Soft-gates to Feature enablement when Macro Tracking is off. Cargo/Scan nutrition
editors only send `user_override` when macros are explicitly edited — qty/unit-only saves
omit nutrition so the server can density-scale USDA/AI snapshots.

**Manifest week rocker races (iOS 1.2.33):** Quiet revalidate / foreground refresh no longer
resets the viewed week to today (anchor reset is org-change only). Rocker taps apply the target
week optimistically, cancel superseded fetches, and ignore stale responses so Prev/Next cannot
briefly land then jump.

**Manifest week rocker List hit-testing (iOS 1.2.34):** `WeekNavigator` lives in a `List` row.
Without an explicit non-automatic button style, SwiftUI fires every `Button` in the row on a
single tap (Prev then Next), so the left chevron always landed on the next week after
navigation serialization. Chevrons and day pills now use `.buttonStyle(.borderless)`.

**Tag filter UX (iOS 1.2.13):** Large tag catalogs no longer render as a wrapping chip cloud.
`FilterOptionsSheet` and Hub widget tag filters use `TagMultiSelectPicker` (search + alphabetized
checklist with checkmarks; selected tags as a dismissible summary). Cargo, Galley, and Supply
list pages show an `ActiveFilterChipRail` of active domain/tag filters only. Small fixed sets
(Domain, Sort, Unit display) still use `FilterChip`. Form tagging (`TagChipEditor`) and
read-only list/detail chips are unchanged.

**Post-buildout polish (v1.4.4–1.4.5):** Conditional sync indicator in toolbar (offline/stale only); structured recipe directions with step UI; unified AI intro+form flows; hub widgets are tappable; manifest preview supports day-span filters; Supply uses thin progress bar + icon dock FAB. **v1.4.5** adds icon-only action menus on Cargo/Galley/Manifest/Hub, hub layout presets (Full/Cook/Shop/Minimal), and slot glyphs on manifest rows.

**Hub configure + detail push (iOS 1.2.41):** Edit Hub uses a single Configure sheet per widget (item count or day span as density — no competing S/M/L). Tapping a meal or cargo row on Hub pushes the full detail page so Edit/Cook/Delete stay available on the Copilot dock.

**Security hardening (v1.4.6–v1.4.11, iOS security audit fix plan):** `PrivacyInfo.xcprivacy` privacy manifest (v1.4.6); centralized/symmetric AI consent gate across all four AI entry points via `SessionStore.hasAIConsent` + `AIConsentCoordinator`, and server-side consent enforcement added to `/scan` (v1.4.8); forced-logout full wipe (`AuthManager.onSignedOut` → snapshots/billing/session/image caches) plus abandoned-PKCE-verifier Keychain cleanup on every sign-out (v1.4.9); mobile `/hub` and `/supply` rate limiting + pagination, and a `preLimit` fix for `/meals/match` (v1.4.10); post-review cleanup — explicit sign-out now routes through the same `onSignedOut` wipe hook instead of duplicating it, and `RootView`'s startup fetches (`session.load`, settings) run concurrently and are shared between the AI consent flag and the onboarding check instead of double-fetching `/settings` (v1.4.11). See [`plans/ios-security-audit-fix-plan.md`](../plans/ios-security-audit-fix-plan.md).

**Release hardening (iOS 1.4.16 / web 1.8.36):** D1 atomic mobile auth-code consume + refresh-token claim (RFC 9700); account purge deletes OAuth artifacts and tracks retry attempts without clearing the pending tombstone on failure; Share Extension `PrivacyInfo.xcprivacy` (UserDefaults `1C8F.1`); App Group share handoff cleared on logout; fail-closed auth/session/orgs/billing rate limits; sync AI photo/HTML budgets tightened to 3MB / 512KB.

**Phase 2 scalability & polish (iOS 1.2.48):** API DTOs carved from `Models.swift` into domain files under `Core/Models/`; AskViewModel split into `+Socket`/`+Stream`/`+Briefing`/`+Snapshot` extensions; remaining embedded VMs extracted (Settings/Billing/CargoDetail/Scan); typed `MainTab` + DeepLinkRouter; `NextActionDismissStore.clearAll` on logout; recipe WK `about:blank` allow; ShareLink create/revoke cancellation; broader 401 no-replay tests; Hub/Billing/multipart/cook policy seams; Supply/Manifest VoiceOver combine + `@ScaledMetric` on key 44pt controls; branded `UILaunchScreen` (`LaunchBackground` + `RationMark`); `Localizable.xcstrings` chrome tranche (tabs/Settings/Paywall).

**Best-in-class follow-on (iOS 1.2.49):** Owned concurrency on Galley/Supply/Cargo (`.task(id:)` filter reloads + VM `mutationTask`/`cancelAll`); `MealDetailView` extracted; `MutationRetry` for post-401 mutation replay; `CopilotTurnReducer` pure stream gates; `RationAPI` domain extensions; sheet VMs extracted; String Catalog + Hub/Paywall a11y; PrivacyInfo Name/Purchase History; multipart filename sanitize + AuthImage in-flight cancel on logout.

**Magic-link Sign In UX (iOS 1.3.0):** Unknown emails on Sign In get immediate `account_not_found` (no email sent) and the app switches to Create Account — matching social Sign In.

**Copilot stacked dock (v1.5.22):** `CopilotBottomDock` unifies Copilot input and tab action FABs in a single glass overlay above the tab bar. When expanded, the input bar spans full width and the tab FAB sits above it (trailing); scroll down to collapse the bar to a chat chip and the FAB lowers to the bottom-right row. Tab actions register via `.tabDockAction(tag:)` (`TabDockContext`) instead of per-tab `safeAreaInset` FABs — eliminating the blank dead zone from stacked insets. `List` surfaces use `.copilotDockScrollMargins` (`contentMargins` + `CopilotDockLayout`); plain `ScrollView` content (Hub widgets) uses `.copilotDockContentPadding` (bottom padding on scroll content) so scrolling stays responsive. Full chat opens in `AskView` sheet; inline send from the bar auto-opens the sheet. WebSocket frames use lenient agent-protocol parsing (`CopilotWebSocketDecoder`) matching web `AskPanel`.

**Post-buildout stability (iOS 1.1.1 build 5, web v1.5.30):** Single-line Copilot input with rotating example placeholders (no stacked hint row). Keyboard dismisses on scroll, send, dock collapse, tap on list content, and Done toolbar. Scroll margins stay stable during dock collapse and grow when the keyboard is visible so the last row clears the keyboard. Supply sync uses the Manifest calendar window; post-dock reconcile passes the syncing user's settings.

**Performance and offline fluidity (iOS 1.1.3 build 7, web v1.5.43):** Snapshot JSON and file access run through the `SnapshotDiskWorker` actor instead of `MainActor`. Hub, Cargo, Galley, Manifest, and Supply restore org-scoped cache before network refresh (stale-while-revalidate), retain cached content on refresh failure with an explicit error, and reserve layout space for stale-data banners. Snapshot write generations prevent an in-flight task from recreating old account data after logout, account deletion, org switch, or Copilot new-chat clearing. Copilot coalesces streaming snapshot writes, lets readers pause auto-follow and jump back to the latest message, and includes keyboard height in dock-safe scroll margins. MetricKit payloads are retained locally under Application Support with bounded retention and no console or PII logging.

**Beauty & modernity polish (iOS 1.1.4 build 8, web v1.5.44):** Typography tokens keep Space Mono text Dynamic Type-aware while `Typography.heroIcon()` provides fixed-size native SF Symbols for reserved control geometry. `Theme.onHyperGreen` replaces ad-hoc black on Hyper-Green surfaces. `RationAdaptiveMaterial` provides Reduce Transparency fallbacks for dock/FAB/composer chrome. Lists retain stable model IDs and native SwiftUI invalidation so every rendered field, environment change, and navigation input stays current. `EmptyStateView` adds optional CTAs and restrained symbol pulse. DEBUG `PerformanceSignposts` instrument snapshot load/save. Dead `FloatingActionBar` removed. Extended Sprint 3 QA checklist below.

**Copilot immersive chat (iOS 1.1.7 build 8):** Dock and full-screen chat now share a floating composer that starts as one line, grows with soft wrap up to ten lines via native `TextField` intrinsic height, submits from the send arrow (Return inserts newlines in the Ask sheet), and dismisses interactively with a downward swipe. The full chat uses a compact single-row header, full-width assistant responses, right-aligned user bubbles, stable distance-based auto-follow, and a morphing dock-to-chip transition. Multi-turn streaming now appends each response after its prompt; session-limit recovery and late-frame filtering match web behavior.

**Copilot reliability pass (iOS 1.1.12 build 8):** Restores Copilot send/stream lifecycle parity with web — non-response agent frames are ignored, event observation is ready before connect, and the composer clears after send while the keyboard stays open. Sticky activity shows during connect/thinking until assistant tokens arrive. Scroll tracking refreshes when tabs activate so dock collapse works on Cargo/Galley/Manifest/Supply. Composer height remeasures after UIKit layout instead of at width ≈ 1pt.

**Onboarding (iOS 1.2.37, web v1.6.40):** Ask-first welcome briefing with a **single-item milk seed** (expiry + dairy tag). New human accounts also get a starter **Hot Chocolate** Galley recipe at signup. Live path (eligible new account): Fast intro (`search_docs`) → settle → Suggested bubble with seed prompt → tap to run seed. **60s** turn timeout + retry (same conversation for grant); soft-success if `add_cargo_item` already succeeded when the watchdog fires; empty/failed intro surfaces retry; late frames don’t wipe timeout errors. Get Started force-cancels hung turns. Fallback path (ineligible, or `copilot-onboarding-free` switched off via `FEATURE_FLAG_OVERRIDES`): static welcome + **See in Cargo** / **Get Started** chips — never a dead-end. Settings → Tutorial replays static copy only via `restartOnboarding` PATCH.

**Quiet revalidate (iOS 1.1.16 build 12):** Cold open and foreground resume no longer flash warning banners while background refresh runs. Cached content appears instantly; stale disclosure is muted ("Last updated …") and suppressed during refresh and a 15s foreground grace window. `SnapshotLoadCoordinator` coalesces overlapping `.task` and pull-to-refresh loads; `AuthManager` token rotation uses a detached task so SwiftUI cancellation cannot abort shared refresh. `CancellationError` is never surfaced to users. Network reachability debounces brief offline flaps; returning online triggers a debounced active-tab refresh.

**Detail dock FAB (iOS 1.1.22 / 1.4.23):** Cargo item and Galley meal detail screens register their `⋯` action menus in `CopilotBottomDock` via `.tabDockAction` (same chrome/animations as list `+` FABs). `TabDockContext` uses per-tab **root** and **detail** layers so a detail `⋯` cannot LIFO-pop the list `+` when TabView hides an inactive tab. Cross-tab deep links (Manifest, connected meals, ingredient taps) wait until the destination tab is selected before pushing the detail path. Detail scroll surfaces use `.copilotDockScrollMargins` instead of legacy `safeAreaInset` FABs.

**Red delete / yellow soft swipe (iOS 1.2.17):** Cargo and Galley share trailing soft+hard swipes via `ListSwipeActions` — soft action is warning yellow (`Theme.warning`) and is the full-swipe default; Delete is danger red and never full-swipes. Cargo soft = **Mark Empty** (`0.circle`, sets qty to 0); Galley soft = **Cook** (`flame`). Manifest/Supply keep Delete-only trailing swipes with `allowsFullSwipe: false`. Cargo edit forms allow quantity 0; create still requires > 0.

**Dietary restriction indicators (iOS 1.2.32):** Settings → Dietary restrictions saves `user.settings.allergens` and updates `LaunchCoordinator` live. Galley meal rows show a compact warning glyph when ingredient names match selected allergens (same keyword map as web `app/lib/allergens.ts`); meal detail shows a full “Contains allergens” banner with labels. Matching is client-side via `AllergenDetector` — no extra API fields.

**Copilot keyboard native UX (iOS 1.1.30 build 16):** Shared SwiftUI `TextField(axis: .vertical)` composer with `@FocusState` in tab dock and Ask sheet — keyboard and composer move as one unit without UITextView bridge hacks. Submit from tab dock dismisses keyboard, opens full Ask, and shows the user prompt plus Copilot thinking/tool activity in the transcript. Chevron-only keyboard dismiss (no Done toolbar). Fixed scroll margins with visual-only dock collapse; scroll-phase tracking defers dock toggle until flings settle. Hub widget reorder moves to edit mode only so home scroll stays fluid.

**Copilot commit-on-tap send (iOS 1.7.1, web v1.13.7, #40):** `CopilotComposerBar.submitDraft()` clears the draft and plays `Haptics.light()` on the tap when `canCommitOnTap` allows it (organization set, AI consent given, `AskViewModel.canCommitSendLocally`). `AskViewModel.send` adds the user bubble after idle expiry and before connect, socket write and `persistSnapshotNow`; a send that fails before it is on the wire removes the bubble, and `AskCoordinator` puts the text back only if the composer is still empty and the organization did not change. User bubbles enter with a fade plus 8 pt rise via `MotionPolicy.shortFade` (`CopilotMessageEntrance`); no rise under Reduce Motion, and no shared-element flight.

**Cargo nutrition editor basis (iOS 1.7.2, web v1.13.8, #34):** The Cargo and scan-review nutrition editor (`NutritionEditorSection`) edits the block its header names, from `NutritionSnapshot.editBasis`. An item with per-100 g values, or a blank item, reads **Nutrition · Per 100 g** (**Per 100 ml** for ml, l, cup and other volume units), and `applyingMacros` patches and sends `per100g`. Untouched fields keep their per-100 g values, and a household portion whose macros agree on one gram weight (a USDA cup) keeps its grams and follows the new density. A portion that disagrees is dropped and the server rebuilds package totals. Only an item with a portion and no per-100 g values reads **Per serving** and edits `perServing`, as before. Create and edit use the same rule, so typing 64 kcal on a 1 L whole milk item saves 64 kcal per 100 g either way. Before 1.7.2 the editor sent `{ per100g: null, perServing: … }`; the server (!85, `resolveOverrideEditBasis`) already repairs that on edit, and on create it divided the value by the package grams. Cargo detail uses the same label (`nutritionSectionTitle(unit:)`). There is no Meal override badge. QA: add a 1 L whole milk item with 64 kcal and check Cargo detail shows 64 kcal per 100 ml; edit one macro on a USDA item with a cup and check the other per-100 g values are unchanged.

**Supply menus (iOS 1.5.x):** The bottom-right `+` menu on Supply (**Supply actions**) offers **Add to Supply**, **Lists**, **Pull from list**, **Dock from Receipt**, and **Dock bought items to Cargo**. The Lists library menu (**Lists actions**) offers **New saved list…** and **Save Live Supply as a list…**; a saved list's menu (**List actions**) offers **Add to list**, **Add missing to Live**, **Duplicate this list** / **Restore this list**, **Archive this list**, and **Delete this list**. There are no toolbar list menus. Quick add (`SupplyQuickAddSheet`, `POST .../bulk-add`) takes a comma or newline jot. Cargo detail adds **Add to Supply** / **Remove from Supply** with a quantity sheet. Domain filters on Cargo/Galley trigger server reload; Supply applies domain + search client-side on the full list. Cargo and Galley search debounces remote queries (≥2 chars) — Cargo via `/search`, Galley via meals `q` param. Scan review opens a full edit sheet (name, qty, unit, domain, tags, expiry) before batch add to Cargo.

**Search polish (1.1.41, web v1.5.82):** Galley match mode passes `q` to `/meals/match` (server-side name filter) instead of client-only search. Cargo/Galley `ListCountHeader` shows a mini spinner while debounced remote search runs. Supply list shows a “No matches” empty state when filters/search hide all items but the list still has entries.

**Group & dock UX (1.1.42, web v1.6.0):** Web ownership transfer shows API errors (banner + toast) including recipient capacity limits. iOS meal edit removes redundant header Edit button; credit transfer uses amount text field with source balance cap. `TabDockActionModifier` pops the registered tab tag so switching tabs after Cargo detail no longer removes Galley’s `+` FAB.

**Credit transfer sync (1.2.2):** After a successful group credit transfer, `GroupSettingsViewModel.transferCredits` reloads `SessionStore` (then copies into the settings VM) so OrgSwitcherBar and the group header show the new active-org balance without switching groups.

**Copilot device QA checklist (before release):**
- Galley expanded: input spans full width; `+` FAB sits above trailing edge (not beside input).
- Galley/Cargo scroll down: bar collapses to chat chip; FAB animates down to bottom-right row.
- List rows scroll visibly behind the glass dock — no large blank band above the controls.
- Ask sheet: send a tool turn (e.g. “add butter to cargo”) — tool card appears, no red decode error banner after completion.
- Hub edit mode: scan FAB hidden. Supply empty list: inline **Add to Supply**, **Refresh list**, and **Pull from list**.
- Lists library and a saved list: the bottom-right `+` menu works with the dock expanded and collapsed.
- Manifest → chart icon → **Macros**: Week / Month / Custom, **Include today**, **Previous period**, **Notes**.
- Widgets: add Supply / Eat / Today; signed out shows **Open Ration to sign in**; a Supply tap shows **Bought** and does not dock.
- Cargo item detail: `⋯` includes Add to Supply; pop back restores list FAB.
- Cargo tab: open item detail, switch to Galley tab — Galley `+` FAB must remain visible.
- Galley meal detail: same `⋯` dock behavior; scroll last card clears dock; dock collapse on scroll still works.
- Galley meal → ingredient link → **Cargo tab slides in**; cargo `⋯` shows cargo actions (not Galley add/generate). Galley still has the meal if you switch back.
- Cargo connected meal → **Galley tab slides in**; meal `⋯` shows meal actions. Cargo stack is preserved.
- Hub / Supply / Manifest cargo or meal taps hand off to Cargo / Galley (originating tab stack is kept).
- Manifest entry → meal detail: tab slides to Galley; returning to Manifest still shows the calendar.
- Tab switch resets bar to expanded when allowance allows auto-expand; keyboard must stay closed until the composer is tapped.
- Collapsed chat chip: tap expands the bar and opens the keyboard when allowance allows; when exhausted (no free chats and insufficient credits), tap opens the paywall. Scroll-up expand alone must not open the keyboard.
- With keyboard open on any tab: composer stays directly above keyboard (not at top of screen).
- Copilot field: tap chevron-down to dismiss keyboard; scroll list/transcript to dismiss interactively.
- Tab dock send: prompt appears in Ask transcript with thinking/tool activity; keyboard dismisses on tab before Ask opens.
- Ask full screen: swipe down on composer dismisses keyboard only (chat stays open); X button closes chat.
- Single-line copilot bar: rotating example placeholder only (no static "Ask Ration…" row above field).
- Fast scroll on Cargo/Galley/Supply long lists (30s fling): no crash, dock collapse still works.
- During a long Copilot response, scroll upward: reading position remains stable; “Jump to latest” resumes auto-follow.
- Send at least three consecutive Copilot turns: every assistant response appears below the matching user prompt.
- On the dock (compact single-line): tap Return or the send arrow to submit. On the Ask sheet (growing): Return inserts a newline; use the send arrow to submit.
- Type a long prompt: the Ask composer grows with soft wrap through ten lines, then scrolls internally.
- Long-press assistant text: native selection handles with Select All / Copy (Textual `StructuredText`). Lists, headings, and code render as structured blocks — not a flat wall of text.
- With the keyboard open, swipe down over the composer and transcript: the keyboard follows the gesture and dismisses without moving the transcript to the top.
- Ask sheet: header stays on one compact row; assistant responses use the full content width; user messages remain right-aligned.
- Ask sheet: after send, sticky activity bar shows “Copilot is thinking” (or tool label) until assistant text streams in.
- Ask sheet and dock send (cold socket and open socket): the composer is empty on the tap, the user bubble is already in the transcript with one light haptic, and the text is never in both places. A multiline draft shrinks back to one line without a height jump.
- Reduce Motion ON: the new user bubble appears without the upward move.
- Send with no network: the bubble goes away, the error shows, and the text returns to the composer only if nothing new was typed.
- AI consent not yet given: the consent sheet shows and the draft stays.
- Repeat dock collapse/expand on Hub, Cargo, Galley, Manifest, and Supply: behavior must match (no stuck chip, no stuck expanded bar).
- Empty Cargo/Galley/Manifest/Supply lists: scroll down still collapses the dock to the chat chip. Hub edit mode: Copilot dock and scan FAB are hidden for the session.
- Ask sheet: with composer unfocused, swipe the transcript to dismiss keyboard; with composer focused, swipe-down on the capsule still dismisses.
- Return to a previously scrolled tab: the first restored offset does not spuriously collapse the Copilot dock.
- Trigger an expired/session-limit conversation: the stale transcript clears and the next turn starts a new conversation.
- Open each tab with a warm cache and delayed network: cached content appears without an empty flash or warning banner; refresh spinner remains visible.
- Fail a refresh while cache is visible: cached content remains and a refresh error is announced instead of appearing fresh.
- Cold open after 1h away: no warning banner during the first 15s; muted "Last updated …" caption only if refresh fails and data remains stale after grace.
- Pull-to-refresh during startup: no `CancellationError` banner; overlapping loads coalesce silently.
- Restore network after airplane mode: active tab refreshes without user action.
- Leave a cached tab open past the 30-minute threshold (after grace): the muted stale caption appears without covering the first row.
- Force logout as a Copilot response completes, then sign in as another user: no prior conversation snapshot is restored.

**Sprint 3 beauty & accessibility QA (before release):**
- Settings → Accessibility → Display & Text Size → Larger Text (AX5): Copilot dock, week navigator, sign-in CTAs, list rows — no clipping.
- Reduce Transparency ON: Icon FAB, Copilot dock, Ask composer use opaque `Theme.surface` (no illegible blur).
- Reduce Motion ON: `EmptyStateView` pulse, AI processing ring, Copilot streaming cursor — no infinite animation.
- VoiceOver: Cargo row announces expiry urgency band; filter button reports active-filter state; onboarding dots announce step X of Y.
- Empty Cargo/Galley/Supply/Manifest lists: centered symbol hero, readable copy, no layout jump when data arrives.
- Instruments (DEBUG): `SnapshotLoad` / `SnapshotSave` signposts visible under Performance category during tab open.

## Security notes

- Tokens live in the Keychain with `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`.
- The magic-link → code exchange is PKCE-protected (S256), so the `ration://`
  custom scheme cannot be abused to steal an intercepted auth code. Any orphaned
  verifier (e.g. an abandoned magic-link request) is deleted from the Keychain on
  every sign-out, not just a successful code exchange.
- No secrets are committed (`.gitignore` excludes `*.p8`, `Secrets.xcconfig`, provisioning).
- All requests are HTTPS; org isolation is enforced server-side from the JWT claim.
- Offline snapshots are scoped per `organizationId`; org switch clears stale cache.
  A **forced logout** (401 from an expired/revoked token) runs the same full wipe
  as explicit sign-out — snapshots, billing session state, the in-memory
  `SessionStore` cache, and cached authenticated images — via
  `AuthManager.onSignedOut`, wired once in `AppEnvironment.init()`. This closes a
  shared-device cross-account data leakage gap where a forced logout previously
  left another user's cached pantry/session data readable by the next sign-in.
- AI features require `aiConsentAt` in settings; server returns 403 `ai_consent_required`
  otherwise (enforced on all four AI entry points: scan, generate, import, plan-week).
  Client-side, a single `SessionStore.hasAIConsent` flag (loaded once at app start)
  and a shared `AIConsentCoordinator` ensure the full-screen consent gate is shown
  at most once across all four entry points, regardless of which one the user
  reaches first.
