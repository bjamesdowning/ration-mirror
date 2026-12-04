import { relations, sql } from "drizzle-orm";
import {
	type AnySQLiteColumn,
	check,
	index,
	integer,
	primaryKey,
	real,
	sqliteTable,
	text,
	unique,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";
import type {
	CargoNutritionSnapshot,
	MealNutritionSnapshot,
} from "../lib/nutrition/types";
import type {
	MealCustomFields,
	OrganizationMetadata,
	UserSettings,
} from "../lib/types";

export const user = sqliteTable("user", {
	id: text("id").primaryKey(),
	name: text("name").notNull(),
	email: text("email").notNull().unique(),
	emailVerified: integer("email_verified", { mode: "boolean" }).notNull(),
	image: text("image"),
	createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
	updatedAt: integer("updated_at", { mode: "timestamp" })
		.notNull()
		.default(sql`(unixepoch())`),
	isAdmin: integer("is_admin", { mode: "boolean" }).notNull().default(false),
	tier: text("tier").notNull().default("free"), // 'free' | 'crew_member'
	tierExpiresAt: integer("tier_expires_at", { mode: "timestamp" }),
	/** When user first subscribed to crew (for admin metrics); null on downgrade. */
	crewSubscribedAt: integer("crew_subscribed_at", { mode: "timestamp" }),
	welcomeVoucherRedeemed: integer("welcome_voucher_redeemed", {
		mode: "boolean",
	})
		.notNull()
		.default(false),
	stripeCustomerId: text("stripe_customer_id"),
	subscriptionCancelAtPeriodEnd: integer("subscription_cancel_at_period_end", {
		mode: "boolean",
	})
		.notNull()
		.default(false),
	tosAcceptedAt: integer("tos_accepted_at", { mode: "timestamp" })
		.notNull()
		.default(sql`(unixepoch())`),
	tosVersion: text("tos_version").notNull().default("2026-03-11"),
	// Extended fields
	settings: text("settings", { mode: "json" })
		.$type<UserSettings>()
		.default(sql`'{}'`), // Allergens, units, etc.
});

export const userRelations = relations(user, ({ many }) => ({
	members: many(member),
	sessions: many(session),
	savedFoods: many(nutritionSavedFood),
}));

export const session = sqliteTable(
	"session",
	{
		id: text("id").primaryKey(),
		expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
		token: text("token").notNull().unique(),
		createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
		updatedAt: integer("updated_at", { mode: "timestamp" })
			.notNull()
			.default(sql`(unixepoch())`),
		ipAddress: text("ip_address"),
		userAgent: text("user_agent"),
		userId: text("user_id")
			.notNull()
			.references(() => user.id),
		// Active organization for group switching
		activeOrganizationId: text("active_organization_id").references(
			() => organization.id,
		),
	},
	(table) => [index("session_user_id_idx").on(table.userId)],
);

export const sessionRelations = relations(session, ({ one }) => ({
	user: one(user, {
		fields: [session.userId],
		references: [user.id],
	}),
}));

export const account = sqliteTable(
	"account",
	{
		id: text("id").primaryKey(),
		accountId: text("account_id").notNull(),
		providerId: text("provider_id").notNull(),
		userId: text("user_id")
			.notNull()
			.references(() => user.id),
		accessToken: text("access_token"),
		refreshToken: text("refresh_token"),
		idToken: text("id_token"),
		accessTokenExpiresAt: integer("access_token_expires_at", {
			mode: "timestamp",
		}),
		refreshTokenExpiresAt: integer("refresh_token_expires_at", {
			mode: "timestamp",
		}),
		scope: text("scope"),
		password: text("password"),
		createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
		updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
	},
	(table) => [
		index("account_user_id_idx").on(table.userId),
		index("account_provider_account_idx").on(table.providerId, table.accountId),
	],
);

export const verification = sqliteTable(
	"verification",
	{
		id: text("id").primaryKey(),
		identifier: text("identifier").notNull(),
		value: text("value").notNull(),
		expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
		createdAt: integer("created_at", { mode: "timestamp" }),
		updatedAt: integer("updated_at", { mode: "timestamp" }),
	},
	(table) => [index("verification_identifier_idx").on(table.identifier)],
);

// Better Auth Organization Plugin Tables

export const organization = sqliteTable("organization", {
	id: text("id").primaryKey(),
	name: text("name").notNull(),
	slug: text("slug").unique(),
	logo: text("logo"),
	metadata: text("metadata", { mode: "json" }).$type<OrganizationMetadata>(),
	createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
	// Extended field for credit pooling
	credits: integer("credits").default(0).notNull(),
});

export const organizationRelations = relations(organization, ({ many }) => ({
	members: many(member),
	cargo: many(cargo),
	meals: many(meal),
	tags: many(tag),
	activeMealSelections: many(activeMealSelection),
	supplyLists: many(supplyList),
	supplyStaples: many(supplyStaple),
	supplyStoreProfiles: many(supplyStoreProfile),
	supplyOperations: many(supplyOperation),
	mealPlans: many(mealPlan),
}));

export const member = sqliteTable(
	"member",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		role: text("role").notNull(), // 'owner' | 'admin' | 'member'
		createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
	},
	(table) => [
		index("member_org_idx").on(table.organizationId),
		index("member_user_idx").on(table.userId),
		unique("member_org_user_unique").on(table.organizationId, table.userId),
	],
);

export const memberRelations = relations(member, ({ one }) => ({
	organization: one(organization, {
		fields: [member.organizationId],
		references: [organization.id],
	}),
	user: one(user, {
		fields: [member.userId],
		references: [user.id],
	}),
}));

export const invitation = sqliteTable(
	"invitation",
	{
		id: text("id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		email: text("email").notNull().default(""),
		// Nullable: Better Auth 1.7 invitation inserts do not set this column.
		// App-created share links still write a token.
		token: text("token").unique(),
		role: text("role").notNull(), // 'admin' | 'member'
		status: text("status").notNull().default("pending"), // 'pending' | 'accepted' | 'canceled'
		expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
		inviterId: text("inviter_id")
			.notNull()
			.references(() => user.id),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.default(sql`(unixepoch())`),
	},
	(table) => [
		index("invitation_org_idx").on(table.organizationId),
		index("invitation_token_idx").on(table.token),
	],
);

export const tag = sqliteTable(
	"tag",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		slug: text("slug").notNull(),
		name: text("name").notNull(),
		color: text("color"),
		category: text("category"),
		createdBy: text("created_by").references(() => user.id, {
			onDelete: "set null",
		}),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.default(sql`(unixepoch())`),
	},
	(table) => [
		unique("tag_org_slug_unique").on(table.organizationId, table.slug),
		index("tag_org_idx").on(table.organizationId),
	],
);

export const tagRelations = relations(tag, ({ one, many }) => ({
	organization: one(organization, {
		fields: [tag.organizationId],
		references: [organization.id],
	}),
	createdByUser: one(user, {
		fields: [tag.createdBy],
		references: [user.id],
	}),
	cargoTags: many(cargoTag),
	mealTags: many(mealTag),
}));

export const cargo = sqliteTable(
	"cargo",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		name: text("name").notNull(),
		quantity: real("quantity").notNull(),
		unit: text("unit").notNull(), // See app/lib/units.ts for supported units
		baseQuantity: real("base_quantity").notNull().default(1),
		baseUnit: text("base_unit").notNull().default("unit"),
		domain: text("domain").notNull().default("food"),
		status: text("status").notNull().default("stable"),
		expiresAt: integer("expires_at", { mode: "timestamp" }),
		nutrition: text("nutrition", {
			mode: "json",
		}).$type<CargoNutritionSnapshot | null>(),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.default(sql`(unixepoch())`),
		updatedAt: integer("updated_at", { mode: "timestamp" })
			.notNull()
			.default(sql`(unixepoch())`),
	},
	(table) => [
		index("cargo_org_idx").on(table.organizationId),
		index("cargo_domain_idx").on(table.organizationId, table.domain),
		index("cargo_org_expires_idx").on(table.organizationId, table.expiresAt),
	],
);

