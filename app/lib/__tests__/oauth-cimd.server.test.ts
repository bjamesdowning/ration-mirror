/**
 * #23 Client ID Metadata Documents: URL and network-safety rules, document
 * validation, KV cache (TTL clamp, negative cache, stale fallback), rate
 * limits and the single log line per lookup.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryKV } from "~/test/helpers/memory-kv";

const logInfo = vi.hoisted(() => vi.fn());
const logWarn = vi.hoisted(() => vi.fn());
vi.mock("~/lib/logging.server", async (importOriginal) => {
	const actual = await importOriginal<typeof import("~/lib/logging.server")>();
	return {
		...actual,
		log: { ...actual.log, info: logInfo, warn: logWarn, error: vi.fn() },
	};
});

const {
	CIMD_ERROR_DESCRIPTIONS,
	CIMD_FETCH_TIMEOUT_MS,
	CIMD_MAX_DOCUMENT_BYTES,
	checkCimdClientIdUrl,
	cimdCacheTtlSeconds,
	clientIdType,
	createCimdClientDiscovery,
	fetchCimdDocument,
	isCimdClientId,
	isCimdRowCurrent,
	lookupCimdDocument,
	validateCimdDocument,
} = await import("../oauth-cimd.server");
const { RATE_LIMITS, getRateLimitStatus } = await import(
	"../rate-limiter.server"
);

const ID = "https://client.example.com/oauth/metadata.json";
const DOC = {
	client_id: ID,
	client_name: "Example Client",
	client_uri: "https://client.example.com",
	redirect_uris: ["http://127.0.0.1/callback", "https://client.example.com/cb"],
	grant_types: ["authorization_code", "refresh_token"],
	response_types: ["code"],
	token_endpoint_auth_method: "none",
};

function json(body: unknown, init: ResponseInit = {}) {
	return new Response(JSON.stringify(body), {
		status: 200,
		...init,
		headers: { "content-type": "application/json", ...(init.headers ?? {}) },
	});
}

type FetchError = {
	status?: number;
	body: { error: string; error_description: string };
};
async function failure(promise: Promise<unknown>): Promise<FetchError> {
	try {
		await promise;
	} catch (err) {
		return err as FetchError;
	}
	throw new Error("expected a rejection");
}

async function reason(promise: Promise<unknown>): Promise<string> {
	try {
		await promise;
	} catch (err) {
		return (err as { reason: string }).reason;
	}
	throw new Error("expected a rejection");
}

beforeEach(() => {
	logInfo.mockClear();
	logWarn.mockClear();
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("client_id type", () => {
	it("treats only https URLs as CIMD and everything else as DCR", () => {
		expect(isCimdClientId(ID)).toBe(true);
		expect(isCimdClientId("HTTPS://client.example.com/x")).toBe(true);
		expect(isCimdClientId("abcDEF123")).toBe(false);
		expect(isCimdClientId("http://client.example.com/x")).toBe(false);
		expect(isCimdClientId(undefined)).toBe(false);
		expect(clientIdType(ID)).toBe("cimd");
		expect(clientIdType("random-dcr-id")).toBe("dcr");
	});
});

describe("checkCimdClientIdUrl", () => {
	it("accepts a public https URL with a path", () => {
		const check = checkCimdClientIdUrl(ID);
		expect(check).toMatchObject({ ok: true, host: "client.example.com" });
		expect(
			checkCimdClientIdUrl("https://vscode.dev/oauth/client-metadata.json").ok,
		).toBe(true);
		expect(
			checkCimdClientIdUrl(
				"https://claude.ai/oauth/claude-code-client-metadata",
			).ok,
		).toBe(true);
	});

	it.each([
		["http scheme", "http://client.example.com/meta"],
		["non-default port", "https://client.example.com:8443/meta"],
		["explicit :443 (not normalised)", "https://client.example.com:443/meta"],
		["user info", "https://user:pw@client.example.com/meta"],
		["user only", "https://user@client.example.com/meta"],
		["fragment", "https://client.example.com/meta#x"],
		["empty fragment", "https://client.example.com/meta#"],
		["no path", "https://client.example.com"],
		["root path", "https://client.example.com/"],
		["not a URL", "https://"],
		["upper-case host (non-canonical)", "https://CLIENT.example.com/meta"],
		["dot segments (non-canonical)", "https://client.example.com/a/../meta"],
	])("refuses %s as invalid_url", (_label, url) => {
		expect(checkCimdClientIdUrl(url)).toMatchObject({
			ok: false,
			reason: "invalid_url",
		});
	});

	it.each([
		["dotted IPv4", "https://127.0.0.1/meta"],
		["public IPv4", "https://93.184.216.34/meta"],
		["hex IPv4", "https://0x7f.1/meta"],
		["decimal IPv4", "https://2130706433/meta"],
		["octal IPv4", "https://0177.0.0.1/meta"],
		["short IPv4", "https://127.1/meta"],
		["metadata IPv4", "https://169.254.169.254/latest"],
		["IPv6 loopback", "https://[::1]/meta"],
		["IPv4-mapped IPv6", "https://[::ffff:127.0.0.1]/meta"],
		["IPv6 public", "https://[2001:db8::1]/meta"],
	])("refuses %s as ip_literal (parsed hostname)", (_label, url) => {
		const check = checkCimdClientIdUrl(new URL(url).href);
		expect(check).toMatchObject({ ok: false, reason: "ip_literal" });
	});

	it.each([
		["localhost", "https://localhost/meta"],
		["localhost with trailing dot", "https://localhost./meta"],
		["*.localhost", "https://app.localhost/meta"],
		["*.local", "https://printer.local/meta"],
		["*.internal", "https://metadata.google.internal/meta"],
		["single label", "https://intranet/meta"],
	])("refuses %s as local_host", (_label, url) => {
		expect(checkCimdClientIdUrl(url)).toMatchObject({
			ok: false,
			reason: "local_host",
		});
	});

	it.each([
		"https://mayutic.com/meta",
		"https://ration.mayutic.com/.well-known/oauth-authorization-server",
		"https://mcp.ration.mayutic.com/mcp",
		"https://ration.mayutic.com./meta",
	])("refuses our own host %s", (url) => {
		expect(checkCimdClientIdUrl(url)).toMatchObject({
			ok: false,
			reason: "own_host",
		});
	});

	it("does not treat look-alike domains as our own", () => {
		expect(checkCimdClientIdUrl("https://notmayutic.com/meta").ok).toBe(true);
		expect(checkCimdClientIdUrl("https://mayutic.com.evil.example/m").ok).toBe(
			true,
		);
	});
});

describe("cimdCacheTtlSeconds", () => {
	it.each([
		[null, 300],
		["no-store", 300],
		["no-cache", 300],
		["max-age=60", 300],
		["public, max-age=3600", 3600],
		["max-age=999999", 86400],
		["s-maxage=9999", 300],
		["max-age=abc", 300],
	])("%s → %i s", (header, ttl) => {
		expect(cimdCacheTtlSeconds(header)).toBe(ttl);
	});
});

describe("validateCimdDocument", () => {
	it("keeps only the fields Ration uses and makes the client public", () => {
		const doc = validateCimdDocument(
			{
				...DOC,
				client_secret: "s3cret",
				token_endpoint_auth_method: "client_secret_basic",
				jwks_uri: "https://client.example.com/jwks",
				scope: "openid admin",
				backchannel_logout_uri: "https://client.example.com/logout",
				grant_types: [
					"authorization_code",
					"refresh_token",
					"urn:ietf:params:oauth:grant-type:device_code",
					"client_credentials",
				],
			},
			ID,
		);
		expect(doc).toEqual({
			client_id: ID,
			client_name: "Example Client",
			client_uri: "https://client.example.com",
			logo_uri: undefined,
			redirect_uris: DOC.redirect_uris,
			grant_types: ["authorization_code", "refresh_token"],
		});
		expect(JSON.stringify(doc)).not.toContain("s3cret");
	});

	it("defaults grant_types to authorization_code", () => {
		expect(
			validateCimdDocument({ ...DOC, grant_types: undefined }, ID).grant_types,
		).toEqual(["authorization_code"]);
	});

	it.each([
		["trailing slash", `${ID}/`],
		["different host", "https://other.example.com/oauth/metadata.json"],
		["missing", undefined],
	])("refuses a client_id mismatch (%s)", async (_label, clientId) => {
		expect(
			await reason(
				Promise.resolve().then(() =>
					validateCimdDocument({ ...DOC, client_id: clientId }, ID),
				),
			),
		).toBe("client_id_mismatch");
	});

	it.each([
		["javascript:", "javascript:alert(1)"],
		["data:", "data:text/html,hi"],
		["non-loopback http", "http://evil.example/cb"],
		["fragment", "https://client.example.com/cb#x"],
		["not a string", 42],
	])("refuses a denied redirect URI (%s)", async (_label, uri) => {
		expect(
			await reason(
				Promise.resolve().then(() =>
					validateCimdDocument(
						{ ...DOC, redirect_uris: ["http://127.0.0.1/cb", uri] },
						ID,
					),
				),
			),
		).toBe("redirect_uri_denied");
	});

	it.each([
		["missing", undefined],
		["empty", []],
		["not an array", "http://127.0.0.1/cb"],
	])("needs redirect_uris (%s)", async (_label, uris) => {
		expect(
			await reason(
				Promise.resolve().then(() =>
					validateCimdDocument({ ...DOC, redirect_uris: uris }, ID),
				),
			),
		).toBe("invalid_metadata");
	});

	it.each([
		["array", [DOC]],
		["null", null],
		["string", "hi"],
	])("needs a JSON object (%s)", async (_label, raw) => {
		expect(
			await reason(Promise.resolve().then(() => validateCimdDocument(raw, ID))),
		).toBe("invalid_json");
	});
});

describe("fetchCimdDocument", () => {
	const url = new URL(ID);

	it("fetches with redirect: manual, a 3 s timeout and accept: application/json", async () => {
		const timeout = vi.spyOn(AbortSignal, "timeout");
		const fetchImpl = vi.fn(async () =>
			json(DOC, { headers: { "cache-control": "max-age=7200" } }),
		);
		const result = await fetchCimdDocument(url, fetchImpl as typeof fetch);

		expect(result.doc.client_id).toBe(ID);
		expect(result.ttlSec).toBe(7200);
		expect(result.httpStatus).toBe(200);
		expect(timeout).toHaveBeenCalledWith(CIMD_FETCH_TIMEOUT_MS);
		expect(CIMD_FETCH_TIMEOUT_MS).toBe(3000);
		const [calledUrl, init] = fetchImpl.mock.calls[0] as unknown as [
			string,
			RequestInit,
		];
		expect(calledUrl).toBe(ID);
		expect(init.redirect).toBe("manual");
		expect(init.method).toBe("GET");
		expect(init.signal).toBeInstanceOf(AbortSignal);
		expect(new Headers(init.headers).get("accept")).toBe("application/json");
	});

	it("accepts application/json with a charset", async () => {
		const fetchImpl = async () =>
			json(DOC, {
				headers: { "content-type": "Application/JSON; charset=utf-8" },
			});
		await expect(
			fetchCimdDocument(url, fetchImpl as typeof fetch),
		).resolves.toMatchObject({ httpStatus: 200 });
	});

	it.each([301, 302, 303, 307, 308])(
		"never follows a %i redirect",
		async (status) => {
			const fetchImpl = vi.fn(
				async () =>
					new Response(null, {
						status,
						headers: { location: "http://169.254.169.254/latest" },
					}),
			);
			expect(await reason(fetchCimdDocument(url, fetchImpl))).toBe("redirect");
			expect(fetchImpl).toHaveBeenCalledTimes(1);
		},
	);

	it.each([404, 500, 429])("refuses HTTP %i", async (status) => {
		const fetchImpl = async () => json(DOC, { status });
		expect(
			await reason(fetchCimdDocument(url, fetchImpl as typeof fetch)),
		).toBe("http_status");
	});

	it.each([
		"text/html",
		"text/plain",
		"application/jwt",
		"application/json-seq",
		"",
	])("refuses content-type %j", async (type) => {
		const fetchImpl = async () =>
			new Response(JSON.stringify(DOC), {
				headers: type ? { "content-type": type } : {},
			});
		expect(
			await reason(fetchCimdDocument(url, fetchImpl as typeof fetch)),
		).toBe("content_type");
	});

	function streamOf(chunks: string[], headers: Record<string, string> = {}) {
		let pulled = 0;
		const encoder = new TextEncoder();
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (pulled >= chunks.length) {
					controller.close();
					return;
				}
				controller.enqueue(encoder.encode(chunks[pulled]));
				pulled += 1;
			},
		});
		return {
			response: new Response(body, {
				headers: { "content-type": "application/json", ...headers },
			}),
			pulled: () => pulled,
		};
	}

	it("stops reading past 5 KB even when Content-Length claims less", async () => {
		const big = `{"client_id":"${ID}","pad":"${"x".repeat(CIMD_MAX_DOCUMENT_BYTES)}"}`;
		const chunks: string[] = big.match(/.{1,1024}/g) ?? [];
		for (let i = 0; i < 50; i += 1) chunks.push("y".repeat(1024));
		const stream = streamOf(chunks, { "content-length": "100" });
		expect(
			await reason(fetchCimdDocument(url, async () => stream.response)),
		).toBe("too_large");
		expect(stream.pulled()).toBeLessThan(10);
	});

	it("accepts a document of exactly 5 KB", async () => {
		const base = JSON.stringify({ ...DOC, pad: "" });
		const padded = JSON.stringify({
			...DOC,
			pad: "x".repeat(CIMD_MAX_DOCUMENT_BYTES - base.length),
		});
		expect(new TextEncoder().encode(padded).byteLength).toBe(
			CIMD_MAX_DOCUMENT_BYTES,
		);
		const fetchImpl = async () =>
			new Response(padded, { headers: { "content-type": "application/json" } });
		await expect(
			fetchCimdDocument(url, fetchImpl as typeof fetch),
		).resolves.toMatchObject({ httpStatus: 200 });
	});

	it("reports a timeout", async () => {
		const fetchImpl = async () => {
			throw new DOMException("The operation timed out.", "TimeoutError");
		};
		expect(await reason(fetchCimdDocument(url, fetchImpl))).toBe("timeout");
	});

	it("aborts a slow server through the timeout signal", async () => {
		vi.spyOn(AbortSignal, "timeout").mockImplementation(() =>
			AbortSignal.abort(new DOMException("timed out", "TimeoutError")),
		);
		const fetchImpl = (_url: string, init?: RequestInit) =>
			new Promise<Response>((_resolve, reject) => {
				if (init?.signal?.aborted) {
					reject(init.signal.reason);
					return;
				}
				init?.signal?.addEventListener("abort", () =>
					reject(init.signal?.reason),
				);
			});
		expect(
			await reason(fetchCimdDocument(url, fetchImpl as typeof fetch)),
		).toBe("timeout");
	});

	it("reports a network error", async () => {
		const fetchImpl = async () => {
			throw new TypeError("fetch failed");
		};
		expect(await reason(fetchCimdDocument(url, fetchImpl))).toBe("network");
	});

	it("refuses invalid JSON", async () => {
		const fetchImpl = async () =>
			new Response("{not json", {
				headers: { "content-type": "application/json" },
			});
		expect(await reason(fetchCimdDocument(url, fetchImpl))).toBe(
			"invalid_json",
		);
	});

	it("refuses a document whose client_id does not match the URL", async () => {
		const fetchImpl = async () =>
			json({ ...DOC, client_id: "https://attacker.example/meta" });
		expect(await reason(fetchCimdDocument(url, fetchImpl))).toBe(
			"client_id_mismatch",
		);
	});

	it("refuses a document with a denied redirect URI", async () => {
		const fetchImpl = async () =>
			json({ ...DOC, redirect_uris: ["javascript:alert(1)"] });
		expect(await reason(fetchCimdDocument(url, fetchImpl))).toBe(
			"redirect_uri_denied",
		);
	});
});

describe("lookupCimdDocument", () => {
	let clock: number;
	let kv: KVNamespace;
	let store: ReturnType<typeof createMemoryKV>["store"];
	let counter = 0;
	let id: string;
	let host: string;
	let docBody: unknown;
	let fetchImpl: ReturnType<typeof vi.fn>;
	const now = () => clock;

	beforeEach(() => {
		clock = Date.UTC(2026, 11, 1, 12, 0, 0);
		({ kv, store } = createMemoryKV(now));
		counter += 1;
		// Fresh host per test: rate-limit windows live in module memory.
		host = `client${counter}.example.com`;
		id = `https://${host}/oauth/metadata.json`;
		docBody = { ...DOC, client_id: id };
		// Echo the requested URL as client_id unless a test overrides the body.
		fetchImpl = vi.fn(async (requested: string) =>
			json(requested === id ? docBody : { ...DOC, client_id: requested }),
		);
	});

	const lookup = (clientId = id, ip = `198.51.100.${counter % 250}`) =>
		lookupCimdDocument(
			{ kv, fetch: fetchImpl as unknown as typeof fetch, now },
			clientId,
			ip,
		);

	it("fetches once, then serves the cache", async () => {
		const first = await lookup();
		const second = await lookup();
		expect(first.fetched).toBe(true);
		expect(second.fetched).toBe(false);
		expect(second.doc).toEqual(first.doc);
		expect(fetchImpl).toHaveBeenCalledTimes(1);
	});

	it("refetches after the clamped Cache-Control lifetime", async () => {
		fetchImpl.mockImplementation(async () =>
			json(docBody, { headers: { "cache-control": "max-age=10" } }),
		);
		await lookup();
		clock += 299_000;
		await lookup();
		expect(fetchImpl).toHaveBeenCalledTimes(1);
		clock += 2_000;
		await lookup();
		expect(fetchImpl).toHaveBeenCalledTimes(2);
	});

	it("caps the cache lifetime at 24 hours", async () => {
		fetchImpl.mockImplementation(async () =>
			json(docBody, { headers: { "cache-control": "max-age=31536000" } }),
		);
		await lookup();
		clock += 24 * 3600 * 1000 - 1000;
		await lookup();
		expect(fetchImpl).toHaveBeenCalledTimes(1);
		clock += 2000;
		await lookup();
		expect(fetchImpl).toHaveBeenCalledTimes(2);
	});

	it("caches a failure for 60 s, then tries again", async () => {
		fetchImpl.mockImplementation(
			async () => new Response("no", { status: 404 }),
		);
		const first = await failure(lookup());
		expect(first.body).toEqual({
			error: "invalid_client",
			error_description: CIMD_ERROR_DESCRIPTIONS.http_status,
		});
		clock += 59_000;
		const second = await failure(lookup());
		expect(second.body.error_description).toBe(
			CIMD_ERROR_DESCRIPTIONS.http_status,
		);
		expect(fetchImpl).toHaveBeenCalledTimes(1);
		clock += 2_000;
		fetchImpl.mockImplementation(async () => json(docBody));
		await expect(lookup()).resolves.toMatchObject({ fetched: true });
		expect(fetchImpl).toHaveBeenCalledTimes(2);
	});

	it("serves a cached document up to 7 days old when a refetch fails, with a warning", async () => {
		await lookup();
		clock += 3 * 24 * 3600 * 1000;
		fetchImpl.mockImplementation(async () => {
			throw new TypeError("fetch failed");
		});
		logWarn.mockClear();
		const stale = await lookup();
		expect(stale).toMatchObject({ fetched: false });
		expect(stale.doc.client_id).toBe(id);
		expect(logWarn).toHaveBeenCalledWith(
			"[OAuth] CIMD lookup",
			expect.objectContaining({ cache: "stale", reason: "network" }),
		);
		// The failure is now negative-cached; the stale copy keeps serving.
		await expect(lookup()).resolves.toMatchObject({ fetched: false });
		expect(fetchImpl).toHaveBeenCalledTimes(2);
	});

	/** Keys of cached documents (not failures, not rate-limit counters). */
	const cachedDocKeys = () =>
		[...store.keys()].filter((key) => key.startsWith("oauth:cimd:doc:"));

	it.each([
		[
			"a timeout",
			"timeout",
			() => {
				throw new DOMException("timed out", "TimeoutError");
			},
		],
		[
			"a network error",
			"network",
			() => {
				throw new TypeError("fetch failed");
			},
		],
		["a 500", "http_status", () => new Response("", { status: 500 })],
		["a 503", "http_status", () => new Response("", { status: 503 })],
		["a 429", "http_status", () => new Response("", { status: 429 })],
	] as const)(
		"serves the stale copy on %s, and keeps serving it while negative-cached",
		async (_label, reason, respond) => {
			await lookup();
			clock += 2 * 24 * 3600 * 1000;
			fetchImpl.mockImplementation(async () => respond());
			logWarn.mockClear();
			const stale = await lookup();
			expect(stale).toMatchObject({ fetched: false });
			expect(stale.doc.client_id).toBe(id);
			expect(logWarn).toHaveBeenCalledWith(
				"[OAuth] CIMD lookup",
				expect.objectContaining({ cache: "stale", reason }),
			);
			await expect(lookup()).resolves.toMatchObject({ fetched: false });
			expect(fetchImpl).toHaveBeenCalledTimes(2);
			expect(cachedDocKeys()).toHaveLength(1);
		},
	);

	it.each([
		["a 404", () => new Response("gone", { status: 404 }), "http_status"],
		["a 410", () => new Response("gone", { status: 410 }), "http_status"],
		[
			"a document with another client_id",
			() => json({ ...DOC, client_id: "https://other.example.com/meta" }),
			"client_id_mismatch",
		],
		[
			"a document with a denied redirect URI",
			() =>
				json({ ...DOC, client_id: id, redirect_uris: ["javascript:alert(1)"] }),
			"redirect_uri_denied",
		],
		[
			"a document that is not valid JSON",
			() =>
				new Response("{nope", {
					status: 200,
					headers: { "content-type": "application/json" },
				}),
			"invalid_json",
		],
	] as const)(
		"on %s drops the cached copy, refuses and negative-caches for 60 s",
		async (_label, respond, reason) => {
			await lookup();
			expect(cachedDocKeys()).toHaveLength(1);
			clock += 2 * 24 * 3600 * 1000;
			fetchImpl.mockImplementation(async () => respond());

			const err = await failure(lookup());
			expect(err.body).toEqual({
				error: "invalid_client",
				error_description: CIMD_ERROR_DESCRIPTIONS[reason],
			});
			expect(cachedDocKeys()).toHaveLength(0);

			// Negative cache: refused again without a fetch for 60 s.
			clock += 59_000;
			const again = await failure(lookup());
			expect(again.body.error).toBe("invalid_client");
			expect(fetchImpl).toHaveBeenCalledTimes(2);

			// After 60 s the document is fetched again and accepted if fixed.
			clock += 2_000;
			fetchImpl.mockImplementation(async () => json(docBody));
			await expect(lookup()).resolves.toMatchObject({ fetched: true });
		},
	);

	it.each([
		["a 403", () => new Response("", { status: 403 })],
		[
			"a redirect",
			() =>
				new Response("", {
					status: 302,
					headers: { location: "https://x.example.com/" },
				}),
		],
		[
			"a wrong content type",
			() =>
				new Response("{}", {
					status: 200,
					headers: { "content-type": "text/html" },
				}),
		],
	] as const)(
		"does not serve the stale copy on %s",
		async (_label, respond) => {
			await lookup();
			clock += 2 * 24 * 3600 * 1000;
			fetchImpl.mockImplementation(async () => respond());
			const err = await failure(lookup());
			expect(err.body.error).toBe("invalid_client");
		},
	);

	it("does not serve a document older than 7 days", async () => {
		await lookup();
		clock += 7 * 24 * 3600 * 1000 + 1000;
		fetchImpl.mockImplementation(async () => new Response("", { status: 503 }));
		const err = await failure(lookup());
		expect(err.body.error_description).toBe(
			CIMD_ERROR_DESCRIPTIONS.http_status,
		);
	});

	it("never fetches a refused URL", async () => {
		for (const bad of [
			"https://0x7f.1/meta",
			"https://2130706433/meta",
			"https://localhost/meta",
			"https://ration.mayutic.com/meta",
			"https://client.example.com:8443/meta",
		]) {
			const err = await failure(lookup(new URL(bad).href));
			expect(err.body.error).toBe("invalid_client");
		}
		expect(fetchImpl).not.toHaveBeenCalled();
	});

	it("returns a clear OAuth error when the per-host limit is hit, across many IPs", async () => {
		const max = RATE_LIMITS.oauth_cimd_host.maxRequests;
		for (let i = 0; i < max; i += 1) {
			await lookup(`https://${host}/c/${i}`, `192.0.2.${i}`);
		}
		const err = await failure(lookup(`https://${host}/c/over`, "192.0.2.250"));
		expect(err.status).toBe("TOO_MANY_REQUESTS");
		expect(err.body).toEqual({
			error: "temporarily_unavailable",
			error_description: CIMD_ERROR_DESCRIPTIONS.rate_limited_host,
		});
		expect(fetchImpl).toHaveBeenCalledTimes(max);
	});

	it("returns a clear OAuth error when the per-IP limit is hit", async () => {
		const max = RATE_LIMITS.oauth_cimd_ip.maxRequests;
		const ip = `203.0.113.${counter % 250}`;
		for (let i = 0; i < max; i += 1) {
			await lookup(`https://ip${counter}-${i}.example.com/meta`, ip);
		}
		const err = await failure(
			lookup(`https://ip${counter}-over.example.com/meta`, ip),
		);
		expect(err.body).toEqual({
			error: "temporarily_unavailable",
			error_description: CIMD_ERROR_DESCRIPTIONS.rate_limited_ip,
		});
	});

	it("checks the per-IP limit first, so an IP over its limit does not use up the host bucket", async () => {
		const ipMax = RATE_LIMITS.oauth_cimd_ip.maxRequests;
		const hostMax = RATE_LIMITS.oauth_cimd_host.maxRequests;
		const sprayIp = `203.0.113.${(counter + 100) % 250}`;
		// Use up the spraying IP's budget on other hosts.
		for (let i = 0; i < ipMax; i += 1) {
			await lookup(`https://spray${counter}-${i}.example.com/meta`, sprayIp);
		}
		// Now it sprays fake paths on the publisher's host, past the host limit.
		for (let i = 0; i <= hostMax; i += 1) {
			const err = await failure(lookup(`https://${host}/fake/${i}`, sprayIp));
			expect(err.body.error_description).toBe(
				CIMD_ERROR_DESCRIPTIONS.rate_limited_ip,
			);
		}
		expect(
			(await getRateLimitStatus(kv, "oauth_cimd_host", host)).remaining,
		).toBe(hostMax);

		// A real user of that publisher still gets through.
		const fetchesBefore = fetchImpl.mock.calls.length;
		await expect(lookup(id, "192.0.2.77")).resolves.toMatchObject({
			fetched: true,
		});
		expect(fetchImpl).toHaveBeenCalledTimes(fetchesBefore + 1);
	});

	it("charges both the IP and the host bucket for a normal cache miss, and neither for a hit", async () => {
		const ip = `198.18.0.${counter % 250}`;
		await lookup(id, ip);
		await lookup(id, ip);
		expect((await getRateLimitStatus(kv, "oauth_cimd_ip", ip)).remaining).toBe(
			RATE_LIMITS.oauth_cimd_ip.maxRequests - 1,
		);
		expect(
			(await getRateLimitStatus(kv, "oauth_cimd_host", host)).remaining,
		).toBe(RATE_LIMITS.oauth_cimd_host.maxRequests - 1);
	});

	it("does not count cache hits against the limits", async () => {
		const max = RATE_LIMITS.oauth_cimd_host.maxRequests;
		for (let i = 0; i < max + 10; i += 1) await lookup();
		expect(fetchImpl).toHaveBeenCalledTimes(1);
	});

	it("logs one line per lookup with host, cache, status and duration, never the document", async () => {
		await lookup();
		await lookup();
		expect(logInfo).toHaveBeenCalledTimes(2);
		expect(logInfo).toHaveBeenNthCalledWith(1, "[OAuth] CIMD lookup", {
			event: "oauth_cimd_lookup",
			client_id_type: "cimd",
			cache: "miss",
			ok: true,
			httpStatus: 200,
			durationMs: 0,
			metadataHost: host,
		});
		expect(logInfo).toHaveBeenNthCalledWith(
			2,
			"[OAuth] CIMD lookup",
			expect.objectContaining({ cache: "hit", ok: true }),
		);
		const logged = JSON.stringify([
			...logInfo.mock.calls,
			...logWarn.mock.calls,
		]);
		expect(logged).not.toContain("Example Client");
		expect(logged).not.toContain("127.0.0.1/callback");
		expect(logged).not.toContain(id);
	});

	it("logs the failure reason and HTTP status", async () => {
		fetchImpl.mockImplementation(async () => new Response("", { status: 302 }));
		await failure(lookup());
		expect(logWarn).toHaveBeenCalledTimes(1);
		expect(logWarn).toHaveBeenCalledWith(
			"[OAuth] CIMD lookup",
			expect.objectContaining({
				cache: "miss",
				ok: false,
				reason: "redirect",
				httpStatus: 302,
				metadataHost: host,
			}),
		);
	});

	it("never echoes the URL or document in an error_description", () => {
		for (const text of Object.values(CIMD_ERROR_DESCRIPTIONS)) {
			expect(text).not.toMatch(/https?:\/\//);
			expect(text).not.toContain("support@");
		}
	});
});

