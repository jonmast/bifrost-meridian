/**
 * Talks to the Gateway's model list and models.dev, and turns what they report
 * into the two providers the Client Plugin registers.
 */

import { claudeReasoningVariants, goReasoningVariants } from "./variants.js"

/** Bifrost provider name that Meridian occupies, reached over Anthropic passthrough. */
export const CLAUDE_UPSTREAM = "anthropic"
/** Bifrost's native OpenCode Go provider, reached over the OpenAI-compatible route. */
export const GO_UPSTREAM = "opencode-go"

export const CLAUDE_PROVIDER_ID = "bifrost-claude"
/**
 * OpenCode only sends its `x-opencode-*` headers and its own user agent when
 * the provider ID starts with `opencode`, and opencode.ai needs
 * `x-opencode-session` for sticky routing (bifrost#6815). Revisit once
 * bifrost#6818/#7052 lands.
 */
export const GO_PROVIDER_ID = "opencode-bifrost-go"

/** Context and output limits for models no metadata source knows. */
const FALLBACK_LIMIT = { context: 128_000, output: 8_192 }

export type ModelMetadata = {
  name?: string
  toolCall?: boolean
  limit?: { context: number; output: number }
  modalities?: { input: string[]; output: string[] }
  /** Reasoning effort levels; `undefined` when models.dev does not say. */
  reasoningEfforts?: string[]
}

/** models.dev metadata, keyed by models.dev provider ID then model ID. */
export type MetadataCatalog = Record<string, Record<string, ModelMetadata>>

export type ModelVariant = { id: string; body: Record<string, unknown> }

export type DiscoveredModel = {
  /** Catalog key in OpenCode: the Gateway ID without its provider prefix. */
  id: string
  /** Model ID sent on the wire. */
  upstreamID: string
  name: string
  tools: boolean
  input: string[]
  output: string[]
  limit: { context: number; output: number }
  variants: ModelVariant[]
  /**
   * Whether metadata described this model on the discovery that produced it.
   * An unenriched model carries defaults, so a previously enriched copy wins.
   */
  enriched: boolean
}

export type DiscoveredProvider = {
  providerID: string
  providerName: string
  package: string
  baseURL: string
  models: DiscoveredModel[]
}

export function normalizeGatewayURL(value: string) {
  return new URL(value).toString().replace(/\/+$/, "")
}

/**
 * Lists the Gateway's models. Bifrost reports every Upstream's models as
 * `<provider>/<model>`; the result keeps only IDs, deduplicated.
 */
export async function fetchGatewayModels(input: {
  gatewayURL: string
  apiKey?: string
  timeoutMs: number
}): Promise<string[]> {
  const response = await fetch(`${input.gatewayURL}/v1/models`, {
    headers: input.apiKey ? { Authorization: `Bearer ${input.apiKey}` } : undefined,
    signal: AbortSignal.timeout(input.timeoutMs),
  })
  if (!response.ok) {
    const detail = (await response.text()).trim().slice(0, 300)
    throw new Error(`Gateway model discovery failed with HTTP ${response.status}${detail ? `: ${detail}` : ""}`)
  }
  const body: unknown = await response.json()
  if (!isRecord(body) || !Array.isArray(body.data)) {
    throw new Error("Gateway model list is missing the data array")
  }
  const ids = body.data.flatMap((item) =>
    isRecord(item) && typeof item.id === "string" && item.id.trim() !== "" ? [item.id] : [],
  )
  return [...new Set(ids)]
}

export async function fetchMetadata(input: { url: string; timeoutMs: number }): Promise<MetadataCatalog> {
  const response = await fetch(input.url, { signal: AbortSignal.timeout(input.timeoutMs) })
  if (!response.ok) throw new Error(`Model metadata fetch failed with HTTP ${response.status}`)
  return parseMetadata(await response.json())
}