export const cargoRelations = relations(cargo, ({ one, many }) => ({
	organization: one(organization, {
		fields: [cargo.organizationId],
		references: [organization.id],
	}),
	cargoTags: many(cargoTag),
}));

export const cargoTag = sqliteTable(
	"cargo_tag",
	{
		cargoId: text("cargo_id")
			.notNull()
			.references(() => cargo.id, { onDelete: "cascade" }),
		tagId: text("tag_id")
			.notNull()
			.references(() => tag.id, { onDelete: "cascade" }),
	},
	(table) => [
		primaryKey({ columns: [table.cargoId, table.tagId] }),
		index("cargo_tag_tag_idx").on(table.tagId),
	],
);

export const cargoTagRelations = relations(cargoTag, ({ one }) => ({
	cargo: one(cargo, {
		fields: [cargoTag.cargoId],
		references: [cargo.id],
	}),
	tag: one(tag, {
		fields: [cargoTag.tagId],
		references: [tag.id],
	}),
}));

export const ledger = sqliteTable(
	"ledger",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		userId: text("user_id").references(() => user.id), // Track which user triggered the transaction
		amount: integer("amount").notNull(), // Positive or negative
		reason: text("reason").notNull(), // "scan", "top-up", "correction"
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.default(sql`(unixepoch())`),
		/** Debit/refund identity. Null on historical rows. Unique when set. */
		idempotencyKey: text("idempotency_key"),
	},
	(table) => [
		index("ledger_org_idx").on(table.organizationId),
		index("ledger_user_idx").on(table.userId),
		uniqueIndex("ledger_idempotency_key_uidx")
			.on(table.idempotencyKey)
			.where(sql`${table.idempotencyKey} IS NOT NULL`),
	],
);

export const meal = sqliteTable(
	"meal",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		name: text("name").notNull(),
		domain: text("domain").notNull().default("food"),
		type: text("type").notNull().default("recipe"), // 'recipe' | 'provision'
		description: text("description"),
		directions: text("directions"),
		equipment: text("equipment", { mode: "json" })
			.$type<string[]>()
			.default([]),
		servings: integer("servings").default(1),
		prepTime: integer("prep_time"),
		cookTime: integer("cook_time"),
		customFields: text("custom_fields", { mode: "json" })
			.$type<MealCustomFields>()
			.default({}),
		nutrition: text("nutrition", {
			mode: "json",
		}).$type<MealNutritionSnapshot | null>(),
		/** Monotonic source revision used to reject stale async recomputes. */
		nutritionRevision: integer("nutrition_revision").notNull().default(0),
		/** Latest source revision represented by the persisted nutrition snapshot. */
		nutritionComputedRevision: integer("nutrition_computed_revision")
			.notNull()
			.default(0),
		nutritionStatus: text("nutrition_status", {
			enum: ["current", "pending", "failed"],
		})
			.notNull()
			.default("current"),
		nutritionUpdatedAt: integer("nutrition_updated_at", {
			mode: "timestamp",
		}),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.default(sql`(unixepoch())`),
		updatedAt: integer("updated_at", { mode: "timestamp" })
			.notNull()
			.default(sql`(unixepoch())`),
		/** Confirmed recipe-import request. Null on meals that were not imports. */
		importRequestId: text("import_request_id"),
	},
	(table) => [
		// Compound index covers both single-column and multi-column queries
		index("meal_org_id_idx").on(table.organizationId, table.id),
		index("meal_domain_idx").on(table.organizationId, table.domain),
		index("meal_type_idx").on(table.organizationId, table.type),
		uniqueIndex("meal_import_request_uidx")
			.on(table.importRequestId)
			.where(sql`${table.importRequestId} IS NOT NULL`),
	],
);

export const mealRelations = relations(meal, ({ one, many }) => ({
	organization: one(organization, {
		fields: [meal.organizationId],
		references: [organization.id],
	}),
	ingredients: many(mealIngredient),
	tags: many(mealTag),
	activeSelection: one(activeMealSelection, {
		fields: [meal.id],
		references: [activeMealSelection.mealId],
	}),
	planEntries: many(mealPlanEntry),
}));

/**
 * Flight Recorder — append-only kitchen activity log.
 * History outlives its subjects: meal/cargo FKs use ON DELETE SET NULL and
 * subjectName is denormalized so deletes do not erase meaning.
 * @see app/lib/kitchen-events.server.ts
 */
export const kitchenEvent = sqliteTable(
	"kitchen_event",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		userId: text("user_id").references(() => user.id, {
			onDelete: "set null",
		}),
		eventType: text("event_type").notNull(),
		occurredAt: integer("occurred_at", { mode: "timestamp" })
			.notNull()
			.default(sql`(unixepoch())`),
		mealId: text("meal_id").references(() => meal.id, {
			onDelete: "set null",
		}),
		cargoId: text("cargo_id").references(() => cargo.id, {
			onDelete: "set null",
		}),
		subjectName: text("subject_name").notNull(),
		payload: text("payload", { mode: "json" })
			.$type<Record<string, unknown>>()
			.notNull()
			.default({}),
	},
	(table) => [
		index("kitchen_event_org_occurred_idx").on(
			table.organizationId,
			table.occurredAt,
		),
		index("kitchen_event_org_type_occurred_idx").on(
			table.organizationId,
			table.eventType,
			table.occurredAt,
		),
		index("kitchen_event_cargo_type_idx").on(table.cargoId, table.eventType),
	],
);

export const mealIngredient = sqliteTable(
	"meal_ingredient",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		mealId: text("meal_id")
			.notNull()
			.references(() => meal.id, { onDelete: "cascade" }),
		cargoId: text("cargo_id").references(() => cargo.id, {
			onDelete: "set null",
		}),
		ingredientName: text("ingredient_name").notNull(),
		quantity: real("quantity").notNull(),
		unit: text("unit").notNull(),
		baseQuantity: real("base_quantity").notNull().default(1),
		baseUnit: text("base_unit").notNull().default("unit"),
		isOptional: integer("is_optional", { mode: "boolean" }).default(false),
		orderIndex: integer("order_index").default(0),
	},
	(table) => [
		index("meal_ingredient_meal_idx").on(table.mealId),
		index("meal_ingredient_name_idx").on(table.ingredientName),
		index("meal_ingredient_cargo_meal_idx").on(table.cargoId, table.mealId),
	],
);

export const mealIngredientRelations = relations(mealIngredient, ({ one }) => ({
	meal: one(meal, {
		fields: [mealIngredient.mealId],
		references: [meal.id],
	}),
	cargo: one(cargo, {
		fields: [mealIngredient.cargoId],
		references: [cargo.id],
	}),
}));

export const mealTag = sqliteTable(
	"meal_tag",
	{
		mealId: text("meal_id")
			.notNull()
			.references(() => meal.id, { onDelete: "cascade" }),
		tagId: text("tag_id")
			.notNull()
			.references(() => tag.id, { onDelete: "cascade" }),
	},
	(table) => [
		primaryKey({ columns: [table.mealId, table.tagId] }),
		index("meal_tag_tag_idx").on(table.tagId),
	],
);

