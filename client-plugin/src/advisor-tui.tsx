import type { Plugin } from "@opencode/plugin/tui"
import { advisorLabel, readAdvisorOptions } from "@jonmast/bifrost-client-shared/advisor"
import { Show } from "solid-js"
import { ADVISOR_METADATA_KEY, sessionAdvisor } from "./advisor.js"
import { CLAUDE_PROVIDER_ID } from "./catalog.js"

export const ADVISOR_COMMAND_ID = "bifrost.advisor"

type Context = Pick<Plugin.Context, "options" | "client" | "data" | "theme" | "ui">

/**
 * The advisor's TUI half: `/advisor [on|off]` sets the viewed Session's own
 * choice in its metadata, where the server half reads it, and the prompt
 * footer names the advisor while a Claude Session uses it.
 */
export function advisorFeature(ctx: Context) {
  const options = readAdvisorOptions(ctx.options)

  /** The viewed top-level Session: subagents never use the advisor. */
  const viewedSession = () => {
    const route = ctx.ui.router.current()
    return route.type === "session" ? route.sessionID : undefined
  }
  const enabled = (sessionID: string) => {
    const info = ctx.data.session.get(sessionID)
    return !info?.parentID && sessionAdvisor(info?.metadata, options)
  }
  /** Whether the selected model's requests carry the advisor: a Claude model other than the advisor's own. */
  const advisable = () => {
    const model = ctx.ui.model.current()
    return model?.providerID === CLAUDE_PROVIDER_ID && model.modelID !== options.advisorModel
  }

  const run = async (input?: string) => {
    const sessionID = viewedSession()
    if (!sessionID) return toast("Open a session to turn the advisor on or off", "warning")
    // The update replaces the Session's metadata, so it needs the rest of it.
    const info = ctx.data.session.get(sessionID) ?? (await ctx.client.session.get({ sessionID }).catch(() => undefined))
    if (!info) return toast("Couldn't read this session to change the advisor", "error")
    if (info.parentID) return toast("Subagent sessions don't use the advisor", "warning")
    const wanted = parseChoice(input)
    if (wanted === "invalid") return toast("Use /advisor, /advisor on or /advisor off", "warning")
    const next = wanted ?? !sessionAdvisor(info.metadata, options)
    try {
      await ctx.client.session.update({ sessionID, metadata: { ...info.metadata, [ADVISOR_METADATA_KEY]: next } })
    } catch (error) {
      return toast(`Couldn't change the advisor: ${error instanceof Error ? error.message : String(error)}`, "error")
    }
    toast(next ? `Advisor on for this session (${options.advisorModel})` : "Advisor off for this session", "info")
  }

  const toast = (message: string, variant: "info" | "warning" | "error") =>
    ctx.ui.toast.show({ title: "Advisor", message, variant })

  const command = {
    id: ADVISOR_COMMAND_ID,
    title: "Toggle Advisor",
    description: `Turn ${options.advisorModel} advising Claude on or off for this session`,
    group: "Bifrost",
    palette: true as const,
    slash: { name: "advisor", arguments: true as const },
    run: (input?: string) => run(input),
  }

  const disposeSlot = ctx.ui.slot({
    append: "prompt.footer.status",
    render: (input) => (
      <Show when={input.sessionID && advisable() && enabled(input.sessionID)}>
        <text fg={ctx.theme.text.muted}>{`  ${advisorLabel(true, options)}`}</text>
      </Show>
    ),
  })

  return { command, dispose: disposeSlot }
}

function parseChoice(input: string | undefined): boolean | undefined | "invalid" {
  const word = input?.trim().toLowerCase()
  if (!word) return undefined
  if (word === "on") return true
  if (word === "off") return false
  return "invalid"
}
