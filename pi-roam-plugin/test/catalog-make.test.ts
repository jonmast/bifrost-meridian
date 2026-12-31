// Making a gateway with a finished sign-in lists its models at once, over the real Auth and Secrets.

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, defineFacet } from "@earendil-works/pi-roam/v1";
import { CredentialSignIn, flowOf } from "@earendil-works/pi-roam/v1/auth";
import { ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { Secrets } from "@earendil-works/pi-roam/v1/server/secrets";
import {
	builtInPlugin,
	type KindServer,
	kindServer,
	pluginFacet,
	serveConfigFiles,
	standInConfig,
} from "@earendil-works/pi-roam/v1/testing";
import { GatewayKind } from "../contract.ts";
import { bifrostPlugin } from "../plugin.ts";
import gatewayServer from "../server.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

it("lists a new gateway's models as soon as it is made with a sign-in", async () => {
	const gateway = createServer((request, response) => {
		response.end(JSON.stringify(request.url === "/v1/models" ? { data: [{ id: "opencode-go/kimi-k3" }] } : {}));
	});
	await new Promise<void>((done) => gateway.listen(0, "127.0.0.1", done));
	const url = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`;
	process.env.PI_ROAM_BIFROST_GATEWAY = url;
	process.env.PI_ROAM_BIFROST_MODELS_DEV = `${url}/api.json`;
	delete process.env.BIFROST_API_KEY;

	const dir = await mkdtemp(join(tmpdir(), "bifrost-test-"));
	await mkdir(join(dir, "data"), { mode: 0o700 });
	let k: KindServer<typeof GatewayKind> | undefined;
	const runtime = defineFacet((host) => {
		serveConfigFiles(host);
		host.serve(ServerRuntime, {
			compose: () =>
				({
					machine: { user: "ann", hostname: "test" },
					home: "/",
					config: standInConfig(),
					dataDir: join(dir, "data"),
					modelCatalogOrigin: null,
					runner: async () => undefined,
					get host() {
						return k!.host;
					},
				}) as unknown as ServerRuntime,
		});
	});
	k = await kindServer({ name: bifrostPlugin.name, root: ROOT, server: gatewayServer }, GatewayKind, context, [
		{ name: "pi.server", facet: runtime },
		await pluginFacet(builtInPlugin("secrets"), "server", context),
		await pluginFacet(builtInPlugin("auth"), "server", context),
	]);
	try {
		const ann = await k.person("Ann");
		// The vault is seeded after the start.
		const scratch = await k.thingIn(k.pi, "Scratch");
		for (let ready = false; !ready; ) {
			ready = await k.host
				.root(async (ctx) => {
					await (await ctx.get(Secrets, {})).put({ thing: scratch, value: Buffer.from("x") }, ctx);
					return true;
				}, context)
				.catch(() => false);
			if (!ready) await new Promise((done) => setTimeout(done, 20));
		}

		const attempt = await k.host.root(
			async (ctx) => {
				const signIn = await ctx.get(CredentialSignIn, {});
				const followed = await signIn.attempt!.watch(ctx);
				const id = await signIn.start({ flow: flowOf(GatewayKind), method: "api_key" }, ctx);
				let answered = false;
				for (let i = 0; i < 500; i++) {
					const now = signIn.attempt!.value as { status: string; prompt?: { prompt: string } } | null;
					if (now?.status === "done") break;
					if (now?.prompt && !answered) {
						answered = true;
						await signIn.answer({ prompt: now.prompt.prompt as never, value: "vk" }, ctx);
					}
					await new Promise((done) => setTimeout(done, 10));
				}
				await followed.stop();
				return id;
			},
			context,
			{ principal: ann },
		);
		const thing = (await k.things.make(
			{
				kind: GatewayKind.name,
				name: "Gateway",
				workspace: k.pi,
				input: { attempt },
				by: { kind: "person", person: ann.person },
			},
			context,
		)) as never;
		await k.role(k.pi, thing, { kind: "person", person: ann.person }, "viewer");
		await k.holding(ann, k.pi, thing, async (ref) => {
			for (let i = 0; i < 200 && ref.modelsRefreshedAt?.value.kind !== "refreshed"; i++) {
				await new Promise((done) => setTimeout(done, 20));
			}
			assert.equal(ref.modelsRefreshedAt?.value.kind, "refreshed");
		});
	} finally {
		await k.close();
		gateway.close();
		await rm(dir, { recursive: true, force: true });
	}
});
