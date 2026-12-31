// The cache status's logic, ported from `client-shared/src/cache.ts` (the plugin is installed alone, so it can't depend
// on it): which replies count, Cache Misses, and what the widget shows. Imports no code, so the page loads it too.

import type { SessionCache } from "./cache-contract.ts";

export type CacheState = "warm" | "cooling" | "cold" | "unknown" | "none";

/** `compact` drops the `cache` label and the miss's token count (keeping its cause, or the count without one). */
export type CacheDetail = "full" | "compact";

/** A Warm Session in the last tenth of its TTL is Cooling, as in Sextant's panel. */
export const COOLING_FRACTION = 0.1;

/** Sextant copies the Gateway's logs every 30s; refetch once it has the reply. */
export const SEXTANT_LAG_MS = 35_000;

/**
 * When to ask again while Sextant still lacks the newest reply: its copy can run late. Bounded, as two clocks far apart
 * never agree that it has it.
 */
const RETRY_MS = [15_000, 30_000, 60_000, 120_000];

/** How long to wait after the `reads`-th read that came too early; `undefined`: give up until the next reply. */
export const retryDelay = (reads: number): number | undefined => RETRY_MS[reads - 1];

/**
 * How far apart the client's and Sextant's ends of one request may be, across two clocks and Sextant's
 * latency-derived end, and still be the same request.
 */
const SAME_REQUEST_MS = 10_000;

/** A reply arriving this long after it started wasn't seen finishing: the page caught up on it later. */
const LIVE_MAX_MS = 30 * 60_000;

/**
 * The Gateway's replies carry pi-ai's `anthropic` provider, like Anthropic's own, so the model's Upstream prefix
 * tells them apart (see `catalog-models.ts`).
 */
const PROVIDER = "anthropic";
const UPSTREAMS = ["anthropic/", "opencode-go/", "github-copilot/"];

/** What the status reads of an entry's messages. */
export type Message = {
	readonly role: string;
	readonly provider?: string;
	readonly model?: string;
	readonly stopReason?: string;
	readonly timestamp?: number;
	readonly usage?: { readonly cacheRead: number; readonly cacheWrite: number };
};

export type Entry = { readonly id: number; readonly model?: readonly Message[] | undefined };

/** A finished Bifrost reply. */
export type Reply = {
	readonly entry: number;
	readonly startMs: number;
	readonly read: number;
	readonly write: number;
};

/** The finished Bifrost replies of `entries`, oldest first; failed and aborted ones are left out, as Sextant does. */
export function bifrostReplies(entries: readonly Entry[]): Reply[] {
	return entries.flatMap(({ id, model }) =>
		(model ?? []).flatMap((message) => {
			const { role, provider, stopReason, usage, timestamp } = message;
			if (role !== "assistant" || provider !== PROVIDER || usage === undefined || timestamp === undefined) return [];
			if (!UPSTREAMS.some((prefix) => message.model?.startsWith(prefix))) return [];
			if (stopReason === "error" || stopReason === "aborted" || stopReason === "deferred") return [];
			return [{ entry: id, startMs: timestamp, read: usage.cacheRead, write: usage.cacheWrite }];
		}),
	);
}

/** The client's newest reply in a Session. */
export type LocalStep = {
	readonly entry: number;
	readonly endMs: number;
	/** Against the reply before it; unset when the client saw none. */
	readonly missed?: boolean | undefined;
	readonly written: number;
};

/**
 * The newest of `replies`. `seenMs` is when the page saw it arrive; without it (a resumed session) it ends when it
 * started, which Sextant's own end corrects. Misses follow Sextant's rule: reading less than the previous request left
 * in the cache.
 */
export function newestStep(replies: readonly Reply[], seenMs?: number): LocalStep | undefined {
	const last = replies.at(-1);
	if (last === undefined) return undefined;
	const prev = replies.at(-2);
	return {
		entry: last.entry,
		endMs: seenMs !== undefined && seenMs - last.startMs < LIVE_MAX_MS ? seenMs : last.startMs,
		missed: prev && last.read < prev.read + prev.write,
		written: last.write,
	};
}

