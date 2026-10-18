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
 * The widget for a Session. `lastEndMs` is when its newest step ended as the
 * client saw it, which may be newer than Sextant's newest request; the TTL
 * comes from Sextant only, since the client can't tell 5m from 1h writes.
 */
export function cacheWidget(input: {
  cache?: SessionCache | null
  lastEndMs?: number
  now: number
}): { state: CacheState; text: string } {
  const sextantEnd = input.cache ? Date.parse(input.cache.last_request.ended_at) : undefined
  const ends = [sextantEnd, input.lastEndMs].filter((end): end is number => end !== undefined && Number.isFinite(end))
  if (ends.length === 0) return { state: "none", text: "cache —" }
  const end = Math.max(...ends)
  const expiry = input.cache?.cache_expiry
  if (expiry?.ttl_source === "none" && end === sextantEnd) return { state: "none", text: "cache —" }

  const elapsed = Math.max(0, input.now - end)
  const known = expiry && (expiry.ttl_source === "write" || expiry.ttl_source === "inherited") && expiry.ttl_seconds > 0
  if (!known) return { state: "unknown", text: `cache ${formatDuration(elapsed)} / ?` }
  const ttl = expiry.ttl_seconds * 1000
  const state = elapsed >= ttl ? "cold" : elapsed >= ttl * (1 - COOLING_FRACTION) ? "cooling" : "warm"
  return { state, text: `cache ${formatDuration(elapsed)} / ${formatTTL(expiry.ttl_seconds)}` }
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
