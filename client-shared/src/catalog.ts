/**
 * Talks to the Gateway's model list and models.dev, and turns what they report
 * into the Claude and Go models a Client Plugin registers. Host-neutral: each
 * Client Plugin maps the models onto its own providers.
 */

import { createHash } from "node:crypto"
import { claudeReasoningVariants, copilotReasoningVariants, goReasoningVariants } from "./variants.js"

/** Bifrost provider name that Meridian occupies, reached over Anthropic passthrough. */
export const CLAUDE_UPSTREAM = "anthropic"
/** Bifrost's native OpenCode Go provider, reached over the OpenAI-compatible route. */
export const GO_UPSTREAM = "opencode-go"
/** Bifrost's GitHub Copilot provider, reached over the OpenAI-compatible route. */
export const COPILOT_UPSTREAM = "github-copilot"

/** Context and output limits for models no metadata source knows. */
export const FALLBACK_LIMIT = { context: 128_000, output: 8_192 }

export type ModelMetadata = {
  name?: string
  toolCall?: boolean
  /** Whether the model reasons; `undefined` when models.dev does not say. */
  reasoning?: boolean
  limit?: { context: number; output: number }
  modalities?: { input: string[]; output: string[] }
  /** Reasoning effort levels; `undefined` when models.dev does not say. */
  reasoningEfforts?: string[]
}

/** models.dev metadata, keyed by models.dev provider ID then model ID. */
export type MetadataCatalog = Record<string, Record<string, ModelMetadata>>

/** One reasoning level, as the request body field the Gateway reads. */
export type ModelVariant = { id: string; body: Record<string, unknown> }

export type DiscoveredModel = {
  /** Catalog key in the client: the Gateway ID without its provider prefix. */
  id: string
  /** Model ID sent on the wire. */
  upstreamID: string
  name: string
  tools: boolean
  /** Whether models.dev says the model reasons. Absent when it does not say. */
  reasoning?: boolean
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

/** The Gateway's models, split by Upstream. */
export type DiscoveredModels = { claude: DiscoveredModel[]; go: DiscoveredModel[]; copilot: DiscoveredModel[] }

/** Anything that groups discovered models under a provider ID. */
export type ModelGroup = { providerID: string; models: DiscoveredModel[] }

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
  /** Sent alongside the credential, e.g. the machine header. */
  headers?: Record<string, string>
  timeoutMs: number
}): Promise<string[]> {
  const response = await fetch(`${input.gatewayURL}/v1/models`, {
    headers: { ...input.headers, ...(input.apiKey ? { Authorization: `Bearer ${input.apiKey}` } : {}) },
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

/**
 * Lists the Gateway's models and enriches them from models.dev. A models.dev
 * outage leaves the models unenriched; a Gateway failure throws.
 */
export async function discoverModels(input: {
  gatewayURL: string
  apiKey?: string
  /** Sent to the Gateway alongside the credential. */
  headers?: Record<string, string>
  /** models.dev-compatible metadata URL, or `false` to skip enrichment. */
  metadataURL: string | false
  timeoutMs: number
}): Promise<DiscoveredModels> {
  const [modelIDs, metadata] = await Promise.all([
    fetchGatewayModels({
      gatewayURL: input.gatewayURL,
      apiKey: input.apiKey,
      headers: input.headers,
      timeoutMs: input.timeoutMs,
    }),
    input.metadataURL === false
      ? Promise.resolve<MetadataCatalog>({})
      : fetchMetadata({ url: input.metadataURL, timeoutMs: input.timeoutMs }).catch((): MetadataCatalog => ({})),
  ])
  return classifyModels(modelIDs, metadata)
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
 * Splits the Gateway's model list into Claude, Go and Copilot models. Models
 * of any other Upstream are ignored.
 */
export function classifyModels(modelIDs: string[], metadata: MetadataCatalog): DiscoveredModels {
  const claude: DiscoveredModel[] = []
  const go: DiscoveredModel[] = []
  const copilot: DiscoveredModel[] = []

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
    } else if (upstream === COPILOT_UPSTREAM) {
      const copilotMetadata = metadata[COPILOT_UPSTREAM]?.[id]
      copilot.push(describeModel(id, upstreamID, copilotMetadata, copilotReasoningVariants(copilotMetadata?.reasoningEfforts)))
    }
  }
  return { claude, go, copilot }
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
    ...(metadata?.reasoning !== undefined ? { reasoning: metadata.reasoning } : {}),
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
export function preserveMetadata<P extends ModelGroup>(fresh: P[], previous: P[]): P[] {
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
export function preserveVariants<P extends ModelGroup>(fresh: P[], previous: P[]): P[] {
  const known = index(previous, (model) => model.variants.length > 0)
  return mapModels(fresh, (providerID, model) => {
    if (model.variants.length > 0) return model
    const kept = known.get(`${providerID}/${model.id}`)
    return kept ? { ...model, variants: kept.variants } : model
  })
}

/**
 * Restores cached models. Malformed entries are dropped: a missing cache costs
 * one discovery wait, a corrupt one would register broken models.
 */
export function parseCachedModels(input: unknown): DiscoveredModel[] {
  if (!Array.isArray(input)) return []
  return input
    .filter(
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
    .map((model) => ({ ...model, variants: Array.isArray(model.variants) ? model.variants : [] }))
}

/**
 * When a cached catalog was discovered and with which credential. Every copy
 * of a Client Plugin on a machine shares one cache, so a recent stamp lets a
 * copy skip its own discovery.
 */
export type CatalogStamp = { checkedAt: number; credential: string }

/** Below the poll jitter's low end, so a copy's own last discovery is always stale at its next poll. */
const FRESH_FRACTION = 0.8

/**
 * Identifies the credential a catalog was discovered with without storing it:
 * a Virtual Key can scope which models the Gateway lists.
 */
export function credentialFingerprint(credential: string | undefined) {
  return credential ? createHash("sha256").update(credential).digest("hex").slice(0, 16) : "none"
}

export function parseCatalogStamp(input: unknown): CatalogStamp | undefined {
  if (!isRecord(input) || typeof input.checkedAt !== "number" || typeof input.credential !== "string") return
  return { checkedAt: input.checkedAt, credential: input.credential }
}

/** Whether another copy's discovery is recent enough to stand in for one now; `refreshMs` 0 never is. */
export function isFreshCatalog(stamp: CatalogStamp | undefined, credential: string, refreshMs: number, now = Date.now()) {
  return stamp !== undefined && stamp.credential === credential && now - stamp.checkedAt < refreshMs * FRESH_FRACTION
}

/** `ms` ±10%, so copies started together drift apart instead of polling in step. */
export function jitteredInterval(ms: number) {
  return ms * (0.9 + Math.random() * 0.2)
}

function index(providers: ModelGroup[], keep: (model: DiscoveredModel) => boolean) {
  const known = new Map<string, DiscoveredModel>()
  for (const provider of providers) {
    for (const model of provider.models) {
      if (keep(model)) known.set(`${provider.providerID}/${model.id}`, model)
    }
  }
  return known
}

function mapModels<P extends ModelGroup>(
  providers: P[],
  map: (providerID: string, model: DiscoveredModel) => DiscoveredModel,
): P[] {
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
    ...(typeof model.reasoning === "boolean" ? { reasoning: model.reasoning } : {}),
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

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
