/**
 * OAuth Client ID Metadata Documents (CIMD, #23).
 *
 * A client may use an https URL as its `client_id`. We fetch the JSON
 * document at that URL, validate it, and persist it as a public
 * (`token_endpoint_auth_method: "none"`) oauthClient row through Better
 * Auth's own CIMD seam (`ClientDiscovery` + `registerClientMetadataDocument`).
 * Dynamic client registration (DCR) is untouched: rows without
 * `client_discovery_id` never reach this module.
 *
 * Network safety: https only, port 443, no user info, no fragment, a path,
 * no IP literal (checked on the parsed hostname), no local names and none of
 * our own hosts. Redirects are never followed, the request times out after
 * 3 s, and the body is read as a stream with a hard 5 KB cap.
 *
 * Logging: one line per lookup with the metadata host, cache outcome,
 * failure reason, HTTP status and duration. Never the document body.
 */

import type {
	ClientDiscovery,
	OAuthClient,
	OAuthOptions,
	SchemaClient,
	Scope,
} from "@better-auth/oauth-provider";
import { registerClientMetadataDocument } from "@better-auth/oauth-provider/internal";
import { APIError } from "better-auth";
import { log } from "./logging.server";
import { OAUTH_GRANT_TYPES } from "./oauth.constants";
import { checkRegistrationRedirectUri } from "./oauth-registration-redirect";
import { checkRateLimit } from "./rate-limiter.server";

export const CIMD_CLIENT_DISCOVERY_ID = "cimd";
export const CIMD_FETCH_TIMEOUT_MS = 3_000;
export const CIMD_MAX_DOCUMENT_BYTES = 5 * 1024;
/** Cache-Control max-age is clamped to this window. */
export const CIMD_CACHE_MIN_TTL_SEC = 5 * 60;
export const CIMD_CACHE_MAX_TTL_SEC = 24 * 60 * 60;
/** A failed fetch is remembered this long (KV's minimum TTL). */
export const CIMD_NEGATIVE_CACHE_TTL_SEC = 60;
/** A cached document may be served after a failed refetch for this long. */
export const CIMD_STALE_MAX_AGE_SEC = 7 * 24 * 60 * 60;

const DOC_KEY_PREFIX = "oauth:cimd:doc:";
const FAIL_KEY_PREFIX = "oauth:cimd:fail:";

/** Our own hosts: a client_id here could make us call ourselves. */
const OWN_DOMAIN = "mayutic.com";
const LOCAL_SUFFIXES = [".localhost", ".local", ".internal"] as const;

export type ClientIdType = "cimd" | "dcr";

export type CimdFailureReason =
	| "invalid_url"
	| "ip_literal"
	| "local_host"
	| "own_host"
	| "rate_limited_host"
	| "rate_limited_ip"
	| "timeout"
	| "network"
	| "redirect"
	| "http_status"
	| "content_type"
	| "too_large"
	| "invalid_json"
	| "client_id_mismatch"
	| "redirect_uri_denied"
	| "invalid_metadata";

/**
 * Plain-words `error_description` per failure. Never echoes the URL, the
 * document or anything the publisher controls.
 */
export const CIMD_ERROR_DESCRIPTIONS: Record<CimdFailureReason, string> = {
	invalid_url:
		"client_id URL must be https on the default port, with a path and no user info or fragment",
	ip_literal: "client_id URL must use a domain name, not an IP address",
	local_host: "client_id URL must use a public domain name",
	own_host: "client_id URL must not point to this server",
	rate_limited_host:
		"too many client metadata lookups for this host; try again in a minute",
	rate_limited_ip:
		"too many client metadata lookups from your network; try again in a minute",
	timeout: "client metadata document did not respond within 3 seconds",
	network: "client metadata document could not be fetched",
	redirect:
		"client metadata document URL redirects; redirects are not followed",
	http_status: "client metadata document returned an HTTP error",
	content_type: "client metadata document must be served as application/json",
	too_large: "client metadata document is larger than 5 KB",
	invalid_json: "client metadata document is not a JSON object",
	client_id_mismatch:
		"client metadata document client_id must exactly match its URL",
	redirect_uri_denied:
		"client metadata document lists a redirect URI that is not allowed",
	invalid_metadata:
		"client metadata document must list at least one redirect URI",
};

/** Cheap, synchronous: an https URL client_id is a CIMD client_id. */
export function isCimdClientId(clientId: unknown): clientId is string {
	return (
		typeof clientId === "string" &&
		clientId.slice(0, 8).toLowerCase() === "https://"
	);
}

