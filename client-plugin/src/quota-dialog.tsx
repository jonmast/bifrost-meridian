import type { Plugin } from "@opencode/plugin/tui"
import { TextAttributes, type RGBA } from "@opentui/core"
import { For, Show, type JSX } from "solid-js"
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
import type { QuotaReading, QuotaWindow, UsageSummary } from "@jonmast/bifrost-client-shared/quota"

type Theme = Plugin.Context["theme"]

export type QuotaDialogData = {
  reading: QuotaReading
  /** Unset when `/v1/usage/summary` failed; the dialog drops the Today section. */
  usage?: UsageSummary
  now: Date
}

/** The dialog's color for each tone both clients ask for. */
function toneColor(t: Theme, tone: Tone): RGBA {
  switch (tone) {
    case "base":
      return t.text.base
    case "muted":
      return t.text.muted
    case "accent":
      return t.text.action.primary.base
    case "border":
      return t.border.base
    default:
      return t.text.feedback[tone].base
  }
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
  const notice = quotaNotice(props.data.reading)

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
            <Show when={upstream?.warning}>
              {(warning) => <text fg={t.text.feedback.warning.base}>{`  warning: ${warning()}`}</text>}
            </Show>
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
  const fill = fillTone(w.utilization)
  const resets = w.resets_at ? Date.parse(w.resets_at) - props.now : NaN
  const detail = paceDetail(w, props.now)

  return (
    <box flexDirection="column">
      <box flexDirection="row" justifyContent="space-between">
        <box flexDirection="row">
          <text fg={t.text.base}>{`  ${props.name.padEnd(NAME_WIDTH)}`}</text>
          <For each={meter(w, METER_WIDTH)}>{(s) => <text fg={toneColor(t, meterTone(s.kind, fill))}>{s.text}</text>}</For>
          <text fg={toneColor(t, fill)} attributes={TextAttributes.BOLD}>{` ${percent(w.utilization).padStart(4)}`}</text>
          <Show when={verdict}>
            {(v) => <text fg={toneColor(t, v().tone)}>{`  ${v().icon} ${v().label}`}</text>}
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
        {(d) => <text fg={toneColor(t, d().runsOut ? "warning" : "muted")}>{`${" ".repeat(NAME_WIDTH + 2)}${d().text}`}</text>}
      </Show>
    </box>
  )
}

function Today(props: { theme: Theme; usage: UsageSummary }) {
  const t = props.theme
  const { totals, last_30m: rate } = props.usage
  const cacheRead = cacheReadShare(totals)
  const models = topModels(props.usage)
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
          const hit = cacheReadShare(m)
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

/** Opens the Quota dialog over everything else. */
export function showQuotaDialog(ctx: Pick<Plugin.Context, "theme" | "ui">, data: QuotaDialogData): void {
  ctx.ui.dialog.show(() => <QuotaDialog theme={ctx.theme} data={data} />)
  ctx.ui.dialog.set({ size: "large" })
}
