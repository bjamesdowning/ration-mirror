import { waitUntil } from "cloudflare:workers";
import { oauthProvider } from "@better-auth/oauth-provider";
import { APIError, betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { createAuthMiddleware } from "better-auth/api";
import { jwt, magicLink, organization } from "better-auth/plugins";
import { createAccessControl } from "better-auth/plugins/access";
import {
	adminAc,
	defaultStatements,
	memberAc,
	ownerAc,
} from "better-auth/plugins/organization/access";
import { eq, like } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import type { AppLoadContext } from "react-router";
import { redirect } from "react-router";
import * as schema from "../db/schema";
import { buildPersonalOrgRecords } from "./agent/org-records.server";
import { resolveAppleSocialProvider } from "./apple-web-login.server";
import {
	createBetterAuthSecondaryStorage,
	invalidateBetterAuthSessionCache,
} from "./auth-secondary-storage.server";
import { isTransientAuthSessionLookupError } from "./auth-session-lookup.server";
import { resolveCreatedUserName } from "./display-name";
import {
	buildMagicLinkEmail,
	buildWelcomeEmail,
	sendEmail,
	shouldSkipEmailSend,
} from "./email.server";
import { flattenErrorText, throwServerBusy } from "./error-handler";
import { log, redactId } from "./logging.server";
import { magicLinkVerifyToContinueUrl } from "./magic-link-interstitial.server";
import {
	OAUTH_ACCESS_TOKEN_TTL_SEC,
	OAUTH_ADVERTISED_SCOPES,
	OAUTH_GRANT_TYPES,
	OAUTH_PROVIDER_SCOPES,
	OAUTH_REGISTRATION_DEFAULT_SCOPES,
	OAUTH_REGISTRATION_SCOPES,
	resolveMcpResourceAudience,
} from "./oauth.constants";
import {
	buildOAuthAccessTokenClaims,
	shouldOAuthPostLoginRedirect,
} from "./oauth.server";
import {
	clientIdType,
	createCimdClientDiscovery,
	isCimdClientId,
} from "./oauth-cimd.server";
import {
	isAuthorizeRedirectAllowed,
	matchesRegisteredRedirectUri,
} from "./oauth-loopback-redirect";
import { findRejectedRegistrationRedirectUri } from "./oauth-registration-redirect";
import { getOpsScope } from "./ops-context.server";
import { isUserPurgePending } from "./purge-pending.server";
import {
	buildStarterMealStatements,
	shouldSeedStarterMeal,
} from "./starter-meal.server";
import { emitSignup } from "./telemetry.server";
import { CURRENT_TOS_VERSION } from "./tos.constants";
import { consumeSignupIntent } from "./tos-signup-intent.server";
import type { UserSettings } from "./types";
import { touchUserLastActive } from "./user-activity.server";
import { grantWelcomeCreditsIfEligible } from "./welcome-credits.server";

const statement = {
	...defaultStatements,
	data: ["read", "write"],
	credits: ["purchase"],
} as const;

const ac = createAccessControl(statement);

const owner = ac.newRole({
	...ownerAc.statements,
	data: ["read", "write"],
	credits: ["purchase"],
});

const admin = ac.newRole({
	...adminAc.statements,
	data: ["read", "write"],
	credits: ["purchase"],
});

const member = ac.newRole({
	...memberAc.statements,
	data: ["read", "write"],
});

export function createAuth(env: Cloudflare.Env): Auth {
	const db = drizzle(env.DB, { schema });

	const authEnv = env as Cloudflare.Env & {
		GOOGLE_CLIENT_ID?: string;
		GOOGLE_CLIENT_SECRET?: string;
		GOOGLE_IOS_CLIENT_ID?: string;
		APPLE_APP_BUNDLE_IDENTIFIER?: string;
	};

	const googleClientIds = [
		authEnv.GOOGLE_CLIENT_ID,
		authEnv.GOOGLE_IOS_CLIENT_ID,
	].filter((id): id is string => !!id && id.trim() !== "");

	// Google OAuth is optional — falls back to magic-link-only when not configured
	const hasGoogleOAuth =
		googleClientIds.length > 0 &&
		!!authEnv.GOOGLE_CLIENT_SECRET &&
		authEnv.GOOGLE_CLIENT_SECRET.trim() !== "";

	const appleProvider = resolveAppleSocialProvider(authEnv);
	const hasAppleOAuth = appleProvider !== undefined;

	// Dev-only: enable email/password for Dev Login (dev@ration.app / ration-dev).
	// Only when BETTER_AUTH_URL is localhost — never in production.
	const isDev = env.BETTER_AUTH_URL.includes("localhost");
	const mcpResource = resolveMcpResourceAudience(env);

	return betterAuth({
		...(isDev && {
			emailAndPassword: { enabled: true },
		}),
		disabledPaths: ["/token"],
		database: drizzleAdapter(db, {
			provider: "sqlite",
			schema: {
				user: schema.user,
				session: schema.session,
				account: schema.account,
				verification: schema.verification,
				organization: schema.organization,
				member: schema.member,
				invitation: schema.invitation,
				jwks: schema.jwks,
				oauthClient: schema.oauthClient,
				oauthConsent: schema.oauthConsent,
				oauthAccessToken: schema.oauthAccessToken,
				oauthRefreshToken: schema.oauthRefreshToken,
				oauthResource: schema.oauthResource,
				oauthClientResource: schema.oauthClientResource,
				oauthClientAssertion: schema.oauthClientAssertion,
			},
		}),
		// KV read-through cache; D1 remains authoritative for revoke/purge.
		secondaryStorage: createBetterAuthSecondaryStorage(env.RATION_KV),
		session: {
			storeSessionInDatabase: true,
		},
		// D1 stays the magic-link source of truth. With secondary storage set,
		// Better Auth 1.7 otherwise keeps verification only in KV.
		verification: {
			storeInDatabase: true,
		},
		user: {
			additionalFields: {
				settings: {
					type: "string", // JSON stored as text in D1
					required: false,
					returned: true, // Include in getSession() response
					input: false, // Don't allow setting via auth API
				},
				isAdmin: {
					type: "boolean",
					required: false,
					returned: true,
					input: false,
				},
				tier: {
					type: "string",
					required: false,
					returned: true,
					input: false,
				},
				tierExpiresAt: {
					type: "number",
					required: false,
					returned: true,
					input: false,
				},
				welcomeVoucherRedeemed: {
					type: "boolean",
					required: false,
					returned: true,
					input: false,
				},
				tosAcceptedAt: {
					type: "number",
					required: false,
					returned: true,
					input: false,
				},
				tosVersion: {
					type: "string",
					required: false,
					returned: true,
					input: false,
				},
			},
		},
		hooks: {
			before: createAuthMiddleware(async (ctx) => {
				// New dynamic registrations only (#36). Existing clients never
				// reach this check, so their stored redirect URIs keep working.
				if (ctx.path === "/oauth2/register") {
					const rejected = findRejectedRegistrationRedirectUri(ctx.body);
					if (rejected) {
						// Rule and host only: never the full URI, tokens or secrets.
						log.warn("[OAuth] Registration redirect URI rejected", {
							event: "oauth_register_redirect_rejected",
							rule: rejected.rule,
							redirectHost: rejected.redirectHost,
						});
						throw new APIError("BAD_REQUEST", {
							error: "invalid_redirect_uri",
							error_description: rejected.errorDescription,
						});
					}
					return;
				}
				if (ctx.path !== "/oauth2/authorize") return;
				const authorizeClientId = (
					ctx.query as Record<string, unknown> | undefined
				)?.client_id;
				log.info("[OAuth] Authorize request", {
					event: "oauth_authorize_client",
					client_id_type: clientIdType(authorizeClientId),
				});
				// CIMD clients (#23) are always public and their redirect URIs come
				// from the freshly resolved document; Better Auth's validateRedirectUri
				// below applies the same public-client rule after resolving it. A
				// stale stored row must not decide here.
				if (isCimdClientId(authorizeClientId)) return;
				const allowed = await isAuthorizeRedirectAllowed(
					ctx.query as Record<string, unknown> | undefined,
					async (clientId) => {
						const [row] = await db
							.select({
								redirectUris: schema.oauthClient.redirectUris,
								tokenEndpointAuthMethod:
									schema.oauthClient.tokenEndpointAuthMethod,
							})
							.from(schema.oauthClient)
							.where(eq(schema.oauthClient.clientId, clientId))
							.limit(1);
						return row ?? null;
					},
				);
				if (!allowed) {
					throw new APIError("BAD_REQUEST", {
						error: "invalid_redirect",
						error_description: "invalid redirect uri",
					});
				}
			}),
		},
		plugins: [
			jwt(),
			oauthProvider({
				loginPage: "/oauth/sign-in",
				consentPage: "/oauth/consent",
				// One MCP resource, same identifier as the old validAudiences entry.
				// Per-client linkage stays off so a client that re-authorizes can
				// still request that single resource without a new registration row.
				resources: [mcpResource],
				enforcePerClientResources: false,
				clientRegistrationDefaultResources: [mcpResource],
				clientRegistrationAllowedResources: [mcpResource],
				accessTokenExpiresIn: OAUTH_ACCESS_TOKEN_TTL_SEC,
				// No client_credentials: DCR drops/rejects it and discovery
				// metadata stops advertising it. Tokens always need user consent.
				grantTypes: [...OAUTH_GRANT_TYPES],
				// RFC 8252 loopback: only the port may vary (parsed-URL compare).
				// This hook has no client context, so the authorize `before` hook
				// below keeps confidential clients on exact matching.
				validateRedirectUri: (redirectUri, registeredUris) =>
					matchesRegisteredRedirectUri(redirectUri, registeredUris, {
						publicClient: true,
					}),
				allowDynamicClientRegistration: true,
				allowUnauthenticatedClientRegistration: true,
				// Desktop MCP clients (Cursor, MCP SDK 1.x, older Claude Code) omit
				// application_type; the "web" default would refuse their app-scheme
				// and loopback callbacks. "infer" treats those as native; https-only
				// clients stay web. The #36 denylist runs first in hooks.before.
				clientRegistrationDefaultApplicationType: "infer",
				// Client ID Metadata Documents (#23): an https URL client_id is
				// fetched, validated and stored as a public client. DCR above is
				// unchanged; rows without client_discovery_id never reach this.
				extensions: [
					{
						clientDiscovery: createCimdClientDiscovery({ kv: env.RATION_KV }),
					},
				],
				scopes: [...OAUTH_PROVIDER_SCOPES],
				clientRegistrationDefaultScopes: [...OAUTH_REGISTRATION_DEFAULT_SCOPES],
				clientRegistrationAllowedScopes: [...OAUTH_REGISTRATION_SCOPES],
				advertisedMetadata: {
					scopes_supported: [...OAUTH_ADVERTISED_SCOPES],
				},
				postLogin: {
					page: "/oauth/select-org",
					consentReferenceId: async ({ session }) => {
						const orgId = session?.activeOrganizationId;
						return typeof orgId === "string" ? orgId : undefined;
					},
					shouldRedirect: async ({ scopes, session, user, headers }) => {
						const activeOrgId = session?.activeOrganizationId;
						return shouldOAuthPostLoginRedirect(
							env,
							user.id,
							scopes,
							typeof activeOrgId === "string" ? activeOrgId : null,
							headers,
						);
					},
				},
				customAccessTokenClaims: async ({ referenceId, user }) => ({
					...buildOAuthAccessTokenClaims(referenceId),
					...(user?.id ? { sub: user.id } : {}),
				}),
			}),
			organization({
				ac,
				roles: {
					owner,
					admin,
					member,
				},
				allowUserToCreateOrganization: true,
			}),
			magicLink({
				// Token stored hashed at rest — prevents exposure if DB is compromised
				storeToken: "hashed",
				// 5-minute expiry; single-use (allowedAttempts defaults to 1)
				expiresIn: 300,
				disableSignUp: false, // Auto-register new users
				sendMagicLink: async ({ email, url }) => {
					if (shouldSkipEmailSend(env)) {
						if (!isDev) {
							log.error(
								"[Auth] EMAIL binding missing in production — magic link email not sent",
								{ event: "magic_link_email_skipped", hasEmail: !!email },
							);
						}
						return;
					}
					const continueUrl = magicLinkVerifyToContinueUrl(
						url,
						env.BETTER_AUTH_URL,
					);
					const { html, text } = buildMagicLinkEmail(continueUrl);
					const emailPromise = sendEmail(env.EMAIL, {
						to: email,
						subject: "Your Ration sign-in link",
						html,
						text,
					}).catch((err) => {
						log.error("[Auth] Failed to send magic link email", {
							event: "magic_link_email_failed",
							message: err instanceof Error ? err.message : String(err),
						});
					});
					waitUntil(emailPromise);
				},
			}),
		],
		socialProviders: {
			...(hasGoogleOAuth
				? {
						google: {
							clientId:
								googleClientIds.length === 1
									? googleClientIds[0]
									: googleClientIds,
							clientSecret: authEnv.GOOGLE_CLIENT_SECRET as string,
							prompt: "select_account" as const,
							disableImplicitSignUp: true,
						},
					}
				: {}),
			...(appleProvider
				? {
						apple: appleProvider,
					}
				: {}),
		},
		secret: env.BETTER_AUTH_SECRET,
		baseURL: env.BETTER_AUTH_URL,
		trustedOrigins: hasAppleOAuth ? ["https://appleid.apple.com"] : undefined,
		databaseHooks: {
			user: {
				create: {
					before: async (user, ctx) => {
						const request = ctx?.request as Request | undefined;
						const intent = await consumeSignupIntent(
							env.RATION_KV,
							typeof user.email === "string" ? user.email : null,
							request,
						);
						const name = resolveCreatedUserName({
							name: typeof user.name === "string" ? user.name : null,
							email: typeof user.email === "string" ? user.email : null,
						});
						if (intent) {
							return {
								data: {
									...user,
									name,
									tosAcceptedAt: new Date(),
									tosVersion: intent.tosVersion,
								},
							};
						}
						// Local Dev Login only — never in production.
						if (isDev) {
							return {
								data: {
									...user,
									name,
									tosAcceptedAt: new Date(),
									tosVersion: CURRENT_TOS_VERSION,
								},
							};
						}
						throw new APIError("BAD_REQUEST", {
							message:
								"No account found. Create an account and accept the Terms of Service first.",
							code: "signup_disabled",
						});
					},
					after: async (user) => {
						try {
							const db = drizzle(env.DB, { schema });
							const { orgId, orgValues, memberValues } =
								buildPersonalOrgRecords(user.id, user.name);

							// biome-ignore lint/suspicious/noExplicitAny: Drizzle batch mixes insert types
							const batchStmts: any[] = [
								db.insert(schema.organization).values(orgValues),
								db.insert(schema.member).values(memberValues),
							];

							if (shouldSeedStarterMeal(user.email)) {
								const { mealInsert, ingredientInsert } =
									buildStarterMealStatements(db, orgId);
								batchStmts.push(mealInsert, ingredientInsert);
							}

							// biome-ignore lint/suspicious/noExplicitAny: Drizzle batch types are complex
							await db.batch(batchStmts as [any, ...any[]]);

							log.info("[Auth] Created personal group", {
								orgId: redactId(orgId),
								userId: redactId(user.id),
							});

							emitSignup();

							await grantWelcomeCreditsIfEligible(env, {
								userId: user.id,
								organizationId: orgId,
								email: user.email,
							});

							if (!shouldSkipEmailSend(env)) {
								const baseUrl = env.BETTER_AUTH_URL.replace(/\/$/, "");
								const { html, text, subject } = buildWelcomeEmail({
									hubUrl: `${baseUrl}/hub`,
									connectUrl: `${baseUrl}/connect`,
									privacyUrl: `${baseUrl}/legal/privacy`,
									userName: user.name,
								});
								const welcomePromise = sendEmail(env.EMAIL, {
									to: user.email,
									subject,
									html,
									text,
								}).catch((err) => {
									log.error("[Auth] Failed to send welcome email", {
										event: "welcome_email_failed",
										message: err instanceof Error ? err.message : String(err),
										userId: redactId(user.id),
									});
								});
								waitUntil(welcomePromise);
							}
						} catch (error) {
							log.error("[Auth] Failed to create personal group", error, {
								userId: redactId(user.id),
							});
							// Don't throw - user can manually create a group
						}
					},
				},
			},
		},
	});
}

// Better Auth 1.7's inferred instance is too large for declaration emit
// (TS7056 / TS2742). The `betterAuth({...})` call below is still checked.
// Call sites use `handler` and `api`.
// biome-ignore lint/suspicious/noExplicitAny: declaration-emit boundary for Better Auth 1.7
export type Auth = any;

/**
 * Better Auth instances, one per ops scope (#41).
 *
 * A Better Auth instance keeps promises made by the request that built it: its
 * init context, the Drizzle adapter's schema check and the verification
 * consume locks. On Workers a promise can only settle in the request that
 * created it. The old module-level cache shared one instance with every
 * request in the isolate, so if the building request ended while one of those
 * promises was pending, every later request that awaited it would fail with
 * "This promise was created by a request that has since ended, so it can
 * never settle" until the isolate was recycled. That is the error behind the
 * #41 mobile magic-link 500 (no verification row written); mobile social auth
 * would swallow the same error into 401 `authentication_failed`.
 *
 * `runWithOpsEnv` (workers/app.ts, mcp.ts, copilot.ts) opens one scope per
 * fetch, queue message and cron run. Calls in the same scope share one
 * instance; no instance outlives its scope. Within a scope the key is
 * BETTER_AUTH_SECRET, so two env objects never share an instance. Outside a
 * scope (unit tests, scripts) every call builds a fresh instance.
 */
const authByScope = new WeakMap<object, Map<string, Auth>>();

/** Returns the Better Auth instance for the current request scope. */
export function getAuth(env: Cloudflare.Env): Auth {
	const scope = getOpsScope();
	if (!scope) return createAuth(env);
	const cacheKey = env.BETTER_AUTH_SECRET ?? "__dev__";
	let scoped = authByScope.get(scope);
	if (!scoped) {
		scoped = new Map<string, Auth>();
		authByScope.set(scope, scoped);
	}
	const cached = scoped.get(cacheKey);
	if (cached) return cached;
	const instance = createAuth(env);
	scoped.set(cacheKey, instance);
	return instance;
}

/**
 * Helper function to auto-activate personal organization if no active org is set.
 * Should be called in loaders/actions after getting session.
 */
export async function ensureActiveOrganization(
	env: Cloudflare.Env,
	session: NonNullable<Awaited<ReturnType<Auth["api"]["getSession"]>>>,
): Promise<{
	session: NonNullable<Awaited<ReturnType<Auth["api"]["getSession"]>>>;
	headers?: Headers;
}> {
	const db = drizzle(env.DB, { schema });

	if (session.session.activeOrganizationId) {
		return { session };
	}

	try {
		const user = await db.query.user.findFirst({
			where: eq(schema.user.id, session.user.id),
		});

		const userSettings = (user?.settings as { defaultGroupId?: string }) || {};
		const defaultGroupId = userSettings.defaultGroupId;

		if (defaultGroupId) {
			const membership = await db.query.member.findFirst({
				where: (member, { and, eq }) =>
					and(
						eq(member.organizationId, defaultGroupId),
						eq(member.userId, session.user.id),
					),
			});

			if (membership) {
				await db
					.update(schema.session)
					.set({ activeOrganizationId: defaultGroupId })
					.where(eq(schema.session.id, session.session.id));
				await invalidateBetterAuthSessionCache(
					env.RATION_KV,
					session.session.token,
				);

				log.info("[Auth] Auto-activated default group", {
					groupId: redactId(defaultGroupId),
					sessionId: redactId(session.session.id),
				});

				return {
					session: {
						...session,
						session: {
							...session.session,
							activeOrganizationId: defaultGroupId,
						},
					},
				};
			}
			log.info("[Auth] User default group no longer accessible", {
				groupId: redactId(defaultGroupId),
			});
		}

		// Fallback: Find user's personal group
		const personalGroup = await db.query.organization.findFirst({
			where: like(schema.organization.slug, `personal-${session.user.id}`),
		});

		if (personalGroup) {
			await db
				.update(schema.session)
				.set({ activeOrganizationId: personalGroup.id })
				.where(eq(schema.session.id, session.session.id));
			await invalidateBetterAuthSessionCache(
				env.RATION_KV,
				session.session.token,
			);

			log.info("[Auth] Auto-activated personal group", {
				orgId: redactId(personalGroup.id),
				sessionId: redactId(session.session.id),
			});

			return {
				session: {
					...session,
					session: {
						...session.session,
						activeOrganizationId: personalGroup.id,
					},
				},
			};
		}
	} catch (error) {
		log.error("[Auth] Failed to auto-activate organization", error);
	}

	return { session };
}

async function getSessionWithD1Retry(
	auth: Auth,
	request: Request,
): Promise<Awaited<ReturnType<Auth["api"]["getSession"]>>> {
	const maxAttempts = 3;
	const delayMs = 100;
	let lastError: unknown;

	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		try {
			return await auth.api.getSession({ headers: request.headers });
		} catch (error) {
			lastError = error;
			if (
				!isTransientAuthSessionLookupError(error) ||
				attempt === maxAttempts
			) {
				break;
			}
			await new Promise((resolve) => setTimeout(resolve, delayMs * attempt));
		}
	}

	if (isTransientAuthSessionLookupError(lastError)) {
		log.warn("[Auth] Session lookup D1 contention or timeout", {
			errorMessage: flattenErrorText(lastError),
		});
		throwServerBusy();
	}

	throw lastError;
}