const sextantEndOf = (cache: SessionCache | null | undefined): number | undefined => {
	const parsed = cache ? Date.parse(cache.last_request.ended_at) : Number.NaN;
	return Number.isFinite(parsed) ? parsed : undefined;
};

/** Whether Sextant's newest request is the client's newest reply, or a later one. */
export function sextantHasNewest(cache: SessionCache | null | undefined, endMs: number | undefined): boolean {
	const end = sextantEndOf(cache);
	return end !== undefined && (endMs === undefined || end >= endMs - SAME_REQUEST_MS);
}

/**
 * The widget's view of a Session. `step` is its newest reply as the page saw it, which may be newer than Sextant's
 * newest request. The TTL and the Miss Cause come from Sextant only; a miss Sextant hasn't copied yet shows without a
 * cause. A Session whose newest request used no cache has no known TTL.
 */
export function cacheView(input: {
	readonly cache?: SessionCache | null | undefined;
	readonly step?: LocalStep | undefined;
	readonly now: number;
	readonly detail?: CacheDetail;
}): { state: CacheState; text: string; miss?: string } {
	const { cache, step } = input;
	const detail = input.detail ?? "full";
	const label = detail === "full" ? "cache " : "";
	const last = cache?.last_request;
	const sextantEnd = sextantEndOf(cache);
	const ends = [sextantEnd, step?.endMs].filter((end): end is number => end !== undefined);
	if (ends.length === 0) return { state: "none", text: "" };

	let miss: string | undefined;
	if (last && sextantHasNewest(cache, step?.endMs)) {
		if (last.classification === "miss") miss = missLabel(last.miss_cause, last.cache_write_tokens, detail);
	} else if (step?.missed) {
		miss = missLabel(undefined, step.written, detail);
	}

	const elapsed = Math.max(0, input.now - Math.max(...ends));
	const since = `${label}${formatDuration(elapsed)}`;
	const extra = miss === undefined ? {} : { miss };
	const expiry = cache?.cache_expiry;
	const known =
		expiry && (expiry.ttl_source === "write" || expiry.ttl_source === "inherited") && expiry.ttl_seconds > 0;
	if (!known) return { state: "unknown", text: `${since} / ?`, ...extra };
	const ttl = expiry.ttl_seconds * 1000;
	const state = elapsed >= ttl ? "cold" : elapsed >= ttl * (1 - COOLING_FRACTION) ? "cooling" : "warm";
	return { state, text: `${since} / ${formatTTL(expiry.ttl_seconds)}`, ...extra };
}

const MISS_CAUSES: Record<string, string> = {
	model_switch: "Model switch",
	compaction: "Compaction",
	expired: "Expired",
	unknown: "Unknown",
};

function missLabel(cause: string | undefined, written: number, detail: CacheDetail): string {
	const why = cause === undefined ? undefined : MISS_CAUSES[cause];
	if (detail === "compact") return `miss ${why ?? formatTokens(written)}`;
	return ["miss", why, formatTokens(written)].filter(Boolean).join(" ");
}

/** `900`, `4.2k`, `84k`, `1.3M`. */
export function formatTokens(n: number): string {
	if (n < 1000) return String(n);
	if (n < 10_000) return `${trimZero((n / 1000).toFixed(1))}k`;
	if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
	return `${trimZero((n / 1_000_000).toFixed(1))}M`;
}

function trimZero(fixed: string): string {
	return fixed.replace(/\.0$/, "");
}

/** Sextant's panel format: `1h 07m`, `12m 04s`, `9s`. */
export function formatDuration(ms: number): string {
	const total = Math.max(0, Math.floor(ms / 1000));
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	const s = total % 60;
	if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`;
	if (m > 0) return `${m}m ${String(s).padStart(2, "0")}s`;
	return `${s}s`;
}

function formatTTL(seconds: number): string {
	return seconds % 3600 === 0 ? `${seconds / 3600}h` : `${Math.round(seconds / 60)}m`;
}
