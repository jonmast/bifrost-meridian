import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Api, Model, Provider } from "@earendil-works/pi-ai"
import { createModels, InMemoryCredentialStore } from "@earendil-works/pi-ai/compat"
import { PARENT_SESSION_HEADER, REQUEST_ID_HEADER, SESSION_HEADER } from "@jonmast/bifrost-client-shared/telemetry"
import { eventually, quotaBody, stubQuota } from "@jonmast/bifrost-client-shared/testing"
import { CATALOG_FILE, createBifrostExtension, OPTIONS_FILE, PROVIDER_ID } from "./index.js"

const VIRTUAL_KEY = "sk-bf-test-key"

// Silence the extension's transition logging.
spyOn(console, "warn").mockImplementation(() => {})

type Seen = { method: string; path: string; headers: Headers; body: any }

/** A Claude stream; like Meridian, `message_start` echoes the model the request named. */
const anthropicEvents = (model: string) => [
  {
    type: "message_start",
    message: {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model,
      content: [],
      stop_reason: null,
      usage: { input_tokens: 1, output_tokens: 0 },
    },
  },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
  { type: "message_stop" },
]

const OPENAI_CHUNKS = [
  { id: "c1", object: "chat.completion.chunk", created: 0, model: "x", choices: [{ index: 0, delta: { role: "assistant", content: "hi" }, finish_reason: null }] },
  {
    id: "c1",
    object: "chat.completion.chunk",
    created: 0,
    model: "x",
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  },
]

function sse(frames: string[]) {
  return new Response(frames.join(""), { headers: { "content-type": "text/event-stream" } })
}