export const mealTagRelations = relations(mealTag, ({ one }) => ({
	meal: one(meal, {
		fields: [mealTag.mealId],
		references: [meal.id],
	}),
	tag: one(tag, {
		fields: [mealTag.tagId],
		references: [tag.id],
	}),
}));

export const activeMealSelection = sqliteTable(
	"active_meal_selection",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		mealId: text("meal_id")
			.notNull()
			.references(() => meal.id, { onDelete: "cascade" }),
		servingsOverride: integer("servings_override"),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.default(sql`(unixepoch())`),
	},
	(table) => [
		index("ams_org_idx").on(table.organizationId),
		index("ams_meal_idx").on(table.mealId),
		unique("ams_org_meal_unique").on(table.organizationId, table.mealId),
	],
);

export const activeMealSelectionRelations = relations(
	activeMealSelection,
	({ one }) => ({
		organization: one(organization, {
			fields: [activeMealSelection.organizationId],
			references: [organization.id],
		}),
		meal: one(meal, {
			fields: [activeMealSelection.mealId],
			references: [meal.id],
		}),
	}),
);

export const activeCargoSelection = sqliteTable(
	"active_cargo_selection",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		cargoId: text("cargo_id")
			.notNull()
			.references(() => cargo.id, { onDelete: "cascade" }),
		quantityOverride: real("quantity_override"),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.default(sql`(unixepoch())`),
	},
	(table) => [
		index("acs_org_idx").on(table.organizationId),
		index("acs_cargo_idx").on(table.cargoId),
		unique("acs_org_cargo_unique").on(table.organizationId, table.cargoId),
	],
);

export const activeCargoSelectionRelations = relations(
	activeCargoSelection,
	({ one }) => ({
		organization: one(organization, {
			fields: [activeCargoSelection.organizationId],
			references: [organization.id],
		}),
		cargo: one(cargo, {
			fields: [activeCargoSelection.cargoId],
			references: [cargo.id],
		}),
	}),
);

export const supplyStoreProfile = sqliteTable(
	"supply_store_profile",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		name: text("name").notNull(),
		normalizedName: text("normalized_name").notNull(),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.default(sql`(unixepoch())`),
		updatedAt: integer("updated_at", { mode: "timestamp" })
			.notNull()
			.default(sql`(unixepoch())`),
	},
	(table) => [
		index("supply_store_profile_org_idx").on(table.organizationId),
		unique("supply_store_profile_org_name").on(
			table.organizationId,
			table.normalizedName,
		),
	],
);

export const supplyStoreAisle = sqliteTable(
	"supply_store_aisle",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		profileId: text("profile_id")
			.notNull()
			.references(() => supplyStoreProfile.id, { onDelete: "cascade" }),
		category: text("category").notNull(),
		sortOrder: integer("sort_order").notNull().default(0),
	},
	(table) => [
		index("supply_store_aisle_profile_idx").on(table.profileId),
		unique("supply_store_aisle_profile_category").on(
			table.profileId,
			table.category,
		),
	],
);

export const supplyList = sqliteTable(
	"supply_list",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		name: text("name").notNull().default("Shopping List"),
		shareToken: text("share_token").unique(),
		shareExpiresAt: integer("share_expires_at", { mode: "timestamp" }),
		/** Kitchen class: live | saved | template. Archived is saved + archivedAt. */
		kind: text("kind").notNull().default("saved"),
		archivedAt: integer("archived_at", { mode: "timestamp" }),
		createdFrom: text("created_from").notNull().default("manual"),
		sourceListId: text("source_list_id").references(
			(): AnySQLiteColumn => supplyList.id,
			{ onDelete: "set null" },
		),
		sourceReference: text("source_reference"),
		storeProfileId: text("store_profile_id").references(
			() => supplyStoreProfile.id,
			{ onDelete: "set null" },
		),
		revision: integer("revision").notNull().default(0),
		quotaSlot: integer("quota_slot"),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.default(sql`(unixepoch())`),
		updatedAt: integer("updated_at", { mode: "timestamp" })
			.notNull()
			.default(sql`(unixepoch())`),
	},
	(table) => [
		index("supply_list_org_idx").on(table.organizationId),
		index("supply_list_share_idx").on(table.shareToken),
		uniqueIndex("supply_list_one_live_per_org")
			.on(table.organizationId)
			.where(sql`${table.kind} = 'live'`),
		uniqueIndex("supply_list_quota_slot_uidx").on(
			table.organizationId,
			table.quotaSlot,
		),
		uniqueIndex("supply_list_source_ref_uidx")
			.on(table.organizationId, table.createdFrom, table.sourceReference)
			.where(sql`${table.sourceReference} IS NOT NULL`),
	],
);

export const supplyListRelations = relations(supplyList, ({ one, many }) => ({
	organization: one(organization, {
		fields: [supplyList.organizationId],
		references: [organization.id],
	}),
	items: many(supplyItem),
	sourceList: one(supplyList, {
		fields: [supplyList.sourceListId],
		references: [supplyList.id],
		relationName: "supplyListSource",
	}),
}));

export const supplyItem = sqliteTable(
	"supply_item",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		listId: text("list_id")
			.notNull()
			.references(() => supplyList.id, { onDelete: "cascade" }),
		name: text("name").notNull(),
		quantity: real("quantity").notNull().default(1),
		unit: text("unit").notNull().default("unit"),
		baseQuantity: real("base_quantity").notNull().default(1),
		baseUnit: text("base_unit").notNull().default("unit"),
		domain: text("domain").notNull().default("food"),
		isPurchased: integer("is_purchased", { mode: "boolean" })
			.notNull()
			.default(false),
		sourceMealId: text("source_meal_id").references(() => meal.id, {
			onDelete: "set null",
		}),
		sourceMealIds: text("source_meal_ids", { mode: "json" })
			.$type<string[]>()
			.notNull()
			.default([]),
		sourceOrigins: text("source_origins", { mode: "json" })
			.$type<Array<"manual" | "manifest" | "galley" | "cargo">>()
			.notNull()
			.default([]),
		sourceCargoId: text("source_cargo_id").references(() => cargo.id, {
			onDelete: "set null",
		}),
		note: text("note"),
		category: text("category"),
		sortOrder: integer("sort_order").notNull().default(0),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.default(sql`(unixepoch())`),
		// Constant default: D1 rejects ADD COLUMN with unixepoch(). Writers set the real timestamp.
		updatedAt: integer("updated_at", { mode: "timestamp" })
			.notNull()
			.default(sql`0`),
	},
	(table) => [
		index("supply_item_list_idx").on(table.listId),
		index("supply_item_domain_idx").on(table.listId, table.domain),
	],
);

export const supplyItemRelations = relations(supplyItem, ({ one }) => ({
	list: one(supplyList, {
		fields: [supplyItem.listId],
		references: [supplyList.id],
	}),
}));

export const supplySnooze = sqliteTable(
	"supply_snooze",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		normalizedName: text("normalized_name").notNull(),
		domain: text("domain").notNull().default("food"),
		snoozedUntil: integer("snoozed_until", { mode: "timestamp" }).notNull(),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.default(sql`(unixepoch())`),
	},
	(table) => [
		index("supply_snooze_org_idx").on(table.organizationId),
		unique("supply_snooze_key").on(
			table.organizationId,
			table.normalizedName,
			table.domain,
		),
	],
);

export const supplySnoozeRelations = relations(supplySnooze, ({ one }) => ({
	organization: one(organization, {
		fields: [supplySnooze.organizationId],
		references: [organization.id],
	}),
}));