export async function requireAuth(context: AppLoadContext, request: Request) {
	const auth = getAuth(context.cloudflare.env);
	const session = await getSessionWithD1Retry(auth, request);

	if (!session) {
		throw redirect("/");
	}

	if (
		await isUserPurgePending(context.cloudflare.env.RATION_KV, session.user.id)
	) {
		// Account deletion in progress — wipe leftover cookie session and bounce.
		try {
			await auth.api.signOut({ headers: request.headers });
		} catch {
			// ignore
		}
		throw redirect("/");
	}

	const { session: updatedSession } = await ensureActiveOrganization(
		context.cloudflare.env,
		session,
	);

	waitUntil(
		touchUserLastActive(context.cloudflare.env.DB, updatedSession.user.id),
	);

	return updatedSession;
}

/**
 * Read the session for OAuth browser pages without redirecting to the app shell.
 * Callers must preserve `oauth_query` and send the user to `/oauth/sign-in` when
 * this returns null.
 */
export async function getSessionForOAuthFlow(
	context: AppLoadContext,
	request: Request,
) {
	const auth = getAuth(context.cloudflare.env);
	return getSessionWithD1Retry(auth, request);
}

export async function requireAdmin(context: AppLoadContext, request: Request) {
	const session = await requireAuth(context, request);

	if (session.user.isAdmin) {
		return session.user;
	}

	const db = drizzle(context.cloudflare.env.DB, { schema });
	const user = await db.query.user.findFirst({
		where: eq(schema.user.id, session.user.id),
		columns: {
			isAdmin: true,
		},
	});

	if (!user?.isAdmin) {
		throw redirect("/");
	}

	return { ...session.user, isAdmin: true };
}

