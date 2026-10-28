import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { createAnthropic } from "@ai-sdk/anthropic"
import { createOpenAICompatible } from "@ai-sdk/openai-compatible"
import { PARENT_SESSION_HEADER, REQUEST_ID_HEADER, SESSION_HEADER } from "@jonmast/bifrost-client-shared/telemetry"
import plugin, { CLAUDE_PROVIDER_ID, GO_PROVIDER_ID, INTEGRATION_ID } from "./index.js"
import { SUMMARIZED_THINKING, THINKING_HEADER } from "./meridian.js"

const VIRTUAL_KEY = "sk-bf-test-key"

// Silence the plugin's transition logging.
spyOn(console, "warn").mockImplementation(() => {})

type Seen = { method: string; path: string; headers: Headers; body: unknown }

/** A stub Gateway over real HTTP that can go down and come back on the same port. */
function stubGateway(models: string[]) {
  const seen: Seen[] = []
  let server: ReturnType<typeof Bun.serve> | undefined
  const state = { models }
  const start = (port = 0) => {
    server = Bun.serve({
      port,
      async fetch(req) {
        const url = new URL(req.url)
        const body = req.method === "POST" ? await req.json() : undefined
        seen.push({ method: req.method, path: url.pathname, headers: req.headers, body })
        if (url.pathname === "/v1/models") {
          return Response.json({ object: "list", data: state.models.map((id) => ({ id, object: "model" })) })
        }
        if (url.pathname === "/anthropic_passthrough/v1/messages") {
          return Response.json({
            id: "msg_1",
            type: "message",
            role: "assistant",
            model: "claude-test",
            content: [{ type: "text", text: "hi" }],
            stop_reason: "end_turn",
            usage: { input_tokens: 1, output_tokens: 1 },
          })
        }
        if (url.pathname === "/v1/chat/completions") {
          return Response.json({
            id: "c1",
            object: "chat.completion",
            created: 0,
            model: "x",
            choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          })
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
    down: () => server!.stop(true),
    up: () => start(port),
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
              name: "Claude Sonnet 4.6",
              reasoning_options: [{ type: "effort", values: ["low", "max"] }],
              tool_call: true,
              limit: { context: 1_000_000, output: 64_000 },
              modalities: { input: ["text", "image", "pdf"], output: ["text"] },
            },
          },
        },
        "opencode-go": {
          models: { "kimi-k2": { name: "Kimi K2", limit: { context: 262_144, output: 32_768 } } },
        },
      })
    },
  })
  return { url: `http://127.0.0.1:${server.port}/api.json`, state, stop: () => server.stop(true) }
}

type ProviderState = { settings: Record<string, unknown>; name?: string; package?: string; integrationID?: string }
type ModelState = Record<string, any>

/**
 * A minimal OpenCode host: it replays registered transforms into plain maps on
 * `reload()`, keeps storage in memory, and exposes the session hooks.
 */
