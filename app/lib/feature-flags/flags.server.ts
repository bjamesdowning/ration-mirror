import { isVersionAtLeast } from "~/lib/client-version";
import {
	healthExportClientAllowed,
	nutritionFastLogClientAllowed,
	planFuelActionsClientAllowed,
} from "~/lib/nutrition/fuel-capture";
import { shareImportKitchenPickerClientAllowed } from "~/lib/share-import-kitchen.server";
import type { FlagshipEvaluationContext } from "./context.server";
import { FLAG_REGISTRY, type FlagKey, getClientFlagKey } from "./registry";

function parseFeatureFlagOverrides(env: Env): Record<string, boolean> | null {
	const raw = env.FEATURE_FLAG_OVERRIDES?.trim();
	if (!raw) return null;
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (
			parsed === null ||
			typeof parsed !== "object" ||
			Array.isArray(parsed)
		) {
			return null;
		}
		const result: Record<string, boolean> = {};
		for (const [key, value] of Object.entries(parsed)) {
			if (typeof value === "boolean") {
				result[key] = value;
			}
		}
		return result;
	} catch {
		return null;
	}
}

function getEnvOverride(env: Env, flag: string): boolean | undefined {
	const overrides = parseFeatureFlagOverrides(env);
	if (!overrides || !(flag in overrides)) return undefined;
	return overrides[flag];
}

/** First iOS release that ships every `iosAlwaysOn` feature. */
export const IOS_FEATURE_FLOOR = "1.5.0";

function isShippedIosClient(context: FlagshipEvaluationContext): boolean {
	const version = context.clientVersion;
	return (
		context.clientPlatform === "ios" &&
		typeof version === "string" &&
		isVersionAtLeast(version, IOS_FEATURE_FLOOR)
	);
}

async function evaluateFlagBinding(
	flags: Flagship,
	flag: string,
	defaultEnabled: boolean,
	context: FlagshipEvaluationContext,
): Promise<boolean> {
	try {
		const flagshipContext: FlagshipEvaluationContext = {};
		for (const [key, value] of Object.entries(context)) {
			if (key.startsWith("testFlag:")) continue;
			flagshipContext[key] = value;
		}
		return await flags.getBooleanValue(flag, defaultEnabled, flagshipContext);
	} catch {
		// Local Vite dev / Miniflare may expose FLAGS but require remote execution.
		return defaultEnabled;
	}
}

export async function isFeatureEnabled(
	env: Env,
	flag: string,
	context: FlagshipEvaluationContext,
): Promise<boolean> {
	const entry = FLAG_REGISTRY[flag];
	if (!entry) {
		return false;
	}

	const override = getEnvOverride(env, flag);
	if (override !== undefined) {
		return override;
	}

	if (env.RATION_ENV !== "production") {
		const testValue = context[`testFlag:${flag}`];
		if (typeof testValue === "boolean") return testValue;
	}

	if (entry.iosAlwaysOn && isShippedIosClient(context)) {
		return true;
	}

	if (!env.FLAGS) {
		return entry.defaultEnabled;
	}

	return evaluateFlagBinding(env.FLAGS, flag, entry.defaultEnabled, context);
}

/**
 * Client flags are UI capabilities, not the raw dashboard variations. Keep
 * nutrition children fail-closed when their server-side parent is unavailable.
 */
export function applyClientFlagDependencies(
	flags: Record<string, boolean>,
): Record<string, boolean> {
	const result = { ...flags };
	const engine = result.nutritionEngine === true;
	const manifest = engine && result.nutritionManifest === true;
	const cookLogSplit = manifest && result.nutritionCookLogSplit === true;

	if ("nutritionManifest" in result) {
		result.nutritionManifest = manifest;
	}
	if ("nutritionCookLogSplit" in result) {
		result.nutritionCookLogSplit = cookLogSplit;
	}
	if ("cargoQuickEat" in result) {
		result.cargoQuickEat = cookLogSplit && result.cargoQuickEat === true;
	}
	if ("nutritionAiEstimate" in result) {
		result.nutritionAiEstimate = engine && result.nutritionAiEstimate === true;
	}
	if ("nutritionIntakeNotes" in result) {
		result.nutritionIntakeNotes =
			cookLogSplit && result.nutritionIntakeNotes === true;
	}
	if ("nutritionCrossOrgDiary" in result) {
		const goals = engine && result.nutritionGoals === true;
		result.nutritionCrossOrgDiary =
			result.nutritionCrossOrgDiary === true && (manifest || goals);
	}
	if ("nutritionSavedFood" in result) {
		result.nutritionSavedFood =
			result.nutritionFastLog === true && result.nutritionSavedFood === true;
	}
	if ("nutritionBarcodeDiary" in result) {
		result.nutritionBarcodeDiary =
			result.nutritionFastLog === true && result.nutritionBarcodeDiary === true;
	}
	if ("nutritionPhotoLog" in result) {
		result.nutritionPhotoLog =
			result.nutritionFastLog === true && result.nutritionPhotoLog === true;
	}
	if ("nutritionHealthExport" in result) {
		result.nutritionHealthExport =
			result.nutritionFastLog === true && result.nutritionHealthExport === true;
	}
	if ("nutritionFuelPage" in result) {
		result.nutritionFuelPage =
			result.nutritionFastLog === true && result.nutritionFuelPage === true;
	}
	if ("nutritionWater" in result) {
		result.nutritionWater =
			result.nutritionFuelPage === true && result.nutritionWater === true;
	}
	if ("planFuelActions" in result) {
		result.planFuelActions =
			result.nutritionFuelPage === true && result.planFuelActions === true;
	}
	return result;
}

/** Evaluate all registry flags marked clientVisible — once per request. */
export async function getClientSafeFlags(
	env: Env,
	context: FlagshipEvaluationContext,
): Promise<Record<string, boolean>> {
	const result: Record<string, boolean> = {};
	const flags = Object.keys(FLAG_REGISTRY);

	await Promise.all(
		flags.map(async (flag) => {
			const entry = FLAG_REGISTRY[flag];
			if (!entry?.clientVisible) return;
			const clientKey = getClientFlagKey(flag, entry);
			if (
				(flag === "nutrition-fast-log" ||
					flag === "nutrition-saved-food" ||
					flag === "nutrition-barcode-diary" ||
					flag === "nutrition-photo-log" ||
					flag === "nutrition-health-export" ||
					flag === "nutrition-fuel-page" ||
					flag === "nutrition-water") &&
				!nutritionFastLogClientAllowed(context)
			) {
				result[clientKey] = false;
				return;
			}
			if (
				flag === "plan-fuel-actions" &&
				!planFuelActionsClientAllowed(context)
			) {
				result[clientKey] = false;
				return;
			}
			if (
				flag === "nutrition-health-export" &&
				!healthExportClientAllowed(context)
			) {
				result[clientKey] = false;
				return;
			}
			if (
				flag === "share-import-kitchen-picker" &&
				!shareImportKitchenPickerClientAllowed(context)
			) {
				result[clientKey] = false;
				return;
			}
			result[clientKey] = await isFeatureEnabled(env, flag, context);
		}),
	);

	return applyClientFlagDependencies(result);
}

export type {
	AgentOriginatingClient,
	ClientSurface,
	FlagshipEvaluationContext,
} from "./context.server";
export {
	buildAgentFlagContext,
	buildMobileFlagContext,
	buildSystemFlagContext,
	buildWebFlagContext,
} from "./context.server";
export { FLAG_REGISTRY, type FlagKey };
