// Claude, Go and Jev requests through the worker's provider reach their routes on a stub Gateway.

import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, it } from "node:test";
import { classifyModels } from "../catalog.ts";
import { chatModel, classifierModels } from "../catalog-models.ts";
import { gatewayProvider } from "../catalog-worker.ts";
import { withClaudePayload } from "../payload.ts";

const requests: { path: string; model: unknown }[] = [];
const gateway = createServer(async (request, response) => {
	let body = "";
	for await (const chunk of request) body += chunk;
	requests.push({ path: new URL(request.url!, url).pathname, model: (JSON.parse(body) as { model: unknown }).model });
	response.writeHead(400).end("{}");
});
let url = "";
before(async () => {
	await new Promise<void>((done) => gateway.listen(0, "127.0.0.1", done));
	url = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`;
});
after(() => gateway.close());

it("sends Claude, Go and Jev requests to their routes", async () => {
	const provider = withClaudePayload(await gatewayProvider());
	const [claude, go] = classifyModels(["anthropic/claude-x", "opencode-go/kimi-k3"], {}).map((model) =>
		chatModel(url, model, []),
	);
	const messages = [{ role: "user" as const, content: "hi", timestamp: 0 }];
	for (const model of [claude!, go!])
		await provider.streamSimple(model, { messages } as never, { apiKey: "vk" }).result();
	await provider.classify!(
		classifierModels(url)[0]!,
		{ state: {}, questions: { ok: { type: "bool", instructions: "ok?", criteria: { true: "yes", false: "no" } } } },
		{ apiKey: "vk" },
	);
	assert.deepEqual(requests, [
		{ path: "/anthropic_passthrough/v1/messages", model: "claude-x" },
		{ path: "/v1/chat/completions", model: "opencode-go/kimi-k3" },
		{ path: "/typesafe/v1/systemone", model: "opencode-jev/jev-1.14" },
	]);
});
