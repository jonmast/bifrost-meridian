// The `quota` tool and the server's poller against a stub Sextant.

import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { owner, TEST_MODEL_PROVIDER, testHarness, testServer } from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { QuotaRemote } from "../quota-contract.ts";
import { quotaMonitor } from "../quota-monitor.ts";
import { pluginCopy } from "./cache-copy.ts";

/** What the stub serves: the verdict, a warning, and whether it is down (all of it, or the usage summary only). */
let verdict = "on_track";
let warning: string | null = null;
let down = false;
let noUsage = false;
const requests: string[] = [];
const sextant = createServer((request, response) => {
	requests.push(`${request.method} ${request.url}`);
	const usage = request.url === "/v1/usage/summary";
	response.writeHead(down || (usage && noUsage) ? 503 : 200, { "content-type": "application/json" });
	const window = {
		utilization: 40,
		resets_at: null,
		stale: false,
		projected_exhaustion: null,
		verdict,
		confidence: null,
		projected_used_percent: verdict === "on_track" ? 50 : 120,
	};
	response.end(
		JSON.stringify(
			usage
				? {
						totals: { calls: 7, failures: 0, total_tokens: 10, input_tokens: 0, cache_read_tokens: 0 },
						last_30m: { rpm: 0, tpm: 0 },
						top_models: [],
					}
				: { upstreams: { claude: { last_error: null, warning, windows: { "5h": window } } }, fresh: true },
		),
	);
});
let url: string;
before(async () => {
	await new Promise<void>((done) => sextant.listen(0, "127.0.0.1", done));
	url = `http://127.0.0.1:${(sextant.address() as AddressInfo).port}`;
	process.env.PI_ROAM_BIFROST_QUOTA = url;
});
after(() => sextant.close());
beforeEach(() => {
	verdict = "on_track";
	warning = null;
	down = false;
	noUsage = false;
	requests.length = 0;
});

const until = async (done: () => boolean) => {
	for (let i = 0; i < 500 && !done(); i++) await sleep(10);
	assert.ok(done(), "timed out");
};

it("polls while run, tells changes and warnings once, keeps quiet in an outage, and stops", async () => {
	const monitor = quotaMonitor();
	const options = async () => ({ quotaURL: url, pollMs: 10, timeoutMs: 1000 });
	const stop = new AbortController();
	const running = monitor.run(options, stop.signal);
	await until(() => monitor.view().last !== null);
	assert.deepEqual(monitor.view().notices, []);

	verdict = "will_exhaust";
	warning = "login expires soon";
	await until(() => monitor.view().notices.length === 2);
	const told = monitor.view().notices;
	assert.deepEqual(
		told.map((n) => [n.severity, n.text]),
		[
			["error", "Quota: claude 5h: on_track → will_exhaust"],
			["warning", "Quota: claude: login expires soon"],
		],
	);
	for (const notice of told) monitor.dismiss(notice.id);

	down = true;
	await until(() => monitor.view().failed);
	assert.deepEqual(monitor.view().notices, []);
	down = false;
	await until(() => !monitor.view().failed);
	// The same verdict and warning are not told again.
	assert.deepEqual(monitor.view().notices, []);

	stop.abort();
	await running;
	const count = requests.length;
	await sleep(50);
	assert.equal(requests.length, count);
	// The poller only reads: refreshing is for a report.
	assert.ok(requests.every((request) => request === "GET /v1/quota"));
});

it("polls nothing with quotaPollMs 0", async () => {
	const monitor = quotaMonitor();
	await monitor.run(async () => ({ quotaURL: url, pollMs: 0, timeoutMs: 1000 }), new AbortController().signal);
	assert.deepEqual(requests, []);
});

/** A server and a session's worker running the plugin; `admin` is a device policy folder with its options. */
async function running(options: object | undefined, body: (t: Awaited<ReturnType<typeof start>>) => Promise<void>) {
	const admin = await mkdtemp(join(tmpdir(), "bifrost-admin-"));
	if (options) await writeFile(join(admin, "jonmast.bifrost.json"), JSON.stringify(options));
	const t = await start(admin);
	try {
		await body(t);
	} finally {
		await t.harness.close(context);
		await t.server.close(context);
		await t.copy.remove();
		await rm(admin, { recursive: true, force: true });
	}
}

async function start(admin: string) {
	const copy = await pluginCopy();
	const server = await testServer({ plugins: [copy.root, TEST_MODEL_PROVIDER], admin: { folder: admin } }, context);
	const harness = await testHarness(server, { plugins: [copy.root] }, context);
	return { copy, server, harness };
}

type Started = Awaited<ReturnType<typeof start>>;

/** Holds the watcher as a page does, for as long as `body` runs. */
const holding = async (t: Started, body: () => Promise<void>) =>
	t.server.host.root(
		async (ctx) => {
			await ctx.get(QuotaRemote, {}, { readyTimeout: 5000 });
			await body();
		},
		context,
		{ principal: await owner(t.server, context) },
	);

it("polls only while someone holds the watcher, at quotaPollMs", async () => {
	await running({ quotaPollMs: 20 }, async (t) => {
		await sleep(100);
		assert.deepEqual(requests, [], "nobody holds it");
		await holding(t, () => until(() => requests.length >= 3));
		// The object may linger a moment after its last holder.
		let count = -1;
		for (let i = 0; i < 100 && count !== requests.length; i++) {
			count = requests.length;
			await sleep(200);
		}
		assert.equal(requests.length, count, "polling stopped");
	});
});

it("does not poll a held watcher with quotaPollMs 0", async () => {
	await running({ quotaPollMs: 0 }, async (t) => {
		await holding(t, async () => void (await sleep(200)));
		assert.deepEqual(requests, []);
	});
});

it("answers the agent's quota tool, and reports an outage as an error", async () => {
	await running({ quotaPollMs: 0 }, async ({ harness }) => {
		const call = async () => {
			harness.respond([
				fauxAssistantMessage(
					[
						fauxToolCall("codemode", {
							code: "return await tools.jonmast__bifrost__gateway__quota({});",
						}),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage([fauxText("Done.")]),
			]);
			assert.equal((await harness.ask("How is Quota?", context)).status, "done");
			return harness.results().at(-1)!.text;
		};
		const report = await call();
		assert.match(report, /5h: 40% · on_track/);
		assert.match(report, /7 calls/);
		assert.deepEqual(requests.sort(), ["GET /v1/usage/summary", "POST /v1/quota/refresh"]);

		noUsage = true;
		const partial = await call();
		assert.match(partial, /5h: 40%/);
		assert.doesNotMatch(partial, /Today/);

		down = true;
		assert.match(await call(), /Telemetry Hub unavailable: GET \/v1\/quota: HTTP 503/);
	});
});
