/**
 * Meridian's OpenCode adapter identifies a request by four headers:
 * `x-opencode-session` (the session key), `x-opencode-agent-mode` and
 * `x-opencode-agent-name` (which turn the key into `session#agent` for a
 * subagent and select the model tier), and `x-meridian-source` (which detaches
 * a hidden one-shot from the visible conversation).
 *
 * The Gateway's Claude route is `/anthropic_passthrough`, which forwards every
 * client header to Meridian, so the Client Plugin is the only thing that has to
 * supply them. This mirrors Meridian's own OpenCode plugin
 * (`plugin/meridian-v2.ts`). It drops only the priority attestation, which
 * needs a signing key this deployment does not configure, and adds
 * `GENERATE_IDENTITY_HEADERS`, which the stock plugin has no equivalent of.
 */

export type AgentTraits = {
  /** Whether Meridian should key the request as `session#agent` and use the 200k tier. */
  mode: "primary" | "subagent"
}

/**
 * Modes of OpenCode's built-in agents. The merged agent catalog may not list
 * them, so they are the fallback underneath it.
 */
const BUILTIN_AGENT_TRAITS: Record<string, AgentTraits> = {
  build: { mode: "primary" },
  plan: { mode: "primary" },
  general: { mode: "subagent" },
  explore: { mode: "subagent" },
  // Hidden internal agents. V2 runs title/summary in the parent session.
  title: { mode: "primary" },
  summary: { mode: "primary" },
  compaction: { mode: "primary" },
}

export function fallbackAgentTraits(agent: string): AgentTraits {
  return BUILTIN_AGENT_TRAITS[agent] ?? { mode: "primary" }
}

/** V2 request kinds that run a hidden one-shot in the parent session. */
const ONE_SHOT_KINDS = new Set(["title", "generate"])
/** Agent IDs that always run as a parent-session one-shot, whatever their kind. */
const PARENT_SESSION_ONE_SHOTS = new Set(["title", "summary"])
const ATTACHED_COMPACTION_AGENT = "compaction"

/**
 * V2's core gives every request these spellings. A detached one-shot must clear
 * all of them, or Meridian would still bind it to the visible session.
 */
const SESSION_AFFINITY_HEADERS = ["x-opencode-session", "x-session-affinity", "x-session-id", "x-parent-session-id"]
const MERIDIAN_CONTROL_HEADERS = [
  "x-meridian-source",
  "x-opencode-agent-name",
  "x-opencode-agent-mode",
  // A spoofed or stale attestation must never survive this plugin.
  "x-meridian-opencode-turn",
]

/**
 * Default headers for the Claude provider. OpenCode's stateless generate API
 * (`/api/experimental/generate`) runs no plugin hook, so without these its
 * requests reach Meridian as a client without its plugin. Meridian keys them
 * `<session>#generate` on the 200k tier instead. A Session request's own
 * headers, from `applyMeridianHeaders`, override them.
 */
export const GENERATE_IDENTITY_HEADERS = { "x-opencode-agent-mode": "subagent", "x-opencode-agent-name": "generate" }

/** OpenCode's hidden internal agents, which never run a visible turn. */
export function isHiddenAgent(agent: string): boolean {
  return PARENT_SESSION_ONE_SHOTS.has(agent) || agent === ATTACHED_COMPACTION_AGENT
}

function safeAgentName(agent: string): string {
  return agent.replace(/[^\x20-\x7E]/g, "").trim() || "unknown"
}

/**
 * Rewrite one request's Meridian identity in place.
 *
 * A hidden one-shot (`title`, `generate`) or the built-in `title`/`summary`
 * agent is detached: it carries `x-meridian-source: subagent-<name>` and no
 * session-affinity header, so Meridian cannot advance the visible session's
 * lineage with it. Everything else keeps the session key, and
 * `x-opencode-agent-mode` tells Meridian to key it as `session#agent`
 * (subagent) and use the 200k tier instead of the primary's 1M tier.
 * Compaction stays attached and on the primary tier, marked as a fork source.
 */
export function applyMeridianHeaders(
  headers: Record<string, string>,
  input: { sessionID: string; agent: string; kind: string; traits: AgentTraits },
): void {
  for (const name of [...SESSION_AFFINITY_HEADERS, ...MERIDIAN_CONTROL_HEADERS]) deleteHeader(headers, name)

  const oneShotKind = ONE_SHOT_KINDS.has(input.kind) ? input.kind : undefined
  const name = oneShotKind ?? safeAgentName(input.agent)
  const detached = oneShotKind !== undefined || PARENT_SESSION_ONE_SHOTS.has(input.agent)

  if (detached) {
    setHeader(headers, "x-meridian-source", `subagent-${name}`)
  } else {
    setHeader(headers, "x-opencode-session", input.sessionID)
    setHeader(headers, "x-session-affinity", input.sessionID)
    setHeader(headers, "x-session-id", input.sessionID)
    if (input.agent === ATTACHED_COMPACTION_AGENT || input.kind === "compaction") {
      // A `fork-` source keeps the conversation's model tier, which the
      // history being summarized needs, and unlike an agent-mode change does
      // not make the adapter append `#compaction` to the session key.
      setHeader(headers, "x-meridian-source", "fork-compaction")
    }
  }

  const internalMode = detached
    ? "subagent"
    : input.agent === ATTACHED_COMPACTION_AGENT || input.kind === "compaction"
      ? "primary"
      : input.traits.mode
  setHeader(headers, "x-opencode-agent-name", name)
  setHeader(headers, "x-opencode-agent-mode", internalMode)
}

/**
 * Meridian reads a request's thinking config from `x-opencode-thinking`, ahead
 * of the body's `thinking`. Current Claude models return thinking blocks with
 * no text unless a `display` is named, and the Claude variants set only effort,
 * so this asks for summaries. Effort still sets how much the model thinks.
 */
export const THINKING_HEADER = "x-opencode-thinking"
export const SUMMARIZED_THINKING = JSON.stringify({ type: "adaptive", display: "summarized" })

/** Ask for summarized thinking, unless the request already names its own. */
export function applyThinkingHeader(headers: Record<string, string>): void {
  const lower = THINKING_HEADER.toLowerCase()
  if (Object.keys(headers).some((key) => key.toLowerCase() === lower)) return
  headers[THINKING_HEADER] = SUMMARIZED_THINKING
}

/**
 * The wait, in ms, that Meridian put in a failed request's error frame.
 *
 * Meridian streams a rate limit as an SSE `error` frame on a 200 whose headers
 * left before the limit was known, so it can't send `Retry-After` and puts the
 * seconds to wait in the frame's `error.retry_after` instead. OpenCode reads
 * waits from headers only, but keeps the frame as the Session error's
 * `response.body`.
 */
export function meridianRetryAfterMs(error: unknown): number | undefined {
  const body = isRecord(error) && isRecord(error.response) ? error.response.body : undefined
  if (typeof body !== "string") return undefined
  let frame: unknown
  try {
    frame = JSON.parse(body)
  } catch {
    return undefined
  }
  const seconds = isRecord(frame) && isRecord(frame.error) ? frame.error.retry_after : undefined
  return typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function deleteHeader(headers: Record<string, string>, name: string): void {
  const lower = name.toLowerCase()
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) delete headers[key]
  }
}

function setHeader(headers: Record<string, string>, name: string, value: string): void {
  deleteHeader(headers, name)
  headers[name] = value
}
