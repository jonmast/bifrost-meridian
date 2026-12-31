// The Quota watcher as the page and a session's worker reach it: one object per Pi, served by the server (only it talks
// to Sextant). It polls while anyone holds it: a session on screen, or an open Settings section.

import { arr, bool, int, lit, method, nul, num, obj, oneOf, Server, str, union } from "@earendil-works/pi-roam/v1";
import { bifrostPlugin } from "./plugin.ts";

const maybeNum = union([nul(), num()]);
const maybeStr = union([nul(), str()]);

/** `UpstreamView` and `UsageView` of `quota-view.ts`. */
const Upstream = obj({
	name: str(),
	warning: maybeStr,
	error: maybeStr,
	windows: arr(
		obj({
			name: str(),
			used: maybeNum,
			pace: maybeNum,
			verdict: maybeStr,
			resetsAt: maybeNum,
			runsOutAt: maybeNum,
			projected: maybeNum,
			stale: bool(),
		}),
	),
});
const Usage = obj({
	calls: num(),
	failed: num(),
	tokens: num(),
	cached: maybeNum,
	models: arr(obj({ name: str(), calls: num(), tokens: num(), cached: maybeNum })),
});

/** `QuotaView` of `quota-monitor.ts`. */
export const QuotaStatus = obj({
	last: union([nul(), obj({ upstreams: arr(Upstream), at: int() })]),
	usage: union([nul(), Usage]),
	failed: bool(),
	notices: arr(obj({ id: int(), severity: oneOf("info", "warning", "error"), text: str() })),
});

export const QuotaRemote = bifrostPlugin.remote("quota", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	state: { status: QuotaStatus },
	methods: {
		report: method(obj({}), union([obj({ ok: lit(true), report: str() }), obj({ ok: lit(false), error: str() })])),
		dismiss: method(obj({ id: int() }), nul()),
	},
	ticks: { read: { gives: ["status", "report", "dismiss"] } },
});
