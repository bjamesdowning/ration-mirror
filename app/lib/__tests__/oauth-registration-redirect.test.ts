import { describe, expect, it } from "vitest";
import {
	checkRegistrationRedirectUri,
	findRejectedRegistrationRedirectUri,
	isAllowedRegistrationRedirectUri,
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
		expect(verdict).toEqual({
			allowed: false,
			rule: "userinfo",
			redirectHost: "evil.com",
		});
		expect(
			checkRegistrationRedirectUri("http://localhost.evil.com/x?code=1"),
		).toEqual({
			allowed: false,
			rule: "http_not_loopback",
			redirectHost: "localhost.evil.com",
		});
		expect(checkRegistrationRedirectUri("javascript:alert(1)")).toEqual({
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
});