/**
 * Require authentication and return active group ID from session.
 * Redirects to group selection if no active group is set.
 */
export async function requireActiveGroup(
	context: AppLoadContext,
	request: Request,
) {
	const session = await requireAuth(context, request);
	const groupId = session.session.activeOrganizationId;

	if (!groupId) {
		throw redirect("/select-group");
	}

	return { session, groupId };
}

/**
 * Read the UserSettings JSON blob for a single user.
 * Returns an empty object when the user has no settings saved yet.
 */
export async function getUserSettings(
	db: D1Database,
	userId: string,
): Promise<UserSettings> {
	const drizzleDb = drizzle(db, { schema });
	const row = await drizzleDb.query.user.findFirst({
		where: eq(schema.user.id, userId),
		columns: { settings: true },
	});
	return (row?.settings as UserSettings) ?? {};
}

/**
 * Drop `undefined` so SQLite `json_patch` leaves those keys alone.
 * `null` is kept: `json_patch` deletes that key, including nested keys.
 */
export function settingsJsonPatchPayload(
	patch: Partial<UserSettings> & Record<string, unknown>,
): Record<string, unknown> {
	const payload: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(patch)) {
		if (value === undefined) continue;
		payload[key] = value;
	}
	return payload;
}

function parseStoredSettings(value: unknown): UserSettings {
	if (value == null) return {};
	if (typeof value === "string") {
		try {
			const parsed = JSON.parse(value) as unknown;
			return parsed && typeof parsed === "object" && !Array.isArray(parsed)
				? (parsed as UserSettings)
				: {};
		} catch {
			return {};
		}
	}
	if (typeof value === "object" && !Array.isArray(value)) {
		return value as UserSettings;
	}
	return {};
}

