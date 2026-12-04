import { eq, like } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import * as schema from "~/db/schema";
import { buildPersonalOrgRecords } from "~/lib/agent/org-records.server";
import { storeAppleRefreshTokenFromAuthorizationCode } from "~/lib/apple-token-revoke.server";
import { getAuth } from "~/lib/auth.server";
import {
	ACCOUNT_NOT_FOUND_CODE,
	ACCOUNT_NOT_FOUND_MESSAGE,
	userExistsByEmail,
} from "~/lib/auth-sign-in-guard.server";
import { isD1ContentionError } from "~/lib/error-handler";
import { log, redactEmail, redactId } from "~/lib/logging.server";
import { repairPersonalOrgMembership } from "~/lib/mobile/personal-org-repair.server";
import {
	issueMobileTokenPair,
	type MobileTokenPair,
} from "~/lib/mobile/token.server";
import type { MobileSocialAuthInput } from "~/lib/schemas/mobile/auth";
import {
	buildStarterMealStatements,
	seedStarterMealIfNeeded,
	shouldSeedStarterMeal,
} from "~/lib/starter-meal.server";
import { CURRENT_TOS_VERSION } from "~/lib/tos.constants";
import {
	clearSignupIntentForEmail,
	emailFromIdTokenPayload,
	putSignupIntentForEmail,
} from "~/lib/tos-signup-intent.server";
import { grantWelcomeCreditsIfEligible } from "~/lib/welcome-credits.server";

export class MobileSocialAuthError extends Error {
	constructor(
		readonly code: string,
		readonly status: number,
		message: string,
	) {
		super(message);
		this.name = "MobileSocialAuthError";
	}
}

async function resolveActiveOrganizationId(
	env: Cloudflare.Env,
	userId: string,
): Promise<string | null> {
	const db = drizzle(env.DB, { schema });
	const user = await db.query.user.findFirst({
		where: eq(schema.user.id, userId),
	});

	const userSettings = (user?.settings as { defaultGroupId?: string }) || {};
	const defaultGroupId = userSettings.defaultGroupId;

	if (defaultGroupId) {
		const membership = await db.query.member.findFirst({
			where: (member, { and, eq }) =>
				and(
					eq(member.organizationId, defaultGroupId),
					eq(member.userId, userId),
				),
		});
		if (membership) return defaultGroupId;
	}

	const personalGroup = await db.query.organization.findFirst({
		where: like(schema.organization.slug, `personal-${userId}`),
	});
	if (!personalGroup) return null;

	const personalMembership = await db.query.member.findFirst({
		where: (member, { and, eq }) =>
			and(
				eq(member.organizationId, personalGroup.id),
				eq(member.userId, userId),
			),
	});
	return personalMembership ? personalGroup.id : null;
}

/** Ensures a personal org exists — idempotent fallback if the signup hook is still in flight. */
async function ensureOrganizationForUser(
	env: Cloudflare.Env,
	userId: string,
	userName: string,
): Promise<string> {
	const db = drizzle(env.DB, { schema });
	const user = await db.query.user.findFirst({
		where: eq(schema.user.id, userId),
		columns: { email: true },
	});
	const email = user?.email ?? null;

	const existing = await resolveActiveOrganizationId(env, userId);
	if (existing) {
		await trySeedStarterMeal(db, existing, email, userId);
		return existing;
	}

	const { orgId, orgValues, memberValues } = buildPersonalOrgRecords(
		userId,
		userName,
	);

	const slug = `personal-${userId}`;
	const personalGroup = await db.query.organization.findFirst({
		where: like(schema.organization.slug, slug),
	});
	if (personalGroup) {
		const repaired = await repairPersonalOrgMembership(
			env,
			userId,
			personalGroup.id,
		);
		if (!repaired) {
			throw new MobileSocialAuthError(
				"no_organization",
				503,
				"Account setup incomplete. Please try again.",
			);
		}
		await trySeedStarterMeal(db, personalGroup.id, email, userId);
		return personalGroup.id;
	}

	// biome-ignore lint/suspicious/noExplicitAny: Drizzle batch mixes insert types
	const batchStmts: any[] = [
		db.insert(schema.organization).values(orgValues),
		db.insert(schema.member).values(memberValues),
	];
	if (shouldSeedStarterMeal(email)) {
		const { mealInsert, ingredientInsert } = buildStarterMealStatements(
			db,
			orgId,
		);
		batchStmts.push(mealInsert, ingredientInsert);
	}

	// biome-ignore lint/suspicious/noExplicitAny: Drizzle batch types are complex
	await db.batch(batchStmts as [any, ...any[]]);

	if (email) {
		await grantWelcomeCreditsIfEligible(env, {
			userId,
			organizationId: orgId,
			email,
		});
	}

	return orgId;
}

