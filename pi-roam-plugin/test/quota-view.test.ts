// What the Quota meters say.

import assert from "node:assert/strict";
import { it } from "node:test";
import { formatSpan, paceOf, upstreamViews, windowName } from "../quota-view.ts";

it("names windows", () => {
	assert.deepEqual(["5h", "7d_fable", "monthly"].map(windowName), ["5-hour", "7-day · Fable", "Monthly"]);
});

it("compares a window with an even pace", () => {
	assert.deepEqual(paceOf({ used: 50, pace: 30 }), { kind: "over", points: 20 });
	assert.deepEqual(paceOf({ used: 30, pace: 50 }), { kind: "under", points: 20 });
	assert.deepEqual(paceOf({ used: 30.5, pace: 30 }), { kind: "on" });
	assert.equal(paceOf({ used: 30, pace: null }), undefined);
});

it("writes spans", () => {
	assert.deepEqual([20_000, 6 * 3_600_000 + 60_000, 90_000_000, 86_400_000].map(formatSpan), [
		"1m",
		"6h 1m",
		"1d 1h",
		"1d",
	]);
});

it("leaves out what Sextant doesn't say", () => {
	const window = {
		utilization: 0,
		resets_at: null,
		stale: false,
		projected_exhaustion: null,
		verdict: null,
		confidence: null,
	};
	assert.deepEqual(upstreamViews({ upstreams: { claude: { last_error: null, windows: { "5h": window } } } }), [
		{
			name: "Claude",
			warning: null,
			error: null,
			windows: [
				{
					name: "5-hour",
					used: 0,
					pace: null,
					verdict: null,
					resetsAt: null,
					runsOutAt: null,
					projected: null,
					stale: false,
				},
			],
		},
	]);
});
