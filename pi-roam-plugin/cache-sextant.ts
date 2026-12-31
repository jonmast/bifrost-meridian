// `GET <quotaURL>/v1/cache/{session}` on Sextant.

import type { SessionCache } from "./cache-contract.ts";

/** `null` when Sextant has no request recorded for the Session; rejects when it can't say. */
export async function getSessionCache(input: {
	readonly quotaURL: string;
	readonly session: string;
	readonly signal: AbortSignal;
}): Promise<SessionCache | null> {
	const path = `/v1/cache/${encodeURIComponent(input.session)}`;
	const response = await fetch(`${input.quotaURL}${path}`, { signal: input.signal });
	if (response.status === 404) return null;
	if (!response.ok) throw new Error(`GET ${path}: HTTP ${response.status}`);
	const { cache_expiry: expiry, last_request: last } = (await response.json()) as SessionCache;
	// Only the contract's fields: Sextant sends more.
	return {
		cache_expiry: { ttl_seconds: expiry.ttl_seconds, ttl_source: expiry.ttl_source },
		last_request: {
			ended_at: last.ended_at,
			classification: last.classification,
			...(last.miss_cause ? { miss_cause: last.miss_cause } : {}),
			cache_write_tokens: last.cache_write_tokens,
		},
	};
}