export const supplyStaple = sqliteTable(
	"supply_staple",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		name: text("name").notNull(),
		normalizedName: text("normalized_name").notNull(),
		quantity: real("quantity").notNull().default(1),
		unit: text("unit").notNull().default("unit"),
		baseQuantity: real("base_quantity").notNull().default(1),
		baseUnit: text("base_unit").notNull().default("unit"),
		domain: text("domain").notNull().default("food"),
		category: text("category"),
		note: text("note"),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.default(sql`(unixepoch())`),
		updatedAt: integer("updated_at", { mode: "timestamp" })
			.notNull()
			.default(sql`(unixepoch())`),
	},
	(table) => [
		index("supply_staple_org_idx").on(table.organizationId),
		unique("supply_staple_org_name_domain").on(
			table.organizationId,
			table.normalizedName,
			table.domain,
		),
	],
);

export const supplyStapleRelations = relations(supplyStaple, ({ one }) => ({
	organization: one(organization, {
		fields: [supplyStaple.organizationId],
		references: [organization.id],
	}),
}));

export const supplyStoreProfileRelations = relations(
	supplyStoreProfile,
	({ one, many }) => ({
		organization: one(organization, {
			fields: [supplyStoreProfile.organizationId],
			references: [organization.id],
		}),
		aisles: many(supplyStoreAisle),
		lists: many(supplyList),
	}),
);

export const supplyStoreAisleRelations = relations(
	supplyStoreAisle,
	({ one }) => ({
		profile: one(supplyStoreProfile, {
			fields: [supplyStoreAisle.profileId],
			references: [supplyStoreProfile.id],
		}),
	}),
);

export const supplyOperation = sqliteTable(
	"supply_operation",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		listId: text("list_id").references(() => supplyList.id, {
			onDelete: "cascade",
		}),
		operationId: text("operation_id").notNull(),
		operationType: text("operation_type").notNull(),
		appliedAt: integer("applied_at", { mode: "timestamp" })
			.notNull()
			.default(sql`(unixepoch())`),
		resultJson: text("result_json"),
	},
	(table) => [
		index("supply_operation_org_idx").on(table.organizationId),
		unique("supply_operation_org_op").on(
			table.organizationId,
			table.operationId,
		),
		index("supply_operation_applied_idx").on(table.appliedAt),
	],
);

export const supplyOperationRelations = relations(
	supplyOperation,
	({ one }) => ({
		organization: one(organization, {
			fields: [supplyOperation.organizationId],
			references: [organization.id],
		}),
		list: one(supplyList, {
			fields: [supplyOperation.listId],
			references: [supplyList.id],
		}),
	}),
);

export const mealPlan = sqliteTable(
	"meal_plan",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		name: text("name").notNull().default("Meal Plan"),
		shareToken: text("share_token").unique(),
		shareExpiresAt: integer("share_expires_at", { mode: "timestamp" }),
		isArchived: integer("is_archived", { mode: "boolean" })
			.notNull()
			.default(false),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.default(sql`(unixepoch())`),
		updatedAt: integer("updated_at", { mode: "timestamp" })
			.notNull()
			.default(sql`(unixepoch())`),
	},
	(table) => [
		index("meal_plan_org_idx").on(table.organizationId),
		index("meal_plan_share_idx").on(table.shareToken),
	],
);

export const mealPlanRelations = relations(mealPlan, ({ one, many }) => ({
	organization: one(organization, {
		fields: [mealPlan.organizationId],
		references: [organization.id],
	}),
	entries: many(mealPlanEntry),
}));

export const mealPlanEntry = sqliteTable(
	"meal_plan_entry",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		planId: text("plan_id")
			.notNull()
			.references(() => mealPlan.id, { onDelete: "cascade" }),
		mealId: text("meal_id")
			.notNull()
			.references(() => meal.id, { onDelete: "cascade" }),
		date: text("date").notNull(), // ISO date: YYYY-MM-DD
		slotType: text("slot_type").notNull().default("dinner"), // breakfast|lunch|dinner|snack
		orderIndex: integer("order_index").notNull().default(0),
		servingsOverride: integer("servings_override"),
		notes: text("notes"),
		consumedAt: integer("consumed_at", { mode: "timestamp" }),
		/** Shared preparation timestamp (dual-written with consumedAt during cook/log split). */
		cookedAt: integer("cooked_at", { mode: "timestamp" }),
		cookedByUserId: text("cooked_by_user_id").references(() => user.id, {
			onDelete: "set null",
		}),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.default(sql`(unixepoch())`),
	},
	(table) => [
		index("mpe_plan_date_idx").on(table.planId, table.date),
		index("mpe_plan_date_slot_idx").on(
			table.planId,
			table.date,
			table.slotType,
		),
		index("mpe_meal_idx").on(table.mealId),
		index("mpe_plan_cooked_at_idx").on(table.planId, table.cookedAt),
	],
);

export const manifestCargoLine = sqliteTable(
	"manifest_cargo_line",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		planId: text("plan_id")
			.notNull()
			.references(() => mealPlan.id, { onDelete: "cascade" }),
		cargoId: text("cargo_id")
			.notNull()
			.references(() => cargo.id, { onDelete: "cascade" }),
		date: text("date").notNull(),
		slotType: text("slot_type").notNull().default("dinner"),
		orderIndex: integer("order_index").notNull().default(0),
		quantity: real("quantity").notNull(),
		unit: text("unit").notNull(),
		notes: text("notes"),
		cookedAt: integer("cooked_at", { mode: "timestamp" }),
		cookedByUserId: text("cooked_by_user_id").references(() => user.id, {
			onDelete: "set null",
		}),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.default(sql`(unixepoch())`),
	},
	(table) => [
		index("mcl_plan_date_idx").on(table.planId, table.date),
		index("mcl_plan_date_slot_idx").on(
			table.planId,
			table.date,
			table.slotType,
		),
	],
);

export const mealPlanEntryRelations = relations(mealPlanEntry, ({ one }) => ({
	plan: one(mealPlan, {
		fields: [mealPlanEntry.planId],
		references: [mealPlan.id],
	}),
	meal: one(meal, {
		fields: [mealPlanEntry.mealId],
		references: [meal.id],
	}),
	cookedByUser: one(user, {
		fields: [mealPlanEntry.cookedByUserId],
		references: [user.id],
	}),
}));

/** Per-day opt-out from Supply sync (default: all manifest days included). */
export const manifestSupplyDay = sqliteTable(
	"manifest_supply_day",
	{
		organizationId: text("organization_id")
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		date: text("date").notNull(), // YYYY-MM-DD
		excluded: integer("excluded", { mode: "boolean" }).notNull().default(true),
		updatedAt: integer("updated_at", { mode: "timestamp" })
			.notNull()
			.$defaultFn(() => new Date()),
	},
	(table) => [
		index("manifest_supply_day_org_idx").on(table.organizationId),
		unique("manifest_supply_day_org_date").on(table.organizationId, table.date),
	],
);

export const manifestSupplyDayRelations = relations(
	manifestSupplyDay,
	({ one }) => ({
		organization: one(organization, {
			fields: [manifestSupplyDay.organizationId],
			references: [organization.id],
		}),
	}),
);

// API keys for programmatic access (inventory export/import)
export const apiKey = sqliteTable(
	"api_key",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		keyHash: text("key_hash").notNull(),
		keyPrefix: text("key_prefix").notNull(),
		name: text("name").notNull(),
		scopes: text("scopes").notNull(), // JSON array e.g. ["inventory"]
		lastUsedAt: integer("last_used_at", { mode: "timestamp" }),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.default(sql`(unixepoch())`),
	},
	(table) => [
		index("api_key_prefix_idx").on(table.keyPrefix),
		index("api_key_org_idx").on(table.organizationId),
		index("api_key_user_id_idx").on(table.userId),
	],
);

