// The cache status in a real page, on a real server: a session's reply through a stub Gateway, its TTL and Cache Miss
// from a stub Sextant.

import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { makeThing, Things } from "@earendil-works/pi-roam/v1/server";
import { BROWSER_SKIP, DESKTOP, type OpenedPage, openPage, owner, SHOTS } from "@earendil-works/pi-roam/v1/testing";
import { GatewayKind } from "../contract.ts";
import { pluginCopy } from "./cache-copy.ts";

/** The TTL the stub Sextant gives; `undefined` while it doesn't know the session. */
let ttl: number | undefined;
/** The cache reads Sextant was sent. */
const reads: string[] = [];

const events = (model: string) =>
	[
		[
			"message_start",
			{
				message: {
					id: "m",
					type: "message",
					role: "assistant",
					model,
					content: [],
					usage: {
						input_tokens: 5,
						output_tokens: 1,
						cache_read_input_tokens: 0,
						cache_creation_input_tokens: 900,
					},
				},
			},
		],
		["content_block_start", { index: 0, content_block: { type: "text", text: "" } }],
		["content_block_delta", { index: 0, delta: { type: "text_delta", text: "Hello." } }],
		["content_block_stop", { index: 0 }],
		["message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } }],
		["message_stop", {}],
	]
		.map(([type, data]) => `event: ${type}\ndata: ${JSON.stringify({ type, ...(data as object) })}\n\n`)
		.join("");

const gateway = createServer((request, response) => {
	if (request.url?.startsWith("/anthropic_passthrough/v1/messages")) {
		request.resume();
		response.writeHead(200, { "content-type": "text/event-stream" });
		response.end(events("claude-sonnet-4-6"));
		return;
	}
	response.end(JSON.stringify(request.url === "/v1/models" ? { data: [{ id: "anthropic/claude-sonnet-4-6" }] } : {}));
});
const sextant = createServer((request, response) => {
	// The Quota poller asks the same Sextant.
	if (!request.url?.startsWith("/v1/cache/")) {
		response.writeHead(404).end();
		return;
	}
	reads.push(request.url);
	if (ttl === undefined) {
		response.writeHead(404).end();
		return;
	}
	response.end(
		JSON.stringify({
			cache_expiry: { ttl_seconds: ttl, ttl_source: "write" },
			last_request: {
				ended_at: new Date(Date.now() - 1000).toISOString(),
				classification: "miss",
				miss_cause: "expired",
				cache_write_tokens: 84_000,
			},
		}),
	);
});

const listen = async (server: Server) => {
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

let page: OpenedPage;
let copy: Awaited<ReturnType<typeof pluginCopy>>;
before(async () => {
	if (BROWSER_SKIP) return;
	const url = await listen(gateway);
	process.env.PI_ROAM_BIFROST_GATEWAY = url;
	process.env.PI_ROAM_BIFROST_MODELS_DEV = `${url}/api.json`;
	process.env.PI_ROAM_BIFROST_QUOTA = await listen(sextant);
	process.env.BIFROST_API_KEY = "vk";
	copy = await pluginCopy();
});
after(async () => {
	await page?.close(context);
	await copy?.remove();
	gateway.close();
	sextant.close();
});

it("shows the session's cache status in the title bar", { skip: BROWSER_SKIP }, async () => {
	page = await openPage({ plugins: [copy.root], as: owner, viewport: DESKTOP }, context);
	const { browser, server, as } = page;
	await server.host.root(async (ctx) => {
		const things = await ctx.get(Things, {});
		const workspace = await things.pi({}, ctx);
		await makeThing(
			things,
			GatewayKind,
			{ workspace, name: "Bifrost", input: {}, by: { kind: "person", person: as.person } },
			ctx,
		);
	}, context);
	await page.open("/");
	await browser.wait(`document.body.innerText.includes("Coding")`);
	await browser.click(`[data-app-tile="coding"]`);
	await browser.wait(
		`document.querySelector("[data-composer-field] [contenteditable], [data-composer-field] textarea") !== null`,
	);
	await browser.settled("[data-composer-field]");
	await browser.screenshot(`${SHOTS}cache-home.png`);
	await browser.type("[data-composer-field] [contenteditable], [data-composer-field] textarea", "Say hello");
	await browser.enter();
	// Sextant doesn't know the session yet: the count runs from the reply over an unknown TTL, and ticks.
	const status = `document.querySelector("[data-bifrost-cache]")`;
	await browser.wait(`${status}?.getAttribute("data-bifrost-cache") === "unknown"`);
	await browser.wait(`${status}.textContent === "cache 2s / ?"`);
	assert.equal(reads.length, 1);
	assert.match(reads[0] ?? "", /^\/v1\/cache\/[0-9a-f-]{36}$/);

	// Read again 35s after the reply. Sextant is late, so that read finds nothing either and another follows.
	while (reads.length < 2) await new Promise((done) => setTimeout(done, 250));
	assert.equal(await browser.evaluate(`${status}.getAttribute("data-bifrost-cache")`), "unknown");
	ttl = 3600;
	await browser.wait(`${status}.getAttribute("data-bifrost-cache") === "warm"`);
	assert.equal(reads.length, 3);
	await browser.wait(`${status}.textContent.endsWith("/ 1h · miss Expired 84k")`);
	await browser.screenshot(`${SHOTS}cache-session.png`);

	// A resumed session starts from its newest reply: long past a 10s TTL, it is Cold and struck through.
	ttl = 10;
	await browser.reload();
	await browser.wait(`${status}?.getAttribute("data-bifrost-cache") === "cold"`);
	const line = await browser.evaluate(`getComputedStyle(${status}.firstElementChild).textDecorationLine`);
	assert.equal(line, "line-through");
	await browser.screenshot(`${SHOTS}cache-cold.png`);
});
