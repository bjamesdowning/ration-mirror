export type FlagRegistryEntry = {
	defaultEnabled: boolean;
	description: string;
	/** When true, exposed via root loader `clientFlags` (camelCase `clientKey` or flag key). */
	clientVisible?: boolean;
	/** camelCase key for React loaders; defaults to flag key with hyphens removed. */
	clientKey?: string;
	/**
	 * Shipped on iOS: on for iOS clients at or above `IOS_FEATURE_FLOOR` without
	 * asking Flagship. Flagship still decides web, MCP, and older iOS builds.
	 */
	iosAlwaysOn?: boolean;
};

/** Add entries when gating a feature. Keys must match Flagship dashboard (kebab-case). */
export const FLAG_REGISTRY: Record<string, FlagRegistryEntry> = {
	"apple-web-login": {
		defaultEnabled: false,
		description: "Sign in with Apple on web",
		clientVisible: true,
		clientKey: "appleWebLogin",
	},
	"ration-copilot": {
		defaultEnabled: false,
		description: "Native Ration Copilot chat on web and iOS",
		clientVisible: true,
		clientKey: "rationCopilot",
		iosAlwaysOn: true,
	},
	"copilot-onboarding-free": {
		defaultEnabled: false,
		description:
			"One-time iOS Ask Ration welcome briefing (intro + starter kitchen seed) for new users",
		iosAlwaysOn: true,
	},
	"ai-import-url": {
		defaultEnabled: false,
		description: "AI recipe import parent switch (web / social / photo lanes)",
		clientVisible: true,
		clientKey: "aiImportUrl",
		iosAlwaysOn: true,
	},
	"ai-import-web": {
		defaultEnabled: false,
		description:
			"Website recipe import (plain fetch + Supadata scrape + client assist)",
		clientVisible: true,
		clientKey: "aiImportWeb",
		iosAlwaysOn: true,
	},
	"ai-import-social": {
		defaultEnabled: false,
		description:
			"Social URL import (TikTok / Instagram / YouTube via metadata, captions, and spoken-audio ASR)",
		clientVisible: true,
		clientKey: "aiImportSocial",
		iosAlwaysOn: true,
	},
	"ai-import-photo": {
		defaultEnabled: false,
		description: "Screenshot / photo recipe import (Gemini vision)",
		clientVisible: true,
		clientKey: "aiImportPhoto",
		iosAlwaysOn: true,
	},
	"ai-scan-receipt": {
		defaultEnabled: false,
		description: "AI receipt / pantry vision scan (Cargo + Dock spend)",
		clientVisible: true,
		clientKey: "aiScanReceipt",
		iosAlwaysOn: true,
	},
	"ai-dock-from-receipt": {
		defaultEnabled: false,
		description: "Supply dock-from-receipt entry (match/complete)",
		clientVisible: true,
		clientKey: "aiDockFromReceipt",
		iosAlwaysOn: true,
	},
	"ai-generate-meal": {
		defaultEnabled: false,
		description: "AI meal generation",
		clientVisible: true,
		clientKey: "aiGenerateMeal",
		iosAlwaysOn: true,
	},
	"ai-plan-week": {
		defaultEnabled: false,
		description: "AI weekly meal planner",
		clientVisible: true,
		clientKey: "aiPlanWeek",
		iosAlwaysOn: true,
	},
	"app-review-login": {
		defaultEnabled: false,
		description: "App Store / TestFlight review email+password login on iOS",
		clientVisible: true,
		clientKey: "appReviewLogin",
	},
	"nutrition-engine": {
		defaultEnabled: false,
		description:
			"USDA nutrition resolve, recipe/cargo snapshots, and Galley panel",
		clientVisible: true,
		clientKey: "nutritionEngine",
		iosAlwaysOn: true,
	},
	"nutrition-ai-estimate": {
		defaultEnabled: false,
		description:
			"AI nutrient estimates on AI ingest paths when USDA resolve misses",
		clientVisible: true,
		clientKey: "nutritionAiEstimate",
		iosAlwaysOn: true,
	},
	"nutrition-manifest": {
		defaultEnabled: false,
		description: "Manifest daily nutrition totals and intake logging",
		clientVisible: true,
		clientKey: "nutritionManifest",
		iosAlwaysOn: true,
	},
	"nutrition-goals": {
		defaultEnabled: false,
		description: "Personal nutrition goals and vs-goal views",
		clientVisible: true,
		clientKey: "nutritionGoals",
		iosAlwaysOn: true,
	},
	"nutrition-cook-log-split": {
		defaultEnabled: false,
		description:
			"Separate Manifest Cook (shared) from Log my serving (private intake)",
		clientVisible: true,
		clientKey: "nutritionCookLogSplit",
		iosAlwaysOn: true,
	},
	"cargo-quick-eat": {
		defaultEnabled: false,
		description:
			"Cargo Quick Eat: snack on Manifest with best-effort pantry deduct + optional intake",
		clientVisible: true,
		clientKey: "cargoQuickEat",
		iosAlwaysOn: true,
	},
	"nutrition-intake-notes": {
		defaultEnabled: false,
		description:
			"Optional private notes (≤280 chars) on Manifest Eat / Quick Eat intake logs",
		clientVisible: true,
		clientKey: "nutritionIntakeNotes",
		iosAlwaysOn: true,
	},
	"nutrition-cross-org-diary": {
		defaultEnabled: false,
		description:
			"Personal intake summary/history aggregates across all kitchens for the signed-in user",
		clientVisible: true,
		clientKey: "nutritionCrossOrgDiary",
		iosAlwaysOn: true,
	},
	"nutrition-async-recompute": {
		defaultEnabled: false,
		description:
			"Async queue-backed meal nutrition recompute (requires NUTRITION_RECOMPUTE_QUEUE)",
	},
	"nutrition-fast-log": {
		defaultEnabled: false,
		description:
			"Personal food log that writes intake without Cargo or a Manifest entry",
		clientVisible: true,
		clientKey: "nutritionFastLog",
	},
	"nutrition-saved-food": {
		defaultEnabled: false,
		description:
			"Person-owned saved foods for starring and custom macros. On only when nutrition-fast-log is on",
		clientVisible: true,
		clientKey: "nutritionSavedFood",
		iosAlwaysOn: false,
	},
	"nutrition-barcode-diary": {
		defaultEnabled: false,
		description:
			"Log to Fuel barcode lookup. USDA Branded exact gtinUpc, then an editable custom add. On only when nutrition-fast-log is on",
		clientVisible: true,
		clientKey: "nutritionBarcodeDiary",
		iosAlwaysOn: false,
	},
	"nutrition-photo-log": {
		defaultEnabled: false,
		description:
			"Log to Fuel photo draft. On only when nutrition-fast-log is on. A model call debits the scan price",
		clientVisible: true,
		clientKey: "nutritionPhotoLog",
		iosAlwaysOn: false,
	},
	"nutrition-health-export": {
		defaultEnabled: false,
		description:
			"One-way Apple Health export of Fuel logs (every usable log from iOS 1.6.41, except an AI estimate until you accept it): writes, edits, and removals. On only when nutrition-fast-log is on. iOS below 1.6.39 fails closed. The device writes HealthKit. No plan check",
		clientVisible: true,
		clientKey: "nutritionHealthExport",
		iosAlwaysOn: false,
	},
	"nutrition-fuel-page": {
		defaultEnabled: false,
		description:
			"Fuel page, personal daily log cap, and the Fuel photo queue. On only when nutrition-fast-log is on",
		clientVisible: true,
		clientKey: "nutritionFuelPage",
		iosAlwaysOn: false,
	},
	"nutrition-water": {
		defaultEnabled: false,
		description:
			"Water tracking in Daily Fuel: water bar, water logs, a water goal, MCP water tools, and Apple Health dietaryWater (iOS 1.7.3+). On only when nutrition-fast-log and nutrition-fuel-page are on. Free for everyone; never counts toward the Fuel cap",
		clientVisible: true,
		clientKey: "nutritionWater",
		iosAlwaysOn: false,
	},
	"plan-fuel-actions": {
		defaultEnabled: false,
		description:
			"Cargo and Galley plan-or-log actions, Manifest cook-then-log, and cargo plan lines. On only when nutrition-fast-log and nutrition-fuel-page are on. iOS below 1.6.16 fails closed",
		clientVisible: true,
		clientKey: "planFuelActions",
		iosAlwaysOn: false,
	},
	"feature-enablement-consent": {
		defaultEnabled: false,
		description:
			"Feature enablement onboarding (AI + Macro Tracking) and web AI consent parity gate",
		clientVisible: true,
		clientKey: "featureEnablementConsent",
		iosAlwaysOn: true,
	},
	"supply-multi-lists": {
		defaultEnabled: false,
		description: "Saved lists that pull into Live Supply",
		clientVisible: true,
		clientKey: "supplyMultiLists",
		iosAlwaysOn: true,
	},
	"share-extension-import": {
		defaultEnabled: false,
		description:
			"Visible Share Extension recipe import with durable in-app resume. Default off. Not iosAlwaysOn. In-app import stays on the existing ai-import flags.",
		clientVisible: true,
		clientKey: "shareExtensionImport",
		iosAlwaysOn: false,
	},
	"share-import-kitchen-picker": {
		defaultEnabled: false,
		description:
			"Share import asks which kitchen to charge before credits move. Default off. Not iosAlwaysOn. iOS below 1.6.49 fails closed via X-Ration-Client.",
		clientVisible: true,
		clientKey: "shareImportKitchenPicker",
		iosAlwaysOn: false,
	},
	"cargo-embedding-gemma-2": {
		defaultEnabled: false,
		description:
			"Per-kitchen Cargo embeddings on EmbeddingGemma 2 and ration-cargo-eg2. Off keeps embeddinggemma-300m and ration-cargo.",
		clientVisible: false,
		iosAlwaysOn: false,
	},
	"copilot-confirm-scope": {
		defaultEnabled: false,
		description:
			"Copilot bulk Cargo apply asks for host Approve/Deny in the same turn as the preview, and keeps write tools for 15 minutes after a preview so a short reply like 'yes' can apply. Off keeps typed confirmation and keyword-only tool scoping.",
		clientVisible: false,
		iosAlwaysOn: false,
	},
	"copilot-recovery-tuning": {
		defaultEnabled: false,
		description:
			"Copilot stall recovery: one retry within 60s for live turns, 429/5xx retry, final-step answer guard, billing_stopped notice, AI Gateway request timeout, and an immediate stall message for iOS builds before 1.6.40. Off keeps Think's default recovery.",
		clientVisible: false,
		iosAlwaysOn: false,
	},
};

/** Registry keys — narrows as entries are added to FLAG_REGISTRY. */
export type FlagKey = keyof typeof FLAG_REGISTRY & string;

const KEBAB_CASE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

export function isValidFlagKey(key: string): boolean {
	return KEBAB_CASE.test(key);
}

export function assertRegistryDefaults(): void {
	for (const [key, entry] of Object.entries(FLAG_REGISTRY)) {
		if (!isValidFlagKey(key)) {
			throw new Error(`Invalid flag key "${key}": use kebab-case`);
		}
		if (entry.defaultEnabled !== false) {
			throw new Error(
				`Flag "${key}" must have defaultEnabled: false for safe rollout`,
			);
		}
	}
}

export function getClientFlagKey(
	flag: string,
	entry: FlagRegistryEntry,
): string {
	if (entry.clientKey) return entry.clientKey;
	return flag.replace(/-([a-z0-9])/g, (_, c: string) => c.toUpperCase());
}
