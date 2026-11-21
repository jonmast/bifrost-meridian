/**
 * Turns discovered Gateway models into Pi models, and builds the one Pi
 * provider that serves them.
 */

import { CLAUDE_UPSTREAM, isRecord, type DiscoveredModel } from "@jonmast/bifrost-client-shared/catalog"
import { requestIDFetch } from "@jonmast/bifrost-client-shared/telemetry"
import type {
  Api,
  ClassifierModel,
  Model,
  ModelThinkingLevel,
  ProviderClassifier,
  ProviderStreams,
  ThinkingLevelMap,
} from "@earendil-works/pi-ai"
import { getModels } from "@earendil-works/pi-ai/compat"
import { builtinProviders } from "@earendil-works/pi-ai/providers/all"
import type { Headers } from "./meridian.js"

/** The one Pi provider: a single Virtual Key and `/login` covers both Upstreams. */
export const PROVIDER_ID = "bifrost"
export const CLAUDE_API = "anthropic-messages"
export const GO_API = "openai-completions"
export const CLASSIFIER_API = "typesafe-system-one"

/** Pi's thinking levels, lowest first. */
const PI_LEVELS: readonly ModelThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"]

/**
 * pi-ai's Anthropic SDK appends `/v1/messages`; passthrough maps the rest of
 * the path onto Meridian, which serves `/v1/messages`.
 */
export const claudeBaseURL = (gatewayURL: string) => `${gatewayURL}/anthropic_passthrough`
/** pi-ai's OpenAI SDK appends `/chat/completions`. */
export const goBaseURL = (gatewayURL: string) => `${gatewayURL}/v1`
/** pi-ai's System One client appends `/systemone`: the Gateway's Jev-native route. */
export const classifierBaseURL = (gatewayURL: string) => `${gatewayURL}/typesafe/v1`

/**
 * The Gateway's classifiers. They are hardcoded because the Gateway can't list
 * them: `opencode-jev` allows decisions only, and OpenCode's System One
 * endpoint serves no model list for Bifrost to fall back on. Keep in step with
 * the `opencode-jev` key's models in the chart. Metadata is Pi's own catalog
 * entry for OpenCode's Jev.
 */
const CLASSIFIERS = [
  { id: "opencode-jev/jev-1.13", name: "Jev 1.13" },
  { id: "opencode-jev/jev-1.13-free", name: "Jev 1.13 Free" },
] as const
const JEV_CONTEXT_WINDOW = 32_000

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }

/**
 * Claude models are `anthropic/<model>` in Pi, as Go models are
 * `opencode-go/<model>`: both Upstreams serve some of the same bare IDs.
 */
const CLAUDE_PREFIX = `${CLAUDE_UPSTREAM}/`

/**
 * Bifrost's OpenAI-compatible route reads `reasoning_effort` and re-applies it
 * in the Upstream's format, so Go models use plain OpenAI request fields
 * whatever their native format is.
 */
const GO_COMPAT = {
  supportsStore: false,
  supportsDeveloperRole: false,
  supportsReasoningEffort: true,
  maxTokensField: "max_tokens",
  thinkingFormat: "openai",
} as const

export function claudeModel(gatewayURL: string, model: DiscoveredModel): Model<Api> {
  // Pi's own catalog knows how to ask each Claude model to think (adaptive
  // thinking, effort levels); models.dev only says whether it reasons.
  const builtin = getModels("anthropic").find((m) => m.id === model.id)
  const { allowedFallbackModels: _, ...compat } = (builtin?.compat ?? {}) as Record<string, unknown>
  const known = model.enriched || !builtin
  return {
    id: `${CLAUDE_PREFIX}${model.id}`,
    name: known ? model.name : builtin.name,
    api: CLAUDE_API,
    provider: PROVIDER_ID,
    baseUrl: claudeBaseURL(gatewayURL),
    reasoning: builtin?.reasoning ?? model.reasoning ?? false,
    ...(builtin?.thinkingLevelMap ? { thinkingLevelMap: builtin.thinkingLevelMap } : {}),
    ...(Object.keys(compat).length > 0 ? { compat } : {}),
    ...(builtin?.inputLimits ? { inputLimits: builtin.inputLimits } : {}),
    input: builtin?.input ?? piInput(model.input),
    cost: ZERO_COST,
    contextWindow: known ? model.limit.context : builtin.contextWindow,
    maxTokens: known ? model.limit.output : builtin.maxTokens,
  }
}

