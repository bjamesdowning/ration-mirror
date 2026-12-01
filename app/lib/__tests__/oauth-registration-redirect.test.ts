import { describe, expect, it } from "vitest";
import {
	checkRegistrationRedirectUri,
	findRejectedRegistrationRedirectUri,
	isAllowedRegistrationRedirectUri,
	REGISTRATION_DENIED_REDIRECT_SCHEMES,
	REGISTRATION_REDIRECT_ERROR_DESCRIPTIONS,
} from "../oauth-registration-redirect";

describe("registration redirect URI denylist (#36)", () => {
	it.each([
		"https://claude.ai/api/mcp/auth_callback",
		"https://chatgpt.com/connector_platform_oauth_redirect",
		"http://localhost:6274/oauth/callback",
		"http://127.0.0.1:33418/callback",
		"http://[::1]:8080/cb",
		"http://localhost/",
		"cursor://anysphere.cursor-mcp/oauth/callback",
		"warp://mcp/oauth2callback",
		"vscode://vscode.github-authentication/did-authenticate",
		"windsurf://codeium.windsurf/mcp-callback",
		"CURSOR://anysphere.cursor-mcp/oauth/callback",
		"goose://callback",
		"goose://oauth/callback",
		"zed://mcp/oauth/callback",
		"my-made-up-app://callback/path",
		"com.example.app:/oauth2redirect",
	])("accepts %s", (uri) => {
		expect(isAllowedRegistrationRedirectUri(uri)).toBe(true);
	});

	it.each([
		["javascript:alert(1)", "scheme_denied"],
		["JaVaScript:alert(1)", "scheme_denied"],
		[" javascript:alert(1)", "scheme_denied"],
		["\tjavascript:alert(1)", "scheme_denied"],
		["\njavascript:alert(1)", "scheme_denied"],
		["java\tscript:alert(1)", "scheme_denied"],
		["java\nscript:alert(1)", "scheme_denied"],
		["java%0ascript:alert(1)", "unparseable"],
		["java%0Ascript:alert(1)", "unparseable"],
		["%0ajavascript:alert(1)", "unparseable"],
		["javascript%3Aalert(1)", "unparseable"],
		["data:text/html,<script>alert(1)</script>", "scheme_denied"],
		["file:///etc/passwd", "scheme_denied"],
		["vbscript:msgbox(1)", "scheme_denied"],
		["VBScript:msgbox(1)", "scheme_denied"],
		["blob:https://claude.ai/uuid", "scheme_denied"],
		["about:blank", "scheme_denied"],
		["view-source:https://claude.ai", "scheme_denied"],
		["filesystem:https://claude.ai/temporary/x", "scheme_denied"],
		["wss://evil.example/cb", "scheme_denied"],
		["ftp://evil.example/cb", "scheme_denied"],
		["mailto:a@example.com", "scheme_denied"],
		["goose://callback#x", "fragment"],
		["http://evil.example/cb", "http_not_loopback"],
		["http://localhost.evil.com/cb", "http_not_loopback"],
		["http://127.0.0.1.nip.io/cb", "http_not_loopback"],
		["http://localhost@evil.com/cb", "userinfo"],
		["https://user:pass@claude.ai/cb", "userinfo"],
		["https://claude.ai/cb#frag", "fragment"],
		["https://claude.ai/cb#", "fragment"],
		["cursor://anysphere.cursor-mcp/cb#x", "fragment"],
		["not a url", "unparseable"],
		["", "unparseable"],
	])("rejects %j by rule %s", (uri, rule) => {
		const verdict = checkRegistrationRedirectUri(uri);
		expect(verdict.allowed).toBe(false);
		expect(verdict.allowed ? null : verdict.rule).toBe(rule);
	});

	it("reports only the parsed host for a rejected URI, never the path or query", () => {
		const verdict = checkRegistrationRedirectUri(
			"http://localhost@evil.com/cb?token=secret",
		);
		expect(verdict).toMatchObject({
			allowed: false,
			rule: "userinfo",
			redirectHost: "evil.com",
		});
		expect(
			checkRegistrationRedirectUri("http://localhost.evil.com/x?code=1"),
		).toMatchObject({
			allowed: false,
			rule: "http_not_loopback",
			redirectHost: "localhost.evil.com",
		});
		expect(checkRegistrationRedirectUri("javascript:alert(1)")).toMatchObject({
			allowed: false,
			rule: "scheme_denied",
			redirectHost: null,
		});
	});

	it("checks every redirect_uris entry and leaves malformed bodies to Better Auth", () => {
		expect(
			findRejectedRegistrationRedirectUri({
				redirect_uris: ["https://claude.ai/cb", "file:///x"],
			}),
		).toMatchObject({ rule: "scheme_denied" });
		expect(
			findRejectedRegistrationRedirectUri({
				redirect_uris: ["https://claude.ai/cb", "cursor://a/b"],
			}),
		).toBeNull();
		expect(
			findRejectedRegistrationRedirectUri({ redirect_uris: [42] }),
		).toMatchObject({ rule: "not_a_string" });
		expect(findRejectedRegistrationRedirectUri({})).toBeNull();
		expect(findRejectedRegistrationRedirectUri(null)).toBeNull();
	});

	it.each([
		[
			"http://evil.example/cb?code=1",
			"http redirect URIs are only allowed for localhost, 127.0.0.1 or [::1]; use https",
		],
		[
			"http://localhost.evil.com/cb",
			"http redirect URIs are only allowed for localhost, 127.0.0.1 or [::1]; use https",
		],
		["javascript:alert(1)", "javascript: redirect URIs are not allowed"],
		[" JaVaScript:alert(1)", "javascript: redirect URIs are not allowed"],
		["data:text/html,hi", "data: redirect URIs are not allowed"],
		["file:///etc/passwd", "file: redirect URIs are not allowed"],
		[
			"filesystem:https://a.example/x",
			"filesystem: redirect URIs are not allowed",
		],
		[
			"https://claude.ai/cb#frag",
			"redirect URIs must be absolute and must not contain a fragment or user info",
		],
		[
			"https://user:pass@claude.ai/cb",
			"redirect URIs must be absolute and must not contain a fragment or user info",
		],
		[
			"not a url",
			"redirect URIs must be absolute and must not contain a fragment or user info",
		],
		[
			"/relative/callback",
			"redirect URIs must be absolute and must not contain a fragment or user info",
		],
	])("describes %j in plain words", (uri, description) => {
		const verdict = checkRegistrationRedirectUri(uri);
		expect(verdict.allowed ? null : verdict.errorDescription).toBe(description);
	});

	it("names every denied scheme and never echoes the URI", () => {
		for (const scheme of REGISTRATION_DENIED_REDIRECT_SCHEMES) {
			const uri = `${scheme}payload/secret?token=abc`;
			const verdict = checkRegistrationRedirectUri(uri);
			if (verdict.allowed) throw new Error(`${scheme} was allowed`);
			expect(verdict.errorDescription).toBe(
				`${scheme} redirect URIs are not allowed`,
			);
			expect(verdict.errorDescription).not.toContain("payload");
			expect(verdict.errorDescription).not.toContain("token");
		}
	});

	it("keeps the https-without-host wording (WHATWG URL always gives https a host, so this is a guard)", () => {
		expect(REGISTRATION_REDIRECT_ERROR_DESCRIPTIONS.https_without_host).toBe(
			"https redirect URIs must include a host",
		);
	});

	it("describes a non-string entry as not absolute", () => {
		const verdict = checkRegistrationRedirectUri({ toString: () => "x" });
		expect(verdict).toMatchObject({ rule: "not_a_string" });
		expect(verdict.allowed ? null : verdict.errorDescription).toBe(
			"redirect URIs must be absolute and must not contain a fragment or user info",
		);
	});
});
