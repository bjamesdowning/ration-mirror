# Macro tracking, goals, and intake

When nutrition goals and Manifest nutrition are enabled for your account, Ration can compare daily intake to optional personal targets and keep a rolling history on Manifest.

**Not medical advice.** Goals and day totals are optional planning aids, not clinical guidance.

## Personal goals

On the web, open **Hub → Settings → Preferences** (nutrition goals section, when nutrition is enabled for your account). On iPhone, tap your profile picture → **Account** → **Nutrition Goals** and tap **Save**. Set **only the nutrients you care about** — energy (kcal) and/or any macros (protein, carbs, fat, fiber). Empty fields stay unset and are **not** shown on Manifest. At least one nutrient is required to save. Saving requires **Macro Tracking** enabled under Feature enablement. Clear removes the active goal.

Goals are **personal to the signed-in user** (not shared with kitchen members). Each person in the same group can set different targets.

## Water (Daily Fuel)

When water tracking is on for your account (it needs the Fuel page), the iPhone **Fuel** page shows a **water bar** beside your rings. It is **free for everyone** and never counts toward the Fuel log limit.

- **Tap** the bar to add your last amount (first time: **250 ml**, or **8 fl oz** with Imperial or Cooking units). **Undo** shows for about five seconds.
- **Long-press** the bar or tap its **+** badge for presets, a custom amount, and the day's water logs (swipe to delete one).
- One log can be up to **5,000 ml** and a day up to **10,000 ml**. Taps stay off while you are offline.
- **Water goal** (optional): set it on **Nutrition Goals** in ml, or in fl oz with Imperial or Cooking units. Ration never suggests a water target. Without a goal the bar shows a dashed outline and **Set water goal**. Past the goal the bar stays full and shows the extra, for example *+300 ml*.
- With a water goal, the week under the rings gains a **Water** row in the same green quarters as the macros.
- Water is part of your food tracking: the same **Macro Tracking** consent, private to you, kept about **13 months**, included in your nutrition export, and erased with your intake.
- **Apple Health** (iPhone 1.7.3 or later, when export is on): each water log is copied as **Dietary Water** in millilitres, and removed if you undo or delete it. Ration asks for water permission the first time you log water.

Agents (MCP): `log_water`, `void_water_log` (needs `confirm: true`), `get_water_summary`; `set_nutrition_goal` accepts `waterMl` (leave it out to keep the current water goal, `null` to clear it).

## Manifest preference strip

When both **nutrition-manifest** and **nutrition-goals** are on:

- Days show adherence-neutral progress for **set targets only** (e.g. `1,240 / 2,000 kcal · 95 / 200 g protein`).
- If you have no active goal, Manifest shows a compact **No goals** empty state with a link to Settings preferences.
- Intake can still be logged without goals; the strip stays on “No goals” until you set preferences.

Flags off: Manifest nutrition chrome is unchanged (no preference strip).

## Manifest Eat (plate-up)

**Legacy Consume:** Marking Manifest entries consumed deducts pantry stock. It does **not** write personal intake. `logNutrition` and `portions` on that call are ignored. Personal intake is **Log my serving** on a prepared entry when Cook/Log split is on, or Quick Eat. There is no plate-up on Consume.

**Cook / Log split (when enabled for your account):**

- **Cook** — Shared household action: deducts Cargo once and marks the plan entry *Prepared*. Does **not** write personal nutrition.
- **Log my serving** / **Edit serving** — Private to you. Opens plate-up for **how much you ate**: type any amount (0.01–100 servings) or use the stepper; optional **g / oz** when the meal has recipe-ingredient mass (`gramsPerServing`). Macros are `perServing × servings` and update live. Mass is ingredient grams, not cooked plated weight. Records a snapshot on your private intake row (including the unit you used, for edit round-trip). On iPhone, plate-up and Quick Eat include **Private note (optional)**. On the web, plate-up shows **Notes (optional)** (**Private note for this log**) only when intake notes are enabled. A note is private, at most 280 characters, and is stored only when intake notes are enabled.
- **Hand-set Meal nutrition** — A Meal whose per-serving values were typed by hand (an `update_meal` `nutritionOverride`, shown as Coverage 100% with no Ingredient attribution) logs the same way: macros are those values × servings. A Meal whose nutrition is still unresolved (no coverage, no Ingredient attribution) is refused with `nutrition_unavailable` instead of logging 0 kcal.
- **Explicit Macro Tracking** — First personal log requires Macro Tracking to be enabled in Settings → Feature enablement when that section is shown (versioned nutrition purposes under the hood). Consent is **not** an inline Eat field and is not implied by Cook, Prepared status, or saving goals.
- **Remove my log** — Clears your personal intake for that entry without undoing Cook/Prepared.

You can Cook without ever logging a personal serving.

## Ask / MCP

When nutrition flags and consent allow, Copilot and MCP can:

- Return **remaining vs goal** on `get_nutrition_summary` (`vsGoal`; UTC calendar day, not a dinner-only slice).
- Match cookable meals with compact per-serving nutrition and an optional kcal cap.
- Log **Eat** on a prepared Manifest meal (`log_manifest_intake`) as servings (half → `0.5`, a third → `0.33`, a few bites → `0.1`) or `amount` + `unit` (`g` / `oz`) when `get_meal_plan` includes `gramsPerServing`.
- Log **Quick Eat** (`quick_eat_cargo`) for “I just ate X” — creates a missing pantry line, then deducts it.

