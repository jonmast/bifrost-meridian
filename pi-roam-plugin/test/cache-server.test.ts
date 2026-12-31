// The server's read of a session's cache view against a stub Sextant.

import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { owner, person, TEST_MODEL_PROVIDER, testHarness, testServer } from "@earendil-works/pi-roam/v1/testing";
import { SessionCacheRemote } from "../cache-contract.ts";
import { getSessionCache } from "../cache-sextant.ts";
import { quotaURL } from "../quota-url.ts";
import { pluginCopy } from "./cache-copy.ts";

const body = {
	cache_expiry: { expires_at: null, ttl_seconds: 3600, ttl_source: "write", expired: false },
	last_request: {
		at: "x",
		ended_at: "2026-01-01T12:00:00Z",
		classification: "miss",
		miss_cause: "expired",
		cache_write_tokens: 5,
	},
};
/** What the stub answers each session: a status, 200 with `body`. */
let status = 200;
const paths: string[] = [];
const sextant = createServer((request, response) => {
	paths.push(request.url ?? "");
	response.writeHead(status, { "content-type": "application/json" });
	response.end(JSON.stringify(status === 200 ? body : {}));
});
let url: string;
before(async () => {
	await new Promise<void>((done) => sextant.listen(0, "127.0.0.1", done));
	url = `http://127.0.0.1:${(sextant.address() as AddressInfo).port}`;
	process.env.PI_ROAM_BIFROST_QUOTA = `${url}/`;
});
after(() => sextant.close());

const trimmed = {
	cache_expiry: { ttl_seconds: 3600, ttl_source: "write" },
	last_request: {
		ended_at: "2026-01-01T12:00:00Z",
		classification: "miss",
		miss_cause: "expired",
		cache_write_tokens: 5,
	},
};

it("reads a session's view, null for one Sextant doesn't know, and rejects when it can't say", async () => {
	const read = (session: string) => getSessionCache({ quotaURL: url, session, signal: AbortSignal.timeout(5000) });
	status = 200;
	assert.deepEqual(await read("a/b"), trimmed);
	assert.equal(paths.at(-1), "/v1/cache/a%2Fb");
	status = 404;
	assert.equal(await read("a"), null);
	status = 503;
	await assert.rejects(read("a"), /HTTP 503/);
});

it("takes the Sextant address from the environment, the option, then the default", () => {
	assert.equal(quotaURL(), url);
	const env = process.env.PI_ROAM_BIFROST_QUOTA;
	delete process.env.PI_ROAM_BIFROST_QUOTA;
	assert.equal(quotaURL("http://sextant/"), "http://sextant");
	assert.equal(quotaURL(), "https://quota.homelab.jonmast.com");
	process.env.PI_ROAM_BIFROST_QUOTA = env;
});

it("serves the session's view to a person let in on it, and to nobody else", async () => {
	const copy = await pluginCopy();
	const server = await testServer({ plugins: [copy.root, TEST_MODEL_PROVIDER] }, context);
	const harness = await testHarness(server, { plugins: [copy.root] }, context);
	try {
		const read = async (principal: Awaited<ReturnType<typeof owner>>) =>
			server.host.root(
				async (ctx) => {
					const ref = await ctx.get(SessionCacheRemote, { session: harness.session }, { readyTimeout: 5000 });
					return ref.fetch?.({}, ctx);
				},
				context,
				{ principal },
			);
		const me = await owner(server, context);
		status = 200;
		assert.deepEqual(await read(me), { reached: true, cache: trimmed });
		assert.equal(paths.at(-1), `/v1/cache/${harness.session}`);
		status = 503;
		assert.deepEqual(await read(me), { reached: false, cache: null });
		const outsider = await person(server, { name: "Outsider" }, context);
		await assert.rejects(read(outsider));
	} finally {
		await harness.close(context);
		await server.close(context);
		await copy.remove();
	}
});
