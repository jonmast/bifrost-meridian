/**
 * Sextant's per-Session cache view (`GET /v1/cache/{id}`) and the cache
 * widget's state: the time since the Session's last request over its TTL,
 * against its Cache Expiry. Nothing here is on the request path.
 */

/** `GET /v1/cache/{id}` (quota-service `sessionCacheResponse`). */
export type SessionCache = {
  cache_expiry: {
    expires_at: string | null
    ttl_seconds: number
    /** `write`, `inherited`, `none` (newest request used no cache) or `unknown`. */
    ttl_source: string
    expired: boolean
  }
  last_request: {
    at: string
    ended_at: string
    classification: string
    miss_cause?: string
    cache_write_tokens: number
  }
}

/** Warm, Cooling and Cold are against a known TTL; unknown and none are not. */
export type CacheState = "warm" | "cooling" | "cold" | "unknown" | "none"

/** A Warm Session in the last tenth of its TTL is Cooling, as in Sextant's panel. */
export const COOLING_FRACTION = 0.1

/**
 * How far apart the client's and Sextant's ends of one request may be, across
 * two clocks and Sextant's latency-derived end, and still be the same request.
 */
const SAME_REQUEST_MS = 10_000

const MISS_CAUSES: Record<string, string> = {
  model_switch: "Model switch",
  compaction: "Compaction",
  expired: "Expired",
  unknown: "Unknown",
}

/** A step's prompt cache tokens, as OpenCode reports them. */
export type StepTokens = { read: number; write: number }

/** The client's newest step in a Session. */
export type LocalStep = {
  endMs: number
  /** Against the step before it; unset when the client saw no step before it. */
  missed?: boolean
  written: number
}

/** Sextant's Cache Miss rule: reading less than the previous request left in the cache. */
export function stepMissed(prev: StepTokens, step: StepTokens): boolean {
  return step.read < prev.read + prev.write
}

/** `null` when Sextant has no request recorded for the Session. */
export async function getSessionCache(input: {
  quotaURL: string
  sessionID: string
  timeoutMs: number
}): Promise<SessionCache | null> {
  const path = `/v1/cache/${encodeURIComponent(input.sessionID)}`
  const response = await fetch(`${input.quotaURL}${path}`, { signal: AbortSignal.timeout(input.timeoutMs) })
  if (response.status === 404) return null
  if (!response.ok) throw new Error(`GET ${path}: HTTP ${response.status}`)
  return (await response.json()) as SessionCache
}

/**
 * The widget for a Session. `step` is its newest step as the client saw it,
 * which may be newer than Sextant's newest request. The TTL comes from Sextant
 * only, since the client can't tell 5m from 1h writes, and so does the Miss
 * Cause; a miss Sextant hasn't copied yet shows without one.
 */
export function cacheWidget(input: {
  cache?: SessionCache | null
  step?: LocalStep
  now: number
}): { state: CacheState; text: string; miss?: string } {
  const { cache, step } = input
  const sextantEnd = cache ? Date.parse(cache.last_request.ended_at) : undefined
  const ends = [sextantEnd, step?.endMs].filter((end): end is number => end !== undefined && Number.isFinite(end))
  if (ends.length === 0) return { state: "none", text: "cache —" }
  const end = Math.max(...ends)
  // Sextant's newest request is the newest one, or the client's step itself.
  const current = sextantEnd !== undefined && (!step || sextantEnd >= step.endMs - SAME_REQUEST_MS)
  const miss = current
    ? cache?.last_request.classification === "miss"
      ? missLabel(cache.last_request.miss_cause, cache.last_request.cache_write_tokens)
      : undefined
    : step?.missed
      ? missLabel(undefined, step.written)
      : undefined
  const expiry = cache?.cache_expiry
  if (expiry?.ttl_source === "none" && current) return { state: "none", text: "cache —", miss }

  const elapsed = Math.max(0, input.now - end)
  const known = expiry && (expiry.ttl_source === "write" || expiry.ttl_source === "inherited") && expiry.ttl_seconds > 0
  if (!known) return { state: "unknown", text: `cache ${formatDuration(elapsed)} / ?`, miss }
  const ttl = expiry.ttl_seconds * 1000
  const state = elapsed >= ttl ? "cold" : elapsed >= ttl * (1 - COOLING_FRACTION) ? "cooling" : "warm"
  return { state, text: `cache ${formatDuration(elapsed)} / ${formatTTL(expiry.ttl_seconds)}`, miss }
}

function missLabel(cause: string | undefined, written: number): string {
  return ["miss", cause && (MISS_CAUSES[cause] ?? cause), formatTokens(written)].filter(Boolean).join(" ")
}

/** `900`, `4.2k`, `84k`, `1.3M`. */
function formatTokens(n: number): string {
  if (n < 1000) return String(n)
  if (n < 10_000) return `${trimZero((n / 1000).toFixed(1))}k`
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`
  return `${trimZero((n / 1_000_000).toFixed(1))}M`
}

function trimZero(fixed: string): string {
  return fixed.replace(/\.0$/, "")
}

/** Sextant's panel format: `1h 07m`, `12m 04s`, `9s`. */
function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`
  if (m > 0) return `${m}m ${String(s).padStart(2, "0")}s`
  return `${s}s`
}

function formatTTL(seconds: number): string {
  return seconds % 3600 === 0 ? `${seconds / 3600}h` : `${Math.round(seconds / 60)}m`
}