export const apiKeyRelations = relations(apiKey, ({ one }) => ({
	organization: one(organization, {
		fields: [apiKey.organizationId],
		references: [organization.id],
	}),
	user: one(user, {
		fields: [apiKey.userId],
		references: [user.id],
	}),
}));

/**
 * Queue job status. D1-backed for strong read-after-write consistency.
 * Replaces KV for scan and meal-generate polling (KV is eventually consistent).
 */
export const queueJob = sqliteTable(
	"queue_job",
	{
		requestId: text("request_id").primaryKey(),
		jobType: text("job_type", {
			enum: ["scan", "meal_generate", "plan_week", "import_url", "fuel_photo"],
		}).notNull(),
		organizationId: text("organization_id").notNull(),
		/**
		 * Fuel photo owner. Scan rows leave this null. Poll and the consumer
		 * authorize with this column, not organization_id.
		 */
		userId: text("user_id").references(() => user.id, { onDelete: "cascade" }),
		status: text("status", {
			enum: ["pending", "processing", "completed", "failed"],
		}).notNull(),
		resultJson: text("result_json"),
		/**
		 * Raw Gemini response text persisted immediately after a successful model
		 * call so queue retries can skip a second Gateway invoke (P0-A / SR-001).
		 */
		modelArtifact: text("model_artifact"),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.default(sql`(unixepoch())`),
		expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
		/** Consumer that currently holds the processing lease. */
		processingOwner: text("processing_owner"),
		/** Unix time when a live processing lease may be reclaimed. */
		processingLeaseExpiresAt: integer("processing_lease_expires_at", {
			mode: "timestamp",
		}),
	},
	(table) => [
		index("queue_job_expires_idx").on(table.expiresAt),
		index("queue_job_org_status_idx").on(table.organizationId, table.status),
		index("queue_job_user_status_expires_idx").on(
			table.userId,
			table.status,
			table.expiresAt,
		),
	],
);

/**
 * Durable recipe-import dispatch. Kitchen tenancy: the row belongs to the
 * active organization, records the verified initiating user, and cascades
 * with the organization. Large HTML and photos stay in R2, not this row.
 */
export const importDispatch = sqliteTable(
	"import_dispatch",
	{
		requestId: text("request_id").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		jobType: text("job_type").notNull().default("import_url"),
		contentHash: text("content_hash").notNull(),
		/** Small validated URL/caption and R2 keys. Cleared after dispatch. */
		payloadJson: text("payload_json"),
		state: text("state", {
			enum: ["reserved", "debited", "dispatched", "failed"],
		}).notNull(),
		attempts: integer("attempts").notNull().default(0),
		nextAttemptAt: integer("next_attempt_at", { mode: "timestamp" }),
		ledgerIdempotencyKey: text("ledger_idempotency_key"),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.default(sql`(unixepoch())`),
		updatedAt: integer("updated_at", { mode: "timestamp" })
			.notNull()
			.default(sql`(unixepoch())`),
	},
	(table) => [
		index("import_dispatch_org_user_idx").on(
			table.organizationId,
			table.userId,
			table.state,
		),
		index("import_dispatch_state_next_idx").on(
			table.state,
			table.nextAttemptAt,
		),
		uniqueIndex("import_dispatch_ledger_key_uidx")
			.on(table.ledgerIdempotencyKey)
			.where(sql`${table.ledgerIdempotencyKey} IS NOT NULL`),
	],
);

/** Agent self-registration lifecycle (Tier 0 anonymous → Tier 1 claimed). */
export const agentRegistration = sqliteTable(
	"agent_registration",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		apiKeyId: text("api_key_id")
			.notNull()
			.references(() => apiKey.id, { onDelete: "cascade" }),
		status: text("status", {
			enum: ["pending_claim", "claimed"],
		})
			.notNull()
			.default("pending_claim"),
		claimTokenHash: text("claim_token_hash").notNull(),
		claimTokenExpiresAt: integer("claim_token_expires_at", {
			mode: "timestamp",
		}).notNull(),
		claimedByUserId: text("claimed_by_user_id").references(() => user.id, {
			onDelete: "set null",
		}),
		claimedAt: integer("claimed_at", { mode: "timestamp" }),
		clientHint: text("client_hint"),
		/** When true, scopes are capped to pre-claim floor (extension seam for limited write). */
		preClaim: integer("pre_claim", { mode: "boolean" }).notNull().default(true),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.default(sql`(unixepoch())`),
	},
	(table) => [
		index("agent_registration_user_idx").on(table.userId),
		index("agent_registration_org_idx").on(table.organizationId),
		index("agent_registration_claim_hash_idx").on(table.claimTokenHash),
	],
);

export const agentRegistrationRelations = relations(
	agentRegistration,
	({ one }) => ({
		user: one(user, {
			fields: [agentRegistration.userId],
			references: [user.id],
		}),
		organization: one(organization, {
			fields: [agentRegistration.organizationId],
			references: [organization.id],
		}),
		apiKey: one(apiKey, {
			fields: [agentRegistration.apiKeyId],
			references: [apiKey.id],
		}),
	}),
);

export const mobileRefreshToken = sqliteTable(
	"mobile_refresh_token",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		tokenHash: text("token_hash").notNull().unique(),
		familyId: text("family_id").notNull(),
		expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
		revokedAt: integer("revoked_at", { mode: "timestamp" }),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.default(sql`(unixepoch())`),
	},
	(table) => [
		index("mobile_refresh_token_user_id_idx").on(table.userId),
		index("mobile_refresh_token_family_id_idx").on(table.familyId),
	],
);

/**
 * Single-use mobile auth codes (PKCE handoff). Stored in D1 so consume can be
 * atomic (`UPDATE … WHERE consumed_at IS NULL`) — KV get-then-delete is not.
 */
export const mobileAuthCode = sqliteTable(
	"mobile_auth_code",
	{
		code: text("code").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		codeChallenge: text("code_challenge").notNull(),
		expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
		consumedAt: integer("consumed_at", { mode: "timestamp" }),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.default(sql`(unixepoch())`),
	},
	(table) => [index("mobile_auth_code_expires_idx").on(table.expiresAt)],
);

// Pre-launch interest signup (temporary — remove when no longer needed)
export const interestSignup = sqliteTable(
	"interest_signup",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		email: text("email").notNull(),
		source: text("source"),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.default(sql`(unixepoch())`),
	},
	(table) => [
		index("interest_signup_email_idx").on(table.email),
		index("interest_signup_created_idx").on(table.createdAt),
		unique("interest_signup_email_unique").on(table.email),
	],
);

/**
 * Org-scoped cache of ingredient name → FDC match (nutrition engine).
 */
export const ingredientNutritionMatch = sqliteTable(
	"ingredient_nutrition_match",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		normalizedName: text("normalized_name").notNull(),
		fdcId: integer("fdc_id"),
		description: text("description"),
		source: text("source").notNull(),
		confidence: real("confidence").notNull(),
		resolutionKind: text("resolution_kind"),
		decisionSource: text("decision_source"),
		matchQuality: text("match_quality"),
		matchScore: real("match_score"),
		scoreMargin: real("score_margin"),
		matcherVersion: text("matcher_version"),
		datasetSnapshotId: text("dataset_snapshot_id"),
		expiresAt: integer("expires_at", { mode: "timestamp" }),
		reviewedByUserId: text("reviewed_by_user_id").references(() => user.id, {
			onDelete: "set null",
		}),
		reviewedAt: integer("reviewed_at", { mode: "timestamp" }),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.default(sql`(unixepoch())`),
		updatedAt: integer("updated_at", { mode: "timestamp" })
			.notNull()
			.default(sql`(unixepoch())`),
	},
	(table) => [
		unique("ingredient_nutrition_match_org_name_unique").on(
			table.organizationId,
			table.normalizedName,
		),
		index("ingredient_nutrition_match_org_idx").on(table.organizationId),
		index("ingredient_nutrition_match_expiry_idx").on(table.expiresAt),
	],
);