export function parseMetadata(input: unknown): MetadataCatalog {
  if (!isRecord(input)) return {}
  return Object.fromEntries(
    Object.entries(input).flatMap(([providerID, provider]) => {
      if (!isRecord(provider) || !isRecord(provider.models)) return []
      const models = Object.fromEntries(
        Object.entries(provider.models).flatMap(([modelID, model]) =>
          isRecord(model) ? [[modelID, parseModelMetadata(model)]] : [],
        ),
      )
      return [[providerID, models]]
    }),
  )
}

/**
 * Splits the Gateway's model list into the Claude and Go providers. Models of
 * any other Upstream are ignored; a provider with no models is left out.
 */
export function buildProviders(
  gatewayURL: string,
  modelIDs: string[],
  metadata: MetadataCatalog,
): DiscoveredProvider[] {
  const claude: DiscoveredModel[] = []
  const go: DiscoveredModel[] = []

  for (const upstreamID of modelIDs) {
    const slash = upstreamID.indexOf("/")
    if (slash < 0) continue
    const upstream = upstreamID.slice(0, slash)
    const id = upstreamID.slice(slash + 1)
    if (upstream === CLAUDE_UPSTREAM) {
      // Passthrough forwards the body untouched, so Meridian needs the bare ID.
      const claudeMetadata = metadata[CLAUDE_UPSTREAM]?.[id]
      claude.push(describeModel(id, id, claudeMetadata, claudeReasoningVariants(claudeMetadata?.reasoningEfforts)))
    } else if (upstream === GO_UPSTREAM) {
      const goMetadata = metadata[GO_UPSTREAM]?.[id]
      go.push(describeModel(id, upstreamID, goMetadata, goReasoningVariants(id, goMetadata?.reasoningEfforts)))
    }
  }

  const providers: DiscoveredProvider[] = []
  if (claude.length > 0) {
    providers.push({
      providerID: CLAUDE_PROVIDER_ID,
      providerName: "Claude (Bifrost)",
      package: "aisdk:@ai-sdk/anthropic",
      // The Anthropic SDK appends `/messages`; passthrough maps the rest of the
      // path onto Meridian, which serves `/v1/messages`.
      baseURL: `${gatewayURL}/anthropic_passthrough/v1`,
      models: claude,
    })
  }
  if (go.length > 0) {
    providers.push({
      providerID: GO_PROVIDER_ID,
      providerName: "OpenCode Go (Bifrost)",
      package: "aisdk:@ai-sdk/openai-compatible",
      baseURL: `${gatewayURL}/v1`,
      models: go,
    })
  }
  return providers
}

function describeModel(
  id: string,
  upstreamID: string,
  metadata: ModelMetadata | undefined,
  variants: ModelVariant[] = [],
): DiscoveredModel {
  return {
    id,
    upstreamID,
    name: metadata?.name ?? id,
    tools: metadata?.toolCall ?? true,
    input: metadata?.modalities?.input ?? ["text"],
    output: metadata?.modalities?.output ?? ["text"],
    limit: metadata?.limit ?? FALLBACK_LIMIT,
    variants,
    enriched: metadata !== undefined,
  }
}

/**
 * Restores models that a metadata outage stripped back to defaults, so a
 * degraded reading never overwrites a good cache.
 */
export function preserveMetadata(fresh: DiscoveredProvider[], previous: DiscoveredProvider[]) {
  const known = index(previous, (model) => model.enriched)
  return mapModels(fresh, (providerID, model) => {
    if (model.enriched) return model
    const kept = known.get(`${providerID}/${model.id}`)
    return kept ? { ...kept, id: model.id, upstreamID: model.upstreamID } : model
  })
}

/**
 * Carries variants forward for a model a revalidation reports none for, since
 * a failed variant source is indistinguishable from "no variants".
 */