Not medical advice. Agents never prescribe calorie targets.

## Galley Cook and Add to Manifest

When **nutrition-cook-log-split** is on (same Flagship cohort as Manifest Cook/Eat):

- **Galley → Cook meal** prepares a Manifest entry for **today** (household-visible) and may open **Log my serving** when **nutrition-manifest** is also on.
- **Galley → Add to Manifest** opens Add-to-plan with the meal and day set; you still confirm before it is scheduled.
- Other household members see the Prepared meal on Manifest and can log their own serving separately.

Flags off: Galley Cook does not touch Manifest; Add to Manifest is not shown.

## Day totals and calendar

- **Day view** — Lists intake rows for the active day (energy and macros when present).
- **Month calendar** — Tap the Manifest date-range control to open an overlay: green dots for planned meals, markers for days with logged intake. Dates older than about **13 months** are muted with a note that history is kept for 13 months.
- **Cross-kitchen diary** (when enabled for your account) — Day totals and history include intake you logged in **any** of your kitchens, not only the active group. Rows may show a kitchen name chip so you can tell Shared Home breakfast from a personal-kitchen snack. Other members still never see your kcal.
- **Privacy** — Goals and intake are private to the signed-in user. Shared Flight Recorder and kitchen events stay logistics-only.
- **Org delete / leave** — Leaving or deleting a shared kitchen does **not** erase your personal intake; labels may fall back to saved snapshots after the kitchen is gone.

Intake rows older than roughly **396 days (~13 months)** are purged on the same schedule as other kitchen-event cleanup. Account purge removes goals and intake with your data.

## Macros page (iPhone)

On **Manifest**, tap the chart icon at the top-left to open **Macros**. The page is iPhone-only. **Range** offers **Week** (follows your **Week starts** setting, Sunday or Monday), **Month** (this calendar month), or **Custom** (**Choose dates** → **Start** / **End**, up to 93 days).

- **Daily average** — Calories (kcal), **P**, **C**, **F**, and **Fiber** when known, shown against your goals when set. The average is the mean of days with at least one log. The caption reads *N of M days logged*. With nothing logged, the page says *Log intakes on Manifest to see averages.* **Include today** is on by default. Turn it off to drop today from that average. The **Days** list and the energy sparkline still include today.
- **Previous period** — The change versus the same number of days immediately before. A calendar month compares with that many days. The comparison covers calories, protein, carbs, and fat. Fiber stays on the average bars. Both periods need logs; otherwise the page says *Log intakes in both periods to compare them.* **Nutrition goals** opens your goals.
- **Days** — Each day's kcal and macros, newest first, including today even when **Include today** is off.
- **Notes** — Private intake notes in the range: the meal name (or **Intake**), the note, and the date. You write them on **Log my serving** / plate-up or **Quick Eat**, up to 280 characters. Turning off **Include today** also hides today's notes. An empty range says *No notes in this range.* The Macros page has no tags.

Macros reads the same private intake log as Manifest; housemates never see it. Footer: *Not medical advice. Goals and totals are planning aids only.*

On iPhone, the **Today** Home Screen widget (large size) also shows remaining calories, protein, carbs, and fat when you have goals and Macro Tracking is on, and the **Eat** widget logs one piece from Cargo as a private serving. See *Home Screen widgets (iPhone)*.

## Flight Recorder

The Hub **Flight Recorder** widget shows recent kitchen activity (cooks, docks, expiries). Shared events show preparation logistics only — **personal kcal and plate-up servings are not shown** to other household members. Your private intake history lives on nutrition summary/day views.

## Agents

Ask Ration (Copilot) and MCP can read and act on nutrition when Flagship flags and `mcp:nutrition:read` / `mcp:nutrition:write` scopes allow:

- **Reads:** `get_nutrition_summary`, `list_nutrition_intakes`; `get_meal_plan` and `get_kitchen_summary` use household `status` `planned` or `cooked` (`cookedAt` or legacy `consumedAt`). Cooking is not eating. `loggedByYou` and, on `get_meal_plan`, the caller’s `personalIntake` plus `gramsPerServing` appear only when nutrition flags, `mcp:nutrition:read`, and intake consent allow.
- **Cook (shared):** `cook_manifest_entries` or Galley `consume_meal` (Manifest bridge when **nutrition-cook-log-split** is on) — Cargo/Prepared only; never personal intake.
- **Eat (private):** `log_manifest_intake` / `clear_manifest_intake`, each with a request-level operation key; consent must already be active in Ration. Portions are `servings` (0.01–100) or `amount` + `unit` (`serving` | `g` | `oz`). If mass is requested but `gramsPerServing` is missing, agents should ask for a serving fraction — they must not invent grams.
- **Goals:** `set_nutrition_goal` / `clear_nutrition_goal`. Store only numbers the person states. Do not suggest, calculate, or invent a target.

When **nutrition-cook-log-split** is on, `consume_manifest_entries` is refused (`cook_eat_split_required`) — use Cook then Eat. External MCP Flagship context uses `clientPlatform` `mcp` + web `APP_VERSION` (never a faked iOS version). First-party Copilot Ask inherits the originating web/ios client. See *MCP tools reference*.

## Related

- *Nutrition overview* — USDA vs estimate vs blank.
- *Manifest (meal plan)* — Consume / Cook / Log my serving and calendar controls.
- *Hub dashboard and settings* — Goals UI and Hub widgets.
- *Home Screen widgets (iPhone)* — Today and Eat widgets.