/** Starter meal must never block mobile auth — mirror welcome-credits isolation. */
async function trySeedStarterMeal(
	db: Parameters<typeof seedStarterMealIfNeeded>[0],
	organizationId: string,
	email: string | null,
	userId: string,
): Promise<void> {
	try {
		await seedStarterMealIfNeeded(db, organizationId, email);
	} catch (error) {
		log.error("[Auth] Failed to seed starter meal", error, {
			userId: redactId(userId),
			orgId: redactId(organizationId),
		});
	}
}

async function stampTosIfMissing(
	env: Cloudflare.Env,
	userId: string,
): Promise<void> {
	const db = drizzle(env.DB, { schema });
	const user = await db.query.user.findFirst({
		where: eq(schema.user.id, userId),
		columns: { tosAcceptedAt: true },
	});

	if (user?.tosAcceptedAt) return;

	await db
		.update(schema.user)
		.set({
			tosAcceptedAt: new Date(),
			tosVersion: CURRENT_TOS_VERSION,
			updatedAt: new Date(),
		})
		.where(eq(schema.user.id, userId));
}

async function applyAppleDisplayName(
	env: Cloudflare.Env,
	userId: string,
	fullName: string | undefined,
): Promise<void> {
	const trimmed = fullName?.trim();
	if (!trimmed) return;

	const db = drizzle(env.DB, { schema });
	const user = await db.query.user.findFirst({
		where: eq(schema.user.id, userId),
		columns: { name: true },
	});

	if (user?.name?.trim()) return;

	await db
		.update(schema.user)
		.set({ name: trimmed, updatedAt: new Date() })
		.where(eq(schema.user.id, userId));
}

function isSignupDisabledError(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const record = error as { code?: unknown; message?: unknown; body?: unknown };
	const code =
		typeof record.code === "string"
			? record.code
			: typeof record.body === "object" &&
					record.body &&
					"code" in record.body &&
					typeof (record.body as { code?: unknown }).code === "string"
				? (record.body as { code: string }).code
				: "";
	const message =
		typeof record.message === "string"
			? record.message
			: typeof record.body === "object" &&
					record.body &&
					"message" in record.body &&
					typeof (record.body as { message?: unknown }).message === "string"
				? (record.body as { message: string }).message
				: "";
	return (
		code === "signup_disabled" ||
		code === "USER_NOT_FOUND" ||
		/signup.?disabled|no account found|user not found/i.test(message)
	);
}

type SocialAuthFailureStage =
	| "sign_in_social_error"
	| "sign_in_social_no_user"
	| "sign_in_social_missing_user_id";

type SocialAuthLogFields = Record<
	string,
	string | number | boolean | undefined
>;