export function preserveVariants(fresh: DiscoveredProvider[], previous: DiscoveredProvider[]) {
  const known = index(previous, (model) => model.variants.length > 0)
  return mapModels(fresh, (providerID, model) => {
    if (model.variants.length > 0) return model
    const kept = known.get(`${providerID}/${model.id}`)
    return kept ? { ...model, variants: kept.variants } : model
  })
}

/**
 * Restores the cached catalog. Malformed entries are dropped: a missing cache
 * costs one discovery wait, a corrupt one would register broken providers.
 */
export function parseCachedCatalog(input: unknown): DiscoveredProvider[] {
  if (!isRecord(input) || !Array.isArray(input.providers)) return []
  return input.providers.flatMap((provider) => {
    if (
      !isRecord(provider) ||
      typeof provider.providerID !== "string" ||
      typeof provider.baseURL !== "string" ||
      !Array.isArray(provider.models)
    ) {
      return []
    }
    if (typeof provider.providerName !== "string" || typeof provider.package !== "string") return []
    const models = provider.models.filter(
      (model): model is DiscoveredModel =>
        isRecord(model) &&
        typeof model.id === "string" &&
        typeof model.upstreamID === "string" &&
        typeof model.name === "string" &&
        typeof model.tools === "boolean" &&
        Array.isArray(model.input) &&
        Array.isArray(model.output) &&
        isRecord(model.limit) &&
        isPositiveInteger(model.limit.context) &&
        isPositiveInteger(model.limit.output),
    )
    const variantsSafe = models.map((model) => ({
      ...model,
      variants: Array.isArray(model.variants) ? model.variants : [],
    }))
    return variantsSafe.length > 0 ? [{ ...(provider as DiscoveredProvider), models: variantsSafe }] : []
  })
}

function index(providers: DiscoveredProvider[], keep: (model: DiscoveredModel) => boolean) {
  const known = new Map<string, DiscoveredModel>()
  for (const provider of providers) {
    for (const model of provider.models) {
      if (keep(model)) known.set(`${provider.providerID}/${model.id}`, model)
    }
  }
  return known
}

function mapModels(
  providers: DiscoveredProvider[],
  map: (providerID: string, model: DiscoveredModel) => DiscoveredModel,
) {
  return providers.map((provider) => ({
    ...provider,
    models: provider.models.map((model) => map(provider.providerID, model)),
  }))
}

function parseModelMetadata(model: Record<string, unknown>): ModelMetadata {
  const limit = isRecord(model.limit) ? model.limit : undefined
  const modalities = isRecord(model.modalities) ? model.modalities : undefined
  const input = stringArray(modalities?.input)
  const output = stringArray(modalities?.output)
  const reasoningEfforts = parseReasoningEfforts(model.reasoning_options)
  return {
    ...(typeof model.name === "string" && model.name.trim() !== "" ? { name: model.name } : {}),
    ...(typeof model.tool_call === "boolean" ? { toolCall: model.tool_call } : {}),
    ...(limit && isPositiveInteger(limit.context) && isPositiveInteger(limit.output)
      ? { limit: { context: limit.context, output: limit.output } }
      : {}),
    ...(input && output ? { modalities: { input, output } } : {}),
    ...(reasoningEfforts ? { reasoningEfforts } : {}),
  }
}

/**
 * Reads effort levels from a models.dev `reasoning_options` array. Returns
 * `undefined` when the field is absent (unknown), and `[]` when models.dev
 * describes the model's reasoning but offers no effort levels (toggle- or
 * budget-only), so the Go fallback table only fills genuine gaps.
 */
function parseReasoningEfforts(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return
  const levels = value.flatMap((option) =>
    isRecord(option) && option.type === "effort" ? (stringArray(option.values) ?? []) : [],
  )
  return [...new Set(levels)]
}

function stringArray(value: unknown) {
  if (!Array.isArray(value)) return
  const items = value.filter((item): item is string => typeof item === "string" && item !== "")
  return items.length > 0 ? items : undefined
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
