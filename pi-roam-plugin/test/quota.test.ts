// The Quota logic: the report's text, when a verdict change is told, and warnings.

import assert from "node:assert/strict";
import { it } from "node:test";
import {
	changeSeverity,
	type QuotaBody,
	type QuotaWindow,
	renderQuota,
	settleVerdict,
	verdictTracker,
	warningTracker,
} from "../quota.ts";

const window = (verdict: string, projected: number, more: Partial<QuotaWindow> = {}): QuotaWindow => ({
	utilization: 43,
	resets_at: "2026-01-01T14:00:00.000Z",
	stale: false,
	projected_exhaustion: null,
	verdict,
	confidence: "high",
	projected_used_percent: projected,
	elapsed_fraction: 0.3,
	...more,
});

const body = (verdict: string, projected: number, warning: string | null = null): QuotaBody => ({
	upstreams: { claude: { last_error: null, warning, windows: { "5h": window(verdict, projected) } } },
});

it("renders each window against an even pace, with the flags, errors and today's traffic", () => {
	const text = renderQuota(
		{
			fresh: false,
			body: {
				upstreams: {
					go: { last_error: "boom", windows: {} },
					claude: {
						last_error: null,
						warning: "login expires 2026-02-01",
						windows: {
							"5h": window("will_exhaust", 120.4, {
								stale: true,
								projected_exhaustion: "2026-01-01T13:00:00.000Z",
							}),
							"7d": window("on_track", 60, { utilization: 10 }),
						},
					},
				},
			},
		},
		new Date("2026-01-01T12:00:00Z"),
		{
			totals: { calls: 12, failures: 1, total_tokens: 4200, input_tokens: 1000, cache_read_tokens: 500 },
			last_30m: { rpm: 2, tpm: 1500 },
			top_models: [{ model: "claude-x", calls: 3, tokens: 84_000 }],
		},
	);
	assert.equal(
		text,
		[
			"Not fresh: the refresh was throttled or a poll failed; showing the latest data.",
			"",
			"claude",
			"  warning: login expires 2026-02-01",
			"  5h: 43% · resets in 2h (2026-01-01T14:00:00.000Z) · will_exhaust (high confidence) · 13 points ahead of pace · exhausts in 1h (2026-01-01T13:00:00.000Z) · →120.4% at reset · [stale]",
			"  7d: 10% · resets in 2h (2026-01-01T14:00:00.000Z) · on_track (high confidence) · 20 points behind pace · →60% at reset",
			"",
			"go",
			"  last error: boom",
			"  no readings yet",
			"",
			"Today through the Gateway",
			"  12 calls (1 failed) · 4.2k tokens (50% of input from cache)",
			"  last 30m: 2 requests/min · 1.5k tokens/min",
			"  claude-x: 84k tokens, 3 calls",
		].join("\n"),
	);
});

it("tells a refresh failure", () => {
	const text = renderQuota({ fresh: false, refreshError: "HTTP 500", body: { upstreams: {} } });
	assert.equal(text, "Refresh failed (HTTP 500); showing the latest data.\nNo Upstreams reported.");
});

it("eases a verdict only 5 points below its threshold", () => {
	assert.equal(settleVerdict("will_exhaust", "tight", 95), "will_exhaust");
	assert.equal(settleVerdict("will_exhaust", "tight", 94.9), "tight");
	assert.equal(settleVerdict("tight", "on_track", 85), "tight");
	assert.equal(settleVerdict("tight", "on_track", 84), "on_track");
	assert.equal(settleVerdict("on_track", "will_exhaust", 100), "will_exhaust");
	assert.equal(settleVerdict("tight", "on_track", null), "on_track");
});

it("tells a worsening at once, an easing late, and ignores an older reading", () => {
	const tracker = verdictTracker();
	const observe = (verdict: string, projected: number) =>
		tracker.observe(tracker.ticket(), body(verdict, projected)).map((c) => `${c.from}>${c.to}:${changeSeverity(c)}`);
	assert.deepEqual(observe("on_track", 80), []);
	assert.deepEqual(observe("tight", 90), ["on_track>tight:warning"]);
	assert.deepEqual(observe("on_track", 89), []);
	assert.deepEqual(observe("tight", 91), []);
	assert.deepEqual(observe("will_exhaust", 101), ["tight>will_exhaust:error"]);
	const old = tracker.ticket();
	assert.deepEqual(observe("on_track", 40), ["will_exhaust>on_track:info"]);
	assert.deepEqual(tracker.observe(old, body("will_exhaust", 110)), []);
});

it("tells a warning once, and a changed one again", () => {
	const tracker = warningTracker();
	let ticket = 0;
	const observe = (warning: string | null) => tracker.observe(++ticket, body("on_track", 1, warning)).length;
	assert.deepEqual(["a", "a", null, "a", "b"].map(observe), [1, 0, 0, 0, 1]);
});
