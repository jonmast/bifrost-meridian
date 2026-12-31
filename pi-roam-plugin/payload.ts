// The body fixes Claude requests need on the way to Meridian, ported from `pi-extension/src/meridian.ts`
// (`effortPayload`) and `pi-extension/src/models.ts` (`claudeWirePayload`, `withClaudeResponseModel`).

import type { Api, Model, Provider } from "@earendil-works/pi-roam/v1";

/** The provider's prefix on a Claude model's ID, which Meridian doesn't know. */
const CLAUDE_PREFIX = "anthropic/";

type Params = Record<string, unknown>;

/**
 * With mid-conversation effort switching, pi-ai puts a fixed value in the top-level `output_config.effort` and the
 * chosen level in the last `role: "system"` entry. Meridian reads the top-level value first, so the chosen level goes
 * there too. The entries stay as they are.
 */
export function effortPayload(params: Params): Params {
	const { messages } = params;
	if (!Array.isArray(messages)) return params;
	const last: unknown = messages[messages.length - 1];
	if (!isRecord(last) || last.role !== "system") return params;
	const config = last.output_config;
	if (!isRecord(config) || typeof config.effort !== "string") return params;
	const output = isRecord(params.output_config) ? params.output_config : {};
	return { ...params, output_config: { ...output, effort: config.effort } };
}

/** A Claude body naming the bare model ID: passthrough forwards it untouched. */
export function claudeWirePayload(params: Params): Params {
	const { model } = params;
	if (typeof model !== "string" || !model.startsWith(CLAUDE_PREFIX)) return params;
	return { ...params, model: model.slice(CLAUDE_PREFIX.length) };
}

type Options = {
	onPayload?: (payload: unknown, model: Model<Api>) => unknown;
	onProviderStreamEvent?: (event: unknown, model: Model<Api>) => void | Promise<void>;
};

/** `options` for a Claude request: its body fixed before the caller's own `onPayload` sees it. */
function fixed<O extends Options>(options: O | undefined): O {
	const { onPayload, onProviderStreamEvent } = options ?? {};
	return {
		...options,
		onPayload: async (payload: unknown, model: Model<Api>) => {
			const params = claudeWirePayload(effortPayload(payload as Params));
			return (await onPayload?.(params, model)) ?? params;
		},
		// Meridian echoes the bare ID. Read it back as the model's own, or pi-ai records a fallback model answering.
		onProviderStreamEvent: async (event: unknown, model: Model<Api>) => {
			const message = isRecord(event) && event.type === "message_start" ? event.message : undefined;
			if (isRecord(message) && `${CLAUDE_PREFIX}${message.model}` === model.id) message.model = model.id;
			await onProviderStreamEvent?.(event, model);
		},
	} as O;
}

/** `provider` with the body fixes on its `anthropic-messages` requests; others are passed through. */
export function withClaudePayload(provider: Provider): Provider {
	const claude = <O extends Options>(model: Model<Api>, options: O | undefined) =>
		model.api === "anthropic-messages" ? fixed(options) : options;
	return {
		...provider,
		stream: (model, context, options) => provider.stream(model, context, claude(model, options)),
		streamSimple: (model, context, options) => provider.streamSimple(model, context, claude(model, options)),
	};
}

function isRecord(value: unknown): value is Params {
	return typeof value === "object" && value !== null;
}
