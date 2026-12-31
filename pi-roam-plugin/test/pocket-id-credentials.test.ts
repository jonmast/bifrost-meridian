// The gateway's credential over the real Secrets: what a request gets, and what the status says. The kit's runtime has
// no data directory for the file vault's key, so the test serves the base's runtime itself.

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, it, mock } from "node:test";
import { fileURLToPath } from "node:url";
import {
	type Ctx,
	BACKGROUND_CONTEXT as context,
	defineFacet,
	type PiRoamPrincipal,
	type ThingId,
} from "@earendil-works/pi-roam/v1";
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
import { GatewayCredential, type StoredSecret } from "../pocket-id-credentials.ts";
import gatewayServer from "../server.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const ISSUER = "https://id.jonmast.com";

let k: KindServer<typeof GatewayKind>;
let thing: ThingId;
let dir: string;
/** The token endpoint. */
let token: (refresh: string) => Promise<Response>;
let exchanged: string[];

const rotation = (n: number) =>
	Response.json({ access_token: `access-${n}`, refresh_token: `refresh-${n}`, expires_in: 3600 });

beforeEach(async () => {
	exchanged = [];
	token = async () => rotation(2);
	mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
		if (String(input).endsWith("openid-configuration")) {
			return Response.json({ issuer: ISSUER, authorization_endpoint: ISSUER, token_endpoint: `${ISSUER}/token` });
		}
		if (String(input) !== `${ISSUER}/token`) return new Response("", { status: 503 });
		const refresh = new URLSearchParams(String(init?.body)).get("refresh_token")!;
		exchanged.push(refresh);
		return token(refresh);
	});
	dir = await mkdtemp(join(tmpdir(), "bifrost-test-"));
	await mkdir(join(dir, "data"), { mode: 0o700 });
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
						return k.host;
					},
				}) as unknown as ServerRuntime,
		});
	});
	const beside = [
		{ name: "pi.server", facet: runtime },
		await pluginFacet(builtInPlugin("secrets"), "server", context),
	];
	k = await kindServer({ name: bifrostPlugin.name, root: ROOT, server: gatewayServer }, GatewayKind, context, beside);
	thing = await k.thingIn(k.pi);
	await vaultReady();
});
afterEach(async () => {
	await k.close();
	await rm(dir, { recursive: true, force: true });
	mock.restoreAll();
});

const run = <T>(fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>) => k.host.root(fn, context);

/** The host seeds the vault after it starts: waits for it (the runner's timeout bounds the wait). */
async function vaultReady() {
	for (;;) {
		try {
			return await run(async (ctx) => {
				const secrets = await ctx.get(Secrets, {});
				const stored = await secrets.put({ thing, value: Buffer.from("x") }, ctx);
				await secrets.remove({ thing, token: stored }, ctx);
			});
		} catch {
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
	}
}

/** Signs the thing in with Pocket ID tokens that expire in `expiresIn`. */
const signIn = (name: string, expiresIn: number) =>
	run(async (ctx) => {
		const secret: StoredSecret = {
			type: "oauth",
			access: `access-${name}`,
			refresh: `refresh-${name}`,
			expires: Date.now() + expiresIn,
		};
		const stored = await (await ctx.get(Secrets, {})).put({ thing, value: Buffer.from(JSON.stringify(secret)) }, ctx);
		await (await ctx.get(GatewayCredential, { thing })).select({ token: stored, method: "oauth" }, ctx);
	});

const auth = () => run(async (ctx) => (await (await ctx.get(GatewayCredential, { thing })).auth({}, ctx)).apiKey);

const status = () => k.holding({ kind: "server" }, k.pi, thing as never, async (ref) => ref.info?.value.status);

it("refreshes once for concurrent requests and saves the rotation", async () => {
	await signIn("1", 1000);
	assert.deepEqual(await Promise.all([auth(), auth(), auth()]), ["access-2", "access-2", "access-2"]);
	assert.equal(await auth(), "access-2");
	assert.deepEqual(exchanged, ["refresh-1"]);
});

it("asks to sign in again when the refresh is refused, until a new sign-in", async () => {
	await signIn("1", 1000);
	token = async () => Response.json({ error: "invalid_grant" }, { status: 400 });
	await assert.rejects(auth(), /sign in to the Bifrost Gateway again/);
	assert.equal(await status(), "signInAgain");
	await signIn("new", 3_600_000);
	assert.equal(await status(), "signedIn");
	assert.equal(await auth(), "access-new");
});

it("serves a still valid token while Pocket ID fails", async () => {
	await signIn("1", 60_000);
	token = async () => new Response("", { status: 502 });
	assert.equal(await auth(), "access-1");
	assert.equal(await status(), "signedIn");
});

it("gives a request the new login's token when someone signs in during a refresh", async () => {
	await signIn("1", 1000);
	const asked = Promise.withResolvers<void>();
	const answer = Promise.withResolvers<Response>();
	token = () => {
		asked.resolve();
		return answer.promise;
	};
	const before = auth();
	await asked.promise;
	await signIn("other", 3_600_000);
	assert.equal(await auth(), "access-other");
	answer.resolve(rotation(2));
	assert.equal(await before, "access-other");
	assert.equal(await status(), "signedIn");
});
