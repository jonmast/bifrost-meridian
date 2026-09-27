/**
 * Quota Service client: fetches and renders `GET /v1/quota`, and detects
 * verdict changes between readings. Nothing here is on the request path.
 */

export type QuotaWindow = {
  utilization?: number
  resets_at?: string | null
  fetched_at?: string | null
  stale?: boolean
  projected_exhaustion?: string | null
  verdict?: string | null
  confidence?: string | null
  seeded?: boolean
}

export type QuotaUpstream = {
  last_error?: string | null
  fresh?: boolean
  seeded?: boolean
  windows?: Record<string, QuotaWindow>
}

export type QuotaBody = {
  fresh?: boolean
  upstreams: Record<string, QuotaUpstream>
}

export type QuotaReading = {
  body: QuotaBody
  /** `false` when the Quota Service throttled the refresh and returned its latest data instead. */
  fresh: boolean
  /** Set when the refresh call itself failed; `body` is still the current `GET /v1/quota`. */
  refreshError?: string
}

export type VerdictChange = { upstream: string; window: string; from: string; to: string }

/** `upstream/window` → verdict. */
export type Verdicts = Map<string, string>

export async function getQuota(input: { quotaURL: string; timeoutMs: number }): Promise<QuotaBody> {
  return parseBody(await call(`${input.quotaURL}/v1/quota`, "GET", input.timeoutMs))
}

/**
 * Refreshes; the refresh returns the `GET /v1/quota` body. If the refresh
 * fails, falls back to `GET /v1/quota` and reports the refresh error.
 */
export async function refreshQuota(input: { quotaURL: string; timeoutMs: number }): Promise<QuotaReading> {
  try {
    const body = parseBody(await call(`${input.quotaURL}/v1/quota/refresh`, "POST", input.timeoutMs))
    return { body, fresh: isFresh(body) }
  } catch (error) {
    return { body: await getQuota(input), fresh: false, refreshError: errorMessage(error) }
  }
}

async function call(url: string, method: string, timeoutMs: number): Promise<unknown> {
  const response = await fetch(url, { method, signal: AbortSignal.timeout(timeoutMs) })
  if (!response.ok) throw new Error(`${method} ${new URL(url).pathname}: HTTP ${response.status}`)
  return response.json()
}

function parseBody(value: unknown): QuotaBody {
  const upstreams = (value as { upstreams?: unknown } | null)?.upstreams
  if (!upstreams || typeof upstreams !== "object") throw new Error("the Quota Service returned no upstreams")
  return value as QuotaBody
}

/** `fresh` may be reported for the whole body or per Upstream; any `false` means not fresh. */
function isFresh(body: QuotaBody) {
  if (body.fresh === false) return false
  return !Object.values(body.upstreams).some((upstream) => upstream?.fresh === false)
}

export function verdictsOf(body: QuotaBody): Verdicts {
  const verdicts: Verdicts = new Map()
  for (const [upstream, info] of Object.entries(body.upstreams)) {
    for (const [window, w] of Object.entries(info?.windows ?? {})) {
      if (typeof w?.verdict === "string" && w.verdict) verdicts.set(`${upstream}/${window}`, w.verdict)
    }
  }
  return verdicts
}

/** Windows whose verdict differs from the last one seen. Windows seen for the first time are not changes. */
export function verdictChanges(previous: Verdicts, next: Verdicts): VerdictChange[] {
  const changes: VerdictChange[] = []
  for (const [key, to] of next) {
    const from = previous.get(key)
    if (from === undefined || from === to) continue
    const [upstream = key, window = ""] = splitKey(key)
    changes.push({ upstream, window, from, to })
  }
  return changes
}

function splitKey(key: string) {
  const i = key.lastIndexOf("/")
  return i < 0 ? [key] : [key.slice(0, i), key.slice(i + 1)]
}

export function renderQuota(reading: QuotaReading, now = new Date()): string {
  const lines: string[] = []
  if (reading.refreshError) lines.push(`Refresh failed (${reading.refreshError}); showing the latest data.`)
  else if (!reading.fresh) lines.push("Not fresh: the Quota Service throttled the refresh; showing its latest data.")

  const upstreams = Object.entries(reading.body.upstreams).sort(([a], [b]) => a.localeCompare(b))
  if (upstreams.length === 0) lines.push("No Upstreams reported.")
  for (const [name, upstream] of upstreams) {
    if (lines.length > 0) lines.push("")
    lines.push(name + (upstream?.seeded ? " [seeded]" : ""))
    if (upstream?.last_error) lines.push(`  last error: ${upstream.last_error}`)
    const windows = Object.entries(upstream?.windows ?? {})
    if (windows.length === 0) lines.push("  no readings yet")
    for (const [window, w] of windows) lines.push(`  ${renderWindow(window, w, now)}`)
  }
  return lines.join("\n")
}

function renderWindow(name: string, w: QuotaWindow, now: Date) {
  const parts = [`${name}: ${percent(w.utilization)}`]
  if (w.resets_at) parts.push(`resets ${when(w.resets_at, now)}`)
  if (w.verdict) parts.push(w.confidence ? `${w.verdict} (${w.confidence} confidence)` : w.verdict)
  if (w.projected_exhaustion) parts.push(`exhausts ${when(w.projected_exhaustion, now)}`)
  const flags = [w.stale && "stale", w.seeded && "seeded"].filter(Boolean)
  if (flags.length > 0) parts.push(`[${flags.join(", ")}]`)
  return parts.join(" · ")
}

function percent(value: number | undefined) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "?"
  return `${Math.round(value * 10) / 10}%`
}

function when(iso: string, now: Date) {
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return iso
  const minutes = Math.round((at.getTime() - now.getTime()) / 60_000)
  if (minutes <= 0) return `${iso} (passed)`
  const d = Math.floor(minutes / 1440)
  const h = Math.floor((minutes % 1440) / 60)
  const m = minutes % 60
  const span = [d && `${d}d`, h && `${h}h`, (m || (!d && !h)) && `${m}m`].filter(Boolean).join(" ")
  return `in ${span} (${iso})`
}

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}
