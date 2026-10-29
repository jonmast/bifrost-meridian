import type { AssistantMessage } from "@earendil-works/pi-ai"
import type { ExtensionAPI, ExtensionContext, MessageEndEvent, SessionEntry } from "@earendil-works/pi-coding-agent"
import {
  cacheDetail,
  cacheView,
  FULL_MIN_WIDTH,
  getSessionCache,
  newestStep,
  SEXTANT_LAG_MS,
  stepMissed,
  type CacheState,
  type LocalStep,
  type SessionCache,
  type Step,
  type StepTokens,
} from "@jonmast/bifrost-client-shared/cache"
import { PROVIDER_ID } from "./models.js"
import type { ExtensionOptions } from "./options.js"

/** The footer status key; Pi sorts statuses by key. */
export const CACHE_STATUS_KEY = "bifrost-cache"
/** Pi doesn't give statuses their width; its footer spans the terminal. */
const terminalColumns = () => process.stdout.columns ?? FULL_MIN_WIDTH

type Theme = ExtensionContext["ui"]["theme"]

/**
 * The cache status in Pi's footer: the viewed session's time since its last
 * request over its TTL, styled by where it stands against its Cache Expiry.
 * Steps come from Pi's finished Bifrost replies at once; the TTL from
 * Sextant's `/v1/cache/{id}`, fetched when the session starts and again once
 * Sextant has copied a step.
 */
export function cacheStatus(
  pi: ExtensionAPI,
  options: Pick<ExtensionOptions, "quotaURL" | "quotaTimeoutMs">,
  deps: { lagMs?: number; terminalColumns?: () => number } = {},
) {
  let current: { ctx: ExtensionContext; sessionId: string } | undefined
  let cache: SessionCache | null | undefined
  let step: LocalStep | undefined
  let previous: StepTokens | undefined
  let ticker: ReturnType<typeof setInterval> | undefined
  let pending: ReturnType<typeof setTimeout> | undefined

  const render = () => {
    if (!current) return
    const { theme } = current.ctx.ui
    const view = cacheView({ cache, step, now: Date.now(), detail: cacheDetail((deps.terminalColumns ?? terminalColumns)()) })
    // Most sessions may never use Bifrost; they get no status at all.
    if (view.state === "none") return current.ctx.ui.setStatus(CACHE_STATUS_KEY, undefined)
    const miss = view.miss ? theme.fg("error", ` · ${view.miss}`) : ""
    current.ctx.ui.setStatus(CACHE_STATUS_KEY, style(theme, view.state, view.text) + miss)
  }

  const refresh = async (sessionId: string) => {
    try {
      const fetched = await getSessionCache({ quotaURL: options.quotaURL, sessionID: sessionId, timeoutMs: options.quotaTimeoutMs })
      if (current?.sessionId !== sessionId) return
      cache = fetched
      render()
    } catch {
      // Best-effort: without Sextant the count runs over an unknown period.
    }
  }

  pi.on("message_end", (event, ctx) => {
    const message = event.message
    if (!current || !isBifrostReply(message)) return
    if (ctx.sessionManager.getSessionId() !== current.sessionId) return
    const tokens = { read: message.usage.cacheRead, write: message.usage.cacheWrite }
    step = { endMs: Date.now(), missed: previous && stepMissed(previous, tokens), written: tokens.write }
    previous = tokens
    render()
    // Not restarted by later steps, so an agent loop still refetches.
    if (pending) return
    const { sessionId } = current
    pending = setTimeout(() => {
      pending = undefined
      void refresh(sessionId)
    }, deps.lagMs ?? SEXTANT_LAG_MS)
  })

  return {
    start: (ctx: ExtensionContext) => {
      // RPC has a UI but no terminal: `setStatus` would stream ANSI over stdout.
      if (ctx.mode !== "tui") return
      const sessionId = ctx.sessionManager.getSessionId()
      current = { ctx, sessionId }
      cache = undefined
      const newest = newestStep(ctx.sessionManager.getBranch().flatMap(stepMessage))
      step = newest?.step
      previous = newest?.tokens
      render()
      void refresh(sessionId)
      ticker = setInterval(render, 1000)
    },
    stop: () => {
      clearInterval(ticker)
      clearTimeout(pending)
      ticker = undefined
      pending = undefined
      try {
        current?.ctx.ui.setStatus(CACHE_STATUS_KEY, undefined)
      } catch {
        // A replaced session's context is stale, and its footer gone with it.
      }
      current = undefined
    },
  }
}

/** A Bifrost reply in the session's branch, as a step ending when Pi appended it. */
function stepMessage(entry: SessionEntry): Step[] {
  if (entry.type !== "message" || !isBifrostReply(entry.message)) return []
  const endMs = Date.parse(entry.timestamp)
  if (!Number.isFinite(endMs)) return []
  const { cacheRead, cacheWrite } = entry.message.usage
  return [{ endMs, tokens: { read: cacheRead, write: cacheWrite } }]
}

/** A finished Bifrost reply; failed and aborted ones are left out, as Sextant leaves out failed requests. */
function isBifrostReply(message: MessageEndEvent["message"]): message is AssistantMessage {
  return (
    message.role === "assistant" &&
    message.provider === PROVIDER_ID &&
    message.stopReason !== "error" &&
    message.stopReason !== "aborted"
  )
}

/** Styling by state; `render` handles `none` before this. */
function style(theme: Theme, state: Exclude<CacheState, "none">, text: string): string {
  switch (state) {
    case "warm":
      return theme.fg("success", text)
    case "cooling":
      return theme.fg("warning", text)
    case "cold":
      return theme.strikethrough(theme.fg("error", text))
    case "unknown":
      return theme.italic(theme.fg("muted", text))
  }
}
