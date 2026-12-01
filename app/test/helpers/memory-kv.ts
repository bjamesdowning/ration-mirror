/**
 * In-memory KV with real get/put/delete semantics (JSON and text, TTL via an
 * injectable clock). For tests that need cache behaviour, unlike the stub
 * in mock-env.ts that always misses.
 */
export function createMemoryKV(now: () => number = Date.now) {
	const store = new Map<string, { value: string; expiresAt: number | null }>();
	const live = (key: string) => {
		const entry = store.get(key);
		if (!entry) return null;
		if (entry.expiresAt !== null && now() >= entry.expiresAt) {
			store.delete(key);
			return null;
		}
		return entry;
	};
	const kv = {
		async get(key: string, options?: unknown) {
			const entry = live(key);
			if (!entry) return null;
			const type =
				typeof options === "string"
					? options
					: (options as { type?: string } | undefined)?.type;
			return type === "json" ? JSON.parse(entry.value) : entry.value;
		},
		async put(
			key: string,
			value: string,
			options?: { expirationTtl?: number },
		) {
			store.set(key, {
				value,
				expiresAt: options?.expirationTtl
					? now() + options.expirationTtl * 1000
					: null,
			});
		},
		async delete(key: string) {
			store.delete(key);
		},
		async list() {
			return { keys: [], list_complete: true, cursor: "" };
		},
		async getWithMetadata(key: string) {
			return { value: live(key)?.value ?? null, metadata: null };
		},
	};
	return { kv: kv as unknown as KVNamespace, store };
}
