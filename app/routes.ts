import { index, type RouteConfig, route } from "@react-router/dev/routes";

export default [
	route("robots.txt", "routes/robots-txt.ts"),
	route("sitemap.xml", "routes/sitemap.xml.ts"),
	route("llms.txt", "routes/llms-txt.ts"),
	route("llms-full.txt", "routes/llms-full-txt.ts"),
	route(".well-known/api-catalog", "routes/well-known.api-catalog.ts"),
	route(
		".well-known/oauth-protected-resource",
		"routes/well-known.oauth-protected-resource.ts",
	),
	route(
		".well-known/oauth-authorization-server",
		"routes/well-known.oauth-authorization-server.ts",
	),
	route(
		".well-known/oauth-authorization-server/api/auth",
		"routes/well-known.oauth-authorization-server.api-auth.ts",
	),
	route(
		".well-known/openid-configuration",
		"routes/well-known.openid-configuration.ts",
	),
	route(
		".well-known/openid-configuration/api/auth",
		"routes/well-known.openid-configuration.api-auth.ts",
	),
	route(
		".well-known/mcp/server-card.json",
		"routes/well-known.mcp.server-card.ts",
	),
	route(".well-known/ai-catalog.json", "routes/well-known.ai-catalog.ts"),
	route(
		".well-known/mcp-registry-auth",
		"routes/well-known.mcp-registry-auth.ts",
	),
	route(
		".well-known/apple-app-site-association",
		"routes/well-known.apple-app-site-association.ts",
	),
	route(
		".well-known/agent-skills/index.json",
		"routes/well-known.agent-skills.index.ts",
	),
	route(
		".well-known/agent-skills/:skillName/SKILL.md",
		"routes/well-known.agent-skills.$skillName.SKILL.ts",
	),
	route("auth.md", "routes/auth-md.ts"),
	route("setup.md", "routes/setup-md.ts"),
	route("mcp.md", "routes/mcp-md.ts"),
	route("connect", "routes/connect.tsx"),
	route("connect/claim", "routes/connect.claim.tsx"),
	index("routes/home.tsx"),
	route("docs/api", "routes/docs.api.tsx"),
	route("invitations/accept", "routes/invitations.accept.tsx"),
	route("select-group", "routes/select-group.tsx"),
	route("auth/verify", "routes/auth.verify.tsx"),
	route("auth/review-login", "routes/auth.review-login.ts"),
	route("auth/magic-link/continue", "routes/auth.magic-link.continue.tsx"),
	route("auth/mobile-callback", "routes/auth.mobile-callback.tsx"),
	route("auth/mobile-callback/open", "routes/auth.mobile-callback.open.tsx"),
	route("oauth/sign-in", "routes/oauth.sign-in.tsx"),
	route("oauth/consent", "routes/oauth.consent.tsx"),
	route("oauth/consent/submit", "routes/oauth.consent.submit.ts"),
	route("oauth/select-org", "routes/oauth.select-org.tsx"),
	route("oauth/return", "routes/oauth.return.tsx"),
	route("oauth/error", "routes/oauth.error.tsx"),

	// Hub
	route("hub", "routes/hub.tsx", [
		index("routes/hub/index.tsx"),
		route("settings", "routes/hub/settings.tsx"),
		route("checkout/return", "routes/hub/checkout.return.tsx"),
		route("pricing", "routes/hub/pricing.tsx"),

		// Cargo
		route("cargo", "routes/hub/cargo.tsx"),
		route("cargo/:id", "routes/hub/cargo.$id.tsx"),

		// Galley
		route("galley", "routes/hub/galley.tsx"),
		route("galley/new", "routes/hub/galley.new.tsx"),
		route("galley/:id", "routes/hub/galley.$id.tsx"),
		route("galley/:id/edit", "routes/hub/galley.$id.edit.tsx"),

		// Groups
		route("groups/new", "routes/hub/groups.new.tsx"),

		// Supply
		route("supply", "routes/hub/supply.tsx"),
		route("supply/lists", "routes/hub/supply.lists.tsx"),
		route("supply/lists/:id", "routes/hub/supply.lists.$id.tsx"),

		// Manifest (Meal Planning Calendar)
		route("manifest", "routes/hub/manifest.tsx"),
		route("fuel", "routes/hub/fuel.tsx"),
		route("fuel/analytics", "routes/hub/fuel.analytics.tsx"),
	]),

	// Admin
	route("admin", "routes/admin.tsx"),

	// About
	route("about", "routes/about.tsx"),

	// User guide (docs/fin SoT)
	route("help", "routes/help.tsx"),
	route("help/:slug", "routes/help.$slug.tsx"),

	// Blog
	route("blog", "routes/blog.tsx"),
	route("blog/rss.xml", "routes/blog.rss.xml.ts"),
	route("blog/:slug", "routes/blog.$slug.tsx"),

	// Shared (public) routes
	route("shared/:token", "routes/shared.$token.tsx"),
	route("shared/manifest/:token", "routes/shared.manifest.$token.tsx"),

	// API - Admin
	route("api/admin/users", "routes/api/admin.users.ts"),
	route("api/admin/metrics", "routes/api/admin.metrics.ts"),
	route(
		"api/shared/:token/items/:itemId",
		"routes/api/shared.$token.items.$itemId.ts",
	),
	route("api/shared/:token/items", "routes/api/shared.$token.items.ts"),

	// API - Meals
	route("api/meals", "routes/api/meals.ts"),
	route("api/meals/match", "routes/api/meals.match.ts"),
	route("api/meals/:id", "routes/api/meals.$id.ts"),
	route("api/meals/:id/cook", "routes/api/meals.$id.cook.ts"),
	route(
		"api/meals/generate/status/:requestId",
		"routes/api/meals.generate.status.$requestId.ts",
	),
	route("api/meals/generate", "routes/api/meals.generate.ts"),
	route("api/meals/clear-selections", "routes/api/meals.clear-selections.ts"),
	route("api/meals/:id/toggle-active", "routes/api/meals.$id.toggle-active.ts"),
	route("api/meals/import", "routes/api/meals.import.ts"),
	route("api/meals/import/confirm", "routes/api/meals.import.confirm.ts"),
	route(
		"api/meals/import/status/:requestId",
		"routes/api/meals.import.status.$requestId.ts",
	),

	// API - Provisions (single-item meals)
	route("api/provisions", "routes/api/provisions.ts"),
	route("api/provisions/:id", "routes/api/provisions.$id.ts"),

	// API - Tag registry
	route("api/tags", "routes/api/tags.ts"),
	route("api/tags/:id/merge", "routes/api/tags.$id.merge.ts"),
	route("api/tags/:id", "routes/api/tags.$id.ts"),

	// API - Cargo (static paths before :id)
	route("api/cargo", "routes/api/cargo.ts"),
	route("api/cargo/export", "routes/api/cargo.export.ts"),
	route("api/cargo/batch", "routes/api/cargo.batch.tsx"),
	route("api/cargo/clear-selections", "routes/api/cargo.clear-selections.ts"),
	route("api/nutrition/resolve", "routes/api/nutrition.resolve.ts"),

	// API - Galley
	route("api/galley/export", "routes/api/galley.export.ts"),
	route("api/galley/import", "routes/api/galley.import.ts"),
	route("api/cargo/:id", "routes/api/cargo.$id.ts"),
	route(
		"api/cargo/:id/toggle-restock",
		"routes/api/cargo.$id.toggle-restock.ts",
	),
	route("api/cargo/:id/quick-eat", "routes/api/cargo.$id.quick-eat.ts"),
	route(
		"api/cargo/:id/nutrition/refresh",
		"routes/api/cargo.$id.nutrition.refresh.ts",
	),

	// API - v1 programmatic (API key auth)
	route("api/v1/inventory/export", "routes/api/v1.inventory.export.ts"),
	route("api/v1/inventory/import", "routes/api/v1.inventory.import.ts"),
	route("api/v1/galley/export", "routes/api/v1.galley.export.ts"),
	route("api/v1/galley/import", "routes/api/v1.galley.import.ts"),
	route("api/v1/supply/export", "routes/api/v1.supply.export.ts"),

	// API - Meal Plans
	route("api/meal-plans", "routes/api/meal-plans.ts"),
	route("api/meal-plans/:id", "routes/api/meal-plans.$id.ts"),
	route("api/meal-plans/:id/entries", "routes/api/meal-plans.$id.entries.ts"),
	route(
		"api/meal-plans/:id/planned-dates",
		"routes/api/meal-plans.$id.planned-dates.ts",
	),
	route(
		"api/meal-plans/:id/entries/consume",
		"routes/api/meal-plans.$id.entries.consume.ts",
	),
	route(
		"api/meal-plans/:id/entries/cook",
		"routes/api/meal-plans.$id.entries.cook.ts",
	),
	route(
		"api/meal-plans/:id/entries/bulk",
		"routes/api/meal-plans.$id.entries.bulk.ts",
	),
	route(
		"api/meal-plans/:id/entries/:entryId",
		"routes/api/meal-plans.$id.entries.$entryId.ts",
	),
	route(
		"api/meal-plans/:id/entries/:entryId/intake",
		"routes/api/meal-plans.$id.entries.$entryId.intake.ts",
	),
	route("api/meal-plans/:id/share", "routes/api/meal-plans.$id.share.ts"),
	route(
		"api/meal-plans/:id/plan-week",
		"routes/api/meal-plans.$id.plan-week.ts",
	),
	route(
		"api/meal-plans/:id/plan-week/status/:requestId",
		"routes/api/meal-plans.$id.plan-week.status.$requestId.ts",
	),
	route(
		"api/meal-plans/supply-days/:date",
		"routes/api/meal-plans.supply-days.$date.ts",
	),

	// API - Nutrition
	route("api/nutrition/summary", "routes/api/nutrition.summary.ts"),
	route("api/nutrition/goals", "routes/api/nutrition.goals.ts"),
	route("api/nutrition/diary", "routes/api/nutrition.diary.ts"),
	route("api/nutrition/diary/export", "routes/api/nutrition.diary.export.ts"),
	route("api/nutrition/diary/quote", "routes/api/nutrition.diary.quote.ts"),
	route("api/nutrition/diary/barcode", "routes/api/nutrition.diary.barcode.ts"),
	route("api/nutrition/diary/propose", "routes/api/nutrition.diary.propose.ts"),
	route("api/nutrition/diary/photo", "routes/api/nutrition.diary.photo.ts"),
	route(
		"api/nutrition/diary/photo/:requestId/confirm",
		"routes/api/nutrition.diary.photo.$requestId.confirm.ts",
	),
	route(
		"api/nutrition/diary/photo/:requestId",
		"routes/api/nutrition.diary.photo.$requestId.ts",
	),
	route(
		"api/nutrition/diary/:id/save-to-kitchen",
		"routes/api/nutrition.diary.$id.save-to-kitchen.ts",
	),
	route("api/nutrition/diary/:id", "routes/api/nutrition.diary.$id.ts"),
	route(
		"api/nutrition/health-export/pending",
		"routes/api/nutrition.health-export.pending.ts",
	),
	route(
		"api/nutrition/health-export/clear",
		"routes/api/nutrition.health-export.clear.ts",
	),
	route("api/nutrition/health-export", "routes/api/nutrition.health-export.ts"),
	route("api/nutrition/saved-food", "routes/api/nutrition.saved-food.ts"),
	route(
		"api/nutrition/saved-food/:id",
		"routes/api/nutrition.saved-food.$id.ts",
	),
	route("api/nutrition/water", "routes/api/nutrition.water.ts"),
	route("api/nutrition/water/:id", "routes/api/nutrition.water.$id.ts"),
	route("api/privacy/nutrition", "routes/api/privacy.nutrition.ts"),
	route("api/privacy/features", "routes/api/privacy.features.ts"),
	route("api/undo", "routes/api/undo.ts"),

	// API - Supply Lists
	route("api/supply-lists", "routes/api/supply-lists.ts"),
	route("api/supply-lists/catalog", "routes/api/supply-lists.catalog.ts"),
	route(
		"api/supply-lists/from-receipt",
		"routes/api/supply-lists.from-receipt.ts",
	),
	route("api/supply-staples", "routes/api/supply-staples.ts"),
	route("api/supply-stores", "routes/api/supply-stores.ts"),
	route("api/supply-lists/:id", "routes/api/supply-lists.$id.ts"),
	route("api/supply-lists/:id/items", "routes/api/supply-lists.$id.items.ts"),
	route(
		"api/supply-lists/:id/items/transfer",
		"routes/api/supply-lists.$id.items.transfer.ts",
	),
	route(
		"api/supply-lists/:id/items/:itemId",
		"routes/api/supply-lists.$id.items.$itemId.ts",
	),
	route(
		"api/supply-lists/:id/from-meal",
		"routes/api/supply-lists.$id.from-meal.ts",
	),
	route("api/supply-lists/:id/share", "routes/api/supply-lists.$id.share.ts"),
	route("api/supply-lists/:id/export", "routes/api/supply-lists.$id.export.ts"),
	route(
		"api/supply-lists/:id/complete",
		"routes/api/supply-lists.$id.complete.ts",
	),
	route(
		"api/supply-lists/:id/duplicate",
		"routes/api/supply-lists.$id.duplicate.ts",
	),
	route(
		"api/supply-lists/:id/archive",
		"routes/api/supply-lists.$id.archive.ts",
	),
	route(
		"api/supply-lists/:id/reset-purchased",
		"routes/api/supply-lists.$id.reset-purchased.ts",
	),
	route(
		"api/supply-lists/:id/copy-to-live",
		"routes/api/supply-lists.$id.copy-to-live.ts",
	),
	route(
		"api/supply-lists/:id/undo-add-to-live",
		"routes/api/supply-lists.$id.undo-add-to-live.ts",
	),
	route(
		"api/supply-lists/:id/add-staples",
		"routes/api/supply-lists.$id.add-staples.ts",
	),
	route(
		"api/supply-lists/:id/operations",
		"routes/api/supply-lists.$id.operations.ts",
	),
	route(
		"api/supply-lists/:id/bulk-add",
		"routes/api/supply-lists.$id.bulk-add.ts",
	),
	route(
		"api/supply-lists/:id/barcode",
		"routes/api/supply-lists.$id.barcode.ts",
	),
	route(
		"api/supply-lists/:id/scan-match",
		"routes/api/supply-lists.$id.scan-match.ts",
	),
	route(
		"api/supply-lists/:id/scan-complete",
		"routes/api/supply-lists.$id.scan-complete.ts",
	),
	route(
		"api/supply-lists/:id/snoozes",
		"routes/api/supply-lists.$id.snoozes.ts",
	),
	route(
		"api/supply-lists/:id/snoozes/:snoozeId",
		"routes/api/supply-lists.$id.snoozes.$snoozeId.ts",
	),

	// API - Other
	route("api/interest", "routes/api/interest.ts"),
	route("api/scan/status/:requestId", "routes/api/scan.status.$requestId.ts"),
	route("api/scan", "routes/api/scan.tsx"),
	route("api/search", "routes/api/search.ts"),
	route("api/copilot/status", "routes/api/copilot.status.ts"),
	route("api/copilot/consent", "routes/api/copilot.consent.ts"),
	route("api/copilot/token", "routes/api/copilot.token.ts"),
	route("api/checkout", "routes/api/checkout.tsx"),
	route("api/webhook", "routes/api/webhook.tsx"),
	route("api/webhook/revenuecat", "routes/api/webhook.revenuecat.tsx"),
	route("api/billing-portal", "routes/api/billing-portal.ts"),
	route("api/user/avatar", "routes/api/user/avatar.tsx"),
	route("api/user/avatar/:userId", "routes/api/user/avatar.$userId.tsx"),
	route("api/organization/avatar", "routes/api/organization/avatar.tsx"),
	route(
		"api/organization/supply-settings",
		"routes/api/organization.supply-settings.ts",
	),
	route("api/organization/profile", "routes/api/organization.profile.ts"),
	route(
		"api/organization/avatar/:orgId",
		"routes/api/organization/avatar.$orgId.tsx",
	),
	route("api/user/purge", "routes/api/user/purge.tsx"),
	route("api/openapi.json", "routes/api.openapi.ts"),
	route("api/status", "routes/api.status.ts"),
	route("api/automation/trigger", "routes/api/automation/trigger.ts"),
	route("api/groups/create", "routes/api/groups.create.ts"),
	route("api/groups/delete", "routes/api/groups.delete.ts"),
	route("api/groups/credits/transfer", "routes/api/groups.credits.transfer.ts"),
	route(
		"api/groups/ownership/transfer",
		"routes/api/groups.ownership.transfer.ts",
	),
	route(
		"api/groups/invitations/create",
		"routes/api/groups.invitations.create.ts",
	),
	route(
		"api/groups/members/:memberId/role",
		"routes/api/groups.members.$memberId.role.ts",
	),
	route(
		"api/groups/members/:memberId",
		"routes/api/groups.members.$memberId.ts",
	),
	route("api/groups/leave", "routes/api/groups.leave.ts"),
	route("api/api-keys", "routes/api/api-keys.ts"),
	route("api/api-keys/:id", "routes/api/api-keys.$id.ts"),
	route("api/agent/auth", "routes/api/agent/auth.ts"),
	route("api/agent/auth/claim", "routes/api/agent/auth.claim.ts"),
	route(
		"api/agent/auth/claim/complete",
		"routes/api/agent/auth.claim.complete.ts",
	),
	route(
		"api/agent/auth/claim/reissue",
		"routes/api/agent/auth.claim.reissue.ts",
	),
	route("api/oauth/grants", "routes/api.oauth.grants.ts"),
	route("api/openapi/mobile-v1.json", "routes/api/openapi.mobile-v1.ts"),

	// Mobile API v1 (Bearer JWT — iOS app)
	route(
		"api/mobile/v1/auth/magic-link",
		"routes/api/mobile/v1.auth.magic-link.ts",
	),
	route("api/mobile/v1/auth/social", "routes/api/mobile/v1.auth.social.ts"),
	route(
		"api/mobile/v1/auth/review-login",
		"routes/api/mobile/v1.auth.review-login.ts",
	),
	route("api/mobile/v1/auth/token", "routes/api/mobile/v1.auth.token.ts"),
	route("api/mobile/v1/auth/session", "routes/api/mobile/v1.auth.session.ts"),
	route("api/mobile/v1/client-flags", "routes/api/mobile/v1.client-flags.ts"),
	route("api/mobile/v1/session", "routes/api/mobile/v1.session.ts"),
	route("api/mobile/v1/orgs", "routes/api/mobile/v1.orgs.ts"),
	route(
		"api/mobile/v1/groups/credits/transfer",
		"routes/api/mobile/v1.groups.credits.transfer.ts",
	),
	route("api/mobile/v1/groups", "routes/api/mobile/v1.groups.ts"),
	route("api/mobile/v1/groups/delete", "routes/api/mobile/v1.groups.delete.ts"),
	route(
		"api/mobile/v1/groups/members",
		"routes/api/mobile/v1.groups.members.ts",
	),
	route(
		"api/mobile/v1/groups/invitations/create",
		"routes/api/mobile/v1.groups.invitations.create.ts",
	),
	route(
		"api/mobile/v1/groups/members/:memberId/role",
		"routes/api/mobile/v1.groups.members.$memberId.role.ts",
	),
	route(
		"api/mobile/v1/groups/members/:memberId",
		"routes/api/mobile/v1.groups.members.$memberId.ts",
	),
	route("api/mobile/v1/groups/leave", "routes/api/mobile/v1.groups.leave.ts"),
	route(
		"api/mobile/v1/groups/ownership/transfer",
		"routes/api/mobile/v1.groups.ownership.transfer.ts",
	),
	route("api/mobile/v1/undo", "routes/api/mobile/v1.undo.ts"),
	route(
		"api/mobile/v1/orgs/:id/activate",
		"routes/api/mobile/v1.orgs.$id.activate.ts",
	),
	route("api/mobile/v1/hub", "routes/api/mobile/v1.hub.ts"),
	route("api/mobile/v1/settings", "routes/api/mobile/v1.settings.ts"),
	route("api/mobile/v1/tags", "routes/api/mobile/v1.tags.ts"),
	route(
		"api/mobile/v1/tags/:id/merge",
		"routes/api/mobile/v1.tags.$id.merge.ts",
	),
	route("api/mobile/v1/tags/:id", "routes/api/mobile/v1.tags.$id.ts"),
	route("api/mobile/v1/user/avatar", "routes/api/mobile/v1.user.avatar.ts"),
	route(
		"api/mobile/v1/organization/avatar",
		"routes/api/mobile/v1.organization.avatar.ts",
	),
	route(
		"api/mobile/v1/organization/supply-settings",
		"routes/api/mobile/v1.organization.supply-settings.ts",
	),
	route(
		"api/mobile/v1/organization/profile",
		"routes/api/mobile/v1.organization.profile.ts",
	),
	route("api/mobile/v1/cargo", "routes/api/mobile/v1.cargo.ts"),
	route("api/mobile/v1/cargo/batch", "routes/api/mobile/v1.cargo.batch.ts"),
	route("api/mobile/v1/cargo/tags", "routes/api/mobile/v1.cargo.tags.ts"),
	route(
		"api/mobile/v1/cargo/tag-index",
		"routes/api/mobile/v1.cargo.tag-index.ts",
	),
	route(
		"api/mobile/v1/cargo/clear-selections",
		"routes/api/mobile/v1.cargo.clear-selections.ts",
	),
	route("api/mobile/v1/cargo/:id", "routes/api/mobile/v1.cargo.$id.ts"),
	route(
		"api/mobile/v1/cargo/:id/toggle-restock",
		"routes/api/mobile/v1.cargo.$id.toggle-restock.ts",
	),
	route(
		"api/mobile/v1/cargo/:id/quick-eat",
		"routes/api/mobile/v1.cargo.$id.quick-eat.ts",
	),
	route(
		"api/mobile/v1/cargo/:id/add-to-fuel",
		"routes/api/mobile/v1.cargo.$id.add-to-fuel.ts",
	),
	route(
		"api/mobile/v1/cargo/:id/nutrition/refresh",
		"routes/api/mobile/v1.cargo.$id.nutrition.refresh.ts",
	),
	route(
		"api/mobile/v1/cargo/:id/promote",
		"routes/api/mobile/v1.cargo.$id.promote.ts",
	),
	route("api/mobile/v1/scan", "routes/api/mobile/v1.scan.ts"),
	route(
		"api/mobile/v1/scan/:requestId",
		"routes/api/mobile/v1.scan.$requestId.ts",
	),
	route("api/mobile/v1/meals", "routes/api/mobile/v1.meals.ts"),
	route(
		"api/mobile/v1/meals/clear-selections",
		"routes/api/mobile/v1.meals.clear-selections.ts",
	),
	route("api/mobile/v1/provisions", "routes/api/mobile/v1.provisions.ts"),
	route("api/mobile/v1/meals/match", "routes/api/mobile/v1.meals.match.ts"),
	route("api/mobile/v1/meals/tags", "routes/api/mobile/v1.meals.tags.ts"),
	route(
		"api/mobile/v1/meals/generate",
		"routes/api/mobile/v1.meals.generate.ts",
	),
	route(
		"api/mobile/v1/meals/generate/:requestId",
		"routes/api/mobile/v1.meals.generate.$requestId.ts",
	),
	route("api/mobile/v1/meals/import", "routes/api/mobile/v1.meals.import.ts"),
	route(
		"api/mobile/v1/meals/import/:requestId",
		"routes/api/mobile/v1.meals.import.$requestId.ts",
	),
	route(
		"api/mobile/v1/meals/import/confirm",
		"routes/api/mobile/v1.meals.import.confirm.ts",
	),
	route("api/mobile/v1/meals/:id", "routes/api/mobile/v1.meals.$id.ts"),
	route("api/mobile/v1/supply", "routes/api/mobile/v1.supply.ts"),
	route("api/mobile/v1/widgets/home", "routes/api/mobile/v1.widgets.home.ts"),
	route("api/mobile/v1/supply/lists", "routes/api/mobile/v1.supply.lists.ts"),
	route(
		"api/mobile/v1/supply/lists/from-receipt",
		"routes/api/mobile/v1.supply.lists.from-receipt.ts",
	),
	route(
		"api/mobile/v1/supply/lists/:listId",
		"routes/api/mobile/v1.supply.lists.$listId.ts",
	),
	route(
		"api/mobile/v1/supply/lists/:listId/complete",
		"routes/api/mobile/v1.supply.lists.$listId.complete.ts",
	),
	route(
		"api/mobile/v1/supply/lists/:listId/items",
		"routes/api/mobile/v1.supply.lists.$listId.items.ts",
	),
	route(
		"api/mobile/v1/supply/lists/:listId/items/:itemId",
		"routes/api/mobile/v1.supply.lists.$listId.items.$itemId.ts",
	),
	route(
		"api/mobile/v1/supply/lists/:listId/bulk-add",
		"routes/api/mobile/v1.supply.lists.$listId.bulk-add.ts",
	),
	route(
		"api/mobile/v1/supply/lists/:listId/barcode",
		"routes/api/mobile/v1.supply.lists.$listId.barcode.ts",
	),
	route(
		"api/mobile/v1/supply/lists/:listId/:action",
		"routes/api/mobile/v1.supply.lists.$listId.actions.ts",
	),
	route("api/mobile/v1/supply/items", "routes/api/mobile/v1.supply.items.ts"),
	route(
		"api/mobile/v1/supply/items/:id",
		"routes/api/mobile/v1.supply.items.$id.ts",
	),
	route(
		"api/mobile/v1/supply/snoozes",
		"routes/api/mobile/v1.supply.snoozes.ts",
	),
	route(
		"api/mobile/v1/supply/snoozes/:snoozeId",
		"routes/api/mobile/v1.supply.snoozes.$snoozeId.ts",
	),
	route("api/mobile/v1/search", "routes/api/mobile/v1.search.ts"),
	route(
		"api/mobile/v1/copilot/status",
		"routes/api/mobile/v1.copilot.status.ts",
	),
	route(
		"api/mobile/v1/copilot/consent",
		"routes/api/mobile/v1.copilot.consent.ts",
	),
	route(
		"api/mobile/v1/billing/status",
		"routes/api/mobile/v1.billing.status.ts",
	),
	route("api/mobile/v1/account", "routes/api/mobile/v1.account.ts"),
	route("api/mobile/v1/manifest", "routes/api/mobile/v1.manifest.ts"),
	route(
		"api/mobile/v1/manifest/planned-dates",
		"routes/api/mobile/v1.manifest.planned-dates.ts",
	),
	route(
		"api/mobile/v1/manifest/consume",
		"routes/api/mobile/v1.manifest.consume.ts",
	),
	route("api/mobile/v1/manifest/cook", "routes/api/mobile/v1.manifest.cook.ts"),
	route(
		"api/mobile/v1/manifest/cargo-lines",
		"routes/api/mobile/v1.manifest.cargo-lines.ts",
	),
	route(
		"api/mobile/v1/manifest/cargo-lines/:id/cook",
		"routes/api/mobile/v1.manifest.cargo-lines.$id.cook.ts",
	),
	route(
		"api/mobile/v1/manifest/cargo-lines/:id",
		"routes/api/mobile/v1.manifest.cargo-lines.$id.ts",
	),
	route(
		"api/mobile/v1/manifest/plan-week",
		"routes/api/mobile/v1.manifest.plan-week.ts",
	),
	route(
		"api/mobile/v1/manifest/plan-week/:requestId",
		"routes/api/mobile/v1.manifest.plan-week.$requestId.ts",
	),
	route("api/mobile/v1/manifest/bulk", "routes/api/mobile/v1.manifest.bulk.ts"),
	route(
		"api/mobile/v1/manifest/entries/:entryId",
		"routes/api/mobile/v1.manifest.entries.$entryId.ts",
	),
	route(
		"api/mobile/v1/manifest/entries/:entryId/intake",
		"routes/api/mobile/v1.manifest.entries.$entryId.intake.ts",
	),
	route(
		"api/mobile/v1/manifest/share",
		"routes/api/mobile/v1.manifest.share.ts",
	),
	route(
		"api/mobile/v1/manifest/supply-days/:date",
		"routes/api/mobile/v1.manifest.supply-days.$date.ts",
	),
	route(
		"api/mobile/v1/nutrition/summary",
		"routes/api/mobile/v1.nutrition.summary.ts",
	),
	route(
		"api/mobile/v1/nutrition/fuel",
		"routes/api/mobile/v1.nutrition.fuel.ts",
	),
	route(
		"api/mobile/v1/nutrition/macros",
		"routes/api/mobile/v1.nutrition.macros.ts",
	),
	route(
		"api/mobile/v1/nutrition/goals",
		"routes/api/mobile/v1.nutrition.goals.ts",
	),
	route(
		"api/mobile/v1/nutrition/diary",
		"routes/api/mobile/v1.nutrition.diary.ts",
	),
	route(
		"api/mobile/v1/nutrition/diary/export",
		"routes/api/mobile/v1.nutrition.diary.export.ts",
	),
	route(
		"api/mobile/v1/nutrition/diary/quote",
		"routes/api/mobile/v1.nutrition.diary.quote.ts",
	),
	route(
		"api/mobile/v1/nutrition/diary/barcode",
		"routes/api/mobile/v1.nutrition.diary.barcode.ts",
	),
	route(
		"api/mobile/v1/nutrition/diary/propose",
		"routes/api/mobile/v1.nutrition.diary.propose.ts",
	),
	route(
		"api/mobile/v1/nutrition/diary/photo",
		"routes/api/mobile/v1.nutrition.diary.photo.ts",
	),
	route(
		"api/mobile/v1/nutrition/diary/photo/:requestId/confirm",
		"routes/api/mobile/v1.nutrition.diary.photo.$requestId.confirm.ts",
	),
	route(
		"api/mobile/v1/nutrition/diary/photo/:requestId",
		"routes/api/mobile/v1.nutrition.diary.photo.$requestId.ts",
	),
	route(
		"api/mobile/v1/nutrition/diary/:id/save-to-kitchen",
		"routes/api/mobile/v1.nutrition.diary.$id.save-to-kitchen.ts",
	),
	route(
		"api/mobile/v1/nutrition/diary/:id",
		"routes/api/mobile/v1.nutrition.diary.$id.ts",
	),
	route(
		"api/mobile/v1/nutrition/health-export/pending",
		"routes/api/mobile/v1.nutrition.health-export.pending.ts",
	),
	route(
		"api/mobile/v1/nutrition/health-export/clear",
		"routes/api/mobile/v1.nutrition.health-export.clear.ts",
	),
	route(
		"api/mobile/v1/nutrition/health-export",
		"routes/api/mobile/v1.nutrition.health-export.ts",
	),
	route(
		"api/mobile/v1/nutrition/saved-food",
		"routes/api/mobile/v1.nutrition.saved-food.ts",
	),
	route(
		"api/mobile/v1/nutrition/saved-food/:id",
		"routes/api/mobile/v1.nutrition.saved-food.$id.ts",
	),
	route(
		"api/mobile/v1/nutrition/resolve",
		"routes/api/mobile/v1.nutrition.resolve.ts",
	),
	route(
		"api/mobile/v1/nutrition/water",
		"routes/api/mobile/v1.nutrition.water.ts",
	),
	route(
		"api/mobile/v1/nutrition/water/:id",
		"routes/api/mobile/v1.nutrition.water.$id.ts",
	),
	route(
		"api/mobile/v1/privacy/nutrition",
		"routes/api/mobile/v1.privacy.nutrition.ts",
	),
	route(
		"api/mobile/v1/privacy/features",
		"routes/api/mobile/v1.privacy.features.ts",
	),
	route(
		"api/mobile/v1/meals/:id/cook",
		"routes/api/mobile/v1.meals.$id.cook.ts",
	),
	route(
		"api/mobile/v1/meals/:id/add-to-fuel",
		"routes/api/mobile/v1.meals.$id.add-to-fuel.ts",
	),
	route(
		"api/mobile/v1/meals/:id/toggle-active",
		"routes/api/mobile/v1.meals.$id.toggle-active.ts",
	),
	route("api/mobile/v1/supply/sync", "routes/api/mobile/v1.supply.sync.ts"),
	route(
		"api/mobile/v1/supply/complete",
		"routes/api/mobile/v1.supply.complete.ts",
	),
	route("api/mobile/v1/supply/scan", "routes/api/mobile/v1.supply.scan.ts"),
	route("api/mobile/v1/supply/share", "routes/api/mobile/v1.supply.share.ts"),

	route("api/auth/*", "routes/api.auth.$.ts"),

	// Tools (public, no auth)
	route("tools", "routes/tools.tsx"),
	route("tools/unit-converter", "routes/tools.unit-converter.tsx"),

	// Legal
	route("legal", "routes/legal.tsx", [
		route("terms", "routes/legal.terms.tsx"),
		route("privacy", "routes/legal.privacy.tsx"),
	]),
] satisfies RouteConfig;
