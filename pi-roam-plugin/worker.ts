// The Bifrost Gateway plugin on a session's worker: contributes request code for the gateway kind.

import { defineFacet } from "@earendil-works/pi-roam/v1";
import { loadProvider } from "@earendil-works/pi-roam/v1/worker";
import { thingHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { ModelProviderCode } from "@earendil-works/pi-roam/v1/worker/providers";
import { GatewayKind } from "./contract.ts";

export default defineFacet((_host, self) => {
	thingHarness(self, GatewayKind);
	self.contribute(ModelProviderCode, [
		{
			kind: GatewayKind.name,
			// Use pi-ai's Anthropic provider to handle anthropic-messages API requests.
			load: async () => {
				const provider = await loadProvider("anthropic");
				if (provider === undefined) {
					throw new Error("bifrost: pi-ai has no anthropic provider");
				}
				return provider;
			},
		},
	]);
});
