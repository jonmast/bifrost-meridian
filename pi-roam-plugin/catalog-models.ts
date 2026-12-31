// pi-ai model definitions for the Gateway's models. Ported from pi-extension/src/models.ts.

import type { ProviderTypeId } from "@earendil-works/pi-roam/v1/providers";
import type { Api, ClassifierModel, Model, ThinkingLevelMap } from "@earendil-works/pi-roam/v1/server";
import type { DiscoveredModel, Upstream } from "./catalog.ts";
import { claudeBaseURL } from "./contract.ts";

/** The provider type of every definition. */
export const GATEWAY_PROVIDER_TYPE = "anthropic" as ProviderTypeId;

/** Claude, Go and Copilot serve some of the same bare IDs, so names say which is which. */
const NAME_SUFFIX: Record<Upstream, string> = { anthropic: "", "opencode-go": " (Go)", "github-copilot": " (Copilot)" };

/** Bifrost's OpenAI-compatible route reads `reasoning_effort` and re-applies it in the Upstream's format. */
const OPENAI_COMPAT = {
	supportsStore: false,
	supportsDeveloperRole: false,
	supportsReasoningEffort: true,
	maxTokensField: "max_tokens",
	thinkingFormat: "openai",
} as const;

const LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

/**
 * The Gateway's classifiers, hardcoded because the Gateway can't list them: `opencode-jev` allows decisions only, and
 * OpenCode's System One endpoint serves no model list. Keep in step with the chart's `opencode-jev` key.
 */
export function classifierModels(gatewayURL: string): ClassifierModel<"typesafe-system-one">[] {
	return [
		{
			type: "classifier",
			id: "opencode-jev/jev-1.14",
			name: "Jev 1.14",
			api: "typesafe-system-one",
			provider: GATEWAY_PROVIDER_TYPE,
			// pi-ai's System One client appends `/systemone`.
			baseUrl: `${gatewayURL}/typesafe/v1`,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 64_000,
		},
	];
}

/** `model` as pi-ai's definition; `anthropic` is pi-ai's own Claude catalog, which knows how each model thinks. */
export function chatModel(gatewayURL: string, model: DiscoveredModel, anthropic: readonly Model<Api>[]): Model<Api> {
	const shared = {
		id: `${model.upstream}/${model.id}`,
		provider: GATEWAY_PROVIDER_TYPE,
		cost: model.cost,
	};
	const input = model.input.filter((kind): kind is "text" | "image" => kind === "text" || kind === "image");
	if (model.upstream !== "anthropic") {
		return {
			...shared,
			name: `${model.name}${NAME_SUFFIX[model.upstream]}`,
			api: "openai-completions",
			// pi-ai's OpenAI SDK appends `/chat/completions`.
			baseUrl: `${gatewayURL}/v1`,
			reasoning: model.efforts.length > 0,
			...(model.efforts.length > 0 ? { thinkingLevelMap: effortLevels(model.efforts) } : {}),
			compat: OPENAI_COMPAT,
			input: input.length > 0 ? input : ["text"],
			contextWindow: model.limit.context,
			maxTokens: model.limit.output,
		};
	}
	const builtin = anthropic.find((known) => known.id === model.id);
	const { allowedFallbackModels: _, ...compat } = (builtin?.compat ?? {}) as Record<string, unknown>;
	const described = model.enriched || builtin === undefined;
	return {
		...shared,
		name: described ? model.name : builtin.name,
		api: "anthropic-messages",
		baseUrl: claudeBaseURL(gatewayURL),
		reasoning: builtin?.reasoning ?? model.reasoning ?? false,
		...(builtin?.thinkingLevelMap ? { thinkingLevelMap: builtin.thinkingLevelMap } : {}),
		...(Object.keys(compat).length > 0 ? { compat } : {}),
		...(builtin?.inputLimits ? { inputLimits: builtin.inputLimits } : {}),
		input: builtin?.input ?? (input.length > 0 ? input : ["text"]),
		cost: model.enriched || builtin === undefined ? model.cost : builtin.cost,
		contextWindow: described ? model.limit.context : builtin.contextWindow,
		maxTokens: described ? model.limit.output : builtin.maxTokens,
	};
}

/** Each level the model offers maps to itself, `off` to `none` when offered; the others are unsupported. */
export function effortLevels(efforts: readonly string[]): ThinkingLevelMap {
	const map: ThinkingLevelMap = efforts.includes("none") ? { off: "none" } : {};
	for (const level of LEVELS) map[level] = efforts.includes(level) ? level : null;
	return map;
}