/** A stub Gateway over real HTTP that can go down and come back on the same port. */
function stubGateway(models: string[]) {
  const seen: Seen[] = []
  let server: ReturnType<typeof Bun.serve> | undefined
  const state = { models, requireKey: undefined as string | undefined }
  const start = (port = 0) => {
    server = Bun.serve({
      port,
      async fetch(req) {
        const url = new URL(req.url)
        const body = req.method === "POST" ? await req.json() : undefined
        seen.push({ method: req.method, path: url.pathname, headers: req.headers, body })
        if (url.pathname === "/v1/models") {
          if (state.requireKey && req.headers.get("authorization") !== `Bearer ${state.requireKey}`) {
            return new Response("unauthorized", { status: 401 })
          }
          return Response.json({ object: "list", data: state.models.map((id) => ({ id, object: "model" })) })
        }
        if (url.pathname === "/anthropic_passthrough/v1/messages") {
          return sse(anthropicEvents(body.model).map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`))
        }
        if (url.pathname === "/v1/chat/completions") {
          return sse([...OPENAI_CHUNKS.map((c) => `data: ${JSON.stringify(c)}\n\n`), "data: [DONE]\n\n"])
        }
        return new Response("not found", { status: 404 })
      },
    })
  }
  start()
  const port = server!.port
  return {
    url: `http://127.0.0.1:${port}`,
    seen,
    state,
    requests: (path: string) => seen.filter((s) => s.path === path),
    down: () => server!.stop(true),
    up: () => start(port),
    stop: () => server?.stop(true),
  }
}

/** models.dev stub that can fail on demand. */
function stubMetadata() {
  const state = { failing: false }
  const server = Bun.serve({
    port: 0,
    fetch() {
      if (state.failing) return new Response("down", { status: 503 })
      return Response.json({
        anthropic: {
          models: {
            "claude-sonnet-4-6": {
              name: "Claude Sonnet 4.6 (models.dev)",
              tool_call: true,
              reasoning: true,
              limit: { context: 1_000_000, output: 64_000 },
              modalities: { input: ["text", "image", "pdf"], output: ["text"] },
            },
            "claude-opus-5-5": {
              name: "Claude Opus 5.5 (models.dev)",
              tool_call: true,
              reasoning: true,
              limit: { context: 1_000_000, output: 64_000 },
              modalities: { input: ["text", "image"], output: ["text"] },
            },
          },
        },
        "opencode-go": {
          models: {
            "glm-5.3": {
              name: "GLM-5.3",
              reasoning: true,
              limit: { context: 200_000, output: 32_000 },
              reasoning_options: [{ type: "effort", values: ["low", "high", "max"] }],
            },
            "kimi-k2": { name: "Kimi K2", limit: { context: 262_144, output: 32_768 } },
          },
        },
      })
    },
  })
  return { url: `http://127.0.0.1:${server.port}/api.json`, state, stop: () => server.stop(true) }
}

type Notification = { message: string; type?: string }
type Handler = (event: any, ctx: any) => unknown

/** A minimal Pi host: it keeps the last registered provider, the commands and the event handlers. */
function fakePi() {
  const providers: Provider[] = []
  const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>()
  const handlers = new Map<string, Handler[]>()
  const notifications: Notification[] = []
  const api = {
    registerProvider: (provider: Provider) => void providers.push(provider),
    registerCommand: (name: string, command: any) => void commands.set(name, command),
    on: (event: string, handler: Handler) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler])
      return () => {}
    },
  }
  const state = { hasUI: true }
  const ctx = (sessionId: string, key: string | undefined = VIRTUAL_KEY) => ({
    hasUI: state.hasUI,
    sessionManager: { getSessionId: () => sessionId },
    modelRegistry: { getApiKeyForProvider: async () => key },
    ui: { notify: (message: string, type?: string) => void notifications.push({ message, type }) },
  })
  const emit = async (event: string, payload: unknown, context: unknown) => {
    for (const handler of handlers.get(event) ?? []) await handler(payload, context)
  }
  return {
    api,
    state,
    providers,
    notifications,
    ctx,
    provider: () => providers.at(-1)!,
    models: () => providers.at(-1)!.getModels() as readonly Model<Api>[],
    model: (id: string) => providers.at(-1)!.getModels().find((m) => m.id === id) as Model<Api> | undefined,
    startSession: (sessionId: string, key?: string) => emit("session_start", { type: "session_start" }, ctx(sessionId, key)),
    shutdown: () => emit("session_shutdown", { type: "session_shutdown" }, undefined),
    runCommand: async (name: string, sessionId = "ses_1") => commands.get(name)!.handler("", ctx(sessionId)),
  }
}

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
})

function setup(
  models: string[] = [
    "anthropic/claude-sonnet-4-6",
    "anthropic/claude-opus-5-5",
    "opencode-go/glm-5.3",
    "opencode-go/kimi-k2",
    "openai/gpt-x",
  ],
) {
  const gateway = stubGateway(models)
  const metadata = stubMetadata()
  const quota = stubQuota()
  const agentDir = mkdtempSync(join(tmpdir(), "pi-bifrost-"))
  cleanups.push(gateway.stop, metadata.stop, quota.stop, () => rmSync(agentDir, { recursive: true, force: true }))
  const options = {
    gatewayURL: gateway.url,
    quotaURL: quota.url,
    modelMetadataURL: metadata.url,
    refreshMs: 0,
    quotaPollMs: 0,
    coldWaitMs: 2_000,
    discoveryTimeoutMs: 1_000,
  }
  return { gateway, metadata, quota, agentDir, options }
}

async function load(input: {
  agentDir: string
  options?: Record<string, unknown>
  env?: Record<string, string | undefined>
  storedKey?: string | null
}) {
  const storedKey = input.storedKey === null ? undefined : (input.storedKey ?? VIRTUAL_KEY)
  const pi = fakePi()
  const extension = createBifrostExtension({
    agentDir: input.agentDir,
    options: input.options,
    env: input.env ?? {},
    storedKey: () => storedKey,
  })
  await extension(pi.api as any)
  cleanups.push(pi.shutdown)
  return pi
}

