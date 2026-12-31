// Sextant's per-Session cache view as the page reads it: the server fetches it (a browser may not reach Sextant, and
// CORS would refuse it), for a person let in on the session.

import {
	bool,
	int,
	method,
	nul,
	num,
	obj,
	oneOf,
	opt,
	Server,
	SessionId,
	type Static,
	str,
	union,
} from "@earendil-works/pi-roam/v1";
import { bifrostPlugin } from "./plugin.ts";

/** The fields of `GET /v1/cache/{session}` the status uses. */
export const SessionCache = obj({
	cache_expiry: obj({
		ttl_seconds: num(),
		/** `none`: the newest request used no cache; `unknown`: cache reads, but no write with a known TTL. */
		ttl_source: oneOf("write", "inherited", "none", "unknown"),
	}),
	last_request: obj({
		ended_at: str(),
		classification: oneOf("hit", "miss", "neutral"),
		miss_cause: opt(str()),
		cache_write_tokens: int({ min: 0 }),
	}),
});

export type SessionCache = Static<typeof SessionCache>;

/** `fetch`: what Sextant has for the session; `cache` is `null` for none, `reached` false when it couldn't say. */
export const SessionCacheRemote = bifrostPlugin.remote("session-cache", {
	version: 1,
	params: { session: SessionId },
	hostAddress: () => Server(),
	admission: obj({}),
	state: {},
	methods: { fetch: method(obj({}), obj({ reached: bool(), cache: union([nul(), SessionCache]) })) },
	ticks: { read: { gives: ["fetch"] } },
});
