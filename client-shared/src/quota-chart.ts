/**
 * Text charts for the Quota dialog: a meter per window comparing its
 * utilization with an even burn over the window's time so far.
 */

import type { QuotaWindow } from "./quota.js"

export type MeterKind = "used" | "deficit" | "reserve" | "empty"

/** A run of cells of one kind. */
export type MeterSegment = { kind: MeterKind; text: string }

const CHARS: Record<MeterKind, string> = { used: "█", deficit: "▓", reserve: "▒", empty: "░" }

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
