// The refresh of a Pocket ID login's rotating tokens, over a store and a Pocket ID in memory.

import assert from "node:assert/strict";
import { it } from "node:test";
import { LoginRefusedError, type PocketIDTokens } from "../pocket-id.ts";
import { type LoginStore, pocketIDRefresher } from "../pocket-id-refresh.ts";

const login = (n: number, expiresIn = 60_000): PocketIDTokens => ({
	access: `access-${n}`,
	refresh: `refresh-${n}`,
	expires: Date.now() + expiresIn,
});

/** A store of one login, and a Pocket ID that rotates it and refuses a spent refresh token. */
function world() {
	const state = { stored: login(1), valid: "refresh-1", exchanges: 0, saveFails: false, failures: 0 };
	const store: LoginStore = {
		load: async () => state.stored,
		save: async (tokens) => {
			if (state.saveFails) throw new Error("vault locked");
			state.stored = tokens;
		},
		exchange: async (refresh) => {
			await new Promise((resolve) => setImmediate(resolve));
			if (refresh !== state.valid) throw new LoginRefusedError("spent");
			const next = login(++state.exchanges + 1, 3_600_000);
			state.valid = next.refresh;
			return next;
		},
		saveFailed: () => void state.failures++,
	};
	return { state, store };
}

it("makes one exchange for concurrent calls", async () => {
	const { state, store } = world();
	const refresher = pocketIDRefresher();
	const answers = await Promise.all([1, 2, 3].map(() => refresher.access("a", store)));
	assert.deepEqual(answers, ["access-2", "access-2", "access-2"]);
	assert.equal(state.exchanges, 1);
});

it("never exchanges a refresh token read before the last flight ended", async () => {
	const { state, store } = world();
	const refresher = pocketIDRefresher();
	await refresher.access("a", store);
	// A caller that arrives late reads the rotation, so it has nothing to exchange.
	assert.equal(await refresher.access("a", store), "access-2");
	assert.equal(state.exchanges, 1);
});

it("serves and keeps a rotation whose save failed, and saves it at the next call", async () => {
	const { state, store } = world();
	const refresher = pocketIDRefresher();
	state.saveFails = true;
	assert.equal(await refresher.access("a", store), "access-2");
	assert.equal(await refresher.access("a", store), "access-2");
	assert.equal(state.exchanges, 1);
	assert.equal(state.failures, 2);
	assert.equal(state.stored.refresh, "refresh-1");
	state.saveFails = false;
	assert.equal(await refresher.access("a", store), "access-2");
	assert.equal(state.stored.refresh, "refresh-2");
});

it("exchanges the unsaved refresh token, not the stored one, once the kept rotation expires", async () => {
	const { state, store } = world();
	const refresher = pocketIDRefresher();
	state.saveFails = true;
	const exchange = store.exchange;
	store.exchange = async (refresh) => ({ ...(await exchange(refresh)), expires: Date.now() + 1000 });
	await refresher.access("a", store);
	assert.equal(await refresher.access("a", store), "access-3");
});

it("serves a still valid token while Pocket ID is out of reach, not an expired one", async () => {
	const { state, store } = world();
	const refresher = pocketIDRefresher();
	store.exchange = async () => {
		throw new TypeError("fetch failed");
	};
	assert.equal(await refresher.access("a", store), "access-1");
	state.stored = login(1, -1);
	await assert.rejects(refresher.access("a", store), TypeError);
});

it("passes on a refusal, and keeps logins apart", async () => {
	const { state, store } = world();
	const refresher = pocketIDRefresher();
	state.valid = "revoked";
	const old = refresher.access("a", store);
	const fresh = world();
	fresh.state.stored = login(9, 3_600_000);
	assert.equal(await refresher.access("b", fresh.store), "access-9");
	await assert.rejects(old, LoginRefusedError);
});
