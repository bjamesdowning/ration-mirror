import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	authenticateMobileSocial,
	MobileSocialAuthError,
} from "../mobile/social-auth.server";

const signInSocial = vi.fn();
const issueMobileTokenPair = vi.fn();
const findFirstUser = vi.fn();
const findFirstMember = vi.fn();
const findFirstOrg = vi.fn();
const insertValues = vi.fn();
const updateUser = vi.fn().mockReturnValue({ where: vi.fn() });
const kvPut = vi.fn().mockResolvedValue(undefined);
const kvDelete = vi.fn().mockResolvedValue(undefined);

const storeAppleRefreshToken = vi.fn().mockResolvedValue(undefined);

let memberPresent = true;

vi.mock("~/lib/apple-token-revoke.server", () => ({
	storeAppleRefreshTokenFromAuthorizationCode: (...args: unknown[]) =>
		storeAppleRefreshToken(...args),
}));

vi.mock("~/lib/auth.server", () => ({
	getAuth: () => ({
		api: { signInSocial },
	}),
}));

vi.mock("~/lib/mobile/token.server", () => ({
	issueMobileTokenPair: (...args: unknown[]) => issueMobileTokenPair(...args),
}));

vi.mock("~/lib/welcome-credits.server", () => ({
	grantWelcomeCreditsIfEligible: vi.fn().mockResolvedValue(false),
}));

vi.mock("drizzle-orm/d1", () => ({
	drizzle: () => ({
		query: {
			user: { findFirst: findFirstUser },
			member: { findFirst: findFirstMember },
			organization: { findFirst: findFirstOrg },
		},
		select: vi.fn().mockReturnValue({
			from: vi.fn().mockReturnValue({
				where: vi.fn().mockReturnValue({
					limit: vi.fn().mockResolvedValue([]),
				}),
			}),
		}),
		insert: vi.fn().mockReturnValue({ values: insertValues }),
		batch: vi.fn().mockResolvedValue(undefined),
		update: () => ({ set: () => ({ where: updateUser }) }),
	}),
}));

function googleIdToken(email: string): string {
	const payload = btoa(JSON.stringify({ email }))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
	return `hdr.${payload}.sig`;
}

const env = {
	DB: {},
	RATION_KV: { put: kvPut, get: vi.fn(), delete: kvDelete },
} as unknown as Cloudflare.Env;

