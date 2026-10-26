import type { Plugin } from "@opencode/plugin/tui"
import { TextAttributes, type RGBA } from "@opentui/core"
import { For, Show, type JSX } from "solid-js"
import { formatCount, formatSpan, meter, pacing, type MeterKind } from "@jonmast/bifrost-client-shared/quota-chart"
import type { QuotaReading, QuotaWindow, UsageSummary } from "@jonmast/bifrost-client-shared/quota"

const METER_WIDTH = 20
const NAME_WIDTH = 10
/** Utilization from which the meter's fill turns amber, then red. */
const WARN_PERCENT = 50
const ERROR_PERCENT = 80
const TOP_MODELS = 5
const MODEL_BAR_WIDTH = 20

type Theme = Plugin.Context["theme"]

export type QuotaDialogData = {
  reading: QuotaReading
  /** Unset when `/v1/usage/summary` failed; the dialog drops the Today section. */
  usage?: UsageSummary
  now: Date
}

const VERDICTS: Record<string, { icon: string; label: string; tone: "success" | "warning" | "error" }> = {
  on_track: { icon: "●", label: "on track", tone: "success" },
  tight: { icon: "▲", label: "tight", tone: "warning" },
  will_exhaust: { icon: "✖", label: "will exhaust", tone: "error" },
}

/**
 * The Quota dialog: per Upstream, each window's meter against an even burn,
 * its verdict and reset, and how far off pace it is with the projection at
 * reset; then today's Gateway traffic.
 */
export function QuotaDialog(props: { theme: Theme; data: QuotaDialogData }): JSX.Element {
  const t = props.theme
  const now = props.data.now.getTime()
  const upstreams = Object.entries(props.data.reading.body.upstreams).sort(([a], [b]) => a.localeCompare(b))
  const notice = props.data.reading.refreshError
    ? `Refresh failed (${props.data.reading.refreshError}); showing the latest data.`
    : props.data.reading.fresh
      ? undefined
      : "Not fresh: the refresh was throttled or a poll failed; showing the latest data."

  return (
    <box flexDirection="column" paddingLeft={2} paddingRight={2} paddingBottom={1}>
      <box flexDirection="row" justifyContent="space-between">
        <text fg={t.text.base} attributes={TextAttributes.BOLD}>
          Quota
        </text>
        <text fg={t.text.muted}>{"esc"}</text>
      </box>
      <Show when={notice}>{(n) => <text fg={t.text.feedback.warning.base}>{n()}</text>}</Show>
      <Show when={upstreams.length === 0}>
        <text fg={t.text.muted}>No Upstreams reported.</text>
      </Show>
      <For each={upstreams}>
        {([name, upstream]) => (
          <box flexDirection="column" paddingTop={1}>
            <text fg={t.text.action.primary.base} attributes={TextAttributes.BOLD}>
              {name}
            </text>
            <Show when={upstream?.last_error}>
              {(error) => <text fg={t.text.feedback.error.base}>{`  last error: ${error()}`}</text>}
            </Show>
            <Show when={Object.keys(upstream?.windows ?? {}).length === 0}>
              <text fg={t.text.muted}>  no readings yet</text>
            </Show>
            <For each={Object.entries(upstream?.windows ?? {})}>
              {([window, w]) => (
                <WindowRows
                  theme={t}
                  name={window}
                  window={w}
                  now={now}
                />
              )}
            </For>
          </box>
        )}
      </For>
      <Show when={props.data.usage}>{(usage) => <Today theme={t} usage={usage()} />}</Show>
      <box flexDirection="row" paddingTop={1}>
        <Legend theme={t} />
      </box>
    </box>
  )
}

