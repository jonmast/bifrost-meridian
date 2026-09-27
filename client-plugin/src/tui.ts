import type { Plugin } from "@opencode/plugin/tui"
import { normalizeGatewayURL } from "./catalog.js"
import {
  getQuota,
  message,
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
export const quotaPlugin = {
  id: "opencode-bifrost.quota",
  setup: (ctx: Context) => {
    const options = readQuotaOptions(ctx.options)
    let seen: Verdicts | undefined

    const observe = (body: QuotaBody) => {
      const next = verdictsOf(body)
      const changes = seen ? verdictChanges(seen, next) : []
      // Windows missing from this reading keep their last verdict.
      seen = new Map([...(seen ?? []), ...next])
      for (const change of changes) {
        ctx.ui.toast.show({
          title: "Quota",
          message: `${change.upstream} ${change.window}: ${change.from} → ${change.to}`,
          variant: change.to === "on_track" ? "info" : "warning",
        })
      }
    }

    const show = async () => {
      try {
        const reading = await refreshQuota({ quotaURL: options.quotaURL, timeoutMs: options.quotaTimeoutMs })
        observe(reading.body)
        await ctx.ui.dialog.alert({ title: "Quota", message: renderQuota(reading) })
      } catch (error) {
        ctx.ui.toast.show({
          title: "Quota",
          message: `Quota Service unavailable: ${message(error)}`,
          variant: "error",
        })
      }
    }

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

    if (options.quotaPollMs === 0) return
    let polling = false
    const poll = async () => {
      if (polling) return
      polling = true
      try {
        observe(await getQuota({ quotaURL: options.quotaURL, timeoutMs: options.quotaTimeoutMs }))
      } catch {
        // The background check is best-effort; the command reports errors.
      } finally {
        polling = false
      }
    }
    void poll()
    const timer = setInterval(() => void poll(), options.quotaPollMs)
    return () => clearInterval(timer)
  },
} satisfies Plugin.Definition

export default quotaPlugin
