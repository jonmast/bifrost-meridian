// The provider's Settings in a real page: Quota's meters and today's traffic from a stub Sextant, and Refresh models. A
// full page, as a component's page can't load the plugin from this folder (see `cache-copy.ts`).

import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { makeThing, Things } from "@earendil-works/pi-roam/v1/server";
import { BROWSER_SKIP, DESKTOP, type OpenedPage, openPage, owner, SHOTS } from "@earendil-works/pi-roam/v1/testing";
import { GatewayKind } from "../contract.ts";
import { pluginCopy } from "./cache-copy.ts";

const inHours = (hours: number) => new Date(Date.now() + hours * 3_600_000 + 30_000).toISOString();
const window = (utilization: number, elapsed: number, verdict: string, projected: number, resets: number) => ({
	utilization,
	elapsed_fraction: elapsed,
	verdict,
	confidence: "high",
	projected_used_percent: projected,
	resets_at: inHours(resets),
	projected_exhaustion: verdict === "will_exhaust" ? inHours(resets / 2) : null,
	stale: false,
});
const model = (name: string, tokens: number) => ({ model: name, tokens, calls: 10 });
const quota = {
	fresh: true,
	upstreams: {
		claude: {
			last_error: null,
			warning: "Claude login expires in 3 days",
			windows: { "5h": window(72, 0.4, "will_exhaust", 180, 3), "7d_fable": window(48, 0.5, "tight", 94, 84) },
		},
		copilot: { last_error: null, windows: { premium: window(83, 0.97, "on_track", 86, 20) } },
	},
};
const usage = {
	totals: { calls: 15_000, failures: 471, total_tokens: 1.6e9, input_tokens: 100, cache_read_tokens: 96 },
	last_30m: { rpm: 5, tpm: 6300 },
	top_models: [model("claude-opus-5-5", 1.2e9), model("", 0), model("claude-haiku-5-5", 1e8)],
};
const sextant = createServer((request, response) => {
	response.end(JSON.stringify(request.url === "/v1/usage/summary" ? usage : quota));
});
const gateway = createServer((_request, response) => {
	response.end(JSON.stringify({ data: [{ id: "anthropic/claude-sonnet-4-6" }] }));
});

let page: OpenedPage;
let copy: Awaited<ReturnType<typeof pluginCopy>>;
before(async () => {
	if (BROWSER_SKIP) return;
	const urls: string[] = [];
	for (const server of [sextant, gateway]) {
		await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
		urls.push(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
	}
	process.env.PI_ROAM_BIFROST_QUOTA = urls[0];
	process.env.PI_ROAM_BIFROST_GATEWAY = urls[1];
	process.env.PI_ROAM_BIFROST_MODELS_DEV = `${urls[1]}/api.json`;
	process.env.BIFROST_API_KEY = "vk";
	copy = await pluginCopy();
});
after(async () => {
	await page?.close(context);
	await copy?.remove();
	sextant.close();
	gateway.close();
});

it("shows Quota and Refresh models in the provider's Settings", { skip: BROWSER_SKIP }, async () => {
	page = await openPage({ plugins: [copy.root], as: owner, viewport: DESKTOP }, context);
	const { browser, server, as } = page;
	const path = await server.host.root(async (ctx) => {
		const things = await ctx.get(Things, {});
		const workspace = await things.pi({}, ctx);
		const by = { kind: "person", person: as.person } as const;
		const { thing } = await makeThing(things, GatewayKind, { workspace, name: "Bifrost", input: {}, by }, ctx);
		return `/at/w/${workspace}/t/${thing}/settings`;
	}, context);
	await page.open(path);
	const section = `document.querySelector("[data-bifrost-quota-settings]")`;
	await browser.wait(`${section}?.querySelector("[data-bifrost-quota-today]") != null`);
	const text = await browser.evaluate<string>(`${section}.innerText`);
	for (const words of [
		"Claude login expires in 3 days",
		"72% used",
		"Will run out",
		"Runs out in 1h 30m · 32 points over pace · about 180% at reset",
		"14 points under pace",
		"Resets in 20h",
		"claude-opus-5-5",
		"1.6B",
	]) {
		assert.ok(text.includes(words), `${words} in: ${text}`);
	}
	assert.ok(await browser.evaluate(`document.body.innerText.includes("Refresh models")`));
	await browser.screenshot(`${SHOTS}quota-settings.png`);
	await browser.colorScheme("dark");
	await browser.screenshot(`${SHOTS}quota-settings-dark.png`);
	await browser.size({ width: 390, height: 1200, phone: true });
	await browser.screenshot(`${SHOTS}quota-settings-phone.png`);
	const overflow = await browser.evaluate(`${section}.scrollWidth > ${section}.clientWidth`);
	assert.equal(overflow, false);
});