describe("authenticateMobileSocial", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		memberPresent = true;
		signInSocial.mockResolvedValue({ user: { id: "user-1" } });
		findFirstUser.mockResolvedValue({
			tosAcceptedAt: new Date("2026-01-01"),
			name: "Existing User",
			email: "user@example.com",
		});
		findFirstOrg.mockResolvedValue({
			id: "org-1",
			slug: "personal-user-1",
			metadata: { isPersonal: true },
		});
		findFirstMember.mockImplementation(async () =>
			memberPresent ? { id: "m-1" } : undefined,
		);
		insertValues.mockImplementation(async () => {
			memberPresent = true;
		});
		issueMobileTokenPair.mockResolvedValue({
			accessToken: "access",
			refreshToken: "refresh",
			expiresIn: 900,
		});
	});

	it("exchanges a Google idToken for a mobile token pair on Sign In", async () => {
		const result = await authenticateMobileSocial(env, {
			provider: "google",
			idToken: googleIdToken("user@example.com"),
			accessToken: "google-access",
			intent: "signIn",
		});

		expect(signInSocial).toHaveBeenCalledWith({
			body: {
				provider: "google",
				idToken: {
					token: expect.any(String),
					accessToken: "google-access",
				},
			},
		});
		expect(kvPut).not.toHaveBeenCalled();
		expect(issueMobileTokenPair).toHaveBeenCalledWith(env, "user-1", "org-1");
		expect(result.accessToken).toBe("access");
	});

	it("passes requestSignUp and stores ToS intent on Sign Up", async () => {
		findFirstUser.mockResolvedValue({ tosAcceptedAt: null, name: "" });
		await authenticateMobileSocial(env, {
			provider: "apple",
			idToken: googleIdToken("ada@ration.app"),
			nonce: "raw-nonce",
			intent: "signUp",
			tosAccepted: true,
			fullName: { givenName: "Ada", familyName: "Lovelace" },
		});

		expect(kvPut).toHaveBeenCalled();
		expect(kvDelete).toHaveBeenCalled();
		expect(signInSocial).toHaveBeenCalledWith({
			body: {
				provider: "apple",
				idToken: {
					token: expect.any(String),
					nonce: "raw-nonce",
					user: {
						name: { firstName: "Ada", lastName: "Lovelace" },
					},
				},
				requestSignUp: true,
			},
		});
		expect(updateUser).toHaveBeenCalled();
	});

	it("clears planted signup intent when Better Auth rejects a forged token", async () => {
		signInSocial.mockRejectedValue(new Error("invalid token"));

		await expect(
			authenticateMobileSocial(env, {
				provider: "google",
				idToken: googleIdToken("victim@example.com"),
				intent: "signUp",
				tosAccepted: true,
			}),
		).rejects.toMatchObject({
			code: "authentication_failed",
			status: 401,
		});

		expect(kvPut).toHaveBeenCalled();
		expect(kvDelete).toHaveBeenCalled();
	});

	it("maps signup_disabled on Sign Up to signup_disabled", async () => {
		signInSocial.mockRejectedValue({
			code: "signup_disabled",
			message: "Signup is disabled",
		});

		await expect(
			authenticateMobileSocial(env, {
				provider: "google",
				idToken: googleIdToken("new@example.com"),
				intent: "signUp",
				tosAccepted: true,
			}),
		).rejects.toMatchObject({
			code: "signup_disabled",
			status: 403,
		});
		expect(kvDelete).toHaveBeenCalled();
	});

	it("rejects Sign Up without ToS acceptance", async () => {
		await expect(
			authenticateMobileSocial(env, {
				provider: "google",
				idToken: googleIdToken("user@example.com"),
				intent: "signUp",
			}),
		).rejects.toMatchObject({
			code: "tos_required",
			status: 403,
		});
	});

	it("rejects Sign Up when id token has no email claim", async () => {
		const payload = btoa(JSON.stringify({ sub: "no-email" }))
			.replace(/\+/g, "-")
			.replace(/\//g, "_")
			.replace(/=+$/, "");
		await expect(
			authenticateMobileSocial(env, {
				provider: "google",
				idToken: `hdr.${payload}.sig`,
				intent: "signUp",
				tosAccepted: true,
			}),
		).rejects.toMatchObject({
			code: "email_required",
			status: 400,
		});
	});

	it("returns 404 account_not_found without calling Better Auth when Sign In email is unknown", async () => {
		findFirstUser.mockResolvedValue(undefined);

		await expect(
			authenticateMobileSocial(env, {
				provider: "google",
				idToken: googleIdToken("new@example.com"),
				intent: "signIn",
			}),
		).rejects.toMatchObject({
			code: "account_not_found",
			status: 404,
			message: "No account found. Create an account instead.",
		});
		expect(signInSocial).not.toHaveBeenCalled();
		expect(issueMobileTokenPair).not.toHaveBeenCalled();
	});

	it("exchanges the Apple authorization code after sign-in", async () => {
		await authenticateMobileSocial(env, {
			provider: "apple",
			idToken: googleIdToken("user@example.com"),
			nonce: "raw-nonce",
			authorizationCode: "apple-code",
			intent: "signIn",
		});

		expect(storeAppleRefreshToken).toHaveBeenCalledWith(
			env,
			"user-1",
			"apple-code",
		);
	});

	it("skips the Apple code exchange when no code is sent", async () => {
		await authenticateMobileSocial(env, {
			provider: "apple",
			idToken: googleIdToken("user@example.com"),
			nonce: "raw-nonce",
			intent: "signIn",
		});

		expect(storeAppleRefreshToken).not.toHaveBeenCalled();
	});

	it("does not forward Apple fullName to Better Auth on Sign In", async () => {
		await authenticateMobileSocial(env, {
			provider: "apple",
			idToken: googleIdToken("user@example.com"),
			nonce: "raw-nonce",
			intent: "signIn",
			fullName: { givenName: "Ada", familyName: "Lovelace" },
		});

		expect(signInSocial).toHaveBeenCalledWith({
			body: {
				provider: "apple",
				idToken: {
					token: expect.any(String),
					nonce: "raw-nonce",
				},
			},
		});
	});

	it("maps signup_disabled on Sign In to account_not_found", async () => {
		signInSocial.mockRejectedValue({
			code: "signup_disabled",
			message: "Signup is disabled",
		});

		await expect(
			authenticateMobileSocial(env, {
				provider: "google",
				idToken: googleIdToken("user@example.com"),
				intent: "signIn",
			}),
		).rejects.toMatchObject({
			code: "account_not_found",
			status: 404,
		});
	});

	it("maps USER_NOT_FOUND on Sign In without email to account_not_found, never 401", async () => {
		const payload = btoa(JSON.stringify({ sub: "hide-my-email" }))
			.replace(/\+/g, "-")
			.replace(/\//g, "_")
			.replace(/=+$/, "");
		signInSocial.mockRejectedValue({
			code: "USER_NOT_FOUND",
			message: "User not found",
		});

		await expect(
			authenticateMobileSocial(env, {
				provider: "apple",
				idToken: `hdr.${payload}.sig`,
				nonce: "raw-nonce",
				intent: "signIn",
			}),
		).rejects.toMatchObject({
			code: "account_not_found",
			status: 404,
		});
		expect(signInSocial).toHaveBeenCalled();
	});

	it("inserts a member for an existing personal org before minting tokens", async () => {
		memberPresent = false;

		await authenticateMobileSocial(env, {
			provider: "google",
			idToken: googleIdToken("user@example.com"),
			intent: "signIn",
		});

		expect(insertValues).toHaveBeenCalled();
		expect(issueMobileTokenPair).toHaveBeenCalledWith(env, "user-1", "org-1");
	});

	it("returns generic authentication failure when Better Auth rejects token", async () => {
		signInSocial.mockRejectedValue(new Error("invalid token"));

		await expect(
			authenticateMobileSocial(env, {
				provider: "google",
				idToken: "bad-token",
				intent: "signIn",
			}),
		).rejects.toBeInstanceOf(MobileSocialAuthError);

		await expect(
			authenticateMobileSocial(env, {
				provider: "google",
				idToken: "bad-token",
				intent: "signIn",
			}),
		).rejects.toMatchObject({
			code: "authentication_failed",
			status: 401,
			message: "Authentication failed",
		});
	});

	it("rethrows D1 object-reset so signup is 503 server_busy, not 401", async () => {
		const busy = new Error(
			"D1_ERROR: D1 DB storage operation exceeded timeout which caused object to be reset.",
		);
		signInSocial.mockRejectedValue(busy);

		await expect(
			authenticateMobileSocial(env, {
				provider: "apple",
				idToken: googleIdToken("downing@mayutic.com"),
				nonce: "raw-nonce",
				intent: "signUp",
				tosAccepted: true,
			}),
		).rejects.toBe(busy);
	});

	it("rethrows SQLITE_BUSY so signup is 503 server_busy, not 401", async () => {
		const busy = new Error("D1_ERROR: SQLITE_BUSY: database is locked");
		signInSocial.mockRejectedValue(busy);

		await expect(
			authenticateMobileSocial(env, {
				provider: "google",
				idToken: googleIdToken("user@example.com"),
				intent: "signIn",
			}),
		).rejects.toBe(busy);
	});

	it("provisions a personal org when none exists yet", async () => {
		findFirstOrg.mockResolvedValue(null);

		await expect(
			authenticateMobileSocial(env, {
				provider: "google",
				idToken: googleIdToken("user@example.com"),
				intent: "signIn",
			}),
		).resolves.toBeDefined();

		expect(issueMobileTokenPair).toHaveBeenCalled();
	});
});