export const ingredientNutritionMatchRelations = relations(
	ingredientNutritionMatch,
	({ one }) => ({
		organization: one(organization, {
			fields: [ingredientNutritionMatch.organizationId],
			references: [organization.id],
		}),
	}),
);

/**
 * Versioned personal nutrition goals (effective date range).
 * Close prior row via effective_to when upserting a new goal.
 */
export const nutritionGoal = sqliteTable(
	"nutrition_goal",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		dailyEnergyKcal: real("daily_energy_kcal"),
		proteinG: real("protein_g"),
		carbsG: real("carbs_g"),
		fatG: real("fat_g"),
		fiberG: real("fiber_g"),
		/** Daily water target in whole millilitres (1–10,000). Null = no water goal. */
		waterMl: integer("water_ml"),
		/** Inclusive start date YYYY-MM-DD (UTC calendar). */
		effectiveFrom: text("effective_from").notNull(),
		/** Inclusive end date YYYY-MM-DD; null = open-ended. */
		effectiveTo: text("effective_to"),
		consentAt: integer("consent_at", { mode: "timestamp" }).notNull(),
		/** Nullable while legacy dogfood rows are classified. */
		consentId: text("consent_id").references(() => nutritionConsent.id, {
			onDelete: "restrict",
		}),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.default(sql`(unixepoch())`),
	},
	(table) => [
		index("nutrition_goal_user_idx").on(table.userId),
		index("nutrition_goal_user_effective_idx").on(
			table.userId,
			table.effectiveFrom,
		),
		uniqueIndex("nutrition_goal_user_open_uidx")
			.on(table.userId)
			.where(sql`${table.effectiveTo} IS NULL`),
	],
);

export const nutritionGoalRelations = relations(nutritionGoal, ({ one }) => ({
	user: one(user, {
		fields: [nutritionGoal.userId],
		references: [user.id],
	}),
}));

/**
 * Server-stamped, versioned nutrition consent (purpose-level). Grants are
 * recorded only through the dedicated privacy API; nutrition writes reference
 * the resulting ledger row and never grant consent implicitly.
 */
export const nutritionConsent = sqliteTable(
	"nutrition_consent",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		/** goals | intake | agent_processing */
		purpose: text("purpose").notNull(),
		policyVersion: text("policy_version").notNull(),
		/** Nullable only for retained legacy evidence pending operator classification. */
		statementVersion: text("statement_version"),
		statementSha256: text("statement_sha256"),
		privacyNoticeVersion: text("privacy_notice_version"),
		/** web | mobile | mcp | copilot */
		source: text("source").notNull(),
		clientSurface: text("client_surface"),
		clientVersion: text("client_version"),
		locale: text("locale"),
		/** Idempotency key for the consent operation; never client identity. */
		requestId: text("request_id"),
		/** Idempotency key for the later withdrawal operation, if any. */
		withdrawRequestId: text("withdraw_request_id"),
		grantedAt: integer("granted_at", { mode: "timestamp" }).notNull(),
		withdrawnAt: integer("withdrawn_at", { mode: "timestamp" }),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.default(sql`(unixepoch())`),
	},
	(table) => [
		index("nutrition_consent_user_purpose_idx").on(table.userId, table.purpose),
		uniqueIndex("nutrition_consent_active_uidx")
			.on(table.userId, table.purpose, table.policyVersion)
			.where(sql`${table.withdrawnAt} IS NULL`),
		uniqueIndex("nutrition_consent_user_request_uidx")
			.on(table.userId, table.requestId)
			.where(sql`${table.requestId} IS NOT NULL`),
		uniqueIndex("nutrition_consent_user_withdraw_request_uidx")
			.on(table.userId, table.withdrawRequestId)
			.where(sql`${table.withdrawRequestId} IS NOT NULL`),
	],
);

export const nutritionConsentRelations = relations(
	nutritionConsent,
	({ one }) => ({
		user: one(user, {
			fields: [nutritionConsent.userId],
			references: [user.id],
		}),
	}),
);

/**
 * Person-owned favourite or custom food.
 * No organizationId. userId cascades with the account.
 * Deleting a row does not void past intake: nutrition_intake.saved_food_id
 * is set null, and the intake keeps the copied name and nutrients.
 * @see docs/dev/tenancy-classes.md
 */
export const nutritionSavedFood = sqliteTable(
	"nutrition_saved_food",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		name: text("name").notNull(),
		energyKcal: real("energy_kcal").notNull(),
		proteinG: real("protein_g").notNull(),
		carbsG: real("carbs_g").notNull(),
		fatG: real("fat_g").notNull(),
		fiberG: real("fiber_g"),
		defaultAmount: real("default_amount"),
		defaultUnit: text("default_unit"),
		barcode: text("barcode"),
		fdcId: text("fdc_id"),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.default(sql`(unixepoch())`),
		updatedAt: integer("updated_at", { mode: "timestamp" })
			.notNull()
			.default(sql`(unixepoch())`),
	},
	(table) => [
		index("nutrition_saved_food_user_idx").on(
			table.userId,
			table.updatedAt,
			table.id,
		),
	],
);

export const nutritionSavedFoodRelations = relations(
	nutritionSavedFood,
	({ one }) => ({
		user: one(user, {
			fields: [nutritionSavedFood.userId],
			references: [user.id],
		}),
	}),
);

/**
 * Editable food-log draft (Person-in-context). Not intake.
 * Commit goes through log_diary_food. Owned by userId; organizationId is provenance.
 */
export const nutritionFoodDraft = sqliteTable(
	"nutrition_food_draft",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		organizationId: text("organization_id").references(() => organization.id, {
			onDelete: "set null",
		}),
		organizationNameSnapshot: text("organization_name_snapshot"),
		operationId: text("operation_id").notNull(),
		subject: text("subject").notNull(),
		linesJson: text("lines_json", { mode: "json" }).$type<
			Array<{
				name: string;
				energyKcal: number;
				proteinG: number;
				carbsG: number;
				fatG: number;
				fiberG: number | null;
				amount: number | null;
				unit: string | null;
				barcode: string | null;
				fdcId: string | null;
				compositionSource: string;
			}>
		>(),
		credits: integer("credits").notNull().default(0),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.default(sql`(unixepoch())`),
	},
	(table) => [
		index("nutrition_food_draft_user_idx").on(table.userId, table.createdAt),
	],
);

/**
 * Personal nutrition intake (Person-in-context tenancy).
 * Owned by userId; organizationId is kitchen provenance (nullable after kitchen
 * delete — ON DELETE SET NULL). Writers always set a non-null org + name snapshots.
 * Diary summary/history may aggregate across orgs when nutrition-cross-org-diary is on.
 * @see docs/dev/tenancy-classes.md
 */
