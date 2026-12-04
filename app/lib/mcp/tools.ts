import type { McpServer } from "@modelcontextprotocol/server";
import type { McpToolContext } from "./auth";
import { registerResourcesAndPrompts } from "./resources";
import type { McpToolsEnv } from "./tool-runtime";
import { finalizeMcpToolSurface } from "./tool-surface";
import { registerBillingTools } from "./tools/billing";
import { registerDiaryNutritionTools } from "./tools/diary";
import { registerKitchenEventTools } from "./tools/events";
import { registerFoodLogTools } from "./tools/food-log";
import { registerGalleyTools } from "./tools/galley";
import { registerHealthExportTools } from "./tools/health-export";
import { registerInventoryTools } from "./tools/inventory";
import { registerManifestTools } from "./tools/manifest";
import { registerNutritionTools } from "./tools/nutrition";
import { registerPreferencesTools } from "./tools/preferences";
import { registerReadTools } from "./tools/read";
import { registerSavedFoodTools } from "./tools/saved-food";
import { registerSupplyTools } from "./tools/supply";
import { registerWaterTools } from "./tools/water";

/**
 * Registers the credit-free MCP kitchen tool surface.
 * Billed Gemini jobs (scan, URL import, Galley Generate, Plan Week) stay on
 * native web/iOS only — they are not MCP or Copilot tools.
 */
export async function registerTools(
	server: McpServer,
	env: Cloudflare.Env & { __mcp: McpToolContext },
): Promise<void> {
	registerResourcesAndPrompts(server);

	const toolsEnv = env as McpToolsEnv;
	registerReadTools(server, toolsEnv);
	registerKitchenEventTools(server, toolsEnv);
	registerBillingTools(server, toolsEnv);
	registerInventoryTools(server, toolsEnv);
	registerGalleyTools(server, toolsEnv);
	registerManifestTools(server, toolsEnv);
	registerSupplyTools(server, toolsEnv);
	registerPreferencesTools(server, toolsEnv);
	registerNutritionTools(server, toolsEnv);
	await registerDiaryNutritionTools(server, toolsEnv);
	await registerSavedFoodTools(server, toolsEnv);
	await registerFoodLogTools(server, toolsEnv);
	await registerHealthExportTools(server, toolsEnv);
	await registerWaterTools(server, toolsEnv);
	// Sorted, caller-filtered, compact tools/list (#18, #21).
	await finalizeMcpToolSurface(server);
}