export function clientIdType(clientId: unknown): ClientIdType {
	return isCimdClientId(clientId) ? "cimd" : "dcr";
}

const IPV4_LITERAL = /^\d{1,3}(\.\d{1,3}){3}$/;

export type CimdUrlCheck =
	| { ok: true; url: URL; host: string }
	| { ok: false; reason: CimdFailureReason; host: string | null };

/**
 * Validates a CIMD client_id URL before any network call. All host checks
 * run on the PARSED hostname, so `0x7f.1`, `2130706433` or `[::ffff:…]`
 * are caught after WHATWG normalisation.
 */
export function checkCimdClientIdUrl(clientId: string): CimdUrlCheck {
	if (clientId.includes("#")) {
		return { ok: false, reason: "invalid_url", host: null };
	}
	let url: URL;
	try {
		url = new URL(clientId);
	} catch {
		return { ok: false, reason: "invalid_url", host: null };
	}
	const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
	const host = hostname || null;
	if (
		url.protocol !== "https:" ||
		url.username !== "" ||
		url.password !== "" ||
		url.port !== "" ||
		url.pathname === "/" ||
		url.pathname === "" ||
		// Normalised form only: the cache key, the document's client_id and
		// the stored row all compare against the exact string.
		url.href !== clientId
	) {
		return { ok: false, reason: "invalid_url", host };
	}
	if (hostname.startsWith("[") || IPV4_LITERAL.test(hostname)) {
		return { ok: false, reason: "ip_literal", host };
	}
	if (
		hostname === "localhost" ||
		!hostname.includes(".") ||
		LOCAL_SUFFIXES.some((suffix) => hostname.endsWith(suffix))
	) {
		return { ok: false, reason: "local_host", host };
	}
	if (hostname === OWN_DOMAIN || hostname.endsWith(`.${OWN_DOMAIN}`)) {
		return { ok: false, reason: "own_host", host };
	}
	return { ok: true, url, host: hostname };
}

/** max-age from Cache-Control, clamped to 5 min to 24 h. */
export function cimdCacheTtlSeconds(cacheControl: string | null): number {
	const match = /(?:^|,)\s*max-age\s*=\s*"?(\d+)"?/i.exec(cacheControl ?? "");
	const maxAge = match ? Number.parseInt(match[1], 10) : 0;
	return Math.min(
		CIMD_CACHE_MAX_TTL_SEC,
		Math.max(CIMD_CACHE_MIN_TTL_SEC, Number.isFinite(maxAge) ? maxAge : 0),
	);
}

class CimdFetchError extends Error {
	constructor(
		readonly reason: CimdFailureReason,
		readonly httpStatus?: number,
	) {
		super(reason);
	}
}

async function readCappedBody(res: Response): Promise<string> {
	if (!res.body) return "";
	const reader = res.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > CIMD_MAX_DOCUMENT_BYTES) {
			await reader.cancel().catch(() => undefined);
			throw new CimdFetchError("too_large", res.status);
		}
		chunks.push(value);
	}
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return new TextDecoder().decode(bytes);
}

function isTimeoutError(err: unknown): boolean {
	return (
		err instanceof Error &&
		(err.name === "TimeoutError" || err.name === "AbortError")
	);
}

/** The cached, already-validated subset of a client metadata document. */
export type CimdDocument = {
	client_id: string;
	redirect_uris: string[];
	client_name?: string;
	client_uri?: string;
	logo_uri?: string;
	grant_types: string[];
	application_type?: "native" | "web";
};

function optionalString(value: unknown, max = 512): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed && trimmed.length <= max ? trimmed : undefined;
}

/**
 * Keeps only the fields we use. Secrets, keys, auth methods, scopes and
 * logout targets are ignored: a CIMD client is always public (`none`).
 */