describe("authenticateMobileSocial 401 logging (#41)", () => {
	const AUTH_FAILED = {
		code: "authentication_failed",
		status: 401,
		message: "Authentication failed",
	};

	function socialFailureLogs(warn: { mock: { calls: unknown[][] } }) {
		return warn.mock.calls
			.map((call) => call[0] as Record<string, unknown>)
			.filter((payload) => payload.event === "mobile_social_auth_failed");
	}

	beforeEach(() => {
		vi.clearAllMocks();
		memberPresent = true;
		findFirstUser.mockResolvedValue({
			tosAcceptedAt: new Date("2026-01-01"),
			name: "Existing User",
			email: "user@example.com",
		});
		findFirstOrg.mockResolvedValue({
			id: "org-1",
			slug: "personal-user-1",
			metadata: { isPersonal: true },
		});
		findFirstMember.mockResolvedValue({ id: "m-1" });
		issueMobileTokenPair.mockResolvedValue({
			accessToken: "access",
			refreshToken: "refresh",
			expiresIn: 900,
		});
	});

	it("logs the Better Auth error with emails redacted, response unchanged", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const idToken = googleIdToken("victim@example.com");
		const providerError = Object.assign(
			new Error("id token rejected for victim@example.com"),
			{
				name: "APIError",
				status: "UNAUTHORIZED",
				statusCode: 401,
				body: {
					code: "INVALID_TOKEN",
					message: "id token rejected for victim@example.com",
				},
			},
		);
		signInSocial.mockRejectedValue(providerError);

		const error = await authenticateMobileSocial(env, {
			provider: "google",
			idToken,
			intent: "signUp",
			tosAccepted: true,
		}).catch((e: unknown) => e);

		expect(error).toBeInstanceOf(MobileSocialAuthError);
		expect(error).toMatchObject(AUTH_FAILED);
		expect(kvDelete).toHaveBeenCalled();

		const logs = socialFailureLogs(warn);
		expect(logs).toHaveLength(1);
		expect(logs[0]).toMatchObject({
			level: "warn",
			event: "mobile_social_auth_failed",
			stage: "sign_in_social_error",
			provider: "google",
			intent: "signUp",
			email: "v***m@example.com",
			errorName: "APIError",
			errorCode: "INVALID_TOKEN",
			errorStatus: 401,
			errorMessage: "id token rejected for v***m@example.com",
		});
		const serialized = JSON.stringify(logs[0]);
		expect(serialized).not.toContain("victim@example.com");
		expect(serialized).not.toContain(idToken);
	});

	it("logs the Workers cross-request promise error on Sign In, still 401", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		signInSocial.mockRejectedValue(
			new Error(
				"This promise was created by a request that has since ended, so it can never settle.",
			),
		);

		await expect(
			authenticateMobileSocial(env, {
				provider: "apple",
				idToken: googleIdToken("user@example.com"),
				nonce: "raw-nonce",
				intent: "signIn",
			}),
		).rejects.toMatchObject(AUTH_FAILED);

		const logs = socialFailureLogs(warn);
		expect(logs).toHaveLength(1);
		expect(logs[0]).toMatchObject({
			stage: "sign_in_social_error",
			provider: "apple",
			intent: "signIn",
			email: "u***r@example.com",
			errorName: "Error",
			errorMessage:
				"This promise was created by a request that has since ended, so it can never settle.",
		});
		expect(JSON.stringify(logs[0])).not.toContain("raw-nonce");
	});

	it("logs a redirect / missing-user result before returning 401", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		signInSocial.mockResolvedValue({
			redirect: true,
			url: "https://accounts.google.com/o/oauth2/auth",
		});

		await expect(
			authenticateMobileSocial(env, {
				provider: "google",
				idToken: googleIdToken("new@example.com"),
				intent: "signUp",
				tosAccepted: true,
			}),
		).rejects.toMatchObject(AUTH_FAILED);

		const logs = socialFailureLogs(warn);
		expect(logs).toHaveLength(1);
		expect(logs[0]).toMatchObject({
			stage: "sign_in_social_no_user",
			provider: "google",
			intent: "signUp",
			email: "n***w@example.com",
			hasRedirect: true,
			hasUser: false,
		});
		expect(kvDelete).toHaveBeenCalled();
		expect(issueMobileTokenPair).not.toHaveBeenCalled();
	});

	it("logs a user without an id before returning 401", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		signInSocial.mockResolvedValue({ user: {} });

		await expect(
			authenticateMobileSocial(env, {
				provider: "google",
				idToken: googleIdToken("user@example.com"),
				intent: "signIn",
			}),
		).rejects.toMatchObject(AUTH_FAILED);

		const logs = socialFailureLogs(warn);
		expect(logs).toHaveLength(1);
		expect(logs[0]).toMatchObject({
			stage: "sign_in_social_missing_user_id",
			provider: "google",
			intent: "signIn",
		});
		expect(issueMobileTokenPair).not.toHaveBeenCalled();
	});

	it("does not log a 401 failure for success, 404 or 403 outcomes", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

		signInSocial.mockResolvedValue({ user: { id: "user-1" } });
		await authenticateMobileSocial(env, {
			provider: "google",
			idToken: googleIdToken("user@example.com"),
			intent: "signIn",
		});

		signInSocial.mockRejectedValue({
			code: "signup_disabled",
			message: "Signup is disabled",
		});
		await expect(
			authenticateMobileSocial(env, {
				provider: "google",
				idToken: googleIdToken("user@example.com"),
				intent: "signIn",
			}),
		).rejects.toMatchObject({ code: "account_not_found", status: 404 });
		await expect(
			authenticateMobileSocial(env, {
				provider: "google",
				idToken: googleIdToken("new@example.com"),
				intent: "signUp",
				tosAccepted: true,
			}),
		).rejects.toMatchObject({ code: "signup_disabled", status: 403 });

		expect(socialFailureLogs(warn)).toHaveLength(0);
	});
});
