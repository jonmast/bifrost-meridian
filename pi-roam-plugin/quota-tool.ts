// The agents' `quota` tool on the gateway kind. It asks the server's watcher, which talks to Sextant.

import { obj, str } from "@earendil-works/pi-roam/v1";
import { chord } from "@earendil-works/pi-roam/v1/worker";
import { answered, defineTool } from "@earendil-works/pi-roam/v1/worker/harness";
import { QuotaRemote } from "./quota-contract.ts";

export function quotaTool() {
	return defineTool({
		name: "quota",
		description:
			"Refreshes and reads Quota, the Upstreams' own usage allowances for our subscriptions: each window's " +
			"utilization against an even pace, its verdict, reset, projected exhaustion and projection at reset, then " +
			"today's traffic through the Gateway. Answers `{ report }` as text.",
		parameters: obj({}),
		structuredOutputSchema: obj({ report: str() }),
		replay: "safe",
		execute: async (_args, _api, context) => {
			const answer = await chord(async (ctx) => {
				const ref = await ctx.get(QuotaRemote, {}, { readyTimeout: 10_000 });
				return ref.report?.({}, ctx);
			}, context);
			if (answer === undefined) throw new Error("bifrost: Quota can't be read here");
			if (!answer.ok) throw new Error(answer.error);
			return answered({ report: answer.report });
		},
	});
}
