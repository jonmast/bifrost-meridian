/**
 * Meridian's `pi` adapter is selected only by `x-meridian-agent: pi`: without
 * it, a request carrying `x-session-affinity` lands on the OpenCode adapter. The
 * adapter keys a session on `x-session-affinity`, so a subagent stays separate
 * by sending its own session ID. `x-meridian-source: subagent-<name>` is
 * generic across adapters and selects the 200k tier (checked against Meridian
 * 1.77.1 and 1.79.0).
 *
 * The Gateway's Claude route is `/anthropic_passthrough`, which forwards every
 * client header to Meridian, so the extension is the only thing that has to
 * supply them.
 */

import { MACHINE_HEADER } from "@jonmast/bifrost-client-shared/machine"
import { PARENT_SESSION_HEADER, SESSION_HEADER } from "@jonmast/bifrost-client-shared/telemetry"

export const MERIDIAN_AGENT = "pi"
/** pi-subagents hides the child's agent name, so every child shares this one. */
export const SUBAGENT_SOURCE = "subagent-pi"
/** A `fork-` source keeps the conversation's model tier, which the history being summarized needs. */
export const COMPACTION_SOURCE = "fork-compaction"
/** Set by pi-subagents in the processes that host its async (runner) children. */
export const SUBAGENT_CHILD_ENV = "PI_SUBAGENT_CHILD"

/** Request headers; `null` removes a header (pi-ai's `ProviderHeaders`). */
export type Headers = Record<string, string | null>

export type RequestKind = "primary" | "compaction" | "subagent"

export type RequestIdentity = {
  /** The request's Pi session ID (`StreamOptions.sessionId`). */
  sessionId?: string
  /** The session the extension last saw start in this process. */
  primarySessionId?: string
  /** `StreamOptions.cacheRetention`; Pi sends summaries with `"none"`. */
  cacheRetention?: string
  /** Whether this process hosts pi-subagents children. */
  childProcess: boolean
  /** This machine's name for the Gateway (`ExtensionOptions.machine`). */
  machine?: string
}

/**
 * Classifies a Claude request.
 *
 * - In a pi-subagents runner process, every request is a subagent's.
 * - A request for another session is a subagent: an in-process pi-subagents
 *   child streams through the parent's provider under its own session ID.
 *   Branch summaries, which get a fresh ID, land here too, as one-shots should.
 * - A request for the current session without prompt caching is a compaction
 *   summary.
 */
export function classifyRequest(identity: RequestIdentity): RequestKind {
  if (identity.childProcess) return "subagent"
  const { sessionId, primarySessionId } = identity
  if (sessionId !== undefined && primarySessionId !== undefined && sessionId !== primarySessionId) return "subagent"
  if (sessionId !== undefined && identity.cacheRetention === "none") return "compaction"
  return "primary"
}

/**
 * Header names Meridian reads for identity. Any the request already carries are
 * replaced, so a stale or spoofed value never reaches Meridian.
 */
const IDENTITY_HEADERS = [
  "x-meridian-agent",
  "x-meridian-source",
  "x-session-affinity",
  "x-session-id",
  "x-parent-session-id",
  "x-opencode-session",
  "x-opencode-agent-mode",
  "x-opencode-agent-name",
  "x-meridian-opencode-turn",
]

/**
 * The session a subagent's request was spawned from: the current session, for
 * an in-process child. A runner process never sees its parent's session ID.
 */
export function parentSessionId(identity: RequestIdentity): string | undefined {
  if (identity.childProcess || identity.sessionId === undefined) return undefined
  return classifyRequest(identity) === "subagent" ? identity.primarySessionId : undefined
}

/** Returns `headers` with Meridian's identity for one Claude request applied. */
export function claudeHeaders(
  headers: Headers | undefined,
  identity: RequestIdentity,
): Headers {
  const next = withoutHeaders(headers, [...IDENTITY_HEADERS, ...GATEWAY_HEADERS])
  next["x-meridian-agent"] = MERIDIAN_AGENT
  if (identity.sessionId !== undefined) next["x-session-affinity"] = identity.sessionId
  const kind = classifyRequest(identity)
  if (kind === "subagent") next["x-meridian-source"] = SUBAGENT_SOURCE
  if (kind === "compaction") next["x-meridian-source"] = COMPACTION_SOURCE
  return withGatewayHeaders(next, identity)
}

/** Returns `headers` with the session headers opencode.ai routes Go requests by. */
export function goHeaders(headers: Headers | undefined, identity: RequestIdentity): Headers {
  const next = withoutHeaders(headers, ["x-opencode-session", "x-opencode-client", ...GATEWAY_HEADERS])
  next["x-opencode-client"] = MERIDIAN_AGENT
  if (identity.sessionId !== undefined) next["x-opencode-session"] = identity.sessionId
  return withGatewayHeaders(next, identity)
}

/**
 * The headers for the Gateway: a request's Session and its parent for
 * Sextant, and the machine the Gateway names a Pocket ID login's Virtual Key
 * after.
 */
const GATEWAY_HEADERS = [SESSION_HEADER, PARENT_SESSION_HEADER, MACHINE_HEADER]

function withGatewayHeaders(headers: Headers, identity: RequestIdentity): Headers {
  if (identity.machine !== undefined) headers[MACHINE_HEADER] = identity.machine
  if (identity.sessionId !== undefined) headers[SESSION_HEADER] = identity.sessionId
  const parent = parentSessionId(identity)
  if (parent !== undefined) headers[PARENT_SESSION_HEADER] = parent
  return headers
}

function withoutHeaders(headers: Headers | undefined, names: string[]): Headers {
  const drop = new Set(names)
  return Object.fromEntries(Object.entries(headers ?? {}).filter(([name]) => !drop.has(name.toLowerCase())))
}

/**
 * Returns `params` with the top-level `output_config.effort` set to the effort
 * the last mid-conversation `role: "system"` entry carries, when the model has
 * mid-conversation effort switching on. For those models pi-ai hard-codes the
 * top-level value to "high" (anthropic-messages.js:947) and puts the real
 * level in the final `system` entry. Meridian 1.77.1 reads the top-level
 * value first, so the chosen level never reaches Claude Code. We move the
 * chosen level to the top so Meridian picks it up; the `system` entries are
 * kept (Meridian 1.77.1 / rynfar#1047 looks at them only as a fallback, and
 * the entries themselves are part of the recorded transcript Pi uses to
 * resume sessions).
 */
export function effortPayload(params: Record<string, unknown>): Record<string, unknown> {
  const messages = params.messages
  if (!Array.isArray(messages)) return params
  const last = messages[messages.length - 1] as { role?: unknown; output_config?: unknown } | undefined
  if (!last || last.role !== "system") return params
  const cfg = last.output_config as { effort?: unknown } | undefined
  if (!isRecord(cfg) || typeof cfg.effort !== "string") return params
  const output = isRecord(params.output_config) ? { ...params.output_config } : {}
  output.effort = cfg.effort
  return { ...params, output_config: output }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}