function fakeHost(input: { options: Record<string, unknown>; key?: string; storage?: Map<string, unknown> }) {
  const storage = input.storage ?? new Map<string, unknown>()
  const auth = { key: input.key }
  const providerTransforms: Array<(draft: any) => void> = []
  const sessionHooks: Array<{ name: string; callback: (input: any) => unknown; providerID?: string }> = []
  let providers = new Map<string, ProviderState>()
  let models = new Map<string, Map<string, ModelState>>()
  let reloads = 0
  const integrations: Record<string, any> = {}
  const agentInfos = new Map<string, { id: string; mode: string; hidden: boolean }>([
    ["build", { id: "build", mode: "primary", hidden: false }],
    ["plan", { id: "plan", mode: "primary", hidden: false }],
    ["general", { id: "general", mode: "subagent", hidden: false }],
    ["heavy", { id: "heavy", mode: "subagent", hidden: false }],
  ])

  const replay = () => {
    providers = new Map()
    models = new Map()
    const draft = {
      update: (id: string, fn: (p: ProviderState) => void) => {
        const p = providers.get(id) ?? { settings: {} }
        fn(p)
        providers.set(id, p)
      },
      models: {
        update: (providerID: string, modelID: string, fn: (m: ModelState) => void) => {
          const bucket = models.get(providerID) ?? new Map()
          const m = bucket.get(modelID) ?? { capabilities: {}, limit: {} }
          fn(m)
          bucket.set(modelID, m)
          models.set(providerID, bucket)
        },
      },
    }
    for (const t of providerTransforms) t(draft)
  }

  const ctx = {
    options: input.options,
    storage: {
      get: async (k: string) => storage.get(k),
      set: async (k: string, v: unknown) => void storage.set(k, v),
    },
    integration: {
      transform: async (fn: (draft: any) => void) => {
        fn({
          update: (id: string, u: (i: any) => void) => u((integrations[id] ??= { id, methods: [] })),
          method: { update: (m: any) => (integrations[m.integrationID] ??= { methods: [] }).methods.push(m.method) },
        })
        return { dispose: async () => {} }
      },
      connection: {
        active: async (id: string) => (id === INTEGRATION_ID && auth.key ? { id: "conn" } : undefined),
        resolve: async () => (auth.key ? { type: "key", key: auth.key } : undefined),
      },
    },
    provider: {
      transform: async (fn: (draft: any) => void) => {
        providerTransforms.push(fn)
        replay()
        return { dispose: async () => {} }
      },
      reload: async () => {
        reloads++
        replay()
      },
    },
    agent: {
      // The real host runs a plugin transform before OpenCode layers the config
      // agents on, so a snapshot here only ever sees the built-ins.
      transform: async (fn: (draft: any) => void) => {
        fn({
          list: () =>
            [...agentInfos.values()].filter((agent) => agent.id !== "heavy").map((agent) => ({ ...agent })),
        })
        return { dispose: async () => {} }
      },
      get: async ({ agentID }: { agentID: string }) => ({
        data: agentInfos.get(agentID) ?? { id: agentID, mode: "primary", hidden: false },
      }),
    },
    session: {
      hook: async (name: string, callback: (input: any) => unknown, options?: { providerID?: string }) => {
        sessionHooks.push({ name, callback, providerID: options?.providerID })
        return { dispose: async () => {} }
      },
    },
  }

  return {
    ctx,
    auth,
    storage,
    integrations,
    get providers() {
      return providers
    },
    get models() {
      return models
    },
    get reloads() {
      return reloads
    },
    async modelRequest(request: {
      sessionID: string
      providerID: string
      headers?: Record<string, string>
      agent?: string
      kind?: string
    }) {
      const input = {
        sessionID: request.sessionID,
        agent: request.agent ?? "build",
        model: { id: "m", providerID: request.providerID },
        kind: request.kind ?? "primary",
        headers: { ...request.headers },
      }
      for (const hook of sessionHooks) if (hook.name === "model.request") await hook.callback(input)
      return input.headers
    },
    /** Runs the `http.request` hooks the way OpenCode does: scoped ones only for their provider. */
    async httpRequest(request: { providerID: string; request: Request }) {
      const input = {
        sessionID: "ses_1",
        agent: "build",
        model: { id: "m", providerID: request.providerID },
        kind: "primary",
        request: request.request,
      }
      for (const hook of sessionHooks) {
        if (hook.name !== "http.request") continue
        if (hook.providerID !== undefined && hook.providerID !== request.providerID) continue
        await hook.callback(input)
      }
      return input.request
    },
    /** Runs the `retry` hooks on OpenCode's proposed decision and returns the final one. */
    async retry(request: { providerID: string; error: Record<string, unknown>; decision: Record<string, unknown> }) {
      const input = {
        sessionID: "ses_1",
        agent: "build",
        model: { id: "m", providerID: request.providerID },
        error: request.error,
        attempt: 2,
        decision: request.decision,
      }
      for (const hook of sessionHooks) {
        if (hook.name !== "retry") continue
        if (hook.providerID !== undefined && hook.providerID !== request.providerID) continue
        await hook.callback(input)
      }
      return input.decision
    },
  }
}

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
})

async function start(host: ReturnType<typeof fakeHost>) {
  const cleanup = await plugin.setup(host.ctx as any)
  if (cleanup) cleanups.push(cleanup)
}

async function eventually(check: () => void, timeoutMs = 2_000) {
  const end = Date.now() + timeoutMs
  for (;;) {
    try {
      return check()
    } catch (error) {
      if (Date.now() > end) throw error
      await Bun.sleep(10)
    }
  }
}

const MODELS = ["anthropic/claude-sonnet-4-6", "opencode-go/kimi-k2", "openai/gpt-5"]

