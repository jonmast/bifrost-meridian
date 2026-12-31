// The gateway kind lists what the Gateway lists, and answers its definitions.

import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { kindServer } from "@earendil-works/pi-roam/v1/testing";
import { GatewayKind } from "../contract.ts";
import { bifrostPlugin } from "../plugin.ts";
import gatewayServer from "../server.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

const gateway = createServer((request, response) => {
	response.end(JSON.stringify(request.url === "/v1/models" ? { data: [{ id: "opencode-go/kimi-k3" }] } : {}));
});
before(async () => {
	await new Promise<void>((done) => gateway.listen(0, "127.0.0.1", done));
	const url = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`;
	process.env.PI_ROAM_BIFROST_GATEWAY = url;
	process.env.PI_ROAM_BIFROST_MODELS_DEV = `${url}/api.json`;
	process.env.BIFROST_API_KEY = "vk";
});
after(() => gateway.close());

it("serves the discovered models and their refresh time", async () => {
	const k = await kindServer({ name: bifrostPlugin.name, root: ROOT, server: gatewayServer }, GatewayKind, context);
	try {
		const ann = await k.person("Ann");
		const thing = await k.thingIn(k.pi);
		await k.role(k.pi, thing, { kind: "person", person: ann.person }, "viewer");
		await k.holding(ann, k.pi, thing, async (ref) => {
			for (let i = 0; i < 1500 && ref.modelsRefreshedAt?.value.kind !== "refreshed"; i++) {
				await new Promise((done) => setTimeout(done, 20));
			}
			assert.equal(ref.modelsRefreshedAt?.value.kind, "refreshed");
			assert.equal(ref.info?.value.catalog.kind, "listed");
		});
	} finally {
		await k.close();
	}
});
