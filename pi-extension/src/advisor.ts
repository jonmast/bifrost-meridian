import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent"
import { advisorLabel, type AdvisorOptions } from "@jonmast/bifrost-client-shared/advisor"
import { CLAUDE_API, claudeWirePayload, PROVIDER_ID } from "./models.js"

/** The custom session entry holding a session's own advisor choice. */
export const ADVISOR_ENTRY = "bifrost-advisor"
/** The footer status key; Pi sorts statuses by key. */
export const ADVISOR_STATUS_KEY = "bifrost-advisor"

/**
 * The advisor's per-session switch. `/advisor [on|off]` records the session's
 * own choice as a custom entry in its branch, so it survives a resume; a
 * session without one uses the `advisor` option. While a Claude model uses
 * it, the footer names the advisor.
 */
export function advisorSwitch(pi: ExtensionAPI, options: AdvisorOptions) {
  let enabled = options.advisor
  let current: ExtensionContext | undefined
  let model: ExtensionContext["model"]

  const render = () => {
    // RPC has a UI but no terminal: `setStatus` would stream ANSI over stdout.
    if (current?.mode !== "tui") return
    // The advisor's own model carries no advisor.
    const advisable =
      model?.provider === PROVIDER_ID &&
      model.api === CLAUDE_API &&
      claudeWirePayload({ model: model.id }).model !== options.advisorModel
    const label = advisorLabel(enabled && advisable, options)
    current.ui.setStatus(ADVISOR_STATUS_KEY, label && current.ui.theme.fg("muted", label))
  }

  pi.registerCommand("advisor", {
    description: `Turn ${options.advisorModel} advising Claude on or off for this session`,
    handler: async (args, ctx) => {
      const word = args.trim().toLowerCase()
      if (word !== "" && word !== "on" && word !== "off") return notify(ctx, "Use /advisor, /advisor on or /advisor off", "warning")
      enabled = word === "" ? !enabled : word === "on"
      pi.appendEntry(ADVISOR_ENTRY, { enabled })
      render()
      notify(ctx, enabled ? `Advisor on for this session (${options.advisorModel})` : "Advisor off for this session", "info")
    },
  })

  // Moving to another branch brings that branch's choice with it.
  pi.on("session_tree", (_event, ctx) => {
    enabled = branchChoice(ctx.sessionManager.getBranch()) ?? options.advisor
    render()
  })

  pi.on("model_select", (event) => {
    model = event.model
    render()
  })

  return {
    /** Whether the current session's primary turns carry the advisor. */
    enabled: () => enabled,
    start: (ctx: ExtensionContext) => {
      enabled = branchChoice(ctx.sessionManager.getBranch()) ?? options.advisor
      current = ctx
      model = ctx.model
      render()
    },
    stop: () => {
      try {
        if (current?.mode === "tui") current.ui.setStatus(ADVISOR_STATUS_KEY, undefined)
      } catch {
        // A replaced session's context is stale, and its footer gone with it.
      }
      current = undefined
    },
  }
}

/** The newest choice recorded in the branch, if any. */
function branchChoice(entries: readonly unknown[]): boolean | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i] as { type?: unknown; customType?: unknown; data?: { enabled?: unknown } } | undefined
    if (entry?.type === "custom" && entry.customType === ADVISOR_ENTRY && typeof entry.data?.enabled === "boolean")
      return entry.data.enabled
  }
  return undefined
}

function notify(ctx: ExtensionContext, message: string, type: "info" | "warning") {
  if (ctx.hasUI) ctx.ui.notify(message, type)
  else console.log(message)
}
