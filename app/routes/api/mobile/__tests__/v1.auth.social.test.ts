import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMockEnv } from "~/test/helpers/mock-env";

const checkRateLimit = vi.fn();
const authenticateMobileSocial = vi.fn();

vi.mock("~/lib/rate-limiter.server", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("~/lib/rate-limiter.server")>();
	return {
		...actual,
		checkRateLimit: (...args: unknown[]) => checkRateLimit(...args),
	};
});

vi.mock("~/lib/mobile/social-auth.server", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("~/lib/mobile/social-auth.server")>();
	return {
		...actual,
		authenticateMobileSocial: (...args: unknown[]) =>
			authenticateMobileSocial(...args),
	};
});

import { MobileSocialAuthError } from "~/lib/mobile/social-auth.server";
import { action } from "~/routes/api/mobile/v1.auth.social";

function makeRequest(body: unknown) {
	return new Request("https://ration.mayutic.com/api/mobile/v1/auth/social", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
}

describe("POST /api/mobile/v1/auth/social", () => {
	beforeEach(() => {
		checkRateLimit.mockReset();
		checkRateLimit.mockResolvedValue({ allowed: true });
		authenticateMobileSocial.mockReset();
	});

	it("keeps the 401 authentication_failed envelope the app reads (#41)", async () => {
		authenticateMobileSocial.mockRejectedValue(
			new MobileSocialAuthError(
				"authentication_failed",
				401,
				"Authentication failed",
			),
		);
		const context = { cloudflare: { env: createMockEnv() } } as never;

		const error = await action({
			request: makeRequest({
				provider: "google",
				idToken: "hdr.payload.sig",
				intent: "signIn",
			}),
			context,
			params: {},
		} as never).catch((e: unknown) => e);

		expect(error).toMatchObject({
			type: "DataWithResponseInit",
			init: { status: 401 },
		});
		expect((error as { data: unknown }).data).toEqual({
			error: "Authentication failed",
			code: "authentication_failed",
		});
	});
});
