// Pocket ID's side of the sign-in, the refusals' words and the machine name.

import assert from "node:assert/strict";
import { afterEach, it, mock } from "node:test";
import { machineName } from "../machine.ts";
import {
	LoginRefusedError,
	POCKET_ID_PLUGIN_OFF,
	refreshTokens,
	startBrowserLogin,
	startDeviceLogin,
} from "../pocket-id.ts";
import { resolveOptions } from "../pocket-id-config.ts";
import { SIGN_IN_AGAIN, signInMessage } from "../pocket-id-errors.ts";

const config = { issuer: "https://id.test", clientID: "client", resource: "https://gateway.test" };
const realFetch = globalThis.fetch;
const discovery = {
	issuer: "https://id.test",
	authorization_endpoint: "https://id.test/authorize",
	token_endpoint: "https://id.test/token",
	device_authorization_endpoint: "https://id.test/device",
};
const tokens = { access_token: "a.b.c", refresh_token: "r2", expires_in: 3600 };

/** Pocket ID: discovery, the device authorization, then the token endpoint's `answers` in turn. */
function pocketID(...answers: (Response | Error)[]) {
	const sent: URLSearchParams[] = [];
	mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
		const url = String(input);
		if (url.startsWith("http://127.0.0.1")) return realFetch(input, init);
		if (url.endsWith("openid-configuration")) return Response.json(discovery);
		if (url.endsWith("/device")) {
			return Response.json({ device_code: "d", user_code: "AB-CD", verification_uri: "https://id.test/d" });
		}
		sent.push(new URLSearchParams(String(init?.body)));
		const answer = answers.shift()!;
		if (answer instanceof Error) throw answer;
		return answer;
	});
	return sent;
}

afterEach(() => mock.restoreAll());

it("completes a browser sign-in through the loopback callback, with PKCE and the resource", async () => {
	const sent = pocketID(Response.json(tokens));
	const login = await startBrowserLogin(config);
	const url = new URL(login.url);
	assert.equal(url.searchParams.get("resource"), config.resource);
	assert.equal(url.searchParams.get("code_challenge_method"), "S256");
	const callback = new URL(url.searchParams.get("redirect_uri")!);
	assert.equal(callback.hostname, "127.0.0.1");
	callback.search = new URLSearchParams({ code: "c", state: url.searchParams.get("state")! }).toString();
	assert.equal((await fetch(callback)).status, 200);
	assert.equal((await login.tokens).access, "a.b.c");
	assert.ok(sent[0]!.get("code_verifier"));
});

it("polls a device sign-in through slow_down, a network error and a 5xx", async () => {
	pocketID(
		Response.json({ error: "slow_down" }, { status: 400 }),
		new Error("offline"),
		new Response("", { status: 502 }),
		Response.json(tokens),
	);
	const waits: number[] = [];
	const login = await startDeviceLogin(config, { sleep: async (ms) => void waits.push(ms) });
	assert.equal(login.userCode, "AB-CD");
	assert.equal((await login.tokens).refresh, "r2");
	assert.deepEqual(waits, [5000, 10000, 10000, 10000]);
});

it("ends a denied device sign-in", async () => {
	pocketID(Response.json({ error: "access_denied" }, { status: 400 }));
	const login = await startDeviceLogin(config, { sleep: async () => {} });
	await assert.rejects(login.tokens, /denied/);
});

it("tells a refused refresh from Pocket ID failing", async () => {
	pocketID(Response.json({ error: "invalid_grant" }, { status: 400 }), new Response("", { status: 500 }));
	await assert.rejects(refreshTokens(config, "r1"), LoginRefusedError);
	await assert.rejects(refreshTokens(config, "r1"), (error) => !(error instanceof LoginRefusedError));
});

it("says what a Gateway 401 on a Pocket ID token means", () => {
	assert.equal(signInMessage("401 invalid Pocket ID token: expired", "a.b.c"), SIGN_IN_AGAIN);
	assert.equal(signInMessage('401 {"message":"virtual key is required"}', "a.b.c"), POCKET_ID_PLUGIN_OFF);
	assert.equal(signInMessage("401 nope", "sk-bf-a.b.c"), undefined);
	assert.equal(signInMessage("500 oops", "a.b.c"), undefined);
});

it("names the machine and defaults the options", () => {
	assert.equal(machineName(undefined, "Jon_Desk.lan"), "jon-desk");
	assert.equal(machineName("a.b", "host"), "a-b");
	assert.equal(resolveOptions({ machine: "Box" }).machine, "box");
	assert.equal(resolveOptions({}).issuer, "https://id.jonmast.com");
});