describe("Client Plugin", () => {
  test("registers Claude on passthrough and Go under an opencode* ID on /v1, with discovered models", async () => {
    const gateway = stubGateway(MODELS)
    const metadata = stubMetadata()
    cleanups.push(gateway.down, metadata.stop)
    const host = fakeHost({
      options: { gatewayURL: gateway.url, modelMetadataURL: metadata.url, refreshMs: 0 },
      key: VIRTUAL_KEY,
    })
    await start(host)

    expect(host.integrations[INTEGRATION_ID].methods).toContainEqual({ type: "key", label: "Virtual Key" })

    const claude = host.providers.get(CLAUDE_PROVIDER_ID)!
    expect(claude.package).toBe("aisdk:@ai-sdk/anthropic")
    expect(claude.settings.baseURL).toBe(`${gateway.url}/anthropic_passthrough/v1`)
    expect(claude.integrationID).toBe(INTEGRATION_ID)

    expect(GO_PROVIDER_ID.startsWith("opencode")).toBe(true)
    const go = host.providers.get(GO_PROVIDER_ID)!
    expect(go.package).toBe("aisdk:@ai-sdk/openai-compatible")
    expect(go.settings.baseURL).toBe(`${gateway.url}/v1`)

    const sonnet = host.models.get(CLAUDE_PROVIDER_ID)!.get("claude-sonnet-4-6")!
    expect(sonnet.modelID).toBe("claude-sonnet-4-6")
    expect(sonnet.name).toBe("Claude Sonnet 4.6")
    expect(sonnet.limit).toEqual({ context: 1_000_000, output: 64_000 })
    const kimi = host.models.get(GO_PROVIDER_ID)!.get("kimi-k2")!
    expect(kimi.modelID).toBe("opencode-go/kimi-k2")
    expect(kimi.name).toBe("Kimi K2")

    // Other Upstreams are not the Client Plugin's business.
    expect([...host.providers.keys()].sort()).toEqual([CLAUDE_PROVIDER_ID, GO_PROVIDER_ID].sort())

    const discovery = gateway.seen.find((r) => r.path === "/v1/models")!
    expect(discovery.headers.get("authorization")).toBe(`Bearer ${VIRTUAL_KEY}`)
  })

  test("sends the Virtual Key in each SDK's native header", async () => {
    const gateway = stubGateway(MODELS)
    cleanups.push(gateway.down)
    const host = fakeHost({
      options: { gatewayURL: gateway.url, modelMetadataURL: false, refreshMs: 0 },
      key: VIRTUAL_KEY,
    })
    await start(host)

    // Build each SDK from exactly what the plugin registered, as OpenCode does.
    const claude = host.providers.get(CLAUDE_PROVIDER_ID)!.settings
    const anthropic = createAnthropic({ baseURL: claude.baseURL as string, apiKey: claude.apiKey as string })
    await anthropic("claude-sonnet-4-6").doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }] } as any)

    const go = host.providers.get(GO_PROVIDER_ID)!.settings
    const openai = createOpenAICompatible({ name: "go", baseURL: go.baseURL as string, apiKey: go.apiKey as string })
    await openai("opencode-go/kimi-k2").doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }] } as any)

    const messages = gateway.seen.find((r) => r.path === "/anthropic_passthrough/v1/messages")!
    expect(messages.headers.get("x-api-key")).toBe(VIRTUAL_KEY)
    const chat = gateway.seen.find((r) => r.path === "/v1/chat/completions")!
    expect(chat.headers.get("authorization")).toBe(`Bearer ${VIRTUAL_KEY}`)
    expect((chat.body as any).model).toBe("opencode-go/kimi-k2")
  })

  test("never writes the Virtual Key to plugin storage", async () => {
    const gateway = stubGateway(MODELS)
    cleanups.push(gateway.down)
    const host = fakeHost({ options: { gatewayURL: gateway.url, modelMetadataURL: false, refreshMs: 0 }, key: VIRTUAL_KEY })
    await start(host)
    expect(JSON.stringify([...host.storage.values()])).not.toContain(VIRTUAL_KEY)
  })

  test("identifies Claude requests to Meridian and leaves other providers alone", async () => {
    const gateway = stubGateway(MODELS)
    cleanups.push(gateway.down)
    const host = fakeHost({ options: { gatewayURL: gateway.url, modelMetadataURL: false, refreshMs: 0 }, key: VIRTUAL_KEY })
    await start(host)

    // A primary turn keeps the session key and is marked primary.
    expect(await host.modelRequest({ sessionID: "ses_1", providerID: CLAUDE_PROVIDER_ID })).toEqual({
      "x-opencode-session": "ses_1",
      "x-session-affinity": "ses_1",
      "x-session-id": "ses_1",
      "x-opencode-agent-name": "build",
      "x-opencode-agent-mode": "primary",
      [THINKING_HEADER]: SUMMARIZED_THINKING,
      [SESSION_HEADER]: "ses_1",
    })

    // A configured subagent is marked subagent, so Meridian keys it `ses_1#heavy`.
    expect(
      await host.modelRequest({ sessionID: "ses_1", providerID: CLAUDE_PROVIDER_ID, agent: "heavy" }),
    ).toMatchObject({ "x-opencode-session": "ses_1", "x-opencode-agent-name": "heavy", "x-opencode-agent-mode": "subagent" })

    // A hidden one-shot is detached: no session affinity, only a subagent source.
    expect(
      await host.modelRequest({ sessionID: "ses_1", providerID: CLAUDE_PROVIDER_ID, agent: "title", kind: "title" }),
    ).toEqual({
      "x-meridian-source": "subagent-title",
      "x-opencode-agent-name": "title",
      "x-opencode-agent-mode": "subagent",
      [THINKING_HEADER]: SUMMARIZED_THINKING,
    })

    // Stale or spoofed control headers are replaced, not trusted.
    expect(
      await host.modelRequest({
        sessionID: "ses_4",
        providerID: CLAUDE_PROVIDER_ID,
        headers: { "X-OpenCode-Agent-Mode": "subagent", "x-session-affinity": "other" },
      }),
    ).toMatchObject({ "x-opencode-agent-mode": "primary", "x-session-affinity": "ses_4" })

    // Go keeps only the session header (and an existing one is left as-is),
    // plus the Session for the Gateway's log.
    expect(await host.modelRequest({ sessionID: "ses_2", providerID: GO_PROVIDER_ID })).toEqual({
      "x-opencode-session": "ses_2",
      [SESSION_HEADER]: "ses_2",
    })
    expect(
      await host.modelRequest({ sessionID: "ses_2", providerID: GO_PROVIDER_ID, headers: { "X-OpenCode-Session": "ses_root" } }),
    ).toEqual({ "X-OpenCode-Session": "ses_root", [SESSION_HEADER]: "ses_2" })

    // A foreign provider is untouched.
    expect(await host.modelRequest({ sessionID: "ses_3", providerID: "anthropic" })).toEqual({})
  })

  test("carries the Meridian identity through the Anthropic SDK to the Gateway", async () => {
    const gateway = stubGateway(MODELS)
    cleanups.push(gateway.down)
    const host = fakeHost({ options: { gatewayURL: gateway.url, modelMetadataURL: false, refreshMs: 0 }, key: VIRTUAL_KEY })
    await start(host)

    const claude = host.providers.get(CLAUDE_PROVIDER_ID)!.settings
    const anthropic = createAnthropic({ baseURL: claude.baseURL as string, apiKey: claude.apiKey as string })
    const headers = await host.modelRequest({ sessionID: "ses_1", providerID: CLAUDE_PROVIDER_ID, agent: "heavy" })
    await anthropic("claude-sonnet-4-6").doGenerate({
      prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      headers,
    } as any)

    const sent = gateway.seen.find((r) => r.path === "/anthropic_passthrough/v1/messages")!
    expect(sent.headers.get("x-opencode-agent-mode")).toBe("subagent")
    expect(sent.headers.get("x-opencode-agent-name")).toBe("heavy")
    expect(sent.headers.get("x-opencode-session")).toBe("ses_1")
    expect(sent.headers.get(THINKING_HEADER)).toBe(SUMMARIZED_THINKING)
  })

  test("names the Session and its parent for the Gateway's log, never in Meridian's parent header", async () => {
    const gateway = stubGateway(MODELS)
    cleanups.push(gateway.down)
    const host = fakeHost({ options: { gatewayURL: gateway.url, modelMetadataURL: false, refreshMs: 0 }, key: VIRTUAL_KEY })
    await start(host)

    const child = await host.modelRequest({
      sessionID: "ses_child",
      providerID: CLAUDE_PROVIDER_ID,
      agent: "general",
      headers: { "x-parent-session-id": "ses_parent" },
    })
    expect(child[SESSION_HEADER]).toBe("ses_child")
    expect(child[PARENT_SESSION_HEADER]).toBe("ses_parent")
    expect(child["x-parent-session-id"]).toBeUndefined()

    // OpenCode's own spelling wins when both are sent.
    expect(
      await host.modelRequest({
        sessionID: "ses_child",
        providerID: GO_PROVIDER_ID,
        headers: { "X-OpenCode-Parent-Session-Id": "ses_parent", "x-parent-session-id": "ses_other" },
      }),
    ).toMatchObject({ [PARENT_SESSION_HEADER]: "ses_parent" })

    // A detached one-shot has no Session, so no parent.
    const title = await host.modelRequest({
      sessionID: "ses_child",
      providerID: CLAUDE_PROVIDER_ID,
      kind: "title",
      headers: { "x-parent-session-id": "ses_parent" },
    })
    expect(title[PARENT_SESSION_HEADER]).toBeUndefined()
    expect(title[SESSION_HEADER]).toBeUndefined()

    // A foreign provider is untouched.
    expect(
      await host.modelRequest({ sessionID: "ses_3", providerID: "anthropic", headers: { "x-parent-session-id": "ses_parent" } }),
    ).toEqual({ "x-parent-session-id": "ses_parent" })
  })

  test("gives every HTTP attempt to the Gateway its own request ID", async () => {
    const gateway = stubGateway(MODELS)
    cleanups.push(gateway.down)
    const host = fakeHost({ options: { gatewayURL: gateway.url, modelMetadataURL: false, refreshMs: 0 }, key: VIRTUAL_KEY })
    await start(host)

    const attempt = () =>
      new Request(`${gateway.url}/anthropic_passthrough/v1/messages`, {
        method: "POST",
        headers: { "x-api-key": VIRTUAL_KEY },
        body: "{}",
      })
    const first = await host.httpRequest({ providerID: CLAUDE_PROVIDER_ID, request: attempt() })
    const retry = await host.httpRequest({ providerID: CLAUDE_PROVIDER_ID, request: attempt() })
    const go = await host.httpRequest({ providerID: GO_PROVIDER_ID, request: attempt() })
    const ids = [first, retry, go].map((request) => request.headers.get(REQUEST_ID_HEADER))
    expect(ids.every((id) => id !== null)).toBe(true)
    expect(new Set(ids).size).toBe(3)
    expect(first.headers.get("x-api-key")).toBe(VIRTUAL_KEY)
    expect(await first.text()).toBe("{}")

    const foreign = await host.httpRequest({ providerID: "anthropic", request: attempt() })
    expect(foreign.headers.get(REQUEST_ID_HEADER)).toBeNull()
  })

  test("waits out a Claude rate limit for as long as Meridian's stream error says", async () => {
    const gateway = stubGateway(MODELS)
    cleanups.push(gateway.down)
    const host = fakeHost({ options: { gatewayURL: gateway.url, modelMetadataURL: false, refreshMs: 0 }, key: VIRTUAL_KEY })
    await start(host)

    // As OpenCode records a rate limit Meridian streamed on a 200 (Oct 21).
    const rateLimited = {
      type: "provider.rate-limit",
      message: "rate_limit_error: Claude Max rate limit reached. Wait a moment and try again.",
      status: 200,
      response: {
        body: JSON.stringify({
          type: "error",
          error: { type: "rate_limit_error", message: "Claude Max rate limit reached.", retry_after: 1339 },
        }),
      },
    }
    const backoff = { retry: true, delay: 2_000 }
    expect(await host.retry({ providerID: CLAUDE_PROVIDER_ID, error: rateLimited, decision: backoff })).toEqual({
      retry: true,
      delay: 1_339_000,
    })

    // A longer wait OpenCode already chose stands, and a refusal is never overturned.
    expect(
      await host.retry({ providerID: CLAUDE_PROVIDER_ID, error: rateLimited, decision: { retry: true, delay: 2_000_000 } }),
    ).toEqual({ retry: true, delay: 2_000_000 })
    expect(await host.retry({ providerID: CLAUDE_PROVIDER_ID, error: rateLimited, decision: { retry: false } })).toEqual({
      retry: false,
    })

    // Without a wait in the frame, and on other providers, OpenCode's backoff is kept.
    const bare = { type: "provider.rate-limit", message: "rate limited", status: 429 }
    expect(await host.retry({ providerID: CLAUDE_PROVIDER_ID, error: bare, decision: backoff })).toEqual(backoff)
    expect(await host.retry({ providerID: GO_PROVIDER_ID, error: rateLimited, decision: backoff })).toEqual(backoff)
  })

  test("serves the cached catalog with metadata intact while the Gateway is down, then revalidates", async () => {
    const gateway = stubGateway(MODELS)
    const metadata = stubMetadata()
    cleanups.push(gateway.down, metadata.stop)
    const options = { gatewayURL: gateway.url, modelMetadataURL: metadata.url, refreshMs: 0, discoveryTimeoutMs: 500 }

    // First run populates the cache.
    const storage = new Map<string, unknown>()
    await start(fakeHost({ options, key: VIRTUAL_KEY, storage }))

    // OpenCode restarts with the Gateway (and models.dev) down.
    gateway.down()
    metadata.state.failing = true
    const host = fakeHost({ options: { ...options, refreshMs: 50 }, key: VIRTUAL_KEY, storage })
    await start(host)
    await Bun.sleep(150)

    const sonnet = host.models.get(CLAUDE_PROVIDER_ID)!.get("claude-sonnet-4-6")!
    expect(sonnet.name).toBe("Claude Sonnet 4.6")
    expect(sonnet.limit).toEqual({ context: 1_000_000, output: 64_000 })
    expect(host.providers.get(CLAUDE_PROVIDER_ID)!.settings.apiKey).toBe(VIRTUAL_KEY)

    // The Gateway comes back with a new model; models.dev is still down, so
    // known models keep their metadata instead of reverting to defaults.
    gateway.state.models = [...MODELS, "anthropic/claude-opus-5"]
    gateway.up()
    await eventually(() => expect(host.models.get(CLAUDE_PROVIDER_ID)!.has("claude-opus-5")).toBe(true))
    expect(host.models.get(CLAUDE_PROVIDER_ID)!.get("claude-sonnet-4-6")!.limit).toEqual({
      context: 1_000_000,
      output: 64_000,
    })
    expect(host.models.get(GO_PROVIDER_ID)!.get("kimi-k2")!.name).toBe("Kimi K2")
  })

  test("ignores a cached catalog from a different Gateway URL", async () => {
    const gateway = stubGateway(MODELS)
    cleanups.push(gateway.down)
    const storage = new Map<string, unknown>()
    await start(fakeHost({ options: { gatewayURL: gateway.url, modelMetadataURL: false, refreshMs: 0 }, key: VIRTUAL_KEY, storage }))
    gateway.down()
    const host = fakeHost({
      options: { gatewayURL: "http://127.0.0.1:1", modelMetadataURL: false, refreshMs: 0, coldWaitMs: 200 },
      key: VIRTUAL_KEY,
      storage,
    })
    await start(host)
    expect(host.providers.size).toBe(0)
  })

  test("drops malformed cache entries instead of crashing", async () => {
    const gateway = stubGateway(MODELS)
    gateway.down()
    const storage = new Map<string, unknown>([
      ["catalog", { providers: [{ providerID: GO_PROVIDER_ID, providerName: "x", package: "p", baseURL: `${gateway.url}/v1`, models: [{ id: "a", upstreamID: "a" }] }] }],
    ])
    const host = fakeHost({ options: { gatewayURL: gateway.url, modelMetadataURL: false, refreshMs: 0, coldWaitMs: 100 }, key: VIRTUAL_KEY, storage })
    await start(host)
    expect(host.providers.size).toBe(0)
  })

  test("waits for the first discovery on a cold start", async () => {
    const gateway = stubGateway(MODELS)
    cleanups.push(gateway.down)
    const host = fakeHost({ options: { gatewayURL: gateway.url, modelMetadataURL: false, refreshMs: 0 }, key: VIRTUAL_KEY })
    await start(host)
    expect(host.models.get(GO_PROVIDER_ID)?.has("kimi-k2")).toBe(true)
  })

  test("registers the integration and survives a missing key and unreachable Gateway", async () => {
    const gateway = stubGateway(MODELS)
    gateway.down()
    const host = fakeHost({
      options: { gatewayURL: gateway.url, modelMetadataURL: false, refreshMs: 0, coldWaitMs: 200 },
    })
    await start(host)
    expect(host.integrations[INTEGRATION_ID].name).toBe("Bifrost Gateway")
    expect(host.providers.size).toBe(0)
  })

  test("picks up a Virtual Key entered after startup on the next revalidation", async () => {
    const gateway = stubGateway(MODELS)
    cleanups.push(gateway.down)
    const host = fakeHost({ options: { gatewayURL: gateway.url, modelMetadataURL: false, refreshMs: 50 } })
    await start(host)
    expect(host.providers.get(GO_PROVIDER_ID)!.settings.apiKey).toBeUndefined()

    host.auth.key = VIRTUAL_KEY
    await eventually(() => expect(host.providers.get(GO_PROVIDER_ID)!.settings.apiKey).toBe(VIRTUAL_KEY))
  })

  test("registers Go reasoning variants on the models that have them", async () => {
    const gateway = stubGateway([...MODELS, "opencode-go/glm-5.3"])
    cleanups.push(gateway.down)
    const host = fakeHost({
      options: { gatewayURL: gateway.url, modelMetadataURL: false, refreshMs: 0 },
      key: VIRTUAL_KEY,
    })
    await start(host)

    const glm = host.models.get(GO_PROVIDER_ID)!.get("glm-5.3")!
    expect(glm.variants).toEqual([
      { id: "low", body: { reasoning_effort: "low" } },
      { id: "high", body: { reasoning_effort: "high" } },
      { id: "max", body: { reasoning_effort: "max" } },
    ])
    expect(host.models.get(GO_PROVIDER_ID)!.get("kimi-k2")!.variants).toBeUndefined()
    expect(host.models.get(CLAUDE_PROVIDER_ID)!.get("claude-sonnet-4-6")!.variants).toBeUndefined()
  })

  test("registers Claude reasoning variants from models.dev", async () => {
    const gateway = stubGateway(MODELS)
    const metadata = stubMetadata()
    cleanups.push(gateway.down, metadata.stop)
    const host = fakeHost({
      options: { gatewayURL: gateway.url, modelMetadataURL: metadata.url, refreshMs: 0 },
      key: VIRTUAL_KEY,
    })
    await start(host)

    expect(host.models.get(CLAUDE_PROVIDER_ID)!.get("claude-sonnet-4-6")!.variants).toEqual([
      { id: "low", body: { output_config: { effort: "low" } } },
      { id: "max", body: { output_config: { effort: "max" } } },
    ])
  })
})

