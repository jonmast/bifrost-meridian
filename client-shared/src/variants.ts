/**
 * Reasoning-level variants for Claude, OpenCode Go and Copilot models.
 *
 * The Gateway's `/v1/models` does not report reasoning levels for
 * `opencode-go/*`: opencode.ai lists bare IDs and Bifrost passes them through
 * without `reasoning` data (checked against Bifrost 411d62b, 2026-09-27). So
 * models.dev's `reasoning_options` is the primary source for every Upstream.
 * For Go, a static table covers models.dev being unreachable or not knowing a
 * model; models.dev covers Claude and Copilot well enough to need none.
 */

import type { ModelVariant } from "./catalog.js"

/**
 * Effort levels per Go model, snapshotted from models.dev (2026-09-27, active
 * models only). Refresh when Go adds reasoning models.
 */
export const GO_REASONING_FALLBACK: Readonly<Record<string, readonly string[]>> = {
  "deepseek-v4-flash": ["low", "high", "max"],
  "deepseek-v4-flash-vision-exp": ["low", "high", "max"],
  "deepseek-v4-pro": ["high", "max"],
  "deepseek-v4.1-flash": ["low", "high", "max"],
  "glm-5.2": ["high", "max"],
  "glm-5.3": ["low", "high", "max"],
  "glm-5.3-flash": ["low", "high", "max"],
  "gpt-5.6-luna": ["none", "low", "medium", "high", "xhigh", "max"],
  "gpt-6-luna": ["none", "low", "medium", "high", "xhigh", "max"],
  "grok-4.6": ["low", "medium", "high", "xhigh"],
  "grok-4.7": ["low", "medium", "high", "xhigh"],
  hy3: ["none", "low", "high"],
  "hy4-preview": ["none", "high"],
  "kimi-k3": ["max"],
  "muse-spark-1.2-contributor": ["minimal", "low", "medium", "high", "xhigh"],
  "muse-spark-1.3-contributor": ["minimal", "low", "medium", "high", "xhigh"],
  "qwen3.8-flash": ["low", "medium", "xhigh"],
  "qwen3.8-max": ["low", "medium", "xhigh"],
  "space-bunny-free": ["low", "medium", "high", "xhigh", "max"],
}

/**
 * Variants for one Go model. models.dev's levels win when it describes the
 * model; otherwise the static table applies; otherwise there are none.
 */
export function goReasoningVariants(modelID: string, efforts: string[] | undefined): ModelVariant[] {
  const levels = efforts ?? GO_REASONING_FALLBACK[modelID] ?? []
  // Bifrost's OpenAI-compatible route reads `reasoning_effort` and re-applies
  // it in the Upstream's own format.
  return levels.map((level) => ({ id: level, body: { reasoning_effort: level } }))
}

/**
 * Variants for one Copilot model, from models.dev's levels only. The Go
 * fallback table is deliberately not used: it is snapshotted from OpenCode
 * Go's catalog, and a bare ID that both Upstreams serve (a Claude model, say)
 * does not carry Go's levels on Copilot.
 */
export function copilotReasoningVariants(efforts: string[] | undefined): ModelVariant[] {
  return (efforts ?? []).map((level) => ({ id: level, body: { reasoning_effort: level } }))
}

/** Variants for one Claude model, from models.dev's levels only. */
export function claudeReasoningVariants(efforts: string[] | undefined): ModelVariant[] {
  // Passthrough forwards the body untouched, so the level goes in Anthropic's
  // own shape; Meridian reads `output_config.effort`.
  return (efforts ?? []).map((level) => ({ id: level, body: { output_config: { effort: level } } }))
}
