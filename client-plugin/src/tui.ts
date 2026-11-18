import type { Plugin } from "@opencode/plugin/tui"
import { normalizeGatewayURL } from "@jonmast/bifrost-client-shared/catalog"
import {
  changeSeverity,
  getQuota,
  getUsageSummary,
  errorMessage,
  refreshQuota,
  verdictTracker,
  warningTracker,
  type QuotaBody,
} from "@jonmast/bifrost-client-shared/quota"
import { advisorFeature } from "./advisor-tui.js"
import { registerCacheWidget } from "./cache-widget.js"
import { showQuotaDialog } from "./quota-dialog.js"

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

type Context = Pick<Plugin.Context, "options" | "keymap" | "ui" | "data" | "theme" | "client">

/**
 * The TUI half of the Client Plugin: the Quota command, the verdict-change and
 * warning toasts, the cache widget and the advisor toggle. It never touches a
 * request hook, so Sextant can't delay or fail a chat request.
 */
export const clientPluginTui = {
  id: "opencode-bifrost.quota",
  setup: (ctx: Context) => {
    const options = readQuotaOptions(ctx.options)
    const verdicts = verdictTracker()
    const warnings = warningTracker()
    let disposed = false

    const observe = (ticket: number, body: QuotaBody) => {
      if (disposed) return
      for (const change of verdicts.observe(ticket, body)) {
        ctx.ui.toast.show({
          title: "Quota",
          message: `${change.upstream} ${change.window}: ${change.from} → ${change.to}`,
          variant: changeSeverity(change),
        })
      }
      for (const warning of warnings.observe(ticket, body)) {
        ctx.ui.toast.show({
          title: "Quota",
          message: `${warning.upstream}: ${warning.text}`,
          variant: "warning",
        })
      }
    }

    // One dialog at a time: a repeated click or `/quota` while one is loading is dropped.
    let showing: Promise<void> | undefined
    const show = () => {
      showing ??= load().finally(() => {
        showing = undefined
      })
      return showing
    }

    const load = async () => {
      const ticket = verdicts.ticket()
      const call = { quotaURL: options.quotaURL, timeoutMs: options.quotaTimeoutMs }
      // Today's traffic is an extra: without it the dialog still shows the reading.
      const usage = getUsageSummary(call).then(
        (value) => value,
        () => undefined,
      )
      try {
        const reading = await refreshQuota(call)
        const today = await usage
        if (disposed) return
        observe(ticket, reading.body)
        showQuotaDialog(ctx, { reading, usage: today, now: new Date() })
      } catch (error) {
        if (disposed) return
        ctx.ui.toast.show({
          title: "Quota",
          message: `Quota Service unavailable: ${errorMessage(error)}`,
          variant: "error",
        })
      }
    }

    const advisor = advisorFeature(ctx)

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
            advisor.command,
          ],
        }))
        return null
      },
    })

    const disposeWidget = registerCacheWidget(ctx, {
      quotaURL: options.quotaURL,
      timeoutMs: options.quotaTimeoutMs,
      onClick: () => void show(),
    })

    const dispose = () => {
      disposed = true
      disposeLayer()
      disposeWidget()
      advisor.dispose()
    }
    if (options.quotaPollMs === 0) return dispose
    let polling = false
    const poll = async () => {
      if (polling) return
      polling = true
      const ticket = verdicts.ticket()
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
