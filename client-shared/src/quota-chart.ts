/**
 * Text charts for the Quota dialog and the Pi overlay: a meter per window
 * comparing its utilization with an even burn over the window's time so far,
 * and the wording and thresholds both clients draw beside it.
 */

import type { QuotaReading, QuotaWindow, UsageSummary } from "./quota.js"

export type MeterKind = "used" | "deficit" | "reserve" | "empty"

/** A run of cells of one kind. */
export type MeterSegment = { kind: MeterKind; text: string }

const CHARS: Record<MeterKind, string> = { used: "█", deficit: "▓", reserve: "▒", empty: "░" }

/** Sizes both clients lay their Quota view out with. */
export const METER_WIDTH = 20
export const NAME_WIDTH = 10
export const TOP_MODELS = 5
export const MODEL_BAR_WIDTH = 20
/** Utilization from which the meter's fill turns amber, then red. */
export const WARN_PERCENT = 50
export const ERROR_PERCENT = 80

/** A color a Quota view asks its client's theme for. */
export type Tone = "base" | "muted" | "accent" | "border" | "success" | "warning" | "error"

export const VERDICTS: Record<string, { icon: string; label: string; tone: Tone }> = {
  on_track: { icon: "●", label: "on track", tone: "success" },
  tight: { icon: "▲", label: "tight", tone: "warning" },
  will_exhaust: { icon: "✖", label: "will exhaust", tone: "error" },
}

/** The meter's fill tone: success below WARN_PERCENT, warning below ERROR_PERCENT, else error. */
export function fillTone(utilization: number | undefined): Tone {
  const used = finite(utilization) ?? 0
  return used < WARN_PERCENT ? "success" : used < ERROR_PERCENT ? "warning" : "error"
}

/** Each meter segment's tone; `used` takes the fill's. */
export function meterTone(kind: MeterKind, fill: Tone): Tone {
  return kind === "used" ? fill : kind === "deficit" ? "error" : kind === "reserve" ? "success" : "muted"
}

/** How fresh the reading is, when it isn't. */
export function quotaNotice(reading: QuotaReading): string | undefined {
  if (reading.refreshError) return `Refresh failed (${reading.refreshError}); showing the latest data.`
  if (reading.fresh) return undefined
  return "Not fresh: the refresh was throttled or a poll failed; showing the latest data."
}

/**
 * The row under a window's meter: how far off an even burn it is, whether it
 * runs out before the reset, and the projection at reset. `runsOut` tints it.
 */
export function paceDetail(w: QuotaWindow, now: number): { text: string; runsOut: boolean } | undefined {
  const pace = pacing(w)
  const exhaustsAt = w.projected_exhaustion ? Date.parse(w.projected_exhaustion) : NaN
  const runsOut = Number.isFinite(exhaustsAt) && exhaustsAt > now
  const projected = typeof w.projected_used_percent === "number" ? `→${Math.round(w.projected_used_percent)}% at reset` : undefined
  const text = [
    pace && (pace.state === "on_pace" ? "on pace" : `${pace.state} ${Math.round(Math.abs(pace.points))}%`),
    pace && (runsOut ? `runs out in ${formatSpan(exhaustsAt - now)}` : pace.state === "on_pace" ? undefined : "lasts"),
    projected,
  ]
    .filter(Boolean)
    .join(" · ")
  return text ? { text, runsOut } : undefined
}

/** Today's busiest models, unnamed and empty ones dropped. */
export function topModels(usage: UsageSummary): UsageSummary["top_models"] {
  return usage.top_models.filter((m) => m.model && m.tokens > 0).slice(0, TOP_MODELS)
}

/** Cache reads as a share of input tokens; unset when there were none. */
export function cacheReadShare(tokens: { input_tokens?: number; cache_read_tokens?: number }): number | undefined {
  const input = tokens.input_tokens
  const read = tokens.cache_read_tokens
  return input && read !== undefined ? read / input : undefined
}

/** `43%`; `?` without a reading. */
export function percent(value: number | undefined): string {
  const used = finite(value)
  return used === undefined ? "?" : `${Math.round(used)}%`
}

/** Within this many points of an even burn, a window is on pace. */
export const ON_PACE_POINTS = 1

/**
 * How a window's utilization stands against an even burn: `points` is
 * utilization minus the elapsed share of the window, positive when ahead of
 * pace (a deficit). Unset without an elapsed fraction.
 */
export function pacing(w: QuotaWindow): { pacePercent: number; points: number; state: "deficit" | "reserve" | "on_pace" } | undefined {
  const elapsed = finite(w.elapsed_fraction)
  const used = finite(w.utilization)
  if (elapsed === undefined || used === undefined) return undefined
  const pacePercent = Math.max(0, Math.min(100, elapsed * 100))
  const points = used - pacePercent
  const state = Math.abs(points) < ON_PACE_POINTS ? "on_pace" : points > 0 ? "deficit" : "reserve"
  return { pacePercent, points, state }
}

/**
 * `width` cells: used up to the lower of utilization and pace, then the gap
 * between them (a deficit when utilization is ahead, a reserve when behind),
 * then empty. Without pacing, just used and empty. Empty runs are dropped.
 */
export function meter(w: QuotaWindow, width: number): MeterSegment[] {
  const cells = (pct: number) => Math.max(0, Math.min(width, Math.round((pct / 100) * width)))
  const used = cells(finite(w.utilization) ?? 0)
  const pace = pacing(w)
  const paced = pace && pace.state !== "on_pace" ? cells(pace.pacePercent) : used
  const lo = Math.min(used, paced)
  const hi = Math.max(used, paced)
  const segments: MeterSegment[] = [
    { kind: "used", text: CHARS.used.repeat(lo) },
    { kind: used > paced ? "deficit" : "reserve", text: (used > paced ? CHARS.deficit : CHARS.reserve).repeat(hi - lo) },
    { kind: "empty", text: CHARS.empty.repeat(width - hi) },
  ]
  return segments.filter((s) => s.text.length > 0)
}

/** `9s`, `12m`, `2h 06m`, `3d 4h`. */
export function formatSpan(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000))
  if (ms < 60_000) return `${Math.max(0, Math.round(ms / 1000))}s`
  const d = Math.floor(minutes / 1440)
  const h = Math.floor((minutes % 1440) / 60)
  const m = minutes % 60
  if (d > 0) return h > 0 ? `${d}d ${h}h` : `${d}d`
  if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`
  return `${m}m`
}

/** `900`, `4.2k`, `84k`, `1.3M`, `2.1B`. */
export function formatCount(n: number): string {
  const units: Array<[number, string]> = [
    [1e9, "B"],
    [1e6, "M"],
    [1e3, "k"],
  ]
  for (const [size, suffix] of units) {
    if (n < size) continue
    const v = n / size
    return `${v < 10 ? trimZero(v.toFixed(1)) : Math.round(v)}${suffix}`
  }
  return String(Math.round(n))
}

function trimZero(fixed: string): string {
  return fixed.replace(/\.0$/, "")
}

function finite(value: number | null | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}