/**
 * Atomically merge a settings patch with SQLite `json_patch` and return the
 * stored object. Objects merge recursively, arrays replace, omitted keys stay,
 * and explicit `null` deletes that key. The session user id is the only row key.
 */
export async function patchUserSettings(
	db: D1Database,
	userId: string,
	patch: Partial<UserSettings> & Record<string, unknown>,
): Promise<UserSettings> {
	const payload = JSON.stringify(settingsJsonPatchPayload(patch));
	const result = await db
		.prepare(
			`UPDATE user
			 SET settings = json_patch(COALESCE(settings, '{}'), json(?1))
			 WHERE id = ?2
			 RETURNING settings`,
		)
		.bind(payload, userId)
		.all<{ settings: unknown }>();
	return parseStoredSettings(result.results?.[0]?.settings);
}

/**
 * Persist a fully-composed UserSettings object without a prior read.
 * Use when the caller has already fetched and merged the settings (avoids
 * the redundant read that `patchUserSettings` would perform).
 */
export async function writeUserSettings(
	db: D1Database,
	userId: string,
	settings: UserSettings,
): Promise<void> {
	const drizzleDb = drizzle(db, { schema });
	await drizzleDb
		.update(schema.user)
		.set({ settings })
		.where(eq(schema.user.id, userId));
}
