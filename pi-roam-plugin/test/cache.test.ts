// The cache status's pure logic: which replies count, Cache Misses and what the widget shows.

import assert from "node:assert/strict";
import { it } from "node:test";
import { bifrostReplies, cacheView, formatDuration, formatTokens, type Message, newestStep } from "../cache.ts";
import type { SessionCache } from "../cache-contract.ts";

const START = Date.parse("2026-01-01T12:00:00Z");
const MIN = 60_000;

const message = (over: Partial<Message> = {}): Message => ({
	role: "assistant",
	provider: "anthropic",
	model: "anthropic/claude-sonnet-4-6",
	stopReason: "stop",
	timestamp: START,
	usage: { cacheRead: 100, cacheWrite: 10 },
	...over,
});

const sextant = (over: Partial<SessionCache["last_request"]> = {}, ttl = 3600): SessionCache => ({
	cache_expiry: { ttl_seconds: ttl, ttl_source: "write" },
	last_request: { ended_at: new Date(START).toISOString(), classification: "hit", cache_write_tokens: 0, ...over },
});

const step = { entry: 1, endMs: START, written: 0 };
const at = (ms: number, cache: SessionCache | null = sextant()) => cacheView({ cache, step, now: START + ms });

it("counts finished Bifrost replies only", () => {
	const messages = [
		message(),
		message({ model: "opencode-go/kimi-k3" }),
		message({ model: "github-copilot/gpt-5" }),
		message({ stopReason: "toolUse" }),
		// Anthropic's own provider, others, failures and non-replies.
		message({ model: "claude-sonnet-4-6" }),
		message({ provider: "openrouter" }),
		message({ stopReason: "error" }),
		message({ stopReason: "aborted" }),
		message({ stopReason: "deferred" }),
		message({ role: "user" }),
	];
	const replies = bifrostReplies(messages.map((model, index) => ({ id: index + 1, model: [model] })));
	assert.deepEqual(
		replies.map((reply) => reply.entry),
		[1, 2, 3, 4],
	);
	assert.deepEqual(bifrostReplies([{ id: 1 }]), []);
});

it("ends the newest reply when the page saw it, else when it started", () => {
	const replies = bifrostReplies([{ id: 1, model: [message()] }]);
	assert.equal(newestStep([]), undefined);
	assert.equal(newestStep(replies)?.endMs, START);
	assert.equal(newestStep(replies, START + MIN)?.endMs, START + MIN);
	// Caught up on hours later: it didn't end just now.
	assert.equal(newestStep(replies, START + 120 * MIN)?.endMs, START);
});

it("judges a miss against the previous reply", () => {
	const usage = (cacheRead: number, cacheWrite: number) => ({ usage: { cacheRead, cacheWrite } });
	const entries = (read: number) => [
		{ id: 1, model: [message(usage(1000, 500))] },
		{ id: 2, model: [message(usage(read, 200))] },
	];
	assert.equal(newestStep(bifrostReplies(entries(1500)))?.missed, false);
	assert.equal(newestStep(bifrostReplies(entries(1499)))?.missed, true);
	assert.equal(newestStep(bifrostReplies(entries(0).slice(0, 1)))?.missed, undefined);
});

it("is Warm, Cooling in the last tenth of its TTL, then Cold", () => {
	assert.deepEqual(at(12 * MIN + 4000), { state: "warm", text: "cache 12m 04s / 1h" });
	assert.equal(at(54 * MIN - 1).state, "warm");
	assert.equal(at(54 * MIN).state, "cooling");
	assert.equal(at(60 * MIN - 1).state, "cooling");
	assert.equal(at(60 * MIN).state, "cold");
	assert.equal(at(0, sextant({}, 300)).text, "cache 0s / 5m");
});

it("counts over ? without a known TTL, and shows nothing without a request", () => {
	assert.deepEqual(at(9000, null), { state: "unknown", text: "cache 9s / ?" });
	const none: SessionCache = { ...sextant(), cache_expiry: { ttl_seconds: 0, ttl_source: "none" } };
	assert.equal(at(9000, none).state, "unknown");
	assert.equal(cacheView({ now: START }).state, "none");
	assert.equal(cacheView({ cache: null, now: START }).state, "none");
});

it("takes the newer of the reply's and Sextant's ends", () => {
	const later = sextant({ ended_at: new Date(START + MIN).toISOString() });
	assert.equal(at(2 * MIN, later).text, "cache 1m 00s / 1h");
	assert.equal(cacheView({ cache: sextant(), now: START + 5000 }).text, "cache 5s / 1h");
});

it("shows a miss at once, and its cause once Sextant has it", () => {
	const missed = { entry: 2, endMs: START + 5 * MIN, missed: true, written: 84_000 };
	const now = missed.endMs;
	// Sextant's newest request is the previous one: its verdict is not this reply's.
	assert.equal(cacheView({ cache: sextant(), step: missed, now }).miss, "miss 84k");
	const copied = sextant({
		ended_at: new Date(now - 2000).toISOString(),
		classification: "miss",
		miss_cause: "expired",
		cache_write_tokens: 84_000,
	});
	assert.equal(cacheView({ cache: copied, step: missed, now }).miss, "miss Expired 84k");
	assert.equal(cacheView({ cache: copied, step: missed, now, detail: "compact" }).miss, "miss Expired");
	assert.equal(cacheView({ cache: copied, step: missed, now, detail: "compact" }).text, "0s / 1h");
	// Sextant's verdict on the same request wins over the client's.
	const hit = sextant({ ended_at: new Date(now).toISOString() });
	assert.equal(cacheView({ cache: hit, step: missed, now }).miss, undefined);
});

it("formats tokens and durations", () => {
	assert.deepEqual([900, 4200, 84_000, 1_300_000, 2000].map(formatTokens), ["900", "4.2k", "84k", "1.3M", "2k"]);
	assert.deepEqual([9000, 724_000, 4_020_000].map(formatDuration), ["9s", "12m 04s", "1h 07m"]);
});
