/**
 * Quota Service client: fetches and renders `GET /v1/quota`, and detects
 * verdict changes between readings. Nothing here is on the request path.
 */

/** One window of `GET /v1/quota` (quota-service `windowView`). */
export type QuotaWindow = {
  utilization: number
  resets_at: string | null
  fetched_at: string
  stale: boolean
  projected_exhaustion: string | null
  verdict: string | null
  confidence: string | null
  /** The utilization projected at reset that `verdict` is based on. */
  projected_used_percent?: number | null
  /** How far through the window `fetched_at` is, 0–1. */
  elapsed_fraction?: number | null
  window_seconds?: number | null
  /** Not served yet; arrives with the CPA seed import (#37). */
  seeded?: boolean
}

export type QuotaUpstream = {
  last_error: string | null
  /** Something to tell the user that isn't an error, e.g. a login that expires; stable while the situation holds. */
  warning?: string | null
  /** When the Upstream's login expires; informational, and unset when unknown. */
  login_expires_at?: string | null
  windows: Record<string, QuotaWindow>
}

/** `GET /v1/quota`; `POST /v1/quota/refresh` returns the same body plus `fresh`. */
export type QuotaBody = {
  upstreams: Record<string, QuotaUpstream>
}

export type RefreshBody = QuotaBody & { fresh: boolean }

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
    const body = parseBody(await call(`${input.quotaURL}/v1/quota/refresh`, "POST", input.timeoutMs)) as RefreshBody
    return { body: { upstreams: body.upstreams }, fresh: body.fresh !== false }
  } catch (error) {
    return { body: await getQuota(input), fresh: false, refreshError: errorMessage(error) }
  }
}

/** `GET /v1/usage/summary`: the Gateway's traffic since the start of today. */
export type UsageSummary = {
  since: string
  totals: {
    calls: number
    failures: number
    total_tokens: number
    input_tokens: number
    cache_read_tokens: number
    cache_write_tokens: number
    output_tokens: number
  }
  last_30m: { rpm: number; tpm: number }
  /** `input_tokens` and `cache_read_tokens` are unset from a Quota Service that predates them. */
  top_models: Array<{ model: string; calls: number; tokens: number; input_tokens?: number; cache_read_tokens?: number }>
}

export async function getUsageSummary(input: { quotaURL: string; timeoutMs: number }): Promise<UsageSummary> {
  return (await call(`${input.quotaURL}/v1/usage/summary`, "GET", input.timeoutMs)) as UsageSummary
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

/** Verdicts from least to most severe. */
const VERDICT_ORDER = ["on_track", "tight", "will_exhaust"]
/** Projected percent at which each verdict starts (quota-service `verdictFor`). */
const VERDICT_FLOOR: Record<string, number> = { tight: 90, will_exhaust: 100 }
/** How far below a verdict's floor the projection must fall before an easing is reported. */
export const VERDICT_HYSTERESIS = 5

/**
 * The verdict to report for a window. Escalations are reported at once; an
 * easing only once the projection has fallen `VERDICT_HYSTERESIS` points
 * below the current verdict's floor, so a projection hovering on a boundary
 * doesn't announce every crossing.
 */
export function settleVerdict(previous: string | undefined, next: string, projected: number | null | undefined): string {
  if (previous === undefined || typeof projected !== "number" || !Number.isFinite(projected)) return next
  const from = VERDICT_ORDER.indexOf(previous)
  const to = VERDICT_ORDER.indexOf(next)
  if (from < 0 || to < 0 || to >= from) return next
  const floor = VERDICT_FLOOR[previous]
  if (floor === undefined || projected < floor - VERDICT_HYSTERESIS) return next
  return previous
}

function settledVerdictsOf(body: QuotaBody, previous: Verdicts | undefined): Verdicts {
  const verdicts: Verdicts = new Map()
  for (const [upstream, info] of Object.entries(body.upstreams)) {
    for (const [window, w] of Object.entries(info?.windows ?? {})) {
      if (typeof w?.verdict !== "string" || !w.verdict) continue
      const key = `${upstream}/${window}`
      verdicts.set(key, settleVerdict(previous?.get(key), w.verdict, w.projected_used_percent))
    }
  }
  return verdicts
}

/**
 * Remembers the last reported verdict of every window and reports changes,
 * with hysteresis on easings (see `settleVerdict`). Readings are observed in
 * the order they were requested, so a slow poll can't flip a verdict back
 * after a newer command reading: take a ticket before each request and
 * observe its reading with it.
 */
export function verdictTracker() {
  let seen: Verdicts | undefined
  let requested = 0
  let observed = 0
  return {
    ticket: () => ++requested,
    observe: (ticket: number, body: QuotaBody): VerdictChange[] => {
      if (ticket < observed) return []
      observed = ticket
      const next = settledVerdictsOf(body, seen)
      const changes = seen ? verdictChanges(seen, next) : []
      // Windows missing from this reading keep their last verdict.
      seen = new Map([...(seen ?? []), ...next])
      return changes
    },
  }
}

/** How loudly to announce a verdict change. */
export function changeSeverity(change: VerdictChange): "info" | "warning" | "error" {
  return change.to === "on_track" ? "info" : change.to === "will_exhaust" ? "error" : "warning"
}

/** A warning an Upstream reports, and which Upstream reported it. */
export type QuotaWarning = { upstream: string; text: string }

/**
 * Remembers the warnings each Upstream has reported and reports the ones it
 * hasn't yet. The text is stable while the situation holds (it carries an
 * absolute time, not a countdown), so a changed text is a new warning and one
 * that disappears and comes back unchanged isn't. `observe` takes the reading's
 * ticket from `verdictTracker`, so a slow poll can't announce a warning after a
 * newer reading.
 */
export function warningTracker() {
  const announced = new Map<string, Set<string>>()
  let observed = 0
  return {
    observe: (ticket: number, body: QuotaBody): QuotaWarning[] => {
      if (ticket < observed) return []
      observed = ticket
      const warnings: QuotaWarning[] = []
      for (const [upstream, info] of Object.entries(body.upstreams)) {
        const text = info?.warning
        if (typeof text !== "string" || text === "") continue
        const texts = announced.get(upstream) ?? new Set<string>()
        if (texts.has(text)) continue
        texts.add(text)
        announced.set(upstream, texts)
        warnings.push({ upstream, text })
      }
      return warnings
    },
  }
}

function splitKey(key: string) {
  const i = key.lastIndexOf("/")
  return i < 0 ? [key] : [key.slice(0, i), key.slice(i + 1)]
}

export function renderQuota(reading: QuotaReading, now = new Date()): string {
  const lines: string[] = []
  if (reading.refreshError) lines.push(`Refresh failed (${reading.refreshError}); showing the latest data.`)
  else if (!reading.fresh) lines.push("Not fresh: the refresh was throttled or a poll failed; showing the latest data.")

  const upstreams = Object.entries(reading.body.upstreams).sort(([a], [b]) => a.localeCompare(b))
  if (upstreams.length === 0) lines.push("No Upstreams reported.")
  for (const [name, upstream] of upstreams) {
    if (lines.length > 0) lines.push("")
    lines.push(name)
    if (upstream?.warning) lines.push(`  warning: ${upstream.warning}`)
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