export function validateCimdDocument(
	raw: unknown,
	clientId: string,
): CimdDocument {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new CimdFetchError("invalid_json");
	}
	const doc = raw as Record<string, unknown>;
	if (doc.client_id !== clientId) {
		throw new CimdFetchError("client_id_mismatch");
	}
	const redirectUris = doc.redirect_uris;
	if (
		!Array.isArray(redirectUris) ||
		redirectUris.length === 0 ||
		redirectUris.length > 20
	) {
		throw new CimdFetchError("invalid_metadata");
	}
	for (const uri of redirectUris) {
		if (!checkRegistrationRedirectUri(uri).allowed) {
			throw new CimdFetchError("redirect_uri_denied");
		}
	}
	const supported = new Set<string>(OAUTH_GRANT_TYPES);
	const grantTypes = Array.isArray(doc.grant_types)
		? doc.grant_types.filter(
				(g): g is string => typeof g === "string" && supported.has(g),
			)
		: [];
	const applicationType =
		doc.application_type === "native" || doc.application_type === "web"
			? doc.application_type
			: undefined;
	return {
		client_id: clientId,
		redirect_uris: [...new Set(redirectUris as string[])],
		client_name: optionalString(doc.client_name, 200),
		client_uri: optionalString(doc.client_uri),
		logo_uri: optionalString(doc.logo_uri),
		grant_types: grantTypes.length > 0 ? grantTypes : ["authorization_code"],
		...(applicationType ? { application_type: applicationType } : {}),
	};
}

/**
 * One GET with every network rule applied. Throws CimdFetchError with a
 * reason; never follows a redirect, never trusts Content-Length.
 */
export async function fetchCimdDocument(
	url: URL,
	fetchImpl: typeof fetch,
): Promise<{ doc: CimdDocument; ttlSec: number; httpStatus: number }> {
	let res: Response;
	try {
		res = await fetchImpl(url.href, {
			method: "GET",
			redirect: "manual",
			signal: AbortSignal.timeout(CIMD_FETCH_TIMEOUT_MS),
			headers: { accept: "application/json" },
		});
	} catch (err) {
		throw new CimdFetchError(isTimeoutError(err) ? "timeout" : "network");
	}
	if (res.status >= 300 && res.status < 400) {
		await res.body?.cancel().catch(() => undefined);
		throw new CimdFetchError("redirect", res.status);
	}
	if (!res.ok) {
		await res.body?.cancel().catch(() => undefined);
		throw new CimdFetchError("http_status", res.status);
	}
	const mediaType = (res.headers.get("content-type") ?? "")
		.split(";")[0]
		.trim()
		.toLowerCase();
	if (mediaType !== "application/json") {
		await res.body?.cancel().catch(() => undefined);
		throw new CimdFetchError("content_type", res.status);
	}
	let text: string;
	try {
		text = await readCappedBody(res);
	} catch (err) {
		if (err instanceof CimdFetchError) throw err;
		throw new CimdFetchError(
			isTimeoutError(err) ? "timeout" : "network",
			res.status,
		);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new CimdFetchError("invalid_json", res.status);
	}
	try {
		return {
			doc: validateCimdDocument(parsed, url.href),
			ttlSec: cimdCacheTtlSeconds(res.headers.get("cache-control")),
			httpStatus: res.status,
		};
	} catch (err) {
		if (err instanceof CimdFetchError) {
			throw new CimdFetchError(err.reason, res.status);
		}
		throw err;
	}
}

type CachedDocument = {
	doc: CimdDocument;
	/** ms epoch */
	fetchedAt: number;
	/** ms epoch; after this the document is refetched */
	freshUntil: number;
};

export type CachedFailure = {
	reason: CimdFailureReason;
	httpStatus?: number;
};

async function sha256Hex(input: string): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(input),
	);
	return [...new Uint8Array(digest)]
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
}

async function kvGetJson<T>(kv: KVNamespace, key: string): Promise<T | null> {
	try {
		return await kv.get<T>(key, { type: "json" });
	} catch {
		return null;
	}
}

async function kvPutJson(
	kv: KVNamespace,
	key: string,
	value: unknown,
	ttlSec: number,
): Promise<void> {
	try {
		await kv.put(key, JSON.stringify(value), { expirationTtl: ttlSec });
	} catch {
		// Cache write failures only cost a refetch later.
	}
}

export type CimdLookupOutcome =
	| "hit"
	| "miss"
	| "stale"
	| "negative"
	| "refused";

export type CimdLookupResult = {
	doc: CimdDocument;
	/** True when this request fetched the document (cache miss). */
	fetched: boolean;
};

export type CimdDiscoveryDeps = {
	kv: KVNamespace;
	fetch?: typeof fetch;
	now?: () => number;
};

function clientIpFrom(headers: Headers | undefined | null): string {
	return (
		headers?.get("CF-Connecting-IP") ||
		headers?.get("X-Forwarded-For")?.split(",")[0]?.trim() ||
		"unknown"
	);
}

/**
 * Failures that may be the publisher's server having a bad moment: a stale
 * cached document is served for these only (timeout, network error, 5xx,
 * 429). Anything else (404, 410, other 4xx, a redirect, a wrong content
 * type, an oversized or invalid document) is refused without a stale copy.
 */
