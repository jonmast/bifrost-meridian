import { describe, expect, test } from "bun:test"
import { MACHINE_HEADER } from "@jonmast/bifrost-client-shared/machine"
import { PARENT_SESSION_HEADER, SESSION_HEADER } from "@jonmast/bifrost-client-shared/telemetry"
import { claudeHeaders, effortPayload, goHeaders } from "./meridian.js"

const base = { primarySessionId: "ses_parent", childProcess: false }

describe("claudeHeaders", () => {
  test("keys a turn of the current session by session, on the pi adapter", () => {
    expect(claudeHeaders({}, { ...base, sessionId: "ses_parent" })).toEqual({
      "x-meridian-agent": "pi",
      "x-session-affinity": "ses_parent",
      [SESSION_HEADER]: "ses_parent",
    })
  })

  test("marks a compaction summary but keeps it in the session", () => {
    expect(claudeHeaders({}, { ...base, sessionId: "ses_parent", cacheRetention: "none" })).toEqual({
      "x-meridian-agent": "pi",
      "x-session-affinity": "ses_parent",
      "x-meridian-source": "subagent-compaction",
      [SESSION_HEADER]: "ses_parent",
    })
  })

  test("marks a request for another session as a subagent under its own key, spawned from the current one", () => {
    expect(claudeHeaders({}, { ...base, sessionId: "ses_child" })).toEqual({
      "x-meridian-agent": "pi",
      "x-session-affinity": "ses_child",
      "x-meridian-source": "subagent-pi",
      [SESSION_HEADER]: "ses_child",
      [PARENT_SESSION_HEADER]: "ses_parent",
    })
  })

  test("marks every request in a pi-subagents runner process as a subagent, with no known parent", () => {
    const identity = { sessionId: "ses_child", primarySessionId: "ses_child", childProcess: true }
    expect(claudeHeaders({}, identity)["x-meridian-source"]).toBe("subagent-pi")
    expect(claudeHeaders({}, { ...identity, cacheRetention: "none" })["x-meridian-source"]).toBe("subagent-pi")
    expect(claudeHeaders({}, identity)[PARENT_SESSION_HEADER]).toBeUndefined()
  })

  test("treats a request before any session started as the primary", () => {
    expect(claudeHeaders({}, { sessionId: "ses_1", childProcess: false })).toEqual({
      "x-meridian-agent": "pi",
      "x-session-affinity": "ses_1",
      [SESSION_HEADER]: "ses_1",
    })
  })

  test("sends no session key for a request without a session", () => {
    expect(claudeHeaders({}, { ...base })).toEqual({ "x-meridian-agent": "pi" })
  })

  test("replaces stale or spoofed identity headers case-insensitively and keeps the rest", () => {
    const headers = {
      "X-Session-Affinity": "spoofed",
      "X-Meridian-Agent": "opencode",
      "x-opencode-agent-mode": "subagent",
      "X-Meridian-Source": "subagent-evil",
      "X-BF-LH-Parent-Session-Id": "ses_evil",
      "X-BF-Session-Id": "ses_evil",
      "anthropic-beta": "x",
    }
    expect(claudeHeaders(headers, { ...base, sessionId: "ses_parent" })).toEqual({
      "anthropic-beta": "x",
      "x-meridian-agent": "pi",
      "x-session-affinity": "ses_parent",
      [SESSION_HEADER]: "ses_parent",
    })
  })

  test("names this machine, replacing any machine header the request carries", () => {
    expect(claudeHeaders({ "X-Bifrost-Machine": "spoofed" }, { ...base, machine: "devbox" })).toEqual({
      "x-meridian-agent": "pi",
      [MACHINE_HEADER]: "devbox",
    })
    expect(claudeHeaders({ "X-Bifrost-Machine": "spoofed" }, { ...base })).toEqual({ "x-meridian-agent": "pi" })
  })
})

describe("goHeaders", () => {
  test("adds the opencode.ai session headers", () => {
    expect(goHeaders({ "X-OpenCode-Session": "old", accept: "x" }, { ...base, sessionId: "ses_parent" })).toEqual({
      accept: "x",
      "x-opencode-client": "pi",
      "x-opencode-session": "ses_parent",
      [SESSION_HEADER]: "ses_parent",
    })
  })

  test("names the current session as a subagent's parent", () => {
    expect(goHeaders({}, { ...base, sessionId: "ses_child" })).toMatchObject({
      "x-opencode-session": "ses_child",
      [SESSION_HEADER]: "ses_child",
      [PARENT_SESSION_HEADER]: "ses_parent",
    })
  })

  test("names this machine, replacing any machine header the request carries", () => {
    expect(goHeaders({ "X-Bifrost-Machine": "spoofed" }, { ...base, machine: "devbox" })).toEqual({
      "x-opencode-client": "pi",
      [MACHINE_HEADER]: "devbox",
    })
  })
})

describe("effortPayload", () => {
  // pi-ai hard-codes `output_config.effort: "high"` for mid-conversation effort
  // models (anthropic-messages.js:947) and puts the real level in the final
  // `role: "system"` entry. Meridian 1.77.1 reads the top-level value first,
  // so the chosen level never reaches Claude Code without this fix.
  test("copies the chosen effort from the last system entry to the top level", () => {
    const params = {
      output_config: { effort: "high" },
      messages: [
        { role: "user", content: "hi" },
        { role: "system", content: [], output_config: { effort: "low" } },
      ],
    }
    const next = effortPayload(params)
    expect(next.output_config).toEqual({ effort: "low" })
    // The system entry stays so Pi's recorded transcript and Meridian's
    // session resume keep working.
    expect(next.messages).toEqual(params.messages)
  })

  test("preserves other keys in the top-level output_config", () => {
    const params = {
      output_config: { effort: "high", format: { type: "json_schema" } },
      messages: [{ role: "system", content: [], output_config: { effort: "max" } }],
    }
    expect(effortPayload(params).output_config).toEqual({
      effort: "max",
      format: { type: "json_schema" },
    })
  })

  test("leaves a request with no system entry alone", () => {
    const params = { output_config: { effort: "high" }, messages: [{ role: "user", content: "hi" }] }
    expect(effortPayload(params)).toEqual(params)
  })

  test("leaves a system entry without an effort alone", () => {
    const params = { output_config: { effort: "high" }, messages: [{ role: "system", content: "be terse" }] }
    expect(effortPayload(params)).toEqual(params)
  })

  test("takes the effort from the last system entry, not the first", () => {
    const params = {
      output_config: { effort: "high" },
      messages: [
        { role: "system", content: [], output_config: { effort: "low" } },
        { role: "user", content: "ok" },
        { role: "system", content: [], output_config: { effort: "max" } },
      ],
    }
    expect(effortPayload(params).output_config).toEqual({ effort: "max" })
  })

  test("returns the original params reference when nothing changes", () => {
    const params = { messages: [{ role: "user", content: "hi" }] }
    expect(effortPayload(params)).toBe(params)
  })
})