describe("createCimdClientDiscovery", () => {
	it("advertises client_id_metadata_document_supported and matches https ids only", () => {
		const discovery = createCimdClientDiscovery({
			kv: createMemoryKV().kv,
		});
		expect(discovery.id).toBe("cimd");
		expect(discovery.discoveryMetadata).toEqual({
			client_id_metadata_document_supported: true,
		});
		expect(discovery.matches(ID)).toBe(true);
		expect(discovery.matches("dcr-generated-id")).toBe(false);
	});

	it("fetches at most once per request", async () => {
		const fetchImpl = vi.fn(async () => {
			throw new TypeError("down");
		});
		const discovery = createCimdClientDiscovery({
			kv: createMemoryKV().kv,
			fetch: fetchImpl as unknown as typeof fetch,
		});
		const request = new Request("https://ration.mayutic.com/api/auth/x");
		const ctx = { request, headers: request.headers } as never;
		const id = "https://once.example.com/meta";
		await failure(Promise.resolve(discovery.resolve(ctx, id, null)));
		await failure(Promise.resolve(discovery.resolve(ctx, id, null)));
		expect(fetchImpl).toHaveBeenCalledTimes(1);
	});
});

describe("isCimdRowCurrent", () => {
	const doc = validateCimdDocument(DOC, ID);
	const row = {
		clientId: ID,
		redirectUris: [...DOC.redirect_uris].reverse(),
		grantTypes: ["refresh_token", "authorization_code"],
		name: "Example Client",
		uri: "https://client.example.com",
		tokenEndpointAuthMethod: "none",
	} as never;

	it("is true when the stored row matches the document", () => {
		expect(isCimdRowCurrent(row, doc)).toBe(true);
	});

	it("is false when redirect_uris changed", () => {
		expect(
			isCimdRowCurrent(row, {
				...doc,
				redirect_uris: ["http://127.0.0.1/callback"],
			}),
		).toBe(false);
	});

	it("is false when the name changed", () => {
		expect(isCimdRowCurrent(row, { ...doc, client_name: "Renamed" })).toBe(
			false,
		);
	});
});
