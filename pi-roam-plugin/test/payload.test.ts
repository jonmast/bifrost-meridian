// The body fixes on real pi-ai requests against a stub Gateway.

import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, it } from "node:test";
import type { Api, Model } from "@earendil-works/pi-roam/v1";
import { anthropicMessagesApi, openAICompletionsApi } from "@earendil-works/pi-roam/v1/worker";
import { withClaudePayload } from "../payload.ts";

type Body = {
	model: string;
	output_config?: { effort?: string };
	messages: { role: string; output_config?: { effort?: string } }[];
};

let body: Body;
let server: Server;
let url: string;

/** A whole Claude reply, its model the bare ID, as Meridian echoes it. */
const REPLY = [
	{
		type: "message_start",
		message: { id: "msg_1", model: "claude-opus-5", usage: { input_tokens: 1, output_tokens: 1 } },
	},
	{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
	{ type: "message_stop" },
]
	.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
	.join("");

before(async () => {
	server = createServer(async (request, response) => {
		let text = "";
		for await (const chunk of request) text += chunk;
		body = JSON.parse(text) as Body;
		if (request.url?.includes("/messages")) {
			response.writeHead(200, { "content-type": "text/event-stream" });
			response.end(REPLY);
		} else {
			response.writeHead(400, { "content-type": "application/json" });
			response.end("{}");
		}
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => {
	server.close();
});

async function request(api: Api, id: string, options: Record<string, unknown> = {}) {
	const streams = api === "anthropic-messages" ? anthropicMessagesApi() : openAICompletionsApi();
	const provider = withClaudePayload(streams as never);
	const model = {
		id,
		name: id,
		api,
		provider: "anthropic",
		baseUrl: url,
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 32_000,
		compat: api === "anthropic-messages" ? { supportsMidConvoEffort: true, forceAdaptiveThinking: true } : {},
	} as Model<Api>;
	const messages = [{ role: "user" as const, content: "hi", timestamp: 0 }];
	const all = { apiKey: "test-key", reasoning: "medium" as const, ...options };
	return provider.streamSimple(model, { messages } as never, all).result();
}

it("sends a Claude request's chosen effort at the top level and the bare model ID", async () => {
	let before: Body | undefined;
	// The caller's hook sees the fixed body, and still runs.
	const reply = await request("anthropic-messages", "anthropic/claude-opus-5", {
		onPayload: (payload: Body) => {
			before = payload;
		},
	});
	assert.equal(body.output_config?.effort, "medium");
	assert.equal(body.model, "claude-opus-5");
	assert.deepEqual(body.messages.at(-1), { role: "system", content: [], output_config: { effort: "medium" } });
	assert.equal(before?.model, "claude-opus-5");
	assert.equal(before?.output_config?.effort, "medium");
	assert.equal(reply.stopReason, "stop");
	assert.equal(reply.responseModel, undefined);
});

it("sends what the caller's onPayload returns", async () => {
	await request("anthropic-messages", "anthropic/claude-opus-5", {
		onPayload: (payload: Body) => ({ ...payload, model: "replaced" }),
	});
	assert.equal(body.model, "replaced");
});

it("leaves a Go or Copilot body alone", async () => {
	let built: unknown;
	await request("openai-completions", "anthropic/kept", {
		onPayload: (payload: unknown) => {
			built = JSON.parse(JSON.stringify(payload));
		},
	});
	assert.equal(body.model, "anthropic/kept");
	assert.equal(body.output_config, undefined);
	assert.deepEqual(body, built);
});