describe("generate request identity defaults", () => {
  test("registers the defaults on the Claude provider only", async () => {
    const gateway = stubGateway(MODELS)
    cleanups.push(gateway.down)
    const host = fakeHost({ options: { gatewayURL: gateway.url, modelMetadataURL: false, refreshMs: 0 }, key: VIRTUAL_KEY })
    await start(host)

    expect(host.providers.get(CLAUDE_PROVIDER_ID)!.settings.headers).toMatchObject({
      "x-opencode-agent-mode": "subagent",
      "x-opencode-agent-name": "generate",
    })
    const go = (host.providers.get(GO_PROVIDER_ID)!.settings.headers ?? {}) as Record<string, string>
    expect(go["x-opencode-agent-mode"]).toBeUndefined()
    expect(go["x-opencode-agent-name"]).toBeUndefined()
  })

  test("sends the defaults on a Claude request no hook touched", async () => {
    const gateway = stubGateway(MODELS)
    cleanups.push(gateway.down)
    const host = fakeHost({ options: { gatewayURL: gateway.url, modelMetadataURL: false, refreshMs: 0 }, key: VIRTUAL_KEY })
    await start(host)

    const claude = host.providers.get(CLAUDE_PROVIDER_ID)!.settings
    const anthropic = createAnthropic({
      baseURL: claude.baseURL as string,
      apiKey: claude.apiKey as string,
      headers: claude.headers as Record<string, string>,
    })
    await anthropic("claude-sonnet-4-6").doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }] } as any)

    const go = host.providers.get(GO_PROVIDER_ID)!.settings
    const openai = createOpenAICompatible({
      name: "go",
      baseURL: go.baseURL as string,
      apiKey: go.apiKey as string,
      headers: go.headers as Record<string, string> | undefined,
    })
    await openai("opencode-go/kimi-k2").doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }] } as any)

    const messages = gateway.seen.find((r) => r.path === "/anthropic_passthrough/v1/messages")!
    expect(messages.headers.get("x-opencode-agent-mode")).toBe("subagent")
    expect(messages.headers.get("x-opencode-agent-name")).toBe("generate")

    const chat = gateway.seen.find((r) => r.path === "/v1/chat/completions")!
    expect(chat.headers.get("x-opencode-agent-mode")).toBeNull()
    expect(chat.headers.get("x-opencode-agent-name")).toBeNull()
  })

  // The SDK's merge of request headers over its defaults stands in for OpenCode's.
  test("sends the hook's identity, not the defaults, on Session requests", async () => {
    const gateway = stubGateway(MODELS)
    cleanups.push(gateway.down)
    const host = fakeHost({ options: { gatewayURL: gateway.url, modelMetadataURL: false, refreshMs: 0 }, key: VIRTUAL_KEY })
    await start(host)

    const claude = host.providers.get(CLAUDE_PROVIDER_ID)!.settings
    const anthropic = createAnthropic({
      baseURL: claude.baseURL as string,
      apiKey: claude.apiKey as string,
      headers: claude.headers as Record<string, string>,
    })

    const cases: Array<{ request: Parameters<typeof host.modelRequest>[0]; expected: Record<string, string | null> }> = [
      {
        request: { sessionID: "ses_1", providerID: CLAUDE_PROVIDER_ID },
        expected: {
          "x-opencode-agent-mode": "primary",
          "x-opencode-agent-name": "build",
          "x-opencode-session": "ses_1",
        },
      },
      {
        request: { sessionID: "ses_1", providerID: CLAUDE_PROVIDER_ID, agent: "heavy" },
        expected: {
          "x-opencode-agent-mode": "subagent",
          "x-opencode-agent-name": "heavy",
          "x-opencode-session": "ses_1",
        },
      },
      {
        request: { sessionID: "ses_1", providerID: CLAUDE_PROVIDER_ID, agent: "title", kind: "title" },
        expected: {
          "x-opencode-agent-mode": "subagent",
          "x-opencode-agent-name": "title",
          "x-meridian-source": "subagent-title",
          "x-opencode-session": null,
        },
      },
      {
        request: { sessionID: "ses_1", providerID: CLAUDE_PROVIDER_ID, agent: "compaction", kind: "compaction" },
        expected: {
          "x-opencode-agent-mode": "primary",
          "x-opencode-agent-name": "compaction",
          "x-meridian-source": "subagent-compaction",
          "x-opencode-session": "ses_1",
        },
      },
    ]

    for (const c of cases) {
      const headers = await host.modelRequest(c.request)
      await anthropic("claude-sonnet-4-6").doGenerate({
        prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        headers,
      } as any)
    }

    const sent = gateway.seen.filter((r) => r.path === "/anthropic_passthrough/v1/messages")
    expect(sent).toHaveLength(cases.length)
    cases.forEach((c, i) => {
      for (const [name, value] of Object.entries(c.expected)) expect(sent[i]!.headers.get(name)).toBe(value)
    })
  })
})

