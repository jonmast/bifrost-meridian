// The request code of every API the Gateway's models use: Claude through pi-ai's Anthropic provider on the passthrough,
// Go and Copilot through its OpenAI completions code, Jev through its System One classifier.

import type { Provider } from "@earendil-works/pi-roam/v1";
import { loadProvider, openAICompletionsApi } from "@earendil-works/pi-roam/v1/worker";

export async function gatewayProvider(): Promise<Provider> {
	const [anthropic, typesafe] = await Promise.all([loadProvider("anthropic"), loadProvider("typesafe")]);
	if (anthropic === undefined) throw new Error("bifrost: pi-ai has no anthropic provider");
	const openAI = openAICompletionsApi();
	const { refreshModels: _, filterModels: __, ...base } = anthropic;
	const classify = typesafe?.classify?.bind(typesafe);
	return {
		...base,
		chatApis: ["anthropic-messages", "openai-completions"],
		getModels: () => [],
		stream: (model, context, options) =>
			model.api === "openai-completions"
				? openAI.stream(model, context, options)
				: anthropic.stream(model, context, options),
		streamSimple: (model, context, options) =>
			model.api === "openai-completions"
				? openAI.streamSimple(model, context, options)
				: anthropic.streamSimple(model, context, options),
		...(classify && { classify }),
	};
}
