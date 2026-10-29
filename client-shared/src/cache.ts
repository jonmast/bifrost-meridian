/**
 * Sextant's per-Session cache view (`GET /v1/cache/{id}`) and the cache
 * widget's state: the time since the Session's last request over its TTL,
 * against its Cache Expiry.
 */

/** `none`: the newest request used no cache; `unknown`: cache reads, but no write with a known TTL. */
export type TTLSource = "write" | "inherited" | "none" | "unknown"
export type Classification = "hit" | "miss" | "neutral"
export type MissCause = "model_switch" | "compaction" | "expired" | "unknown"

/** `GET /v1/cache/{id}` (quota-service `sessionCacheResponse`). */
export type SessionCache = {
  cache_expiry: {
    expires_at: string | null
    ttl_seconds: number
    ttl_source: TTLSource
    expired: boolean
  }
  last_request: {
    at: string
    ended_at: string
    classification: Classification
    miss_cause?: MissCause
    cache_write_tokens: number
  }
}

/**
 * Warm, Cooling and Cold are against a known TTL; unknown has a last request
 * but no known TTL; none has no request yet.
 */
export type CacheState = "warm" | "cooling" | "cold" | "unknown" | "none"

/** A Warm Session in the last tenth of its TTL is Cooling, as in Sextant's panel. */
export const COOLING_FRACTION = 0.1

/**
 * How far apart the client's and Sextant's ends of one request may be, across
 * two clocks and Sextant's latency-derived end, and still be the same request.
 */
const SAME_REQUEST_MS = 10_000

const MISS_CAUSES: Record<MissCause, string> = {
  model_switch: "Model switch",
  compaction: "Compaction",
  expired: "Expired",
  unknown: "Unknown",
}

/** A step's prompt cache tokens, as the client reports them. */
export type StepTokens = { read: number; write: number }

/** Sextant copies the Gateway's logs every 30s; refetch once it has the step. */
export const SEXTANT_LAG_MS = 35_000
/** Terminal widths, in columns, from which the footer has room for each detail level. */
export const FULL_MIN_WIDTH = 120
export const COMPACT_MIN_WIDTH = 90

/** How much of the cache view fits in a footer `columns` wide. */
export function cacheDetail(columns: number): CacheDetail {
  return columns >= FULL_MIN_WIDTH ? "full" : columns >= COMPACT_MIN_WIDTH ? "compact" : "minimal"
}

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

/** A session's completed request, as the client can read it back from history. */
export type Step = { endMs: number; tokens: StepTokens }

/**
 * A Session's newest completed step among `steps`, for when the client saw no
 * step end (it started after it), and its tokens to judge the next.
 */
export function newestStep(steps: readonly Step[]): { step: LocalStep; tokens: StepTokens } | undefined {
  const done = [...steps].sort((a, b) => a.endMs - b.endMs)
  const last = done.at(-1)
  if (!last) return undefined
  const prev = done.at(-2)
  const missed = prev && stepMissed(prev.tokens, last.tokens)
  return { step: { endMs: last.endMs, missed, written: last.tokens.write }, tokens: last.tokens }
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
 * The widget's view of a Session. `step` is its newest step as the client saw
 * it, which may be newer than Sextant's newest request. The TTL comes from
 * Sextant only, since the client can't tell 5m from 1h writes, and so does the
 * Miss Cause; a miss Sextant hasn't copied yet shows without one. A Session
 * whose newest request used no cache (not a Claude Session) has no known TTL.
 *
 * `detail` trims the text for narrow terminals: `compact` drops the `cache`
 * label and the miss's token count (keeping its cause, or the count without
 * one); `minimal` shows only the elapsed time's largest unit and a bare
 * `miss`, leaving the state to the color.
 */
export function cacheView(input: {
  cache?: SessionCache | null
  step?: LocalStep
  now: number
  detail?: CacheDetail
}): { state: CacheState; text: string; miss?: string } {
  const { cache, step } = input
  const detail = input.detail ?? "full"
  const label = detail === "full" ? "cache " : ""
  const last = cache?.last_request
  const sextantEnd = last ? Date.parse(last.ended_at) : undefined
  const ends = [sextantEnd, step?.endMs].filter((end): end is number => end !== undefined && Number.isFinite(end))
  if (ends.length === 0) return { state: "none", text: detail === "minimal" ? "—" : "cache —" }
  const end = Math.max(...ends)

  // Sextant's newest request is newer than the client's step, or is that step.
  const sextantHasNewest = sextantEnd !== undefined && (!step || sextantEnd >= step.endMs - SAME_REQUEST_MS)
  let miss: string | undefined
  if (last && sextantHasNewest) {
    if (last.classification === "miss") miss = missLabel(last.miss_cause, last.cache_write_tokens, detail)
  } else if (step?.missed) {
    miss = missLabel(undefined, step.written, detail)
  }

  const elapsed = Math.max(0, input.now - end)
  const since = detail === "minimal" ? formatDurationShort(elapsed) : formatDuration(elapsed)
  const expiry = cache?.cache_expiry
  const known = expiry && (expiry.ttl_source === "write" || expiry.ttl_source === "inherited") && expiry.ttl_seconds > 0
  if (!known) return { state: "unknown", text: detail === "minimal" ? since : `${label}${since} / ?`, miss }
  const ttl = expiry.ttl_seconds * 1000
  const state = elapsed >= ttl ? "cold" : elapsed >= ttl * (1 - COOLING_FRACTION) ? "cooling" : "warm"
  return { state, text: detail === "minimal" ? since : `${label}${since} / ${formatTTL(expiry.ttl_seconds)}`, miss }
}

/** How much of the cache view fits: see `cacheView`. */
export type CacheDetail = "full" | "compact" | "minimal"

function missLabel(cause: MissCause | undefined, written: number, detail: CacheDetail): string {
  if (detail === "minimal") return "miss"
  const why = cause && MISS_CAUSES[cause]
  if (detail === "compact") return `miss ${why ?? formatTokens(written)}`
  return ["miss", why, formatTokens(written)].filter(Boolean).join(" ")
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

/** The largest unit only: `1h`, `12m`, `9s`. */
function formatDurationShort(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  if (total >= 3600) return `${Math.floor(total / 3600)}h`
  if (total >= 60) return `${Math.floor(total / 60)}m`
  return `${total}s`
}

function formatTTL(seconds: number): string {
  return seconds % 3600 === 0 ? `${seconds / 3600}h` : `${Math.round(seconds / 60)}m`
}
