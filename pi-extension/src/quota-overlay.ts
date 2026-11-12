import type { Theme } from "@earendil-works/pi-coding-agent"
import { matchesKey, truncateToWidth, visibleWidth, type Component } from "@earendil-works/pi-tui"
import type { QuotaReading, QuotaWindow, UsageSummary } from "@jonmast/bifrost-client-shared/quota"
import {
  cacheReadShare,
  fillTone,
  formatCount,
  formatSpan,
  meter,
  meterTone,
  METER_WIDTH,
  MODEL_BAR_WIDTH,
  NAME_WIDTH,
  paceDetail,
  percent,
  quotaNotice,
  topModels,
  VERDICTS,
  type Tone,
} from "@jonmast/bifrost-client-shared/quota-chart"

export type QuotaOverlayData = {
  reading: QuotaReading
  /** Unset when `/v1/usage/summary` failed; the overlay drops the Today section. */
  usage?: UsageSummary
  now: Date
}

/** Pi's theme color for each tone both clients ask for. */
function toneColor(tone: Tone): Parameters<Theme["fg"]>[0] {
  switch (tone) {
    case "base":
      return "text"
    case "muted":
      return "muted"
    case "accent":
      return "accent"
    case "border":
      return "border"
    default:
      return tone
  }
}

/** How `ui.custom` sizes the overlay: nine tenths of the terminal, centred, within limits. */
export const QUOTA_OVERLAY_OPTIONS = { overlay: true, overlayOptions: { anchor: "center", width: "90%", minWidth: 60, maxHeight: "90%" } } as const

/**
 * The Quota overlay, as the OpenCode Client Plugin's dialog: per Upstream,
 * each window's meter against an even burn, its verdict and reset, and how
 * far off pace it is with the projection at reset; then today's Gateway
 * traffic. Esc, Enter or `q` closes it.
 */
export class QuotaOverlay implements Component {
  constructor(
    private readonly theme: Theme,
    private readonly data: QuotaOverlayData,
    private readonly done: () => void,
  ) {}

  handleInput(data: string): void {
    if (matchesKey(data, "escape") || matchesKey(data, "return") || data === "q") this.done()
  }

  invalidate(): void {}

  render(width: number): string[] {
    const t = this.theme
    const inner = Math.max(1, width - 4)
    const row = (content = "") => {
      const fitted = truncateToWidth(content, inner, t.fg("dim", "…"))
      return `${t.fg("border", "│")} ${fitted}${" ".repeat(Math.max(0, inner - visibleWidth(fitted)))} ${t.fg("border", "│")}`
    }
    const body = this.lines(inner)
    return [
      t.fg("border", `╭${"─".repeat(width - 2)}╮`),
      ...body.map(row),
      t.fg("border", `╰${"─".repeat(width - 2)}╯`),
    ]
  }

  private lines(width: number): string[] {
    const t = this.theme
    const now = this.data.now.getTime()
    const { reading, usage } = this.data
    const upstreams = Object.entries(reading.body.upstreams).sort(([a], [b]) => a.localeCompare(b))
    const notice = quotaNotice(reading)

    const lines = [spread(t.bold(t.fg("text", "Quota")), t.fg("muted", "esc"), width)]
    if (notice) lines.push(t.fg("warning", notice))
    if (upstreams.length === 0) lines.push(t.fg("muted", "No Upstreams reported."))
    for (const [name, upstream] of upstreams) {
      lines.push("", t.bold(t.fg("accent", name)))
      if (upstream?.warning) lines.push(t.fg("warning", `  warning: ${upstream.warning}`))
      if (upstream?.last_error) lines.push(t.fg("error", `  last error: ${upstream.last_error}`))
      const windows = Object.entries(upstream?.windows ?? {})
      if (windows.length === 0) lines.push(t.fg("muted", "  no readings yet"))
      for (const [window, w] of windows) lines.push(...this.windowRows(window, w, now, width))
    }
    if (usage) lines.push("", ...this.today(usage))
    lines.push(
      "",
      t.fg("muted", "█ used   ") +
        t.fg("error", "▓") +
        t.fg("muted", " ahead of an even pace   ") +
        t.fg("success", "▒") +
        t.fg("muted", " behind it   ░ left"),
    )
    return lines
  }

  private windowRows(name: string, w: QuotaWindow, now: number, width: number): string[] {
    const t = this.theme
    const verdict = w.verdict ? VERDICTS[w.verdict] : undefined
    const fill = fillTone(w.utilization)
    const resets = w.resets_at ? Date.parse(w.resets_at) - now : NaN
    const detail = paceDetail(w, now)

    const left =
      t.fg("text", `  ${name.padEnd(NAME_WIDTH)}`) +
      meter(w, METER_WIDTH)
        .map((s) => t.fg(toneColor(meterTone(s.kind, fill)), s.text))
        .join("") +
      t.bold(t.fg(toneColor(fill), ` ${percent(w.utilization).padStart(4)}`)) +
      (verdict ? t.fg(toneColor(verdict.tone), `  ${verdict.icon} ${verdict.label}`) : "") +
      (w.stale ? t.italic(t.fg("warning", " [stale]")) : "")
    const right = Number.isFinite(resets) ? t.fg("muted", resets > 0 ? `resets in ${formatSpan(resets)}` : "reset passed") : ""
    const rows = [spread(left, right, width)]
    if (detail) rows.push(t.fg(toneColor(detail.runsOut ? "warning" : "muted"), `${" ".repeat(NAME_WIDTH + 2)}${detail.text}`))
    return rows
  }

  private today(usage: UsageSummary): string[] {
    const t = this.theme
    const { totals, last_30m: rate } = usage
    const cacheRead = cacheReadShare(totals)
    const models = topModels(usage)
    const top = Math.max(1, ...models.map((m) => m.tokens))
    const nameWidth = Math.max(0, ...models.map((m) => m.model.length))
    const stat = (value: string, label: string, tone: Tone = "base") =>
      t.bold(t.fg(toneColor(tone), value)) + t.fg("muted", ` ${label}  `)

    const stats = [
      stat(formatCount(totals.calls), "calls"),
      totals.failures > 0 ? stat(formatCount(totals.failures), "failed", "error") : "",
      stat(formatCount(totals.total_tokens), "tokens"),
      cacheRead !== undefined ? stat(`${Math.round(cacheRead * 100)}%`, "cache read", "success") : "",
      stat(String(Math.round(rate.rpm)), "rpm"),
      stat(formatCount(rate.tpm), "tpm"),
    ]
    const lines = [t.bold(t.fg("accent", "today")), `  ${stats.join("")}`]
    for (const m of models) {
      const filled = Math.max(1, Math.round((m.tokens / top) * MODEL_BAR_WIDTH))
      const hit = cacheReadShare(m)
      lines.push(
        t.fg("text", `  ${m.model.padEnd(nameWidth)}  `) +
          t.fg("accent", "█".repeat(filled)) +
          t.fg("border", "░".repeat(MODEL_BAR_WIDTH - filled)) +
          t.fg("muted", ` ${formatCount(m.tokens)} · ${formatCount(m.calls)} calls`) +
          (hit !== undefined ? t.fg("success", ` · ${Math.round(hit * 100)}% cache read`) : ""),
      )
    }
    return lines
  }
}

/** `left`, then `right` flush with `width`, at least two columns apart. */
function spread(left: string, right: string, width: number): string {
  if (!right) return left
  return left + " ".repeat(Math.max(2, width - visibleWidth(left) - visibleWidth(right))) + right
}