function WindowRows(props: { theme: Theme; name: string; window: QuotaWindow; now: number }) {
  const t = props.theme
  const w = props.window
  const verdict = w.verdict ? VERDICTS[w.verdict] : undefined
  const used = typeof w.utilization === "number" && Number.isFinite(w.utilization) ? w.utilization : 0
  const fill = used < WARN_PERCENT ? t.text.feedback.success.base : used < ERROR_PERCENT ? t.text.feedback.warning.base : t.text.feedback.error.base
  const meterColor = (kind: MeterKind): RGBA =>
    kind === "used" ? fill : kind === "deficit" ? t.text.feedback.error.base : kind === "reserve" ? t.text.feedback.success.base : t.text.muted
  const resets = w.resets_at ? Date.parse(w.resets_at) - props.now : NaN
  const exhaustsAt = w.projected_exhaustion ? Date.parse(w.projected_exhaustion) : NaN
  const runsOut = Number.isFinite(exhaustsAt) && exhaustsAt > props.now
  const pace = pacing(w)
  const projected = typeof w.projected_used_percent === "number" ? `→${Math.round(w.projected_used_percent)}% at reset` : undefined
  const detail = [
    pace && (pace.state === "on_pace" ? "on pace" : `${pace.state} ${Math.round(Math.abs(pace.points))}%`),
    pace && (runsOut ? `runs out in ${formatSpan(exhaustsAt - props.now)}` : pace.state === "on_pace" ? undefined : "lasts"),
    projected,
  ]
    .filter(Boolean)
    .join(" · ")

  return (
    <box flexDirection="column">
      <box flexDirection="row" justifyContent="space-between">
        <box flexDirection="row">
          <text fg={t.text.base}>{`  ${props.name.padEnd(NAME_WIDTH)}`}</text>
          <For each={meter(w, METER_WIDTH)}>{(s) => <text fg={meterColor(s.kind)}>{s.text}</text>}</For>
          <text fg={fill} attributes={TextAttributes.BOLD}>{` ${percent(w.utilization).padStart(4)}`}</text>
          <Show when={verdict}>
            {(v) => <text fg={t.text.feedback[v().tone].base}>{`  ${v().icon} ${v().label}`}</text>}
          </Show>
          <Show when={w.stale}>
            <text fg={t.text.feedback.warning.muted} attributes={TextAttributes.ITALIC}>{" [stale]"}</text>
          </Show>
        </box>
        <Show when={Number.isFinite(resets)}>
          <text fg={t.text.muted}>{resets > 0 ? `resets in ${formatSpan(resets)}` : "reset passed"}</text>
        </Show>
      </box>
      <Show when={detail}>
        <text fg={runsOut ? t.text.feedback.warning.base : t.text.muted}>{`${" ".repeat(NAME_WIDTH + 2)}${detail}`}</text>
      </Show>
    </box>
  )
}

function Today(props: { theme: Theme; usage: UsageSummary }) {
  const t = props.theme
  const { totals, last_30m: rate } = props.usage
  const cacheRead = totals.input_tokens > 0 ? totals.cache_read_tokens / totals.input_tokens : undefined
  const models = props.usage.top_models.filter((m) => m.model && m.tokens > 0).slice(0, TOP_MODELS)
  const top = Math.max(1, ...models.map((m) => m.tokens))
  const nameWidth = Math.max(0, ...models.map((m) => m.model.length))
  const stat = (value: string, label: string, color: RGBA = t.text.base) => (
    <>
      <text fg={color} attributes={TextAttributes.BOLD}>
        {value}
      </text>
      <text fg={t.text.muted}>{` ${label}  `}</text>
    </>
  )

  return (
    <box flexDirection="column" paddingTop={1}>
      <text fg={t.text.action.primary.base} attributes={TextAttributes.BOLD}>
        today
      </text>
      <box flexDirection="row">
        <text>{"  "}</text>
        {stat(formatCount(totals.calls), "calls")}
        <Show when={totals.failures > 0}>{stat(formatCount(totals.failures), "failed", t.text.feedback.error.base)}</Show>
        {stat(formatCount(totals.total_tokens), "tokens")}
        <Show when={cacheRead !== undefined}>
          {stat(`${Math.round((cacheRead ?? 0) * 100)}%`, "cache read", t.text.feedback.success.base)}
        </Show>
        {stat(String(Math.round(rate.rpm)), "rpm")}
        {stat(formatCount(rate.tpm), "tpm")}
      </box>
      <For each={models}>
        {(m) => {
          const filled = Math.max(1, Math.round((m.tokens / top) * MODEL_BAR_WIDTH))
          const hit = m.input_tokens && m.cache_read_tokens !== undefined ? m.cache_read_tokens / m.input_tokens : undefined
          return (
            <box flexDirection="row">
              <text fg={t.text.base}>{`  ${m.model.padEnd(nameWidth)}  `}</text>
              <text fg={t.text.action.primary.base}>{"█".repeat(filled)}</text>
              <Show when={filled < MODEL_BAR_WIDTH}>
                <text fg={t.border.base}>{"░".repeat(MODEL_BAR_WIDTH - filled)}</text>
              </Show>
              <text fg={t.text.muted}>{` ${formatCount(m.tokens)} · ${formatCount(m.calls)} calls`}</text>
              <Show when={hit !== undefined}>
                <text fg={t.text.feedback.success.base}>{` · ${Math.round((hit ?? 0) * 100)}% cache read`}</text>
              </Show>
            </box>
          )
        }}
      </For>
    </box>
  )
}

function Legend(props: { theme: Theme }) {
  const t = props.theme
  return (
    <>
      <text fg={t.text.muted}>{"█ used   "}</text>
      <text fg={t.text.feedback.error.base}>{"▓"}</text>
      <text fg={t.text.muted}>{" ahead of an even pace   "}</text>
      <text fg={t.text.feedback.success.base}>{"▒"}</text>
      <text fg={t.text.muted}>{" behind it   ░ left"}</text>
    </>
  )
}

function percent(value: number | undefined) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "?"
  return `${Math.round(value)}%`
}

/** Opens the Quota dialog over everything else. */
export function showQuotaDialog(ctx: Pick<Plugin.Context, "theme" | "ui">, data: QuotaDialogData): void {
  ctx.ui.dialog.show(() => <QuotaDialog theme={ctx.theme} data={data} />)
  ctx.ui.dialog.set({ size: "large" })
}
