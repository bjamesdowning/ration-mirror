/**
 * v1.13.4: the consent fix must not widen CSP. `form-action 'self'` stays
 * site-wide and exact; Authorize navigates by script instead.
 */
import { describe, expect, it } from "vitest";
import { CONTENT_SECURITY_POLICY, headers } from "~/root";

function directives(policy: string) {
	return new Map(
		policy
			.split(";")
			.map((d) => d.trim())
			.filter(Boolean)
			.map((d) => {
				const [name, ...sources] = d.split(/\s+/);
				return [name, sources] as const;
			}),
	);
}

describe("site-wide CSP", () => {
	it("keeps form-action limited to 'self'", () => {
		const policy = directives(CONTENT_SECURITY_POLICY);
		expect(policy.get("form-action")).toEqual(["'self'"]);
		expect(CONTENT_SECURITY_POLICY.match(/form-action/g)).toHaveLength(1);
	});

	it("is the policy every document response sends", () => {
		const sent = (headers as unknown as () => Record<string, string>)();
		expect(sent["Content-Security-Policy"]).toBe(CONTENT_SECURITY_POLICY);
	});

	it("keeps the other navigation-related directives unchanged", () => {
		const policy = directives(CONTENT_SECURITY_POLICY);
		expect(policy.get("default-src")).toEqual(["'self'"]);
		expect(policy.get("base-uri")).toEqual(["'self'"]);
		expect(policy.get("frame-ancestors")).toEqual(["'none'"]);
		expect(policy.get("navigate-to")).toBeUndefined();
	});
});
