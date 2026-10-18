import type { Plugin } from "@opencode/plugin/tui"
import { TextAttributes } from "@opentui/core"
import { createEffect, createSignal, on, Show } from "solid-js"
import { cacheWidget, getSessionCache, type CacheState, type SessionCache } from "@jonmast/bifrost-client-shared/cache"

/** Sextant copies the Gateway's logs every 30s; refetch once it has the step. */
const SEXTANT_LAG_MS = 35_000

type Context = Pick<Plugin.Context, "data" | "theme" | "ui">

/**
 * The cache widget in the prompt footer: the viewed Session's time since its
 * last request over its TTL, coloured by where it stands against its Cache
 * Expiry. Step ends come from OpenCode at once; the TTL from Sextant's
 * `/v1/cache/{id}`, fetched when a Session is shown and after each step.
 */
export function registerCacheWidget(ctx: Context, options: { quotaURL: string; timeoutMs: number }): () => void {
  const [now, setNow] = createSignal(Date.now())
  const [ends, setEnds] = createSignal<Record<string, number>>({})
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

  const stopSteps = ctx.data.on("session.step.ended", (event) => {
    const { sessionID } = event.data
    setEnds((all) => ({ ...all, [sessionID]: event.created }))
    clearTimeout(pending.get(sessionID))
    pending.set(
      sessionID,
      setTimeout(() => {
        pending.delete(sessionID)
        void refresh(sessionID)
      }, SEXTANT_LAG_MS),
    )
  })
  const ticker = setInterval(() => setNow(Date.now()), 1000)

  const color = (state: CacheState) => {
    const { feedback, muted } = ctx.theme.text
    if (state === "warm") return feedback.success.base
    if (state === "cooling") return feedback.warning.base
    if (state === "cold") return feedback.error.base
    return muted
  }
  const attributes = (state: CacheState) =>
    state === "cold" ? TextAttributes.STRIKETHROUGH : state === "unknown" ? TextAttributes.ITALIC : TextAttributes.NONE

  const CacheStatus = (props: { sessionID: string }) => {
    createEffect(on(() => props.sessionID, (sessionID) => void refresh(sessionID)))
    const view = () => cacheWidget({ cache: caches()[props.sessionID], lastEndMs: ends()[props.sessionID], now: now() })
    return (
      <text fg={color(view().state)} attributes={attributes(view().state)}>
        {view().text}
      </text>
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
