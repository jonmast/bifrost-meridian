/**
 * Turns the Gateway's discovered models into the two providers the Client
 * Plugin registers. Discovery itself is shared with the Pi extension
 * (`client-shared/`).
 */

import {
  isRecord,
  parseCachedModels,
  type DiscoveredModel,
  type DiscoveredModels,
} from "@jonmast/bifrost-client-shared/catalog"

export {
  credentialFingerprint,
  discoverModels,
  isFreshCatalog,
  jitteredInterval,
  normalizeGatewayURL,
  parseCatalogStamp,
  preserveMetadata,
  preserveVariants,
  type DiscoveredModel,
  type MetadataCatalog,
  type ModelVariant,
} from "@jonmast/bifrost-client-shared/catalog"

export const CLAUDE_PROVIDER_ID = "bifrost-claude"
/**
 * OpenCode only sends its `x-opencode-*` headers and its own user agent when
 * the provider ID starts with `opencode`, and opencode.ai needs
 * `x-opencode-session` for sticky routing (bifrost#6815). Revisit once
 * bifrost#6818/#7052 lands.
 */
export const GO_PROVIDER_ID = "opencode-bifrost-go"

/** GitHub Copilot models, served on the Gateway's OpenAI-compatible route. */
export const COPILOT_PROVIDER_ID = "bifrost-copilot"

/** OpenCode's Jev decision models, on the Gateway's System One route. */
export const JEV_PROVIDER_ID = "bifrost-jev"

/** OpenCode Console image models, on the Gateway's OpenAI-compatible route. */
export const IMAGES_PROVIDER_ID = "bifrost-images"

/**
 * The Gateway's decision models. They are hardcoded because the Gateway can't
 * list them: `opencode-jev` allows decisions only, and OpenCode's System One
 * endpoint serves no model list for Bifrost to fall back on. Keep in step with
 * the `opencode-jev` key's models in the chart.
 */
export const JEV_MODELS = [{ id: "jev-1.14", name: "Jev 1.14" }] as const
export const JEV_CONTEXT_WINDOW = 64_000

/**
 * The Jev provider. OpenCode's TypeSafe decisions package posts to
 * `<baseURL>/systemone`, the Gateway's Jev-native route, which Bifrost routes
 * by the `opencode-jev/<model>` the request names.
 */
export function jevProvider(gatewayURL: string) {
  return {
    providerID: JEV_PROVIDER_ID,
    providerName: "Jev (Bifrost)",
    package: "@opencode/ai/providers/typesafe-ai/decisions",
    baseURL: `${gatewayURL}/typesafe/v1`,
    models: JEV_MODELS.map((model) => ({ ...model, upstreamID: `opencode-jev/${model.id}` })),
  }
}

/**
 * OpenCode Console's image models. They are hardcoded because the Console
 * model list omits image models, so the Gateway can't discover them. Keep in
 * step with the chart's `opencode-images` provider.
 */
export const IMAGE_MODELS = [{ id: "gemini-nano-banana-2.1", name: "Nano Banana 2.1" }] as const
export const IMAGE_CONTEXT_WINDOW = 32_000

/**
 * The image provider. Its requests go to the Gateway's OpenAI images route,
 * which Bifrost maps onto Gemini's native generateContent for this model.
 */
export function imageProvider(gatewayURL: string) {
  return {
    providerID: IMAGES_PROVIDER_ID,
    providerName: "Images (Bifrost)",
    package: "aisdk:@ai-sdk/openai-compatible",
    baseURL: `${gatewayURL}/v1`,
    models: IMAGE_MODELS.map((model) => ({ ...model, upstreamID: `opencode-images/${model.id}` })),
  }
}

export type DiscoveredProvider = {
  providerID: string
  providerName: string
  package: string
  baseURL: string
  models: DiscoveredModel[]
}

/** Maps discovered models onto the two providers; a provider with no models is left out. */
export function buildProviders(gatewayURL: string, discovered: DiscoveredModels): DiscoveredProvider[] {
  const providers: DiscoveredProvider[] = []
  if (discovered.claude.length > 0) {
    providers.push({
      providerID: CLAUDE_PROVIDER_ID,
      providerName: "Claude (Bifrost)",
      package: "aisdk:@ai-sdk/anthropic",
      // The Anthropic SDK appends `/messages`; passthrough maps the rest of the
      // path onto Meridian, which serves `/v1/messages`.
      baseURL: `${gatewayURL}/anthropic_passthrough/v1`,
      models: discovered.claude,
    })
  }
  if (discovered.go.length > 0) {
    providers.push({
      providerID: GO_PROVIDER_ID,
      providerName: "OpenCode Go (Bifrost)",
      package: "aisdk:@ai-sdk/openai-compatible",
      baseURL: `${gatewayURL}/v1`,
      models: discovered.go,
    })
  }
  if (discovered.copilot.length > 0) {
    providers.push({
      providerID: COPILOT_PROVIDER_ID,
      providerName: "GitHub Copilot (Bifrost)",
      package: "aisdk:@ai-sdk/openai-compatible",
      baseURL: `${gatewayURL}/v1`,
      models: discovered.copilot,
    })
  }
  return providers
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
      typeof provider.providerName !== "string" ||
      typeof provider.package !== "string"
    ) {
      return []
    }
    const models = parseCachedModels(provider.models)
    return models.length > 0 ? [{ ...(provider as DiscoveredProvider), models }] : []
  })
}