/** Sends one request through the registered provider the way Pi does: Models resolves auth, then streams. */
async function send(pi: ReturnType<typeof fakePi>, modelID: string, options: Record<string, unknown> = {}) {
  const credentials = new InMemoryCredentialStore()
  await credentials.modify(PROVIDER_ID, async () => ({ type: "api_key", key: VIRTUAL_KEY }))
  const models = createModels({ credentials })
  models.setProvider(pi.provider())
  const model = pi.model(modelID)
  if (!model) throw new Error(`no model ${modelID}`)
  const message = await models.completeSimple(
    model,
    { messages: [{ role: "user", content: "hello", timestamp: Date.now() }] },
    options,
  )
  if (message.stopReason === "error") throw new Error(message.errorMessage)
  return message
}

describe("Pi extension", () => {
  test("registers one provider with Claude on passthrough and Go on /v1, from discovery", async () => {
    const { agentDir, options } = setup()
    const pi = await load({ agentDir, options })

    expect(pi.provider().id).toBe(PROVIDER_ID)
    expect(pi.models().map((m) => [m.id, m.api])).toEqual([
      ["anthropic/claude-sonnet-4-6", "anthropic-messages"],
      ["anthropic/claude-opus-5-5", "anthropic-messages"],
      ["opencode-go/glm-5.3", "openai-completions"],
      ["opencode-go/kimi-k2", "openai-completions"],
    ])
    const claude = pi.model("anthropic/claude-sonnet-4-6")!
    expect(claude).toMatchObject({
      name: "Claude Sonnet 4.6 (models.dev)",
      baseUrl: `${options.gatewayURL}/anthropic_passthrough`,
      contextWindow: 1_000_000,
      maxTokens: 64_000,
      reasoning: true,
      input: ["text", "image"],
    })
    // Pi's own catalog decides how to ask Claude to think; its promptCache is
    // dropped so Pi doesn't warm caches through Meridian.
    expect(claude.promptCache).toBeUndefined()
    expect((claude.compat as Record<string, unknown> | undefined)?.allowedFallbackModels).toBeUndefined()

    expect(pi.model("opencode-go/glm-5.3")).toMatchObject({
      name: "GLM-5.3",
      baseUrl: `${options.gatewayURL}/v1`,
      contextWindow: 200_000,
      reasoning: true,
      thinkingLevelMap: { minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" },
    })
    expect(pi.model("opencode-go/kimi-k2")).toMatchObject({ reasoning: false })
  })

  test("keeps a Claude and a Go model with the same bare ID apart", async () => {
    const { agentDir, options } = setup(["anthropic/claude-haiku-5-5", "opencode-go/claude-haiku-5-5"])
    const pi = await load({ agentDir, options })

    expect(pi.models().map((m) => [m.id, m.api])).toEqual([
      ["anthropic/claude-haiku-5-5", "anthropic-messages"],
      ["opencode-go/claude-haiku-5-5", "openai-completions"],
    ])
  })

  test("completes a Claude request with the Virtual Key and Meridian's pi identity", async () => {
    const { gateway, agentDir, options } = setup()
    const pi = await load({ agentDir, options })
    await pi.startSession("ses_parent")

    const message = await send(pi, "anthropic/claude-sonnet-4-6", { sessionId: "ses_parent" })
    const [request] = gateway.requests("/anthropic_passthrough/v1/messages")
    // Passthrough forwards the body untouched, and Meridian knows bare IDs only.
    expect(request!.body.model).toBe("claude-sonnet-4-6")
    // Meridian's echo of the bare ID isn't mistaken for a fallback model.
    expect(message.model).toBe("anthropic/claude-sonnet-4-6")
    expect(message.responseModel).toBeUndefined()
    expect(request!.headers.get("x-api-key")).toBe(VIRTUAL_KEY)
    expect(request!.headers.get("x-meridian-agent")).toBe("pi")
    expect(request!.headers.get("x-session-affinity")).toBe("ses_parent")
    expect(request!.headers.get("x-meridian-source")).toBeNull()
  })

  test("marks compaction summaries and pi-subagents children for Meridian", async () => {
    const { gateway, agentDir, options } = setup()
    const pi = await load({ agentDir, options })
    await pi.startSession("ses_parent")

    await send(pi, "anthropic/claude-sonnet-4-6", { sessionId: "ses_parent", cacheRetention: "none" })
    await send(pi, "anthropic/claude-sonnet-4-6", { sessionId: "ses_child" })
    const [compaction, child] = gateway.requests("/anthropic_passthrough/v1/messages")
    expect(compaction!.headers.get("x-session-affinity")).toBe("ses_parent")
    expect(compaction!.headers.get("x-meridian-source")).toBe("subagent-compaction")
    expect(child!.headers.get("x-session-affinity")).toBe("ses_child")
    expect(child!.headers.get("x-meridian-source")).toBe("subagent-pi")
    expect(child!.headers.get(PARENT_SESSION_HEADER)).toBe("ses_parent")
    expect(compaction!.headers.get(PARENT_SESSION_HEADER)).toBeNull()
  })

  test("gives every Claude and Go request to the Gateway its own request ID", async () => {
    const { gateway, agentDir, options } = setup()
    const pi = await load({ agentDir, options })
    await pi.startSession("ses_parent")

    await send(pi, "anthropic/claude-sonnet-4-6", { sessionId: "ses_parent" })
    await send(pi, "anthropic/claude-sonnet-4-6", { sessionId: "ses_parent" })
    await send(pi, "opencode-go/glm-5.3", { sessionId: "ses_parent" })
    const sent = [...gateway.requests("/anthropic_passthrough/v1/messages"), ...gateway.requests("/v1/chat/completions")]
    const ids = sent.map((request) => request.headers.get(REQUEST_ID_HEADER))
    expect(ids).toHaveLength(3)
    expect(ids.every((id) => /^[0-9a-f-]{36}$/.test(id ?? ""))).toBe(true)
    expect(new Set(ids).size).toBe(3)
  })

  test("sends the chosen effort on Claude requests with mid-conversation effort switching", async () => {
    // pi-ai hard-codes `output_config.effort: "high"` for mid-conversation effort
    // models (anthropic-messages.js:947) and puts the real level in the final
    // `role: "system"` entry. Meridian 1.77.1 reads the top-level value first,
    // so without `effortPayload` every Opus 5.5 / Sonnet 5.5 turn runs at
    // "high" whatever the user picks. The wrapper moves the chosen level to
    // the top so Meridian passes it to Claude Code as `--effort`.
    const { gateway, agentDir, options } = setup()
    const pi = await load({ agentDir, options })
    await pi.startSession("ses_parent")

    await send(pi, "anthropic/claude-opus-5-5", { sessionId: "ses_parent", reasoning: "low" })
    await send(pi, "anthropic/claude-opus-5-5", { sessionId: "ses_parent", reasoning: "max" })
    const [first, second] = gateway.requests("/anthropic_passthrough/v1/messages")
    expect(first!.body.output_config).toEqual({ effort: "low" })
    expect(second!.body.output_config).toEqual({ effort: "max" })
  })

  test("leaves the top-level output_config alone when the model has no mid-conversation effort", async () => {
    // Sonnet 4.6 has `forceAdaptiveThinking: true` but not
    // `supportsMidConvoEffort`, so pi-ai doesn't add a `role: "system"`
    // entry. The wrapper should leave the body alone.
    const { gateway, agentDir, options } = setup()
    const pi = await load({ agentDir, options })
    await pi.startSession("ses_parent")

    await send(pi, "anthropic/claude-sonnet-4-6", { sessionId: "ses_parent", reasoning: "max" })
    const [request] = gateway.requests("/anthropic_passthrough/v1/messages")
    // pi-ai still sets `output_config.effort` for adaptive models, but to
    // "max" (not "high"), so no change is needed.
    expect(request!.body.output_config).toEqual({ effort: "max" })
  })

  test("marks every Claude request in a pi-subagents runner process as a subagent", async () => {
    const { gateway, agentDir, options } = setup()
    const pi = await load({ agentDir, options, env: { PI_SUBAGENT_CHILD: "1" } })
    await pi.startSession("ses_child")

    await send(pi, "anthropic/claude-sonnet-4-6", { sessionId: "ses_child" })
    const [request] = gateway.requests("/anthropic_passthrough/v1/messages")
    expect(request!.headers.get("x-session-affinity")).toBe("ses_child")
    expect(request!.headers.get("x-meridian-source")).toBe("subagent-pi")
  })

  test("completes a Go request with the Bearer key, session header and reasoning effort", async () => {
    const { gateway, agentDir, options } = setup()
    const pi = await load({ agentDir, options })
    await pi.startSession("ses_parent")

    await send(pi, "opencode-go/glm-5.3", { sessionId: "ses_parent", reasoning: "high" })
    const [request] = gateway.requests("/v1/chat/completions")
    expect(request!.body.model).toBe("opencode-go/glm-5.3")
    expect(request!.body.reasoning_effort).toBe("high")
    expect(request!.headers.get("authorization")).toBe(`Bearer ${VIRTUAL_KEY}`)
    expect(request!.headers.get("x-opencode-session")).toBe("ses_parent")
    expect(request!.headers.get(SESSION_HEADER)).toBe("ses_parent")
    expect(request!.headers.get("x-meridian-agent")).toBeNull()
  })

  test("discovers with the Virtual Key and never writes it to the catalog cache", async () => {
    const { gateway, agentDir, options } = setup()
    await load({ agentDir, options })
    expect(gateway.requests("/v1/models")[0]!.headers.get("authorization")).toBe(`Bearer ${VIRTUAL_KEY}`)
    const cache = readFileSync(join(agentDir, CATALOG_FILE), "utf8")
    expect(cache).toContain("glm-5.3")
    expect(cache).not.toContain(VIRTUAL_KEY)
  })

  test("serves the cached catalog with metadata intact while the Gateway is down, then revalidates", async () => {
    const { gateway, metadata, agentDir, options } = setup()
    await load({ agentDir, options })

    gateway.down()
    metadata.state.failing = true
    const pi = await load({ agentDir, options })
    expect(pi.model("opencode-go/glm-5.3")).toMatchObject({ name: "GLM-5.3", thinkingLevelMap: { high: "high" } })

    gateway.state.models = ["anthropic/claude-sonnet-4-6", "opencode-go/glm-5.3", "opencode-go/new-model"]
    gateway.up()
    await pi.startSession("ses_1")
    // models.dev is still down: known models keep their metadata, new ones get defaults.
    await eventually(() => expect(pi.model("opencode-go/new-model")).toBeDefined())
    expect(pi.model("opencode-go/glm-5.3")).toMatchObject({ name: "GLM-5.3", reasoning: true })
    expect(pi.model("opencode-go/kimi-k2")).toBeUndefined()
  })

  test("ignores a cached catalog from a different Gateway URL", async () => {
    const { gateway, agentDir, options } = setup()
    await load({ agentDir, options })
    gateway.down()
    const pi = await load({ agentDir, options: { ...options, gatewayURL: "http://127.0.0.1:1", coldWaitMs: 0 } })
    expect(pi.models()).toEqual([])
  })

  test("drops a malformed cache instead of crashing", async () => {
    const { gateway, agentDir, options } = setup()
    gateway.down()
    mkdirSync(join(agentDir, "bifrost"), { recursive: true })
    writeFileSync(join(agentDir, CATALOG_FILE), "{ not json")
    const pi = await load({ agentDir, options: { ...options, coldWaitMs: 0 } })
    expect(pi.provider().id).toBe(PROVIDER_ID)
    expect(pi.models()).toEqual([])
  })

  test("registers the provider with no key and no Gateway, so /login works", async () => {
    const { gateway, agentDir, options } = setup()
    gateway.down()
    const pi = await load({ agentDir, options: { ...options, coldWaitMs: 0 }, storedKey: null })
    expect(pi.provider().auth.apiKey?.name).toBe("Bifrost Virtual Key")
  })

  test("discovers with the key the session's model registry resolves when none could be read at load", async () => {
    const { gateway, agentDir, options } = setup()
    gateway.state.requireKey = "sk-bf-from-registry"
    const pi = await load({ agentDir, options, storedKey: null })
    expect(gateway.requests("/v1/models")[0]!.headers.get("authorization")).toBeNull()
    expect(pi.models()).toEqual([])

    await pi.startSession("ses_1", "sk-bf-from-registry")
    await eventually(() => expect(pi.model("anthropic/claude-sonnet-4-6")).toBeDefined())
  })

  test("reads options from bifrost.json in the agent directory", async () => {
    const { gateway, agentDir, options } = setup()
    writeFileSync(join(agentDir, OPTIONS_FILE), JSON.stringify(options))
    const pi = await load({ agentDir })
    expect(gateway.requests("/v1/models")).toHaveLength(1)
    expect(pi.model("anthropic/claude-sonnet-4-6")?.baseUrl).toBe(`${gateway.url}/anthropic_passthrough`)
  })
})

describe("Quota", () => {
  test("/quota refreshes and shows every Upstream and window", async () => {
    const { quota, agentDir, options } = setup()
    const pi = await load({ agentDir, options })
    await pi.runCommand("quota")
    expect(quota.calls).toEqual(["POST /v1/quota/refresh"])
    const shown = pi.notifications.at(-1)!
    expect(shown.type).toBe("info")
    expect(shown.message).toContain("claude")
    expect(shown.message).toContain("5h: 42.5%")
    expect(shown.message).toContain("opencode-go")
    expect(shown.message).toContain("last error: opencode.ai: HTTP 502")
    expect(shown.message).toMatch(/weekly: .*\[stale\]/)
  })

  test("/quota reports a Quota Service that is down as an error", async () => {
    const { quota, agentDir, options } = setup()
    quota.state.down = true
    const pi = await load({ agentDir, options })
    await pi.runCommand("quota")
    expect(pi.notifications.at(-1)).toMatchObject({ type: "error" })
    expect(pi.notifications.at(-1)!.message).toContain("Quota Service unavailable")
  })

  test("notifies when a window's verdict changes", async () => {
    const { quota, agentDir, options } = setup()
    const pi = await load({ agentDir, options: { ...options, quotaPollMs: 20 } })
    await pi.startSession("ses_1")
    await eventually(() => expect(quota.calls).toContain("GET /v1/quota"))
    quota.state.body = quotaBody({ claude5h: "will_exhaust" })
    await eventually(() =>
      expect(pi.notifications).toContainEqual({ message: "Quota: claude 5h: on_track → will_exhaust", type: "error" }),
    )
    expect(pi.notifications).toHaveLength(1)
  })

  test("doesn't poll Quota without a UI to notify", async () => {
    const { quota, agentDir, options } = setup()
    const pi = await load({ agentDir, options: { ...options, quotaPollMs: 20 } })
    pi.state.hasUI = false
    await pi.startSession("ses_1")
    await Bun.sleep(60)
    expect(quota.calls).toEqual([])
  })

  test("doesn't poll Quota in a pi-subagents runner process", async () => {
    const { quota, agentDir, options } = setup()
    const pi = await load({ agentDir, options: { ...options, quotaPollMs: 20 }, env: { PI_SUBAGENT_CHILD: "1" } })
    await pi.startSession("ses_child")
    await Bun.sleep(60)
    expect(quota.calls).toEqual([])
  })
})