export function goModel(gatewayURL: string, model: DiscoveredModel): Model<Api> {
  const efforts = model.variants.map((variant) => variant.id)
  return {
    // The wire ID: Bifrost routes `opencode-go/<model>` to OpenCode Go.
    id: model.upstreamID,
    name: model.name,
    api: GO_API,
    provider: PROVIDER_ID,
    baseUrl: goBaseURL(gatewayURL),
    reasoning: efforts.length > 0,
    ...(efforts.length > 0 ? { thinkingLevelMap: goThinkingLevels(efforts) } : {}),
    compat: GO_COMPAT,
    input: piInput(model.input),
    cost: ZERO_COST,
    contextWindow: model.limit.context,
    maxTokens: model.limit.output,
  }
}

/**
 * Copilot models use the same OpenAI-compatible route and request fields as
 * Go; Bifrost converts `reasoning_effort` to what the Copilot endpoint takes.
 */
export function copilotModel(gatewayURL: string, model: DiscoveredModel): Model<Api> {
  return goModel(gatewayURL, model)
}

/**
 * pi-ai's System One classifier, taken from its built-in TypeSafe provider.
 * Pi's extension loader serves `@earendil-works/pi-ai/providers/all` but not
 * the `api/*` module that exports the classifier itself. Undefined when this
 * pi-ai has no TypeSafe classifier.
 */
export function systemOneClassifier(): ProviderClassifier | undefined {
  const classify = builtinProviders().find((provider) => provider.id === "typesafe")?.classify
  return classify && { classify }
}

export function classifierModels(gatewayURL: string): ClassifierModel<typeof CLASSIFIER_API>[] {
  return CLASSIFIERS.map((model) => ({
    type: "classifier",
    // The wire ID: Bifrost routes `opencode-jev/<model>` to OpenCode's System One endpoint.
    id: model.id,
    name: model.name,
    api: CLASSIFIER_API,
    provider: PROVIDER_ID,
    baseUrl: classifierBaseURL(gatewayURL),
    // OpenCode's Jev takes text only.
    input: ["text"],
    cost: ZERO_COST,
    contextWindow: JEV_CONTEXT_WINDOW,
  }))
}

/**
 * Maps Pi's thinking levels onto a Go model's effort levels: each level the
 * model offers maps to itself, `off` to `none` when offered, and every other
 * level is marked unsupported so Pi doesn't offer it.
 */
export function goThinkingLevels(efforts: string[]): ThinkingLevelMap {
  const offered = new Set(efforts)
  const map: ThinkingLevelMap = {}
  for (const level of PI_LEVELS) {
    if (level === "off") {
      // Without `none`, off sends no effort and the model uses its default.
      if (offered.has("none")) map.off = "none"
      continue
    }
    map[level] = offered.has(level) ? level : null
  }
  return map
}

function piInput(input: string[]): ("text" | "image")[] {
  const kept = input.filter((kind): kind is "text" | "image" => kind === "text" || kind === "image")
  return kept.length > 0 ? kept : ["text"]
}

/** Wraps an API implementation so every request's headers pass through `headers`. */
export function withRequestHeaders(
  streams: ProviderStreams,
  headers: (current: Headers | undefined, options: { sessionId?: string; cacheRetention?: string }) => Headers,
): ProviderStreams {
  return {
    ...streams,
    stream: (model, context, options) =>
      streams.stream(model, context, { ...options, headers: headers(options?.headers, options ?? {}) }),
    streamSimple: (model, context, options) =>
      streams.streamSimple(model, context, { ...options, headers: headers(options?.headers, options ?? {}) }),
  }
}

/**
 * Wraps an API implementation so every HTTP attempt gets a fresh request ID.
 * pi-ai retries with the headers it built once, so the ID goes in through its
 * `fetch`, which runs per attempt.
 */
export function withRequestIDs(streams: ProviderStreams): ProviderStreams {
  return withFetch(streams, requestIDFetch)
}

