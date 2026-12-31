// Server-side test for the Bifrost Gateway kind.

import assert from "node:assert/strict";
import { afterEach, beforeEach, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { type KindServer, kindServer } from "@earendil-works/pi-roam/v1/testing";
import { GatewayKind } from "../contract.ts";
import { bifrostPlugin } from "../plugin.ts";
import gatewayServer from "../server.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

let k: KindServer<typeof GatewayKind>;
beforeEach(async () => {
	k = await kindServer({ name: bifrostPlugin.name, root: ROOT, server: gatewayServer }, GatewayKind, context);
});
afterEach(() => k.close());

it("serves info and models for a viewer", async () => {
	const ann = await k.person("Ann");
	const thing = await k.thingIn(k.pi);
	await k.role(k.pi, thing, { kind: "person", person: ann.person }, "viewer");
	await k.holding(ann, k.pi, thing, async (ref) => {
		const info = ref.info?.value;
		assert.ok(info !== undefined, "info not served");
		assert.equal(info.providerType, "anthropic");
		assert.equal(info.providerName, "Bifrost Gateway");
		assert.equal(info.method, "api_key");
		// No credential and no BIFROST_API_KEY.
		assert.equal(info.status, process.env.BIFROST_API_KEY ? "signedIn" : "signInAgain");
		// Never refreshed: nobody has signed in.
		assert.equal(ref.modelsRefreshedAt?.value.kind, "never");
	});
});
