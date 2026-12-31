// The live catalog against a fake Gateway and models.dev.

import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, it } from "node:test";
import { BACKGROUND_CONTEXT as context, withCancel } from "@earendil-works/pi-roam/v1";
import { loadProvider } from "@earendil-works/pi-roam/v1/server";
import { modelInfo } from "@earendil-works/pi-roam/v1/server/providers";
import type { GatewayKey } from "../catalog.ts";
import { type CatalogSources, jittered, type Listing, LiveCatalog } from "../catalog-live.ts";

let gatewayUp = true;
let metadataUp = true;
let listed = 0;
/** Set to hold the Gateway's answers back until it resolves. */
let held: Promise<void> | undefined;
const machines: [string, string | string[] | undefined][] = [];
let url = "";
const server = createServer(async (request, response) => {
	const models = request.url === "/v1/models";
	if (models) {
		listed++;
		await held;
	}
	if (!(models ? gatewayUp : metadataUp)) return void response.writeHead(503).end("down");
	if (models) assert.equal(request.headers.authorization, "Bearer vk");
	// The machine's name goes to the Gateway only.
	machines.push([request.url!, request.headers["x-bifrost-machine"]]);
	const ids = ["anthropic/claude-sonnet-4-6", "opencode-go/kimi-k3", "github-copilot/gpt-x", "other/model"];
	response.end(
		JSON.stringify(
			models
				? { data: ids.map((id) => ({ id })) }
				: {
						"github-copilot": {
							models: {
								"gpt-x": {
									name: "GPT X",
									reasoning: true,
									reasoning_options: [{ type: "effort", values: ["low", "high"] }],
									limit: { context: 1000, output: 100 },
									cost: { input: 1, output: 2, cache_read: 0.5 },
								},
							},
						},
					},
		),
	);
});
before(async () => {
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());
beforeEach(() => {
	gatewayUp = true;
	metadataUp = true;
	held = undefined;
	listed = 0;
});

function catalog(
	stored: { cache: string | null },
	logs: string[] = [],
	key: GatewayKey | null = { apiKey: "vk" },
	recentMs?: number,
) {
	const published: Listing[] = [];
	const sources: CatalogSources = {
		refreshMs: async () => undefined,
		key: async () => key,
		load: async () => stored.cache,
		save: async (cache) => {
			stored.cache = cache;
		},
		anthropic: async () => (await loadProvider("anthropic"))!.getModels(),
		publish: (listing) => published.push(listing),
		log: (line) => logs.push(line),
	};
	const settings = {
		gatewayURL: url,
		metadataURL: `${url}/api.json`,
		startupJitterMs: 0,
		...(recentMs === undefined ? {} : { recentMs }),
	};
	return { live: new LiveCatalog(settings, sources), published };
}

const byId = (listing: Listing) => new Map(listing.models.map((model) => [model.id, model]));

it("lists each Upstream's models with its API, base URL and metadata", async () => {
	const { live } = catalog({ cache: null });
	await live.check(context);
	const models = byId(live.listing);
	assert.deepEqual([...models.keys()].sort(), [
		"anthropic/claude-sonnet-4-6",
		"github-copilot/gpt-x",
		"opencode-go/kimi-k3",
	]);
	const claude = models.get("anthropic/claude-sonnet-4-6")!;
	assert.equal(claude.api, "anthropic-messages");
	assert.equal(claude.baseUrl, `${url}/anthropic_passthrough`);
	// Unknown to models.dev here: Pi Roam's own catalog describes it.
	assert.equal(claude.reasoning, true);
	assert.ok(claude.cost.input > 0);
	assert.ok(modelInfo(claude).thinkingLevels.includes("high"));
	const copilot = models.get("github-copilot/gpt-x")!;
	assert.equal(copilot.api, "openai-completions");
	assert.equal(copilot.baseUrl, `${url}/v1`);
	assert.equal(copilot.name, "GPT X (Copilot)");
	assert.equal(copilot.contextWindow, 1000);
	assert.deepEqual(copilot.cost, { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0 });
	assert.deepEqual(
		modelInfo(copilot).thinkingLevels.filter((level) => level !== "off"),
		["low", "high"],
	);
	// The static Go table stands in for models.dev.
	assert.deepEqual(
		modelInfo(models.get("opencode-go/kimi-k3")!).thinkingLevels.filter((level) => level !== "off"),
		["max"],
	);
});

it("serves the cache while the Gateway is down, logging the outage and the recovery once", async () => {
	const stored = { cache: null as string | null };
	await catalog(stored).live.check(context);
	const logs: string[] = [];
	const { live } = catalog(stored, logs);
	gatewayUp = false;
	await live.restore(context);
	await live.check(context);
	await live.check(context);
	assert.equal(live.listing.models.length, 3);
	assert.match(live.listing.error!, /HTTP 503/);
	assert.equal(logs.length, 1);
	gatewayUp = true;
	await live.check(context);
	await live.check(context);
	assert.equal(live.listing.error, null);
	assert.deepEqual(logs.slice(1), ["bifrost: model discovery recovered"]);
});

it("keeps metadata through a models.dev outage, and lists models without any", async () => {
	const stored = { cache: null as string | null };
	const { live } = catalog(stored);
	await live.check(context);
	metadataUp = false;
	await live.check(context);
	assert.equal(byId(live.listing).get("github-copilot/gpt-x")?.contextWindow, 1000);
	const cold = catalog({ cache: null }).live;
	await cold.check(context);
	assert.equal(byId(cold.listing).get("github-copilot/gpt-x")?.contextWindow, 128_000);
});

it("asks nothing without a key", async () => {
	const { live } = catalog({ cache: null }, [], null);
	await live.check(context);
	assert.deepEqual(live.listing, { models: [], checkedAt: 0, error: null });
});

it("names the machine to the Gateway, not to models.dev", async () => {
	machines.length = 0;
	await catalog({ cache: null }, [], { apiKey: "vk", machine: "laptop" }).live.check(context);
	assert.deepEqual(Object.fromEntries(machines), { "/v1/models": "laptop", "/api.json": undefined });
	machines.length = 0;
	await catalog({ cache: null }).live.check(context);
	assert.equal(Object.fromEntries(machines)["/v1/models"], undefined);
});

it("keeps a shared check going when the caller that started it gives up", async () => {
	const answer = Promise.withResolvers<void>();
	held = answer.promise;
	const { live } = catalog({ cache: null });
	const { context: cancelled, cancel } = withCancel(context);
	const first = live.check(cancelled);
	const second = live.check(context);
	cancel();
	await assert.rejects(first);
	answer.resolve();
	await second;
	assert.equal(live.listing.models.length, 3);
	assert.equal(listed, 1);
});

/** Waits until `done`, at most two seconds. */
async function until(done: () => boolean) {
	for (let i = 0; i < 200 && !done(); i++) await new Promise((next) => setTimeout(next, 10));
}

/** `live`'s schedule running, past its first check. */
async function started(live: LiveCatalog) {
	const { context: running, cancel } = withCancel(context);
	await live.restore(running);
	const run = live.run(running).catch(() => {});
	await until(() => live.listing.checkedAt > 0);
	return async () => {
		cancel();
		await run;
	};
}

it("checks once when sessions start together on an open catalog", async () => {
	const { live } = catalog({ cache: null }, [], { apiKey: "vk" }, 0);
	const stop = await started(live);
	for (let i = 0; i < 5; i++) live.sessionStarted();
	await until(() => listed === 2);
	await new Promise((next) => setTimeout(next, 50));
	assert.equal(listed, 2);
	await stop();
});

it("asks nothing for a session starting just after a check", async () => {
	const { live } = catalog({ cache: null });
	const stop = await started(live);
	live.sessionStarted();
	await new Promise((next) => setTimeout(next, 50));
	assert.equal(listed, 1);
	await stop();
});

it("checks again after a key that changed during a check", async () => {
	const answer = Promise.withResolvers<void>();
	held = answer.promise;
	const { live } = catalog({ cache: null });
	const starting = started(live);
	await until(() => listed === 1);
	live.wake();
	answer.resolve();
	const stop = await starting;
	await until(() => listed === 2);
	assert.equal(listed, 2);
	await stop();
});

it("jitters by at most 10%", () => {
	for (let i = 0; i < 100; i++) assert.ok(Math.abs(jittered(1000) - 1000) <= 100);
});
