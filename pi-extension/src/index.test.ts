import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Api, AuthEvent, AuthPrompt, Credential, Model, Provider } from "@earendil-works/pi-ai"
import { createModels, InMemoryCredentialStore } from "@earendil-works/pi-ai/compat"
import { PARENT_SESSION_HEADER, REQUEST_ID_HEADER, SESSION_HEADER } from "@jonmast/bifrost-client-shared/telemetry"
import { eventually, quotaBody, stubPocketID, stubQuota, type StubPocketID } from "@jonmast/bifrost-client-shared/testing"
import { CATALOG_FILE, createBifrostExtension, KEY_ENV, OPTIONS_FILE, PROVIDER_ID } from "./index.js"

const VIRTUAL_KEY = "sk-bf-test-key"

// Silence the extension's transition logging.
const warn = spyOn(console, "warn").mockImplementation(() => {})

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
  const state = {
    models,
    requireKey: undefined as string | undefined,
    accept: undefined as ((credential: string | undefined) => boolean) | undefined,
  }
  const start = (port = 0) => {
    server = Bun.serve({
      port,
      async fetch(req) {
        const url = new URL(req.url)
        const body = req.method === "POST" ? await req.json() : undefined
        seen.push({ method: req.method, path: url.pathname, headers: req.headers, body })
        if (state.accept) {
          const sent = req.headers.get("x-api-key") ?? req.headers.get("authorization")?.replace(/^Bearer\s+/i, "")
          if (!state.accept(sent ?? undefined)) return Response.json({ error: "unauthorized" }, { status: 401 })
        }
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
  /** `registry` stands in for the session's model registry, e.g. a real pi-ai `Models`. */
  const state = { hasUI: true, registry: undefined as { getProviderAuth: (provider: string) => Promise<unknown> } | undefined }
  const ctx = (sessionId: string, key: string | undefined = VIRTUAL_KEY) => ({
    hasUI: state.hasUI,
    sessionManager: { getSessionId: () => sessionId },
    modelRegistry: state.registry ?? { getProviderAuth: async () => (key ? { auth: { apiKey: key } } : undefined) },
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
  stored?: () => Credential | undefined
}) {
  const storedKey = input.storedKey === null ? undefined : (input.storedKey ?? VIRTUAL_KEY)
  const storedCredential =
    input.stored ?? (() => (storedKey === undefined ? undefined : { type: "api_key", key: storedKey }))
  const pi = fakePi()
  const extension = createBifrostExtension({
    agentDir: input.agentDir,
    options: input.options,
    env: input.env ?? {},
    storedCredential,
  })
  await extension(pi.api as any)
  cleanups.push(pi.shutdown)
  return pi
}

/** Sends one request through the registered provider the way Pi does: Models resolves auth, then streams. */
async function send(
  pi: ReturnType<typeof fakePi>,
  modelID: string,
  options: Record<string, unknown> = {},
  input: { credential?: Credential; throwOnError?: boolean } = {},
) {
  const credentials = new InMemoryCredentialStore()
  const credential = input.credential ?? { type: "api_key", key: VIRTUAL_KEY }
  await credentials.modify(PROVIDER_ID, async () => credential)
  const models = createModels({ credentials })
  models.setProvider(pi.provider())
  const model = pi.model(modelID)
  if (!model) throw new Error(`no model ${modelID}`)
  const message = await models.completeSimple(
    model,
    { messages: [{ role: "user", content: "hello", timestamp: Date.now() }] },
    options,
  )
  if (message.stopReason === "error" && input.throwOnError !== false) throw new Error(message.errorMessage)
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

  test("/quota reports a Telemetry Hub that is down as an error", async () => {
    const { quota, agentDir, options } = setup()
    quota.state.down = true
    const pi = await load({ agentDir, options })
    await pi.runCommand("quota")
    expect(pi.notifications.at(-1)).toMatchObject({ type: "error" })
    expect(pi.notifications.at(-1)!.message).toContain("Telemetry Hub unavailable")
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

describe("Pocket ID sign-in", () => {
  const SIGN_IN_AGAIN = /sign in with Pocket ID again/i

  /** setup() plus an in-process Pocket ID, its options and a Gateway that accepts its tokens. */
  function pocketIDSetup() {
    const base = setup()
    const pocketID = stubPocketID()
    cleanups.push(pocketID.stop)
    base.gateway.state.accept = (credential) => credential === VIRTUAL_KEY || pocketID.accepts(credential)
    return {
      ...base,
      pocketID,
      options: {
        ...base.options,
        pocketIDIssuer: pocketID.issuer,
        pocketIDClientID: pocketID.clientID,
        pocketIDResource: pocketID.resource,
      },
    }
  }

  /** A fresh agent directory, as a Pi started before any catalog was cached. */
  function freshAgentDir() {
    const agentDir = mkdtempSync(join(tmpdir(), "pi-bifrost-"))
    cleanups.push(() => rmSync(agentDir, { recursive: true, force: true }))
    return agentDir
  }

  /** Asserts `prompt` asks how to sign in and answers with `choice`, as Pi's user would. */
  function chooseSignInMethod(prompt: AuthPrompt, choice: "browser" | "device"): string {
    expect(prompt.type).toBe("select")
    if (prompt.type !== "select") throw new Error("expected the sign-in method select")
    expect(prompt.options.map((option) => option.id)).toEqual(["browser", "device"])
    return choice
  }

  /** Runs the provider's browser login; the notify callback acts as the browser, approving the URL. */
  async function signIn(pi: ReturnType<typeof fakePi>, pocketID: StubPocketID) {
    const events: AuthEvent[] = []
    const prompts: AuthPrompt[] = []
    let approved: Promise<Response> | undefined
    const credential = await pi.provider().auth.oauth!.login({
      signal: new AbortController().signal,
      prompt: async (prompt) => {
        prompts.push(prompt)
        return chooseSignInMethod(prompt, "browser")
      },
      notify: (event) => {
        events.push(event)
        if (event.type === "auth_url") approved = pocketID.approve(event.url)
      },
    })
    if (!approved) throw new Error("login never reported an auth_url")
    expect((await approved).status).toBe(200)
    return { credential, events, prompts }
  }

  /** Runs the provider's device-code login; `actsAsDevice` runs when Pi shows the code. */
  function deviceLogin(
    pi: ReturnType<typeof fakePi>,
    actsAsDevice: (event: { userCode: string }) => void,
    signal: AbortSignal = new AbortController().signal,
  ) {
    const events: AuthEvent[] = []
    const login = pi.provider().auth.oauth!.login({
      signal,
      prompt: async (prompt) => chooseSignInMethod(prompt, "device"),
      notify: (event) => {
        events.push(event)
        if (event.type === "device_code") actsAsDevice(event)
      },
    })
    return { login, events }
  }

  /** Signs in with a device code; the notify callback approves it, as a phone or laptop would. */
  async function signInWithDeviceCode(pi: ReturnType<typeof fakePi>, pocketID: StubPocketID) {
    const { login, events } = deviceLogin(pi, (event) => pocketID.approveDevice(event.userCode))
    return { credential: await login, events }
  }

  const refreshGrants = (pocketID: StubPocketID) =>
    pocketID.requests.filter((request) => request.params.get("grant_type") === "refresh_token")

  test("signs in through the browser with PKCE, naming the Gateway as the resource", async () => {
    const { pocketID, agentDir, options } = pocketIDSetup()
    const pi = await load({ agentDir, options })
    const { credential, events, prompts } = await signIn(pi, pocketID)

    expect(prompts).toHaveLength(1)
    expect(prompts[0]!.type).toBe("select")
    const authorizeURLs = events.flatMap((event) => (event.type === "auth_url" ? [event.url] : []))
    expect(authorizeURLs).toHaveLength(1)
    const notified = new URL(authorizeURLs[0]!)
    expect(notified.pathname).toBe("/authorize")
    expect(notified.searchParams.get("code_challenge_method")).toBe("S256")

    expect(credential).toMatchObject({ type: "oauth", username: pocketID.username })
    expect(pocketID.accepts(credential.access)).toBe(true)
    expect(pocketID.requests.map((request) => request.endpoint)).toEqual(["authorize", "token"])
    for (const request of pocketID.requests) expect(request.params.get("resource")).toBe(pocketID.resource)
    const authorize = pocketID.requests[0]!.params
    expect(authorize.get("code_challenge_method")).toBe("S256")
    expect(authorize.get("code_challenge")).toEqual(expect.any(String))
    expect(new URL(authorize.get("redirect_uri")!).hostname).toBe("127.0.0.1")
  })

  test("fills the model list right after sign-in, without a restart", async () => {
    const { gateway, pocketID, agentDir, options } = pocketIDSetup()
    gateway.state.accept = (credential) => pocketID.accepts(credential)
    const pi = await load({ agentDir, options, storedKey: null })
    expect(pi.models()).toEqual([])

    const { credential } = await signIn(pi, pocketID)
    await eventually(() => expect(pi.model("anthropic/claude-sonnet-4-6")).toBeDefined())
    expect(pi.model("opencode-go/kimi-k2")).toBeDefined()
    expect(gateway.requests("/v1/models").at(-1)!.headers.get("authorization")).toBe(`Bearer ${credential.access}`)
  })

  test("refreshes into a new credential and derives the request auth", async () => {
    const { pocketID, agentDir, options } = pocketIDSetup()
    const pi = await load({ agentDir, options })
    const { credential } = await signIn(pi, pocketID)

    const auth = pi.provider().auth.oauth!
    const expired = { ...credential, expires: Date.now() - 1_000 }
    const refreshed = await auth.refresh(expired, new AbortController().signal)
    expect(refreshed.access).not.toBe(credential.access)
    expect(pocketID.accepts(refreshed.access)).toBe(true)
    expect(refreshed.refresh).not.toBe(credential.refresh)
    expect(refreshed.username).toBe(pocketID.username)
    expect(await auth.toAuth(refreshed)).toEqual({ apiKey: refreshed.access })
    expect(refreshGrants(pocketID)).toHaveLength(1)
    expect(refreshGrants(pocketID)[0]!.params.get("resource")).toBe(pocketID.resource)
  })

  test("sends a stored Pocket ID token in each SDK's native header", async () => {
    const { gateway, pocketID, agentDir, options } = pocketIDSetup()
    const pi = await load({ agentDir, options })
    const { credential } = await signIn(pi, pocketID)

    await send(pi, "anthropic/claude-sonnet-4-6", {}, { credential })
    await send(pi, "opencode-go/glm-5.3", {}, { credential })
    const claude = gateway.requests("/anthropic_passthrough/v1/messages").at(-1)!
    const go = gateway.requests("/v1/chat/completions").at(-1)!
    expect(claude.headers.get("x-api-key")).toBe(credential.access)
    expect(go.headers.get("authorization")).toBe(`Bearer ${credential.access}`)
  })

  test("refreshes an expired stored token before the request", async () => {
    const { gateway, pocketID, agentDir, options } = pocketIDSetup()
    const pi = await load({ agentDir, options })
    const { credential } = await signIn(pi, pocketID)

    const expired = { ...credential, expires: Date.now() - 1_000 }
    await send(pi, "anthropic/claude-sonnet-4-6", {}, { credential: expired })
    const sent = gateway.requests("/anthropic_passthrough/v1/messages").at(-1)!.headers.get("x-api-key")
    expect(sent).not.toBe(credential.access)
    expect(pocketID.accepts(sent)).toBe(true)
    expect(refreshGrants(pocketID)).toHaveLength(1)
  })

  test("discovers with a stored token while it is still valid, without a refresh", async () => {
    const { gateway, pocketID, agentDir, options } = pocketIDSetup()
    const firstPi = await load({ agentDir, options })
    const beforeSignIn = gateway.requests("/v1/models").length
    const { credential } = await signIn(firstPi, pocketID)
    // The sign-in starts its own discovery; wait for it so later counts are stable.
    await eventually(() => expect(gateway.requests("/v1/models").length).toBe(beforeSignIn + 1))

    const start = gateway.requests("/v1/models").length
    await load({ agentDir: freshAgentDir(), options, stored: () => credential })
    expect(gateway.requests("/v1/models").slice(start).map((request) => request.headers.get("authorization"))).toEqual([
      `Bearer ${credential.access}`,
    ])
    expect(refreshGrants(pocketID)).toHaveLength(0)
  })

  test("leaves an expired stored token to the session, which discovers through Pi's store", async () => {
    const { gateway, pocketID, agentDir, options } = pocketIDSetup()
    const firstPi = await load({ agentDir, options })
    const beforeSignIn = gateway.requests("/v1/models").length
    const { credential } = await signIn(firstPi, pocketID)
    await eventually(() => expect(gateway.requests("/v1/models").length).toBe(beforeSignIn + 1))

    const expired = { ...credential, expires: Date.now() - 1_000 }
    const start = gateway.requests("/v1/models").length
    const pi = await load({ agentDir: freshAgentDir(), options, stored: () => expired })
    // No discovery with a token that can't be used, and no refresh outside Pi's store.
    expect(gateway.requests("/v1/models")).toHaveLength(start)
    expect(refreshGrants(pocketID)).toHaveLength(0)

    const credentials = new InMemoryCredentialStore()
    await credentials.modify(PROVIDER_ID, async () => expired)
    const models = createModels({ credentials })
    models.setProvider(pi.provider())
    pi.state.registry = { getProviderAuth: (provider) => models.getAuth(provider) }

    await pi.startSession("ses_1")
    await eventually(() => expect(gateway.requests("/v1/models").length).toBe(start + 1))
    expect(gateway.requests("/v1/models").slice(start).map((request) => request.headers.get("authorization"))).toEqual([
      `Bearer ${pocketID.issued.at(-1)}`,
    ])
    expect(refreshGrants(pocketID)).toHaveLength(1)
  })

  test("asks to sign in again when Pocket ID refuses the refresh", async () => {
    const { pocketID, agentDir, options } = pocketIDSetup()
    const pi = await load({ agentDir, options })
    const { credential } = await signIn(pi, pocketID)
    const expired = { ...credential, expires: Date.now() - 1_000 }

    pocketID.revoke()
    await expect(pi.provider().auth.oauth!.refresh(expired, new AbortController().signal)).rejects.toThrow(SIGN_IN_AGAIN)

    const message = await send(pi, "anthropic/claude-sonnet-4-6", {}, { credential: expired, throwOnError: false })
    expect(message.stopReason).toBe("error")
    expect(message.errorMessage).toMatch(SIGN_IN_AGAIN)
  })

  test("turns a Gateway 401 on a Pocket ID token into a sign-in-again error", async () => {
    const { gateway, pocketID, agentDir, options } = pocketIDSetup()
    const pi = await load({ agentDir, options })
    const { credential } = await signIn(pi, pocketID)

    // The Gateway's Pocket ID Plugin refuses the token, as after removal from its group.
    gateway.state.accept = () => false
    for (const modelID of ["anthropic/claude-sonnet-4-6", "opencode-go/glm-5.3"]) {
      const message = await send(pi, modelID, {}, { credential, throwOnError: false })
      expect(message.stopReason).toBe("error")
      expect(message.errorMessage).toMatch(SIGN_IN_AGAIN)
    }

    // A refused Virtual Key keeps the Gateway's 401.
    const keyMessage = await send(pi, "anthropic/claude-sonnet-4-6", {}, { throwOnError: false })
    expect(keyMessage.stopReason).toBe("error")
    expect(keyMessage.errorMessage).not.toMatch(SIGN_IN_AGAIN)
    expect(keyMessage.errorMessage).toMatch(/401/)
  })

  test("refreshes when Pi asks, even with minutes left on the token", async () => {
    const { pocketID, agentDir, options } = pocketIDSetup()
    const pi = await load({ agentDir, options })
    const { credential } = await signIn(pi, pocketID)

    // Pi asks for a longer-lived token than this, e.g. to print a bearer token.
    const tenMinutesLeft = { ...credential, expires: Date.now() + 10 * 60_000 }
    const refreshed = await pi.provider().auth.oauth!.refresh(tenMinutesLeft, new AbortController().signal)
    expect(refreshed.access).not.toBe(credential.access)
    expect(refreshGrants(pocketID)).toHaveLength(1)
  })

  test("logs the sign-in-again message when discovery's Pocket ID token gets a 401", async () => {
    const { gateway, pocketID, agentDir, options } = pocketIDSetup()
    const pi = await load({ agentDir, options })
    const { credential } = await signIn(pi, pocketID)

    gateway.state.accept = () => false
    warn.mockClear()
    await load({ agentDir: freshAgentDir(), options, stored: () => credential })
    expect(warn.mock.calls.flat().join("\n")).toMatch(SIGN_IN_AGAIN)
  })

  test("in a session, leaves a refused refresh to Pi's store and asks to sign in again", async () => {
    const { pocketID, agentDir, options } = pocketIDSetup()
    const signedIn = await load({ agentDir, options })
    const { credential } = await signIn(signedIn, pocketID)
    const expired = { ...credential, expires: Date.now() - 1_000 }

    const pi = await load({ agentDir, options, stored: () => expired })
    const credentials = new InMemoryCredentialStore()
    await credentials.modify(PROVIDER_ID, async () => expired)
    const models = createModels({ credentials })
    models.setProvider(pi.provider())
    pi.state.registry = { getProviderAuth: (provider) => models.getAuth(provider) }

    pocketID.revoke()
    const grantsBefore = refreshGrants(pocketID).length
    warn.mockClear()
    // A warm cache makes the session's discovery the next one.
    await pi.startSession("ses_1")
    await eventually(() => expect(warn.mock.calls.flat().join("\n")).toMatch(SIGN_IN_AGAIN))
    // Pi's refresh only: discovery doesn't spend the refresh token again outside Pi's store.
    expect(refreshGrants(pocketID).length - grantsBefore).toBe(1)
  })

  test("drops a sign-in approved after Pi cancelled the login", async () => {
    const { gateway, pocketID, agentDir, options } = pocketIDSetup()
    const pi = await load({ agentDir, options })
    const abort = new AbortController()
    let approved: Promise<Response> | undefined
    const login = pi.provider().auth.oauth!.login({
      signal: abort.signal,
      prompt: async (prompt) => chooseSignInMethod(prompt, "browser"),
      notify: (event) => {
        if (event.type !== "auth_url") return
        abort.abort()
        approved = pocketID.approve(event.url)
      },
    })

    await expect(login).rejects.toThrow()
    await approved
    const discoveries = gateway.requests("/v1/models").length
    await Bun.sleep(50)
    expect(gateway.requests("/v1/models")).toHaveLength(discoveries)
    expect(gateway.requests("/v1/models").some((r) => pocketID.accepts(r.headers.get("authorization")?.slice(7)))).toBe(false)
  })

  test("signs in with a device code, naming the Gateway as the resource", async () => {
    const { pocketID, agentDir, options } = pocketIDSetup()
    const pi = await load({ agentDir, options })
    const { credential, events } = await signInWithDeviceCode(pi, pocketID)

    const codes = events.flatMap((event) => (event.type === "device_code" ? [event] : []))
    expect(codes).toHaveLength(1)
    expect(codes[0]!.userCode).toMatch(/^[A-Z]{4}-\d{4}$/)
    expect(codes[0]!.verificationUri).toBe(`${pocketID.issuer}/device`)
    expect(events.filter((event) => event.type === "auth_url")).toEqual([])

    expect(credential).toMatchObject({ type: "oauth", username: pocketID.username })
    expect(pocketID.accepts(credential.access)).toBe(true)
    expect(pocketID.requests.some((request) => request.endpoint === "authorize")).toBe(false)
    const authorizations = pocketID.requests.filter((request) => request.endpoint === "device")
    expect(authorizations).toHaveLength(1)
    expect(authorizations[0]!.params.get("resource")).toBe(pocketID.resource)
    const polls = pocketID.requests.filter((request) => request.endpoint === "token")
    expect(polls.length).toBeGreaterThan(0)
    for (const poll of polls) expect(poll.params.get("resource")).toBe(pocketID.resource)
  })

  test("fills the model list right after a device-code sign-in", async () => {
    const { gateway, pocketID, agentDir, options } = pocketIDSetup()
    gateway.state.accept = (credential) => pocketID.accepts(credential)
    const pi = await load({ agentDir, options, storedKey: null })
    expect(pi.models()).toEqual([])

    const { credential } = await signInWithDeviceCode(pi, pocketID)
    await eventually(() => expect(pi.model("anthropic/claude-sonnet-4-6")).toBeDefined())
    expect(pi.model("opencode-go/kimi-k2")).toBeDefined()
    expect(gateway.requests("/v1/models").at(-1)!.headers.get("authorization")).toBe(`Bearer ${credential.access}`)
  })

  test("refreshes and sends a device-code login like a browser login", async () => {
    const { gateway, pocketID, agentDir, options } = pocketIDSetup()
    const pi = await load({ agentDir, options })
    const { credential } = await signInWithDeviceCode(pi, pocketID)

    const auth = pi.provider().auth.oauth!
    const expired = { ...credential, expires: Date.now() - 1_000 }
    const refreshed = await auth.refresh(expired, new AbortController().signal)
    expect(refreshed.access).not.toBe(credential.access)
    expect(pocketID.accepts(refreshed.access)).toBe(true)
    expect(await auth.toAuth(refreshed)).toEqual({ apiKey: refreshed.access })
    expect(refreshGrants(pocketID)).toHaveLength(1)
    expect(refreshGrants(pocketID)[0]!.params.get("resource")).toBe(pocketID.resource)

    await send(pi, "anthropic/claude-sonnet-4-6", {}, { credential })
    await send(pi, "opencode-go/glm-5.3", {}, { credential })
    const claude = gateway.requests("/anthropic_passthrough/v1/messages").at(-1)!
    const go = gateway.requests("/v1/chat/completions").at(-1)!
    expect(claude.headers.get("x-api-key")).toBe(credential.access)
    expect(go.headers.get("authorization")).toBe(`Bearer ${credential.access}`)
  })

  test("ends a denied device-code login with a clear error", async () => {
    const { pocketID, agentDir, options } = pocketIDSetup()
    const pi = await load({ agentDir, options })
    const { login } = deviceLogin(pi, (event) => pocketID.denyDevice(event.userCode))
    await expect(login).rejects.toThrow(/denied/)
  })

  test("ends an expired device-code login with a clear error", async () => {
    const { pocketID, agentDir, options } = pocketIDSetup()
    const pi = await load({ agentDir, options })
    const { login } = deviceLogin(pi, (event) => pocketID.expireDevice(event.userCode))
    await expect(login).rejects.toThrow(/expired/)
  })

  test("stops polling when Pi cancels a device-code login", async () => {
    const { pocketID, agentDir, options } = pocketIDSetup()
    const pi = await load({ agentDir, options })
    const abort = new AbortController()
    const { login } = deviceLogin(pi, () => abort.abort(), abort.signal)

    await expect(login).rejects.toThrow(/cancelled/)
    const polls = pocketID.requests.filter((request) => request.endpoint === "token").length
    await Bun.sleep(50)
    expect(pocketID.requests.filter((request) => request.endpoint === "token")).toHaveLength(polls)
  })

  test("discovers with BIFROST_API_KEY when no credential is stored", async () => {
    const { gateway, agentDir, options } = setup()
    const pi = await load({ agentDir, options, storedKey: null, env: { [KEY_ENV]: "sk-bf-from-env" } })

    expect(gateway.requests("/v1/models")[0]!.headers.get("authorization")).toBe("Bearer sk-bf-from-env")
    expect(pi.model("anthropic/claude-sonnet-4-6")).toBeDefined()
  })

  test("explains which option is missing when no client ID is set", async () => {
    const { agentDir, options } = setup()
    const pi = await load({ agentDir, options })
    const interaction = {
      signal: new AbortController().signal,
      prompt: async () => {
        throw new Error("unexpected prompt")
      },
      notify: () => {},
    }

    await expect(pi.provider().auth.oauth!.login(interaction)).rejects.toThrow(/pocketIDClientID/)
  })
})
