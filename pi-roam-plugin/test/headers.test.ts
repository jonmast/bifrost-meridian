// The headers on real pi-ai requests against a stub Gateway.

import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, it } from "node:test";
import type { Model } from "@earendil-works/pi-roam/v1";
import { anthropicMessagesApi, openAICompletionsApi } from "@earendil-works/pi-roam/v1/worker";
import { withGatewayHeaders } from "../headers.ts";
import { identifyRequest } from "../headers-identity.ts";

const seen: IncomingHttpHeaders[] = [];
let failures = 0;
let server: Server;
let url: string;

before(async () => {
	server = createServer((request, response) => {
		seen.push(request.headers);
		request.resume();
		const status = failures-- > 0 ? 500 : 400;
		response.writeHead(status, { "content-type": "application/json", "retry-after-ms": "1" });
		response.end(JSON.stringify({ error: { type: "error", message: "stub" } }));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => {
	server.close();
});
beforeEach(() => {
	seen.length = 0;
	failures = 0;
});

/** A harness whose main conversation's provider session ID is `main-provider`. */
const harness = { durable: { snapshot: async () => ({ sessionId: "main-provider" }) } } as never;
const settings = { known: true, main: "1" } as never;

async function request(
	api: "anthropic-messages" | "openai-completions",
	options: { sessionId?: string; cacheRetention?: "none"; maxRetries?: number; headers?: Record<string, string> },
	machine = "box",
) {
	const streams = api === "anthropic-messages" ? anthropicMessagesApi() : openAICompletionsApi();
	const provider = withGatewayHeaders(streams as never, {
		identify: (sessionId) => identifyRequest("roam-session", harness, settings, sessionId),
		machine: "box",
	});
	const model = {
		id: "m",
		name: "m",
		api,
		provider: api === "anthropic-messages" ? "anthropic" : "openai",
		baseUrl: url,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1000,
		maxTokens: 100,
	} as Model<typeof api>;
	const messages = [{ role: "user" as const, content: "hi", timestamp: 0 }];
	await provider.streamSimple(model, { messages } as never, { apiKey: "test-key", ...options }).result();
	const [first] = seen;
	assert.ok(first, "no request reached the stub");
	assert.match(String(first["x-request-id"]), /^[0-9a-f-]{36}$/);
	assert.equal(first["x-bifrost-machine"], machine);
	return first;
}

it("labels a primary Claude turn", async () => {
	const headers = await request("anthropic-messages", { sessionId: "main-provider" });
	assert.equal(headers["x-meridian-agent"], "pi");
	assert.equal(headers["x-session-affinity"], "roam-session");
	assert.equal(headers["x-bf-session-id"], "roam-session");
	assert.equal(headers["x-meridian-source"], undefined);
	assert.equal(headers["x-bf-lh-parent-session-id"], undefined);
});

it("labels a compaction summary", async () => {
	const headers = await request("anthropic-messages", { sessionId: "main-provider", cacheRetention: "none" });
	assert.equal(headers["x-meridian-source"], "fork-compaction");
	assert.equal(headers["x-session-affinity"], "roam-session");
});

it("labels a subagent's Claude request", async () => {
	const headers = await request("anthropic-messages", { sessionId: "child-provider" });
	assert.equal(headers["x-meridian-source"], "subagent-pi");
	assert.equal(headers["x-session-affinity"], "child-provider");
	assert.equal(headers["x-bf-session-id"], "child-provider");
	assert.equal(headers["x-bf-lh-parent-session-id"], "roam-session");
});

it("labels Go and Copilot requests", async () => {
	const headers = await request("openai-completions", { sessionId: "main-provider" });
	assert.equal(headers["x-opencode-session"], "roam-session");
	assert.equal(headers["x-opencode-client"], "pi");
	assert.equal(headers["x-bf-session-id"], "roam-session");
	assert.equal(headers["x-meridian-agent"], undefined);
});

it("keeps the machine name the server's auth sent", async () => {
	await request("anthropic-messages", { headers: { "x-bifrost-machine": "configured" } }, "configured");
});

it("gives each retry a fresh request ID", async () => {
	failures = 2;
	await request("anthropic-messages", { sessionId: "main-provider", maxRetries: 2 });
	assert.equal(seen.length, 3);
	assert.equal(new Set(seen.map((headers) => headers["x-request-id"])).size, 3);
});