export const nutritionIntake = sqliteTable(
	"nutrition_intake",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		/** Kitchen provenance; null after shared kitchen hard-delete. */
		organizationId: text("organization_id").references(() => organization.id, {
			onDelete: "set null",
		}),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		planId: text("plan_id"),
		entryId: text("entry_id"),
		mealId: text("meal_id").references(() => meal.id, {
			onDelete: "set null",
		}),
		/** Denormalized kitchen label for diary chips after org join dies. */
		organizationNameSnapshot: text("organization_name_snapshot"),
		/** Denormalized meal title for diary after meal join dies. */
		mealNameSnapshot: text("meal_name_snapshot"),
		/** UTC calendar date YYYY-MM-DD. */
		manifestDate: text("manifest_date").notNull(),
		/**
		 * Person calendar day YYYY-MM-DD.
		 * A Manifest plate-up stores the line's day. Diary writes store the chosen day.
		 * Nullable so older rows can exist without a zone.
		 */
		fuelDate: text("fuel_date"),
		slotType: text("slot_type"),
		servings: real("servings").notNull(),
		energyKcal: real("energy_kcal").notNull(),
		proteinG: real("protein_g").notNull(),
		carbsG: real("carbs_g").notNull(),
		fatG: real("fat_g").notNull(),
		coverage: real("coverage").notNull(),
		source: text("source").notNull(),
		confidence: real("confidence").notNull(),
		/** 0 = unverified, 1 = verified (USDA / user-confirmed). */
		verified: integer("verified").notNull().default(0),
		occurredAt: integer("occurred_at", { mode: "timestamp" }).notNull(),
		kitchenEventId: text("kitchen_event_id").references(() => kitchenEvent.id, {
			onDelete: "set null",
		}),
		/** Snapshot contract version; 1 = legacy scalars only. */
		schemaVersion: integer("schema_version").notNull().default(1),
		/** Nullable v2 nutrient bag (JSON). */
		nutrientsJson: text("nutrients_json", { mode: "json" }).$type<
			Record<string, number | null>
		>(),
		/** Per-nutrient coverage bag (JSON). */
		coverageJson: text("coverage_json", { mode: "json" }).$type<
			Record<string, number>
		>(),
		/** Indexed nullable fiber scalar; null preserves unknown. */
		fiberG: real("fiber_g"),
		/** Nullable while legacy dogfood rows are classified. */
		consentId: text("consent_id").references(() => nutritionConsent.id, {
			onDelete: "restrict",
		}),
		idempotencyKey: text("idempotency_key"),
		operationId: text("operation_id"),
		replacesIntakeId: text("replaces_intake_id"),
		voidOperationId: text("void_operation_id"),
		voidedAt: integer("voided_at", { mode: "timestamp" }),
		voidedByUserId: text("voided_by_user_id").references(() => user.id, {
			onDelete: "set null",
		}),
		/** Optional private Eat snippet (max 280 enforced at API). */
		notes: text("notes"),
		/** User-facing amount at log time (round-trip edit). */
		loggedAmount: real("logged_amount"),
		/** serving | g | oz; null on rows logged before amount+unit. */
		loggedUnit: text("logged_unit"),
		/** Display names copied onto the log. Null when the log has no tags. */
		tagNames: text("tag_names", { mode: "json" }).$type<
			{ name: string; slug?: string }[]
		>(),
		/**
		 * Stable Health identity for one logical food. Set on every new Fuel
		 * log and copied onto replacements; older rows get one on the first
		 * iOS 1.6.41+ Health pull. Not a HealthKit UUID.
		 */
		healthSyncId: text("health_sync_id"),
		/** Monotonic export version for that healthSyncId. */
		healthSyncVersion: integer("health_sync_version"),
		/**
		 * usda | user_override | manual_macros | barcode | ai_estimate | meal.
		 * Provenance; Health reads it only to mark ai_estimate samples.
		 */
		compositionSource: text("composition_source"),
		/**
		 * When the person confirmed the numbers; informational. Only the legacy
		 * Health rule (iOS 1.6.39/1.6.40) reads it. Typed macros are stamped at save.
		 */
		compositionConfirmedAt: integer("composition_confirmed_at", {
			mode: "timestamp",
		}),
		/** Optional food provenance. Not a tenancy key. */
		fdcId: text("fdc_id"),
		barcode: text("barcode"),
		/** Optional person saved-food id. Set null when that food is deleted. */
		savedFoodId: text("saved_food_id").references(() => nutritionSavedFood.id, {
			onDelete: "set null",
		}),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.default(sql`(unixepoch())`),
	},
	(table) => [
		index("nutrition_intake_user_date_idx").on(
			table.userId,
			table.manifestDate,
		),
		index("nutrition_intake_org_date_idx").on(
			table.organizationId,
			table.manifestDate,
		),
		index("nutrition_intake_user_history_idx")
			.on(
				table.userId,
				table.organizationId,
				table.manifestDate,
				table.occurredAt,
				table.id,
			)
			.where(sql`${table.voidedAt} IS NULL`),
		/** User-global diary cursor pagination (cross-org). */
		index("nutrition_intake_user_diary_history_idx")
			.on(table.userId, table.manifestDate, table.occurredAt, table.id)
			.where(sql`${table.voidedAt} IS NULL`),
		index("nutrition_intake_user_fuel_date_idx")
			.on(table.userId, table.fuelDate, table.occurredAt, table.id)
			.where(sql`${table.voidedAt} IS NULL`),
		index("nutrition_intake_retention_idx").on(table.occurredAt),
		index("nutrition_intake_operation_idx").on(
			table.userId,
			table.organizationId,
			table.operationId,
		),
		uniqueIndex("nutrition_intake_user_idempotency_uidx")
			.on(table.userId, table.idempotencyKey)
			.where(sql`${table.idempotencyKey} IS NOT NULL`),
		/** One active personal intake per user/org/entry (live kitchens only). */
		uniqueIndex("nutrition_intake_user_org_entry_active_uidx")
			.on(table.userId, table.organizationId, table.entryId)
			.where(
				sql`${table.entryId} IS NOT NULL AND ${table.organizationId} IS NOT NULL AND ${table.voidedAt} IS NULL`,
			),
	],
);

/**
 * One counter row per person per fuel_date. Crew increments too.
 * `used` has no upper bound so a same-day downgrade keeps the real count.
 * Tenancy: Person.
 */
export const nutritionFuelDay = sqliteTable(
	"nutrition_fuel_day",
	{
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		fuelDate: text("fuel_date").notNull(),
		used: integer("used").notNull().default(0),
	},
	(table) => [
		primaryKey({ columns: [table.userId, table.fuelDate] }),
		check("nutrition_fuel_day_used_nonnegative", sql`${table.used} >= 0`),
	],
);

/**
 * One row per water tap in Daily Fuel, in whole millilitres. Free for everyone
 * and never counted toward the free Fuel cap. Undo is a soft void.
 * Tenancy: Person.
 */
export const nutritionWaterLog = sqliteTable(
	"nutrition_water_log",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		/** The person's Fuel day (YYYY-MM-DD in their Fuel time zone). */
		fuelDate: text("fuel_date").notNull(),
		amountMl: integer("amount_ml").notNull(),
		occurredAt: integer("occurred_at", { mode: "timestamp" }).notNull(),
		/** app | web | mcp | copilot */
		source: text("source").notNull(),
		idempotencyKey: text("idempotency_key"),
		/** Stable Health identity. One dietaryWater sample per log. */
		healthSyncId: text("health_sync_id"),
		healthSyncVersion: integer("health_sync_version"),
		consentId: text("consent_id").references(() => nutritionConsent.id, {
			onDelete: "restrict",
		}),
		voidedAt: integer("voided_at", { mode: "timestamp" }),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.default(sql`(unixepoch())`),
	},
	(table) => [
		/** Day totals: covering, live rows only. */
		index("nutrition_water_log_user_day_live_idx")
			.on(table.userId, table.fuelDate, table.amountMl)
			.where(sql`${table.voidedAt} IS NULL`),
		/** Health incremental pulls, export, and erase (includes voided rows). */
		index("nutrition_water_log_user_created_idx").on(
			table.userId,
			table.createdAt,
		),
		/** Retention purge. */
		index("nutrition_water_log_occurred_idx").on(table.occurredAt),
		uniqueIndex("nutrition_water_log_user_idem_uidx")
			.on(table.userId, table.idempotencyKey)
			.where(sql`${table.idempotencyKey} IS NOT NULL`),
		check(
			"nutrition_water_log_amount_range",
			sql`${table.amountMl} BETWEEN 1 AND 5000`,
		),
	],
);

