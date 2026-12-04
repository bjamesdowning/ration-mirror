/**
 * #41: a Better Auth instance must never be shared across requests. On Workers
 * a promise can only settle in the request that created it, so an instance
 * built by a request that has ended can strand every later request that
 * awaits its init context ("This promise was created by a request that has
 * since ended"). getAuth memoises per ops scope (one fetch / queue message /
 * cron run) and never across scopes.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { runWithOpsEnv } from "~/lib/ops-context.server";
import { createMockEnv } from "~/test/helpers/mock-env";

const betterAuth = vi.fn();

vi.mock("better-auth", async (importOriginal) => {
	const actual = await importOriginal<typeof import("better-auth")>();
	return {
		...actual,
		betterAuth: (...args: unknown[]) => betterAuth(...args),
	};
});

import { getAuth } from "~/lib/auth.server";

type FakeAuth = { id: number; $context: Promise<string> };

const env = {
	...createMockEnv(),
	BETTER_AUTH_URL: "https://ration.mayutic.com",
} as unknown as Cloudflare.Env;

/** Runs `fn` inside its own ops scope, the way workers/app.ts wraps a fetch. */
function inRequest<T>(fn: () => T): T {
	return runWithOpsEnv({}, fn);
}

function settlesWithin(promise: Promise<unknown>, ms: number) {
	return Promise.race([
		promise.then(() => true),
		new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms)),
	]);
}

describe("getAuth request scoping", () => {
	let built = 0;

	beforeEach(() => {
		built = 0;
		betterAuth.mockReset();
		betterAuth.mockImplementation(
			(): FakeAuth => ({
				id: ++built,
				$context: Promise.resolve("ready"),
			}),
		);
	});

	it("reuses one instance for repeated calls in the same request", async () => {
		const [first, second] = await inRequest(async () => {
			const a = getAuth(env);
			await Promise.resolve();
			const b = getAuth(env);
			return [a, b];
		});

		expect(first).toBe(second);
		expect(betterAuth).toHaveBeenCalledTimes(1);
	});

	it("never hands one request's instance to another request", async () => {
		const fromA = inRequest(() => getAuth(env));
		const fromB = inRequest(() => getAuth(env));

		expect(fromA).not.toBe(fromB);
		expect(betterAuth).toHaveBeenCalledTimes(2);
	});

	it("keeps concurrent requests on their own instances across awaits", async () => {
		const run = () =>
			inRequest(async () => {
				const before = getAuth(env) as FakeAuth;
				await new Promise((resolve) => setTimeout(resolve, 5));
				const after = getAuth(env) as FakeAuth;
				return { before: before.id, after: after.id };
			});

		const [a, b] = await Promise.all([run(), run()]);

		expect(a.before).toBe(a.after);
		expect(b.before).toBe(b.after);
		expect(a.before).not.toBe(b.before);
	});

	it("a request is not stranded by an instance whose init never settled", async () => {
		// Request A builds an instance whose init promise never settles (its
		// request ended first). Request B must get its own, working instance.
		betterAuth.mockImplementationOnce(
			(): FakeAuth => ({
				id: ++built,
				$context: new Promise<string>(() => {}),
			}),
		);
		const stranded = inRequest(() => getAuth(env)) as FakeAuth;
		expect(await settlesWithin(stranded.$context, 20)).toBe(false);

		const next = inRequest(() => getAuth(env)) as FakeAuth;

		expect(next).not.toBe(stranded);
		expect(await settlesWithin(next.$context, 20)).toBe(true);
	});

	it("builds a fresh instance per call outside a request scope", () => {
		const a = getAuth(env);
		const b = getAuth(env);

		expect(a).not.toBe(b);
		expect(betterAuth).toHaveBeenCalledTimes(2);
	});

	it("keys on BETTER_AUTH_SECRET within one request", () => {
		const other = {
			...env,
			BETTER_AUTH_SECRET: "another-secret",
		} as unknown as Cloudflare.Env;

		const [a, b] = inRequest(() => [getAuth(env), getAuth(other)]);

		expect(a).not.toBe(b);
	});
});