export function isCimdStaleEligible(failure: CachedFailure): boolean {
	if (failure.reason === "timeout" || failure.reason === "network") {
		return true;
	}
	if (failure.reason === "http_status" && failure.httpStatus !== undefined) {
		return failure.httpStatus >= 500 || failure.httpStatus === 429;
	}
	return false;
}

/**
 * The publisher removed the document (404, 410) or now serves one that fails
 * validation: the cached copy is deleted so it can never be served again.
 */
export function isCimdDocumentWithdrawn(failure: CachedFailure): boolean {
	if (failure.reason === "http_status") {
		return failure.httpStatus === 404 || failure.httpStatus === 410;
	}
	return (
		failure.reason === "invalid_json" ||
		failure.reason === "client_id_mismatch" ||
		failure.reason === "redirect_uri_denied" ||
		failure.reason === "invalid_metadata"
	);
}

function cimdError(reason: CimdFailureReason): APIError {
	if (reason === "rate_limited_host" || reason === "rate_limited_ip") {
		return new APIError("TOO_MANY_REQUESTS", {
			error: "temporarily_unavailable",
			error_description: CIMD_ERROR_DESCRIPTIONS[reason],
		});
	}
	return new APIError("BAD_REQUEST", {
		error: "invalid_client",
		error_description: CIMD_ERROR_DESCRIPTIONS[reason],
	});
}

/**
 * Cache-first lookup. At most one fetch, and only on a cache miss. A refetch
 * that times out, hits a network error, a 5xx or a 429 serves a cached
 * document up to 7 days old (with a warning). A 404, a 410 or a document
 * that fails validation deletes the cached copy and is refused. Failures are
 * cached for 60 s. On a cache miss the per-IP limit is checked before the
 * per-host bucket is charged.
 */
export async function lookupCimdDocument(
	deps: CimdDiscoveryDeps,
	clientId: string,
	clientIp: string,
): Promise<CimdLookupResult> {
	const now = deps.now ?? Date.now;
	const started = now();
	const check = checkCimdClientIdUrl(clientId);
	const logLine = (
		cache: CimdLookupOutcome,
		extra: { reason?: CimdFailureReason; httpStatus?: number } = {},
	) => {
		const fields = {
			event: "oauth_cimd_lookup",
			client_id_type: "cimd" as const,
			cache,
			ok: !extra.reason || cache === "stale",
			...(extra.reason ? { reason: extra.reason } : {}),
			...(extra.httpStatus !== undefined
				? { httpStatus: extra.httpStatus }
				: {}),
			durationMs: now() - started,
			metadataHost: check.host,
		};
		if (cache === "stale" || extra.reason) {
			log.warn("[OAuth] CIMD lookup", fields);
		} else {
			log.info("[OAuth] CIMD lookup", fields);
		}
	};

	if (!check.ok) {
		logLine("refused", { reason: check.reason });
		throw cimdError(check.reason);
	}

	const keyHash = await sha256Hex(clientId);
	const docKey = `${DOC_KEY_PREFIX}${keyHash}`;
	const failKey = `${FAIL_KEY_PREFIX}${keyHash}`;
	const cached = await kvGetJson<CachedDocument>(deps.kv, docKey);
	const current = now();
	if (cached && current < cached.freshUntil) {
		logLine("hit");
		return { doc: cached.doc, fetched: false };
	}
	const stale =
		cached && current - cached.fetchedAt <= CIMD_STALE_MAX_AGE_SEC * 1000
			? cached
			: null;

	const failure = await kvGetJson<CachedFailure>(deps.kv, failKey);
	if (failure) {
		if (stale && isCimdStaleEligible(failure)) {
			logLine("stale", failure);
			return { doc: stale.doc, fetched: false };
		}
		logLine("negative", failure);
		throw cimdError(failure.reason);
	}

	// Per-IP first: the host bucket is charged only for a request whose IP is
	// within its limit, so one IP spraying fake paths on a real publisher's
	// host (claude.ai, vscode.dev) cannot use up that host's quota.
	const ipLimit = await checkRateLimit(deps.kv, "oauth_cimd_ip", clientIp);
	if (!ipLimit.allowed) {
		logLine("refused", { reason: "rate_limited_ip" });
		throw cimdError("rate_limited_ip");
	}
	const hostLimit = await checkRateLimit(
		deps.kv,
		"oauth_cimd_host",
		check.host,
	);
	if (!hostLimit.allowed) {
		logLine("refused", { reason: "rate_limited_host" });
		throw cimdError("rate_limited_host");
	}

	try {
		const { doc, ttlSec, httpStatus } = await fetchCimdDocument(
			check.url,
			deps.fetch ?? fetch,
		);
		const fetchedAt = now();
		await kvPutJson(
			deps.kv,
			docKey,
			{ doc, fetchedAt, freshUntil: fetchedAt + ttlSec * 1000 },
			CIMD_STALE_MAX_AGE_SEC,
		);
		logLine("miss", { httpStatus });
		return { doc, fetched: true };
	} catch (err) {
		if (!(err instanceof CimdFetchError)) throw err;
		const failed: CachedFailure = {
			reason: err.reason,
			...(err.httpStatus !== undefined ? { httpStatus: err.httpStatus } : {}),
		};
		await kvPutJson(deps.kv, failKey, failed, CIMD_NEGATIVE_CACHE_TTL_SEC);
		if (cached && isCimdDocumentWithdrawn(failed)) {
			try {
				await deps.kv.delete(docKey);
			} catch {
				// The negative cache still refuses for 60 s; the next refetch
				// tries the delete again.
			}
		}
		if (stale && isCimdStaleEligible(failed)) {
			logLine("stale", failed);
			return { doc: stale.doc, fetched: false };
		}
		logLine("miss", failed);
		throw cimdError(err.reason);
	}
}

