import type { Plugin } from "@opencode/plugin/tui"
import { TextAttributes, type MouseEvent } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { createEffect, createSignal, on, Show } from "solid-js"
import {
  cacheView,
  type CacheDetail,
  getSessionCache,
  newestStep,
  stepMissed,
  type CacheState,
  type LocalStep,
  type SessionCache,
  type StepTokens,
} from "@jonmast/bifrost-client-shared/cache"

/** Sextant copies the Gateway's logs every 30s; refetch once it has the step. */
const SEXTANT_LAG_MS = 35_000
/** Terminal widths, in columns, from which the footer has room for each detail level. */
const FULL_MIN_WIDTH = 120
const COMPACT_MIN_WIDTH = 90

type Context = Pick<Plugin.Context, "data" | "theme" | "ui">

/**
 * The cache widget in the prompt footer: the viewed Session's time since its
 * last request over its TTL, colored by where it stands against its Cache
 * Expiry, and the last request's Cache Miss if it missed. Steps come from
 * OpenCode at once, or from its messages for a Session shown before any step
 * ended here; the TTL and Miss Cause from Sextant's `/v1/cache/{id}`, fetched
 * when a Session is shown and after each step. It trims to the terminal's
 * width, and a click runs `onClick` (the Quota dialog).
 */
export function registerCacheWidget(
  ctx: Context,
  options: { quotaURL: string; timeoutMs: number; sextantLagMs?: number; onClick?: () => void },
): () => void {
  const [now, setNow] = createSignal(Date.now())
  const [steps, setSteps] = createSignal<Record<string, LocalStep>>({})
  const previous = new Map<string, StepTokens>()
  const [caches, setCaches] = createSignal<Record<string, SessionCache | null>>({})
  const pending = new Map<string, ReturnType<typeof setTimeout>>()
  let disposed = false

  const refresh = async (sessionID: string) => {
    try {
      const cache = await getSessionCache({ quotaURL: options.quotaURL, sessionID, timeoutMs: options.timeoutMs })
      if (!disposed) setCaches((all) => ({ ...all, [sessionID]: cache }))
    } catch {
      // Best-effort: without Sextant the count runs over an unknown period.
    }
  }

  const seed = async (sessionID: string) => {
    if (steps()[sessionID]) return
    try {
      await ctx.data.session.message.sync(sessionID)
    } catch {
      return
    }
    const newest = newestStep(ctx.data.session.message.list(sessionID))
    if (!newest || disposed || steps()[sessionID]) return
    previous.set(sessionID, newest.tokens)
    setSteps((all) => ({ ...all, [sessionID]: newest.step }))
  }

  const stopSteps = ctx.data.on("session.step.ended", (event) => {
    const { sessionID } = event.data
    const tokens = event.data.tokens.cache
    const prev = previous.get(sessionID)
    previous.set(sessionID, tokens)
    const step = { endMs: event.created, missed: prev && stepMissed(prev, tokens), written: tokens.write }
    setSteps((all) => ({ ...all, [sessionID]: step }))
    // Not restarted by later steps, so an agent loop still refetches.
    if (pending.has(sessionID)) return
    pending.set(
      sessionID,
      setTimeout(() => {
        pending.delete(sessionID)
        void refresh(sessionID)
      }, options.sextantLagMs ?? SEXTANT_LAG_MS),
    )
  })
  const ticker = setInterval(() => setNow(Date.now()), 1000)

  const style = (state: CacheState) => {
    const { feedback, muted } = ctx.theme.text
    const styles: Record<CacheState, { fg: typeof muted; attributes: number }> = {
      warm: { fg: feedback.success.base, attributes: TextAttributes.NONE },
      cooling: { fg: feedback.warning.base, attributes: TextAttributes.NONE },
      cold: { fg: feedback.error.base, attributes: TextAttributes.STRIKETHROUGH },
      unknown: { fg: muted, attributes: TextAttributes.ITALIC },
      none: { fg: muted, attributes: TextAttributes.NONE },
    }
    return styles[state]
  }

  const CacheStatus = (props: { sessionID: string }) => {
    createEffect(
      on(
        () => props.sessionID,
        (sessionID) => {
          void refresh(sessionID)
          void seed(sessionID)
        },
      ),
    )
    const dimensions = useTerminalDimensions()
    const detail = (): CacheDetail =>
      dimensions().width >= FULL_MIN_WIDTH ? "full" : dimensions().width >= COMPACT_MIN_WIDTH ? "compact" : "minimal"
    const view = () =>
      cacheView({ cache: caches()[props.sessionID], step: steps()[props.sessionID], now: now(), detail: detail() })
    return (
      <box
        flexDirection="row"
        onMouseUp={(event: MouseEvent) => {
          if (event.button !== 0 || !options.onClick) return
          event.stopPropagation()
          options.onClick()
        }}
      >
        <text fg={style(view().state).fg} attributes={style(view().state).attributes}>
          {view().text}
        </text>
        <Show when={view().miss}>{(miss) => <text fg={ctx.theme.text.feedback.error.base}>{` · ${miss()}`}</text>}</Show>
      </box>
    )
  }

  const disposeSlot = ctx.ui.slot({
    append: "prompt.footer.status",
    render: (input) => <Show when={input.sessionID}>{(sessionID) => <CacheStatus sessionID={sessionID()} />}</Show>,
  })

  return () => {
    disposed = true
    disposeSlot()
    stopSteps()
    clearInterval(ticker)
    for (const timer of pending.values()) clearTimeout(timer)
  }
}
