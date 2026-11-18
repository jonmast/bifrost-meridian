/**
 * Anthropic's advisor tool through Meridian. A request whose `tools` holds an
 * `advisor_*` tool with a `model` makes Meridian strip the tool and hand that
 * model to the Agent SDK as `advisorModel`, which runs the advisor server-side
 * and allows the turn 3 more steps. Neither OpenCode nor Pi can declare the
 * tool, so the Client Plugins add it to the request body.
 *
 * Each session turns it on or off, falling back to the `advisor` option. Only
 * primary turns carry it: subagents, compaction and hidden one-shots don't.
 */

export const ADVISOR_TOOL = "advisor_20260301"
export const DEFAULT_ADVISOR_MODEL = "claude-opus-5-5"

export type AdvisorOptions = {
  /** Whether a session without its own choice uses the advisor. */
  advisor: boolean
  /** The model that advises, as Meridian names it. */
  advisorModel: string
}

export function readAdvisorOptions(input?: Record<string, unknown>): AdvisorOptions {
  const model = input?.advisorModel
  return {
    advisor: input?.advisor === true,
    advisorModel: typeof model === "string" && model.trim() !== "" ? model.trim() : DEFAULT_ADVISOR_MODEL,
  }
}

/**
 * Returns a Claude request body with the advisor tool added, or `undefined`
 * when it is left as it is: it isn't a JSON object, it already names an
 * advisor, or its model is the advisor's own.
 */
export function withAdvisorTool(body: unknown, advisorModel: string): Record<string, unknown> | undefined {
  if (!isRecord(body) || body.model === advisorModel) return undefined
  const tools = Array.isArray(body.tools) ? body.tools : []
  if (tools.some((tool) => isRecord(tool) && typeof tool.type === "string" && tool.type.startsWith("advisor_"))) return undefined
  return { ...body, tools: [...tools, { type: ADVISOR_TOOL, name: "advisor", model: advisorModel }] }
}

/** The status text for a session: the advisor's model while it is on. */
export function advisorLabel(enabled: boolean, options: AdvisorOptions): string | undefined {
  return enabled ? `advisor ${options.advisorModel}` : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
