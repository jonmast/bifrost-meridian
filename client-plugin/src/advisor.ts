import type { AdvisorOptions } from "@jonmast/bifrost-client-shared/advisor"

/**
 * The Session metadata key holding a Session's own advisor choice. The TUI's
 * `/advisor` sets it; without it the Session uses the `advisor` option. Kept
 * in the Session, so it survives restarts and every client sees it.
 */
export const ADVISOR_METADATA_KEY = "bifrostAdvisor"

/** Whether a Session with this metadata uses the advisor. */
export function sessionAdvisor(metadata: unknown, options: AdvisorOptions): boolean {
  const own = typeof metadata === "object" && metadata !== null ? (metadata as Record<string, unknown>)[ADVISOR_METADATA_KEY] : undefined
  return typeof own === "boolean" ? own : options.advisor
}