function sameStringSet(a: readonly string[] | null | undefined, b: string[]) {
	const left = new Set(a ?? []);
	return left.size === new Set(b).size && b.every((v) => left.has(v));
}

/** True when the stored row already reflects this document. */
export function isCimdRowCurrent(
	row: SchemaClient<Scope[]>,
	doc: CimdDocument,
): boolean {
	return (
		sameStringSet(row.redirectUris, doc.redirect_uris) &&
		sameStringSet(row.grantTypes, doc.grant_types) &&
		(row.name ?? undefined) === doc.client_name &&
		(row.uri ?? undefined) === doc.client_uri &&
		(row.icon ?? undefined) === doc.logo_uri &&
		row.tokenEndpointAuthMethod === "none"
	);
}

function toOAuthClientMetadata(doc: CimdDocument): OAuthClient {
	return {
		client_id: doc.client_id,
		redirect_uris: doc.redirect_uris,
		token_endpoint_auth_method: "none",
		grant_types: doc.grant_types as NonNullable<OAuthClient["grant_types"]>,
		response_types: ["code"],
		...(doc.client_name ? { client_name: doc.client_name } : {}),
		...(doc.client_uri ? { client_uri: doc.client_uri } : {}),
		...(doc.logo_uri ? { logo_uri: doc.logo_uri } : {}),
		...(doc.application_type ? { application_type: doc.application_type } : {}),
	};
}

type DiscoveryContext = Parameters<ClientDiscovery["resolve"]>[0];

/**
 * Better Auth client discovery for https URL client_ids. Registered through
 * `oauthProvider({ extensions: [{ clientDiscovery }] })`.
 */
export function createCimdClientDiscovery(
	deps: CimdDiscoveryDeps,
): ClientDiscovery {
	// One lookup per incoming request, however often Better Auth asks.
	const perRequest = new WeakMap<object, Promise<CimdLookupResult>>();

	const lookupOnce = (ctx: DiscoveryContext, clientId: string) => {
		const ip = clientIpFrom(ctx.request?.headers ?? ctx.headers);
		const key = ctx.request ?? null;
		if (!key) return lookupCimdDocument(deps, clientId, ip);
		const existing = perRequest.get(key);
		if (existing) return existing;
		const pending = lookupCimdDocument(deps, clientId, ip);
		perRequest.set(key, pending);
		return pending;
	};

	return {
		id: CIMD_CLIENT_DISCOVERY_ID,
		matches: isCimdClientId,
		discoveryMetadata: { client_id_metadata_document_supported: true },
		resolve: async (ctx, clientId, existing) => {
			const { doc } = await lookupOnce(ctx, clientId);
			if (existing && isCimdRowCurrent(existing, doc)) return existing;
			const opts = ctx.context.getPlugin("oauth-provider")?.options as
				| OAuthOptions<Scope[]>
				| undefined;
			if (!opts) return null;
			const { client } = await registerClientMetadataDocument(ctx, opts, {
				metadata: toOAuthClientMetadata(doc),
				clientId,
				clientDiscoveryId: CIMD_CLIENT_DISCOVERY_ID,
				existingClient: existing ?? undefined,
			});
			return client;
		},
	};
}
