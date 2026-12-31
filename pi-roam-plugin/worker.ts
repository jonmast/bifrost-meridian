// The Bifrost Gateway plugin on a session's worker: contributes request code for the gateway kind.

import { contribute, defineFacet } from "@earendil-works/pi-roam/v1";
import { WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import { SessionHarness, SessionSettings, thingHarness, thingTools } from "@earendil-works/pi-roam/v1/worker/harness";
import { ModelProviderCode } from "@earendil-works/pi-roam/v1/worker/providers";
import { gatewayProvider } from "./catalog-worker.ts";
import { GatewayKind } from "./contract.ts";
import { withGatewayHeaders } from "./headers.ts";
import { identifyRequest } from "./headers-identity.ts";
import { machineName } from "./machine.ts";
import { withClaudePayload } from "./payload.ts";
import { bifrostPlugin } from "./plugin.ts";
import { withSignInErrors } from "./pocket-id-errors.ts";
import { quotaTool } from "./quota-tool.ts";

export default defineFacet((host, self) => {
	thingHarness(self, GatewayKind);
	thingTools(self, GatewayKind, {
		description: "Bifrost Gateway: Quota, the usage allowances of the Upstreams behind it.",
		tools: () => [quotaTool()],
	});
	// An object of its own: the request headers read the session.
	contribute(host, bifrostPlugin.id("requests"), (self) => {
		const runtime = self.registry(WorkerRuntime);
		const harness = self.registry(SessionHarness);
		const settings = self.registry(SessionSettings);
		self.contribute(ModelProviderCode, [
			{
				kind: GatewayKind.name,
				load: async () => {
					const provider = withClaudePayload(await gatewayProvider());
					return withSignInErrors(
						withGatewayHeaders(provider, {
							identify: (sessionId) =>
								identifyRequest(runtime.value.session, harness.value, settings.value, sessionId),
							machine: machineName(),
						}),
					);
				},
			},
		]);
	});
});