export const nutritionIntakeRelations = relations(
	nutritionIntake,
	({ one }) => ({
		organization: one(organization, {
			fields: [nutritionIntake.organizationId],
			references: [organization.id],
		}),
		user: one(user, {
			fields: [nutritionIntake.userId],
			references: [user.id],
		}),
		meal: one(meal, {
			fields: [nutritionIntake.mealId],
			references: [meal.id],
		}),
		kitchenEvent: one(kitchenEvent, {
			fields: [nutritionIntake.kitchenEventId],
			references: [kitchenEvent.id],
		}),
	}),
);

/**
 * Request-level idempotency record for all personal nutrition mutations.
 * Results are reconstructed from immutable rows associated with operationId.
 */
export const nutritionOperation = sqliteTable(
	"nutrition_operation",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		operationKey: text("operation_key").notNull(),
		requestHash: text("request_hash").notNull(),
		operationType: text("operation_type").notNull(),
		status: text("status", {
			enum: ["in_progress", "completed", "failed"],
		})
			.notNull()
			.default("in_progress"),
		itemCount: integer("item_count").notNull(),
		/** Stable committed response metadata (never arguments, names, or nutrients). */
		resultJson: text("result_json", { mode: "json" }).$type<{
			summaryGeneratedAt?: string;
			dayTotals?: Array<{
				date: string;
				energyKcal: number;
				proteinG: number;
				carbsG: number;
				fatG: number;
				fiberG?: number | null;
				coverageAvg: number;
				entryCount: number;
			}>;
			/** Diary replay id. No food name or nutrient bag. */
			intakeId?: string;
			/** Draft replay id. No food name or nutrient bag. */
			draftId?: string;
			/** Fuel photo job id. No image bytes or food name. */
			requestId?: string;
			/** Fuel day computed at photo submit. Confirm does not recompute it. */
			fuelDate?: string;
			credits?: number;
			kitchenItemId?: string;
			target?: "cargo" | "meal";
		}>(),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.default(sql`(unixepoch())`),
		completedAt: integer("completed_at", { mode: "timestamp" }),
		/** Durable one-time undo consumption marker for intake operations. */
		undoneAt: integer("undone_at", { mode: "timestamp" }),
	},
	(table) => [
		// Operation keys are user-scoped so goal mutations (user-global) and org
		// switches cannot commit the same key twice under different households.
		unique("nutrition_operation_user_key_unique").on(
			table.userId,
			table.operationKey,
		),
		index("nutrition_operation_status_created_idx").on(
			table.status,
			table.createdAt,
		),
		index("nutrition_operation_user_org_idx").on(
			table.userId,
			table.organizationId,
		),
	],
);

/**
 * Value-free durable audit trail for sensitive nutrition access and mutation.
 * Nutrient values, food names, arguments, outputs, prompts, and free-form errors
 * must never be stored here.
 */
export const nutritionAccessAudit = sqliteTable(
	"nutrition_access_audit",
	{
		id: text("id")
			.primaryKey()
			.$defaultFn(() => crypto.randomUUID()),
		eventVersion: integer("event_version").notNull().default(1),
		userId: text("user_id").references(() => user.id, {
			onDelete: "set null",
		}),
		organizationId: text("organization_id").references(() => organization.id, {
			onDelete: "set null",
		}),
		surface: text("surface").notNull(),
		authMethod: text("auth_method").notNull(),
		credentialId: text("credential_id"),
		clientId: text("client_id"),
		eventType: text("event_type").notNull(),
		requiredScope: text("required_scope"),
		consentPurpose: text("consent_purpose"),
		consentPolicyVersion: text("consent_policy_version"),
		outcome: text("outcome").notNull(),
		errorCode: text("error_code"),
		replayed: integer("replayed", { mode: "boolean" }).notNull().default(false),
		itemCountBucket: text("item_count_bucket"),
		dateRangeBucket: text("date_range_bucket"),
		requestId: text("request_id").notNull(),
		operationId: text("operation_id"),
		durationBucket: text("duration_bucket"),
		occurredAt: integer("occurred_at", { mode: "timestamp" })
			.notNull()
			.default(sql`(unixepoch())`),
	},
	(table) => [
		index("nutrition_access_audit_user_occurred_idx").on(
			table.userId,
			table.occurredAt,
		),
		index("nutrition_access_audit_org_occurred_idx").on(
			table.organizationId,
			table.occurredAt,
		),
		index("nutrition_access_audit_request_idx").on(table.requestId),
	],
);

/**
 * D1 source-of-truth outbox and lease record for queue-backed recomputation.
 * Queue payloads contain only jobKey and wake-up metadata.
 */
export const nutritionRecomputeJob = sqliteTable(
	"nutrition_recompute_job",
	{
		jobKey: text("job_key").primaryKey(),
		organizationId: text("organization_id")
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		subjectType: text("subject_type", {
			enum: ["meal", "organization"],
		}).notNull(),
		subjectId: text("subject_id").notNull(),
		trigger: text("trigger").notNull(),
		requestedRevision: integer("requested_revision").notNull().default(1),
		processingRevision: integer("processing_revision"),
		completedRevision: integer("completed_revision").notNull().default(0),
		status: text("status", {
			enum: ["pending", "processing", "completed", "failed"],
		})
			.notNull()
			.default("pending"),
		attemptCount: integer("attempt_count").notNull().default(0),
		dispatchAfter: integer("dispatch_after", { mode: "timestamp" }).notNull(),
		lastDispatchedAt: integer("last_dispatched_at", { mode: "timestamp" }),
		leaseToken: text("lease_token"),
		leaseExpiresAt: integer("lease_expires_at", { mode: "timestamp" }),
		lastErrorCode: text("last_error_code"),
		sweepCursor: text("sweep_cursor"),
		originatingSurface: text("originating_surface").notNull(),
		originatingUserId: text("originating_user_id").references(() => user.id, {
			onDelete: "set null",
		}),
		originatingClientVersion: text("originating_client_version"),
		originatingCountry: text("originating_country"),
		originatingEnvironment: text("originating_environment"),
		originatingPlan: text("originating_plan"),
		createdAt: integer("created_at", { mode: "timestamp" })
			.notNull()
			.default(sql`(unixepoch())`),
		updatedAt: integer("updated_at", { mode: "timestamp" })
			.notNull()
			.default(sql`(unixepoch())`),
		completedAt: integer("completed_at", { mode: "timestamp" }),
		expiresAt: integer("expires_at", { mode: "timestamp" }),
	},
	(table) => [
		index("nutrition_recompute_due_idx").on(
			table.status,
			table.dispatchAfter,
			table.jobKey,
		),
		index("nutrition_recompute_lease_idx").on(
			table.status,
			table.leaseExpiresAt,
		),
		index("nutrition_recompute_expiry_idx").on(table.status, table.expiresAt),
		index("nutrition_recompute_org_subject_idx").on(
			table.organizationId,
			table.subjectType,
			table.subjectId,
		),
	],
);

export {
	jwks,
	oauthAccessToken,
	oauthClient,
	oauthClientAssertion,
	oauthClientResource,
	oauthConsent,
	oauthRefreshToken,
	oauthResource,
} from "./oauth-schema";
