import type { Plugin } from "@opencode/plugin/tui"
import { normalizeGatewayURL } from "./catalog.js"
import {
  getQuota,
  errorMessage,
  refreshQuota,
  renderQuota,
  verdictChanges,
  verdictsOf,
  type QuotaBody,
  type Verdicts,
} from "./quota.js"

/** Same default as the server half's `quotaURL`; kept here so the TUI bundle doesn't load it. */
const DEFAULT_QUOTA_URL = "https://quota.homelab.jonmast.com"
const DEFAULT_QUOTA_POLL_MS = 60_000
const DEFAULT_QUOTA_TIMEOUT_MS = 10_000
export const QUOTA_COMMAND_ID = "bifrost.quota"

export type QuotaOptions = {
  quotaURL: string
  /** How often verdicts are checked for the toast; `0` disables the background check. */
  quotaPollMs: number
  quotaTimeoutMs: number
}

export function readQuotaOptions(input?: Record<string, unknown>): QuotaOptions {
  const num = (value: unknown, fallback: number) =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback
  const url = typeof input?.quotaURL === "string" && input.quotaURL.trim() !== "" ? input.quotaURL : DEFAULT_QUOTA_URL
  return {
    quotaURL: normalizeGatewayURL(url),
    quotaPollMs: num(input?.quotaPollMs, DEFAULT_QUOTA_POLL_MS),
    quotaTimeoutMs: num(input?.quotaTimeoutMs, DEFAULT_QUOTA_TIMEOUT_MS) || DEFAULT_QUOTA_TIMEOUT_MS,
  }
}

type Context = Pick<Plugin.Context, "options" | "keymap" | "ui">

/**
 * The TUI half of the Client Plugin: the Quota command and the verdict-change
 * toast. It never touches a request hook, so the Quota Service can't delay or
 * fail a chat request.
 */
export const clientPluginTui = {
  id: "opencode-bifrost.quota",
  setup: (ctx: Context) => {
    const options = readQuotaOptions(ctx.options)
    let seen: Verdicts | undefined
    let disposed = false
    // Readings are observed in the order they were requested, so a slow poll
    // can't flip a verdict back after a newer command reading.
    let requested = 0
    let observed = 0

    const observe = (ticket: number, body: QuotaBody) => {
      if (disposed || ticket < observed) return
      observed = ticket
      const next = verdictsOf(body)
      const changes = seen ? verdictChanges(seen, next) : []
      // Windows missing from this reading keep their last verdict.
      seen = new Map([...(seen ?? []), ...next])
      for (const change of changes) {
        ctx.ui.toast.show({
          title: "Quota",
          message: `${change.upstream} ${change.window}: ${change.from} → ${change.to}`,
          variant: change.to === "on_track" ? "info" : change.to === "will_exhaust" ? "error" : "warning",
        })
      }
    }

    const show = async () => {
      const ticket = ++requested
      try {
        const reading = await refreshQuota({ quotaURL: options.quotaURL, timeoutMs: options.quotaTimeoutMs })
        if (disposed) return
        observe(ticket, reading.body)
        await ctx.ui.dialog.alert({ title: "Quota", message: renderQuota(reading) })
      } catch (error) {
        if (disposed) return
        ctx.ui.toast.show({
          title: "Quota",
          message: `Quota Service unavailable: ${errorMessage(error)}`,
          variant: "error",
        })
      }
    }

    // The host calls `setup` from a detached continuation, outside the TUI's
    // component tree, where `keymap.layer` throws "Keymap.Provider is missing"
    // and the whole Quota feature is dropped. Register the layer from the
    // always-mounted `app` slot, whose render runs under the host's Keymap
    // provider.
    const disposeLayer = ctx.ui.slot({
      append: "app",
      render: () => {
        ctx.keymap.layer(() => ({
          mode: "global",
          commands: [
            {
              id: QUOTA_COMMAND_ID,
              title: "Show Quota",
              description: "Refresh and show Quota for every Upstream and window",
              group: "Bifrost",
              palette: true,
              slash: { name: "quota" },
              run: () => show(),
            },
          ],
        }))
        return null
      },
    })

    const dispose = () => {
      disposed = true
      disposeLayer()
    }
    if (options.quotaPollMs === 0) return dispose
    let polling = false
    const poll = async () => {
      if (polling) return
      polling = true
      const ticket = ++requested
      try {
        observe(ticket, await getQuota({ quotaURL: options.quotaURL, timeoutMs: options.quotaTimeoutMs }))
      } catch {
        // The background check is best-effort; the command reports errors.
      } finally {
        polling = false
      }
    }
    void poll()
    const timer = setInterval(() => void poll(), options.quotaPollMs)
    return () => {
      dispose()
      clearInterval(timer)
    }
  },
} satisfies Plugin.Definition

export default clientPluginTui