/** Wraps an API implementation so every HTTP attempt goes through `wrap`'s `fetch`. */
export function withFetch(streams: ProviderStreams, wrap: (fetch: typeof globalThis.fetch) => typeof globalThis.fetch): ProviderStreams {
  return {
    ...streams,
    stream: (model, context, options) => streams.stream(model, context, { ...options, fetch: wrap(options?.fetch ?? fetch) }),
    streamSimple: (model, context, options) =>
      streams.streamSimple(model, context, { ...options, fetch: wrap(options?.fetch ?? fetch) }),
  }
}

/** {@link withRequestIDs} for a classifier implementation. */
export function withClassifierRequestIDs(classifier: ProviderClassifier): ProviderClassifier {
  return withClassifierFetch(classifier, requestIDFetch)
}

/** Wraps a classifier implementation so every HTTP attempt goes through `wrap`'s `fetch`. */
export function withClassifierFetch(
  classifier: ProviderClassifier,
  wrap: (fetch: typeof globalThis.fetch) => typeof globalThis.fetch,
): ProviderClassifier {
  return {
    ...classifier,
    classify: (model, context, options) =>
      classifier.classify(model, context, { ...options, fetch: wrap(options?.fetch ?? fetch) }),
  }
}

/**
 * Wraps an API implementation so every request's body passes through `payload`.
 * `stream` calls pi-ai's `onPayload` hook for us; `streamSimple` does not
 * (anthropic-messages.js:713), so the wrapper sets the hook on the options it
 * receives, and any `onPayload` the caller already provided is composed on top.
 */
export function withRequestPayload(
  streams: ProviderStreams,
  payload: (params: Record<string, unknown>, options: { sessionId?: string; cacheRetention?: string }) => Record<string, unknown>,
): ProviderStreams {
  return {
    ...streams,
    stream: (model, context, options) => {
      const callPayload = composePayload(options?.onPayload, (params) => payload(params, options ?? {}))
      return streams.stream(model, context, { ...options, onPayload: callPayload })
    },
    streamSimple: (model, context, options) => {
      const callPayload = composePayload(options?.onPayload, (params) => payload(params, options ?? {}))
      return streams.streamSimple(model, context, { ...options, onPayload: callPayload })
    },
  }
}

/** Returns a Claude body naming the bare model ID: passthrough forwards it untouched, and Meridian knows no prefix. */
export function claudeWirePayload(params: Record<string, unknown>): Record<string, unknown> {
  const model = params.model
  if (typeof model !== "string" || !model.startsWith(CLAUDE_PREFIX)) return params
  return { ...params, model: model.slice(CLAUDE_PREFIX.length) }
}

/**
 * Wraps the Claude API so Meridian's echo of the bare ID in `message_start`
 * reads back as the Pi model's ID. Otherwise pi-ai records it as a fallback
 * `responseModel` and Pi files the usage under it. pi-ai awaits this hook
 * before it reads the event (anthropic-messages.js:447), and a model other
 * than the one requested is left alone.
 */
export function withClaudeResponseModel(streams: ProviderStreams): ProviderStreams {
  const wrap = (next: StreamEventHook | undefined): StreamEventHook => async (event, model) => {
    const message = isRecord(event) && event.type === "message_start" ? event.message : undefined
    if (isRecord(message) && `${CLAUDE_PREFIX}${message.model}` === model.id) message.model = model.id
    await next?.(event, model)
  }
  return {
    ...streams,
    stream: (model, context, options) =>
      streams.stream(model, context, { ...options, onProviderStreamEvent: wrap(options?.onProviderStreamEvent) }),
    streamSimple: (model, context, options) =>
      streams.streamSimple(model, context, { ...options, onProviderStreamEvent: wrap(options?.onProviderStreamEvent) }),
  }
}

type StreamEventHook = (event: unknown, model: Model<Api>) => void | Promise<void>

type PiPayload = (payload: unknown, model: Model<Api>) => unknown

function composePayload(
  next: PiPayload | undefined,
  before: (params: Record<string, unknown>) => Record<string, unknown>,
): PiPayload {
  return async (payload, model) => {
    const fixed = before(payload as Record<string, unknown>)
    if (!next) return fixed
    const result = await next(fixed, model)
    return result === undefined ? fixed : result
  }
}