describe("per-request credential", () => {
  test("sends the Virtual Key stored at request time in each SDK's native header", async () => {
    const gateway = stubGateway(MODELS)
    cleanups.push(gateway.down)
    const host = fakeHost({ options: { gatewayURL: gateway.url, modelMetadataURL: false, refreshMs: 0 }, key: VIRTUAL_KEY })
    await start(host)

    // `opencode auth login` replaced the key after the providers were registered.
    host.auth.key = "sk-bf-rotated"
    const viaHooks = (providerID: string) => async (input: RequestInfo | URL, init?: RequestInit) =>
      fetch(await host.httpRequest({ providerID, request: new Request(input, init) }))

    // Build each SDK from exactly what the plugin registered, so its own key is stale.
    const claude = host.providers.get(CLAUDE_PROVIDER_ID)!.settings
    const anthropic = createAnthropic({
      baseURL: claude.baseURL as string,
      apiKey: claude.apiKey as string,
      fetch: viaHooks(CLAUDE_PROVIDER_ID),
    })
    await anthropic("claude-sonnet-4-6").doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }] } as any)

    const go = host.providers.get(GO_PROVIDER_ID)!.settings
    const openai = createOpenAICompatible({
      name: "go",
      baseURL: go.baseURL as string,
      apiKey: go.apiKey as string,
      fetch: viaHooks(GO_PROVIDER_ID),
    })
    await openai("opencode-go/kimi-k2").doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }] } as any)

    const messages = gateway.seen.find((r) => r.path === "/anthropic_passthrough/v1/messages")!
    expect(messages.headers.get("x-api-key")).toBe("sk-bf-rotated")
    const chat = gateway.seen.find((r) => r.path === "/v1/chat/completions")!
    expect(chat.headers.get("authorization")).toBe("Bearer sk-bf-rotated")
  })

  test("uses the current Virtual Key for the next discovery", async () => {
    const gateway = stubGateway(MODELS)
    cleanups.push(gateway.down)
    const host = fakeHost({ options: { gatewayURL: gateway.url, modelMetadataURL: false, refreshMs: 50 }, key: VIRTUAL_KEY })
    await start(host)

    host.auth.key = "sk-bf-rotated"
    await eventually(() =>
      expect(
        gateway.seen.some((r) => r.path === "/v1/models" && r.headers.get("authorization") === "Bearer sk-bf-rotated"),
      ).toBe(true),
    )
  })

  test("leaves the SDK's credential header alone with no Virtual Key stored", async () => {
    const gateway = stubGateway(MODELS)
    cleanups.push(gateway.down)
    const host = fakeHost({ options: { gatewayURL: gateway.url, modelMetadataURL: false, refreshMs: 0, coldWaitMs: 100 } })
    await start(host)

    const claude = await host.httpRequest({
      providerID: CLAUDE_PROVIDER_ID,
      request: new Request(`${gateway.url}/anthropic_passthrough/v1/messages`, {
        method: "POST",
        headers: { "x-api-key": "sk-from-config" },
        body: "{}",
      }),
    })
    const go = await host.httpRequest({
      providerID: GO_PROVIDER_ID,
      request: new Request(`${gateway.url}/v1/chat/completions`, { method: "POST", body: "{}" }),
    })

    expect(claude.headers.get("x-api-key")).toBe("sk-from-config")
    expect(go.headers.get("authorization")).toBeNull()
  })
})
