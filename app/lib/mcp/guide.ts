/**
 * Server instructions (sent on `initialize`) and the `ration://guide`
 * resource (#18, #21). Rollout and app-version notes live here, not in tool
 * descriptions, so the tool list stays small and free of internal names.
 * Words follow `.cursor/rules/terminology.mdc` (#20).
 */

export const MCP_SERVER_INSTRUCTIONS = [
	"Ration is a kitchen: Cargo (stock), Galley (Meals), Manifest (Meals scheduled by date and slot), Supply (Supply Lists), and Daily Fuel (one person's own record of what they ate; each row is a Fuel entry).",
	"Call get_context first. Your client may keep an old tool list: when get_context.versions.toolsList differs from the one you saw, list tools again.",
	"Prefer ids from earlier replies over names.",
	"On a retry, reuse the same operationKey (and idempotencyKey) so a write is not applied twice.",
	"Pass confirm:true on destructive writes only after the person agrees.",
	"A failed call returns { ok:false, error:{ code, message, recoveryHint } }. For invalid_input, fix error.details.field and call again; nothing was changed.",
	"Nutrition numbers are not medical advice. More: resource ration://guide.",
].join(" ");

export const MCP_GUIDE_URI = "ration://guide";

export const MCP_GUIDE_MARKDOWN = `# Ration MCP guide

## Words
- **Cargo**: what the kitchen has in stock. A line is a Cargo item.
- **Galley**: the kitchen's Meals. A Meal has Ingredients.
- **Manifest**: Meals scheduled by date and slot (breakfast, lunch, dinner, snack). A row is a Manifest entry. Cooking a Manifest entry deducts Cargo; it is not eating.
- **Supply**: Supply Lists of Supply Items to buy. Docking moves bought Supply Items into Cargo.
- **Daily Fuel**: one person's own record of what they ate on a day. A row is a **Fuel entry**. Daily Fuel is private to that person, not the household.
- Tool names keep older words (diary, intake, inventory, meal_plan). The titles and descriptions use the words above.

## Ids
- Fuel entries have a stable \`fuelEntryId\`. It stays the same when the entry is edited; \`intakeId\` is the id of the current version and changes on edit. update_diary_food and void_diary_food accept either.
- Fuel entry replies return \`name\` (the food) and keep \`mealName\` for older clients.

## Retries and confirmation
- Writes take an \`operationKey\` (and sometimes \`idempotencyKey\`). Reuse the same keys on a retry: the first result comes back and nothing is applied twice.
- Destructive tools accept \`confirm\`. Pass \`confirm:true\` only after the person agrees; \`confirm:false\` changes nothing.
- If your client supports form elicitation (protocol 2026-07-28), a destructive call without \`confirm\` asks the person with a short form instead. Accept runs it; decline changes nothing.

## Errors
- Bad arguments come back as a tool result with \`error.code: "invalid_input"\`, \`error.details.field\` (the first bad field, for example \`date\` or \`items.0.quantity\`), \`error.details.fields\`, and a \`recoveryHint\`. Nothing was changed.
- Other failures use the same \`{ ok:false, error }\` shape (\`not_found\`, \`conflict\`, \`feature_disabled\`, \`rate_limited\`, ...).
- JSON-RPC errors are left for protocol problems (unknown tool, oversized arguments).

## What you see depends on the account
- Some tools are switched on per account while they roll out. A tool that is off for the signed-in person is left out of tools/list. If you call it from an older list, it answers \`feature_disabled\`.
- Daily Fuel, saved foods, barcode lookup and Apple Health export need the Ration iPhone app 1.6.0 or later on that person's phone; older versions do not show them.
- Apple Health samples are written by the iPhone, never by these tools.
- Some clients keep the tool list from an earlier session. \`get_context.versions.toolsList\` is a fingerprint of the current list: it changes whenever the tool list changes. Compare it on every session; if it differs from the list you cached (or a tool you remember is missing or answers unknown tool), list tools again and use only the tools in the new list.

## Nutrition
- Cargo nutrition is per 100 g (or 100 ml) from the label. Carbohydrate is \`carbsG\` everywhere; \`carbG\` is accepted as an alias on input.
- Never invent grams for a household unit. Confirm any \`nutritionWarnings\` with the person.
- \`nutrition.serving\` says what \`perServing\` covers. For \`per_100g\`, \`perServing\` is the per-100 g values: scale by the grams eaten.
- A Meal's fibre, sodium and other optional nutrients may be summed from only some Ingredients; \`partial_micronutrients\` says so.
- search_ingredients returns hits by \`matchType\` class (exact_name, contained_name, then semantic hits), highest \`matchScore\` first within a class. A semantic score runs high for short names, so compare scores only within a class. Use a hit for cooking only when \`cookMatch\` is true.
- Nothing here is medical advice.
`;

/** `serverInfo.name`, on every protocol era. */
export const MCP_SERVER_NAME = "Ration MCP";

/**
 * Display details for `initialize.serverInfo` (#21), matching
 * mcp-registry/server.json. Tools carry titles, not icons, to keep tools/list
 * small (#18).
 */
export const MCP_SERVER_DISPLAY = {
	title: "Ration Kitchen Agent Server",
	websiteUrl: "https://ration.mayutic.com/docs/api",
	icons: [
		{
			src: "https://ration.mayutic.com/static/ration-logo.png",
			mimeType: "image/png",
			sizes: ["512x512"],
		},
	],
};