const LOGGED_ERROR_MESSAGE_MAX = 300;
const LOGGED_ERROR_STACK_MAX = 1200;
const EMAIL_IN_TEXT = /[^\s@<>()[\]"',;:]+@[^\s@<>()[\]"',;:]+/g;

function redactEmailsInText(text: string): string {
	return text.replace(EMAIL_IN_TEXT, (match) => redactEmail(match));
}

function stringField(value: unknown): string | undefined {
	return typeof value === "string" && value !== "" ? value : undefined;
}

function capText(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max)}...` : text;
}

/**
 * Pulls the fields worth logging from a Better Auth / jose / runtime error.
 * Never includes the ID token, nonce or access token; emails in the message
 * and stack are masked and both are length-capped.
 */
function describeSocialAuthError(error: unknown): SocialAuthLogFields {
	if (!error || typeof error !== "object") {
		return {
			errorName: typeof error,
			errorMessage:
				error === undefined || error === null
					? undefined
					: capText(
							redactEmailsInText(String(error)),
							LOGGED_ERROR_MESSAGE_MAX,
						),
		};
	}
	const record = error as {
		name?: unknown;
		code?: unknown;
		status?: unknown;
		statusCode?: unknown;
		message?: unknown;
		stack?: unknown;
		body?: unknown;
	};
	const body =
		record.body !== null && typeof record.body === "object"
			? (record.body as { code?: unknown; message?: unknown })
			: undefined;
	const code = stringField(record.code) ?? stringField(body?.code);
	const status =
		typeof record.statusCode === "number"
			? record.statusCode
			: typeof record.status === "number"
				? record.status
				: stringField(record.status);
	const message = stringField(record.message) ?? stringField(body?.message);
	const stack = stringField(record.stack);
	return {
		errorName: stringField(record.name),
		errorCode: code,
		errorStatus: status,
		errorMessage:
			message === undefined
				? undefined
				: capText(redactEmailsInText(message), LOGGED_ERROR_MESSAGE_MAX),
		errorStack:
			stack === undefined
				? undefined
				: capText(redactEmailsInText(stack), LOGGED_ERROR_STACK_MAX),
	};
}

/**
 * Logs why a mobile social exchange is about to return 401
 * `authentication_failed` (#41). The response itself is unchanged: App Store
 * 1.3.x drops the error code on 401, so these must not be remapped.
 */
function logSocialAuthenticationFailed(
	stage: SocialAuthFailureStage,
	input: MobileSocialAuthInput,
	intent: "signIn" | "signUp",
	fields: SocialAuthLogFields,
): void {
	const tokenEmail = emailFromIdTokenPayload(input.idToken);
	log.warn("[Auth] Mobile social authentication failed", {
		event: "mobile_social_auth_failed",
		stage,
		provider: input.provider,
		intent,
		email: tokenEmail ? redactEmail(tokenEmail) : undefined,
		...fields,
	});
}

/**
 * Verifies a native Google or Apple ID token via Better Auth, ensures org context,
 * and mints the standard mobile JWT + refresh token pair.
 */
export async function authenticateMobileSocial(
	env: Cloudflare.Env,
	input: MobileSocialAuthInput,
): Promise<MobileTokenPair> {
	const auth = getAuth(env);
	const intent = input.intent ?? "signIn";
	const isSignUp = intent === "signUp";
	let signupEmail: string | null = null;

	if (!isSignUp) {
		const signInEmail = emailFromIdTokenPayload(input.idToken);
		if (signInEmail) {
			const exists = await userExistsByEmail(env.DB, signInEmail);
			if (!exists) {
				throw new MobileSocialAuthError(
					ACCOUNT_NOT_FOUND_CODE,
					404,
					ACCOUNT_NOT_FOUND_MESSAGE,
				);
			}
		}
	}

	if (isSignUp) {
		if (input.tosAccepted !== true) {
			throw new MobileSocialAuthError(
				"tos_required",
				403,
				"Terms of Service acceptance required",
			);
		}
		const email = emailFromIdTokenPayload(input.idToken);
		if (!email) {
			throw new MobileSocialAuthError(
				"email_required",
				400,
				"Could not read email from identity token. Try again or use another sign-up method.",
			);
		}
		signupEmail = email;
		// Intent must exist before Better Auth create.before; clear on any failure
		// so a forged JWT cannot squat consent for an arbitrary address.
		await putSignupIntentForEmail(env.RATION_KV, email);
	}

	const appleFullName =
		isSignUp && input.provider === "apple" && input.fullName
			? {
					user: {
						name: {
							firstName: input.fullName.givenName,
							lastName: input.fullName.familyName,
						},
					},
				}
			: {};

	const idTokenBody =
		input.provider === "google"
			? {
					token: input.idToken,
					...(input.accessToken ? { accessToken: input.accessToken } : {}),
				}
			: {
					token: input.idToken,
					nonce: input.nonce,
					...appleFullName,
				};

	let signInResult: Awaited<ReturnType<typeof auth.api.signInSocial>>;
	try {
		signInResult = await auth.api.signInSocial({
			body: {
				provider: input.provider,
				idToken: idTokenBody,
				...(isSignUp ? { requestSignUp: true } : {}),
			},
		});
	} catch (error) {
		if (signupEmail) {
			await clearSignupIntentForEmail(env.RATION_KV, signupEmail);
		}
		// D1 blips during user INSERT must not look like bad credentials.
		if (isD1ContentionError(error)) {
			throw error;
		}
		if (!isSignUp && isSignupDisabledError(error)) {
			throw new MobileSocialAuthError(
				ACCOUNT_NOT_FOUND_CODE,
				404,
				ACCOUNT_NOT_FOUND_MESSAGE,
			);
		}
		if (isSignUp && isSignupDisabledError(error)) {
			throw new MobileSocialAuthError(
				"signup_disabled",
				403,
				"Could not create account. Accept the Terms of Service and try Create Account again.",
			);
		}
		logSocialAuthenticationFailed(
			"sign_in_social_error",
			input,
			intent,
			describeSocialAuthError(error),
		);
		throw new MobileSocialAuthError(
			"authentication_failed",
			401,
			"Authentication failed",
		);
	}

	if (signInResult.redirect || !("user" in signInResult)) {
		logSocialAuthenticationFailed("sign_in_social_no_user", input, intent, {
			hasRedirect: Boolean(signInResult.redirect),
			hasUser: "user" in signInResult,
		});
		if (signupEmail) {
			await clearSignupIntentForEmail(env.RATION_KV, signupEmail);
		}
		throw new MobileSocialAuthError(
			"authentication_failed",
			401,
			"Authentication failed",
		);
	}

	const user = signInResult.user;
	if (!user?.id) {
		logSocialAuthenticationFailed(
			"sign_in_social_missing_user_id",
			input,
			intent,
			{},
		);
		if (signupEmail) {
			await clearSignupIntentForEmail(env.RATION_KV, signupEmail);
		}
		throw new MobileSocialAuthError(
			"authentication_failed",
			401,
			"Authentication failed",
		);
	}

	// Existing-user Sign Up skips create.before — drop leftover intent.
	if (signupEmail) {
		await clearSignupIntentForEmail(env.RATION_KV, signupEmail);
	}

	if (isSignUp) {
		await stampTosIfMissing(env, user.id);
	}

	if (input.provider === "apple" && input.authorizationCode) {
		await storeAppleRefreshTokenFromAuthorizationCode(
			env,
			user.id,
			input.authorizationCode,
		);
	}

	if (isSignUp && input.provider === "apple" && input.fullName) {
		const parts = [input.fullName.givenName, input.fullName.familyName].filter(
			Boolean,
		);
		await applyAppleDisplayName(
			env,
			user.id,
			parts.join(" ").trim() || undefined,
		);
	}

	let organizationId: string;
	try {
		organizationId = await ensureOrganizationForUser(
			env,
			user.id,
			user.name ?? "My",
		);
	} catch (error) {
		if (error instanceof MobileSocialAuthError) throw error;
		if (isD1ContentionError(error)) throw error;
		throw new MobileSocialAuthError(
			"no_organization",
			503,
			"Account setup incomplete. Please try again.",
		);
	}

	return issueMobileTokenPair(env, user.id, organizationId);
}
