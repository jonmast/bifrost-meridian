import { describe, expect, test } from "bun:test"
import { applyMeridianHeaders, applyThinkingHeader, fallbackAgentTraits, meridianRetryAfterMs } from "./meridian.js"

const primary = { mode: "primary" as const }
const subagent = { mode: "subagent" as const }

describe("applyMeridianHeaders", () => {
  test("keys a primary turn by session and marks it primary", () => {
    const headers: Record<string, string> = {}
    applyMeridianHeaders(headers, { sessionID: "ses_1", agent: "build", kind: "primary", traits: primary })
    expect(headers).toEqual({
      "x-opencode-session": "ses_1",
      "x-session-affinity": "ses_1",
      "x-session-id": "ses_1",
      "x-opencode-agent-name": "build",
      "x-opencode-agent-mode": "primary",
    })
  })

  test("marks a configured subagent so Meridian keys it session#agent", () => {
    const headers: Record<string, string> = {}
    applyMeridianHeaders(headers, { sessionID: "ses_1", agent: "heavy", kind: "primary", traits: subagent })
    expect(headers).toMatchObject({ "x-opencode-agent-name": "heavy", "x-opencode-agent-mode": "subagent" })
    expect(headers["x-opencode-session"]).toBe("ses_1")
  })

  test("detaches a title one-shot, whatever the session agent is", () => {
    const headers: Record<string, string> = {}
    applyMeridianHeaders(headers, { sessionID: "ses_1", agent: "build", kind: "title", traits: primary })
    expect(headers).toEqual({
      "x-meridian-source": "subagent-title",
      "x-opencode-agent-name": "title",
      "x-opencode-agent-mode": "subagent",
    })
  })

  test("detaches the summary one-shot by its generate kind", () => {
    const headers: Record<string, string> = {}
    applyMeridianHeaders(headers, { sessionID: "ses_1", agent: "build", kind: "generate", traits: primary })
    expect(headers).toEqual({
      "x-meridian-source": "subagent-generate",
      "x-opencode-agent-name": "generate",
      "x-opencode-agent-mode": "subagent",
    })
  })

  test("detaches a hidden one-shot that arrives under its own agent id", () => {
    const headers: Record<string, string> = {}
    applyMeridianHeaders(headers, { sessionID: "ses_1", agent: "summary", kind: "primary", traits: primary })
    expect(headers).toEqual({
      "x-meridian-source": "subagent-summary",
      "x-opencode-agent-name": "summary",
      "x-opencode-agent-mode": "subagent",
    })
  })

  test("keeps compaction attached, sourced as a subagent, on the primary tier", () => {
    const headers: Record<string, string> = {}
    applyMeridianHeaders(headers, { sessionID: "ses_1", agent: "build", kind: "compaction", traits: primary })
    expect(headers).toEqual({
      "x-opencode-session": "ses_1",
      "x-session-affinity": "ses_1",
      "x-session-id": "ses_1",
      "x-meridian-source": "subagent-compaction",
      "x-opencode-agent-name": "build",
      "x-opencode-agent-mode": "primary",
    })
  })

  test("replaces stale or spoofed identity headers case-insensitively", () => {
    const headers: Record<string, string> = {
      "X-OpenCode-Session": "other",
      "x-session-affinity": "other",
      "X-Meridian-Source": "subagent-title",
      "X-OpenCode-Agent-Mode": "subagent",
      "x-meridian-opencode-turn": "forged",
    }
    applyMeridianHeaders(headers, { sessionID: "ses_1", agent: "build", kind: "primary", traits: primary })
    expect(headers).toEqual({
      "x-opencode-session": "ses_1",
      "x-session-affinity": "ses_1",
      "x-session-id": "ses_1",
      "x-opencode-agent-name": "build",
      "x-opencode-agent-mode": "primary",
    })
  })

  test("strips non-ASCII characters from the agent name", () => {
    const headers: Record<string, string> = {}
    applyMeridianHeaders(headers, { sessionID: "ses_1", agent: "he\u200bavy", kind: "primary", traits: subagent })
    expect(headers["x-opencode-agent-name"]).toBe("heavy")
  })

  test("falls back to the built-in modes, defaulting unknown agents to primary", () => {
    expect(fallbackAgentTraits("general").mode).toBe("subagent")
    expect(fallbackAgentTraits("build").mode).toBe("primary")
    expect(fallbackAgentTraits("custom").mode).toBe("primary")
  })
})

describe("applyThinkingHeader", () => {
  test("asks Meridian for summarized adaptive thinking", () => {
    const headers: Record<string, string> = {}
    applyThinkingHeader(headers)
    expect(JSON.parse(headers["x-opencode-thinking"]!)).toEqual({ type: "adaptive", display: "summarized" })
  })

  test("leaves a thinking config the request already names, case-insensitively", () => {
    const headers: Record<string, string> = { "X-OpenCode-Thinking": '{"type":"disabled"}' }
    applyThinkingHeader(headers)
    expect(headers).toEqual({ "X-OpenCode-Thinking": '{"type":"disabled"}' })
  })
})

describe("meridianRetryAfterMs", () => {
  const streamed = (error: Record<string, unknown>) => ({
    type: "provider.rate-limit",
    message: "rate_limit_error: Claude Max rate limit reached. Wait a moment and try again.",
    status: 200,
    response: { body: JSON.stringify({ type: "error", error }) },
  })

  test("reads the wait from Meridian's SSE error frame", () => {
    const error = streamed({ type: "rate_limit_error", message: "Claude Max rate limit reached.", retry_after: 2585 })
    expect(meridianRetryAfterMs(error)).toBe(2_585_000)
  })

  test("has no wait without a positive retry_after", () => {
    expect(meridianRetryAfterMs(streamed({ type: "rate_limit_error", message: "x" }))).toBeUndefined()
    expect(meridianRetryAfterMs(streamed({ type: "rate_limit_error", retry_after: 0 }))).toBeUndefined()
    expect(meridianRetryAfterMs(streamed({ type: "rate_limit_error", retry_after: "60" }))).toBeUndefined()
    expect(meridianRetryAfterMs({ type: "provider.rate-limit", message: "x" })).toBeUndefined()
    expect(meridianRetryAfterMs({ type: "provider.internal", message: "x", response: { body: "not json" } })).toBeUndefined()
  })
})
