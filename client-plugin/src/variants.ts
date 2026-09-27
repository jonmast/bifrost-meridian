/**
 * Reasoning-level variants for OpenCode Go models.
 *
 * The Gateway's `/v1/models` does not report reasoning levels for
 * `opencode-go/*`: opencode.ai lists bare IDs and Bifrost passes them through
 * without `reasoning` data (checked against Bifrost 411d62b, 2026-09-27). So
 * models.dev's `reasoning_options` is the primary source, and a static table
 * covers models.dev being unreachable or not knowing a model.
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
 * Reads effort levels from a models.dev `reasoning_options` array. Returns
 * `undefined` when the field is absent (unknown), and `[]` when models.dev
 * describes the model's reasoning but offers no effort levels (toggle- or
 * budget-only), so the fallback table only fills genuine gaps.
 */
export function parseReasoningEfforts(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return
  const levels = value.flatMap((option) =>
    typeof option === "object" &&
    option !== null &&
    (option as Record<string, unknown>).type === "effort" &&
    Array.isArray((option as Record<string, unknown>).values)
      ? ((option as Record<string, unknown>).values as unknown[]).filter(
          (level): level is string => typeof level === "string" && level.trim() !== "",
        )
      : [],
  )
  return [...new Set(levels)]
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
