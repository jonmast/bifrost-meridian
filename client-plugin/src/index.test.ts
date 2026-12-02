import { afterEach, describe, expect, spyOn, test, type Mock } from "bun:test"
import { createAnthropic } from "@ai-sdk/anthropic"
import { createOpenAICompatible } from "@ai-sdk/openai-compatible"
import { hostname } from "node:os"
import { ADVISOR_TOOL } from "@jonmast/bifrost-client-shared/advisor"
import { MACHINE_HEADER, machineName } from "@jonmast/bifrost-client-shared/machine"
import { PARENT_SESSION_HEADER, REQUEST_ID_HEADER, SESSION_HEADER } from "@jonmast/bifrost-client-shared/telemetry"
import { stubPocketID, type StubPocketID } from "@jonmast/bifrost-client-shared/testing"
import plugin, {
  CLAUDE_PROVIDER_ID,
  COPILOT_PROVIDER_ID,
  DEFAULT_POCKET_ID_CLIENT_ID,
  GO_PROVIDER_ID,
  IMAGES_PROVIDER_ID,
  INTEGRATION_ID,
  JEV_PROVIDER_ID,
  readOptions,
} from "./index.js"
import { ADVISOR_METADATA_KEY } from "./advisor.js"
import { SUMMARIZED_THINKING, THINKING_HEADER } from "./meridian.js"

const VIRTUAL_KEY = "sk-bf-test-key"

// Silence the plugin's transition logging.
spyOn(console, "warn").mockImplementation(() => {})

/** The user code the plugin put in a device login's instructions. */
function deviceCode(instructions: string) {
  const code = instructions.match(/code (\S+) at/)?.[1]
  if (!code) throw new Error(`no device code in: ${instructions}`)
  return code
}

type Seen = { method: string; path: string; headers: Headers; body: unknown }

/**
 * A stub Gateway over real HTTP that can go down and come back on the same port.
 * With `accept` set, a request whose credential it refuses gets a 401 saying `refusal`.
 */
function stubGateway(models: string[], options: { accept?: (credential: string | undefined) => boolean } = {}) {
  const seen: Seen[] = []
  let server: ReturnType<typeof Bun.serve> | undefined
  const state = { models, accept: options.accept, refusal: "invalid or missing credential" }
  const start = (port = 0) => {
    server = Bun.serve({
      port,
      async fetch(req) {
        const url = new URL(req.url)
        const body = req.method === "POST" ? await req.json() : undefined
        seen.push({ method: req.method, path: url.pathname, headers: req.headers, body })
        const credential = req.headers.get("x-api-key") ?? req.headers.get("authorization")?.replace(/^Bearer /, "")
        if (state.accept && !state.accept(credential ?? undefined)) {
          return Response.json({ error: { message: state.refusal } }, { status: 401 })
        }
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
  const sessions = new Map<string, { id: string; parentID?: string; metadata?: Record<string, unknown> }>()
  const auth: { key?: string; oauth?: Record<string, any> } = { key: input.key }
  const listeners = new Set<(event: unknown) => void>()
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
          update: (id: string, u: (i: any) => void) => u((integrations[id] ??= { id, methods: [], registrations: [] })),
          method: {
            update: (m: any) => {
              const integration = (integrations[m.integrationID] ??= { methods: [], registrations: [] })
              integration.methods.push(m.method)
              integration.registrations.push(m)
            },
          },
        })
        return { dispose: async () => {} }
      },
      connection: {
        active: async (id: string) => (id === INTEGRATION_ID && (auth.key || auth.oauth) ? { id: "conn" } : undefined),
        // As OpenCode 2.0.18 resolves: an `oauth` credential due within 5
        // minutes is refreshed through its method, with no lock.
        resolve: async () => {
          if (auth.oauth) {
            const method = integrations[INTEGRATION_ID].registrations.find((r: any) => r.method.id === auth.oauth!.methodID)
            if (method?.refresh && auth.oauth.expires <= Date.now() + 5 * 60_000) auth.oauth = await method.refresh(auth.oauth)
            return auth.oauth
          }
          return auth.key ? { type: "key", key: auth.key } : undefined
        },
      },
    },
    event: {
      subscribe: (options?: { signal?: AbortSignal }) => ({
        async *[Symbol.asyncIterator]() {
          const queue: unknown[] = []
          let wake: (() => void) | undefined
          const push = (event: unknown) => {
            queue.push(event)
            wake?.()
          }
          const aborted = new Promise<void>((resolve) => options?.signal?.addEventListener("abort", () => resolve()))
          listeners.add(push)
          try {
            while (!options?.signal?.aborted) {
              while (queue.length > 0) yield queue.shift()
              await Promise.race([new Promise<void>((resolve) => (wake = resolve)), aborted])
            }
          } finally {
            listeners.delete(push)
          }
        },
      }),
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
      get: async ({ sessionID }: { sessionID: string }) => {
        const session = sessions.get(sessionID)
        if (!session) throw new Error(`session ${sessionID} not found`)
        return session
      },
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
    sessions,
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
    async httpRequest(request: { providerID: string; request: Request; sessionID?: string; agent?: string; kind?: string }) {
      const input = {
        sessionID: request.sessionID ?? "ses_1",
        agent: request.agent ?? "build",
        model: { id: "m", providerID: request.providerID },
        kind: request.kind ?? "primary",
        request: request.request,
      }
      for (const hook of sessionHooks) {
        if (hook.name !== "http.request") continue
        if (hook.providerID !== undefined && hook.providerID !== request.providerID) continue
        await hook.callback(input)
      }
      return input.request
    },
    /** Runs the `http.response` hooks the way OpenCode does: scoped ones only for their provider. */
    async httpResponse(request: { providerID: string; request: Request; response: Response }) {
      const input = {
        sessionID: "ses_1",
        agent: "build",
        model: { id: "m", providerID: request.providerID },
        kind: "primary",
        request: request.request,
        response: request.response,
      }
      for (const hook of sessionHooks) {
        if (hook.name !== "http.response") continue
        if (hook.providerID !== undefined && hook.providerID !== request.providerID) continue
        await hook.callback(input)
      }
      return input.response
    },
    /** An SDK `fetch` that sends each attempt through the HTTP hooks, as OpenCode's middleware does. */
    viaHooks(providerID: string) {
      return async (url: RequestInfo | URL, init?: RequestInit) => {
        const request = await this.httpRequest({ providerID, request: new Request(url, init) })
        return this.httpResponse({ providerID, request, response: await fetch(request) })
      }
    },
    /** The credential OpenCode resolves for a model step and hands the SDK as `apiKey`. */
    resolve() {
      return ctx.integration.connection.resolve()
    },
    pocketID(): any {
      return integrations[INTEGRATION_ID].registrations.find((r: any) => r.method.type === "oauth")
    },
    /** `opencode auth login`, approving in the browser: stores the credential and announces it as OpenCode does. */
    async signIn(pocketID: StubPocketID) {
      const authorization = await this.pocketID().authorize({})
      expect(authorization.mode).toBe("auto")
      expect((await pocketID.approve(authorization.url)).status).toBe(200)
      auth.oauth = await authorization.callback
      auth.key = undefined
      for (const listener of listeners)
        listener({ type: "credential.switched", data: { integrationID: INTEGRATION_ID, credentialID: "cred_1" } })
      return auth.oauth!
    },
    /** `opencode auth login`, choosing the device code and approving it on another device. */
    async signInWithDeviceCode(pocketID: StubPocketID) {
      const authorization = await this.pocketID().authorize({ flow: "device" })
      expect(authorization.mode).toBe("auto")
      pocketID.approveDevice(deviceCode(authorization.instructions))
      auth.oauth = await authorization.callback
      auth.key = undefined
      for (const listener of listeners)
        listener({ type: "credential.switched", data: { integrationID: INTEGRATION_ID, credentialID: "cred_1" } })
      return auth.oauth!
    },
    /** Runs the `retry` hooks on OpenCode's proposed decision and returns the final one. */
    async retry(request: { providerID: string; error: Record<string, unknown>; decision: Record<string, unknown>; attempt?: number }) {
      const input = {
        sessionID: "ses_1",
        agent: "build",
        model: { id: "m", providerID: request.providerID },
        error: request.error,
        attempt: request.attempt ?? 2,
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

/** How many providers discovery registered: Jev and the image model are registered without it. */
const HARDCODED_PROVIDERS = new Set([JEV_PROVIDER_ID, IMAGES_PROVIDER_ID])

function discovered(host: ReturnType<typeof fakeHost>) {
  return [...host.providers.keys()].filter((id) => !HARDCODED_PROVIDERS.has(id)).length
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

    // Other discovered Upstreams are not the Client Plugin's business.
    expect([...host.providers.keys()].sort()).toEqual(
      [CLAUDE_PROVIDER_ID, GO_PROVIDER_ID, IMAGES_PROVIDER_ID, JEV_PROVIDER_ID].sort(),
    )

    const discovery = gateway.seen.find((r) => r.path === "/v1/models")!
    expect(discovery.headers.get("authorization")).toBe(`Bearer ${VIRTUAL_KEY}`)
  })

  test("registers Copilot models on /v1 under their own provider", async () => {
    const gateway = stubGateway([...MODELS, "github-copilot/gpt-5.5"])
    cleanups.push(gateway.down)
    const host = fakeHost({
      options: { gatewayURL: gateway.url, modelMetadataURL: false, refreshMs: 0 },
      key: VIRTUAL_KEY,
    })
    await start(host)

    const copilot = host.providers.get(COPILOT_PROVIDER_ID)!
    expect(copilot.package).toBe("aisdk:@ai-sdk/openai-compatible")
    expect(copilot.settings.baseURL).toBe(`${gateway.url}/v1`)
    expect(copilot.settings.apiKey).toBe(VIRTUAL_KEY)
    const gpt = host.models.get(COPILOT_PROVIDER_ID)!.get("gpt-5.5")!
    expect(gpt.modelID).toBe("github-copilot/gpt-5.5")

    // Discovery still ignores Upstreams the Client Plugin doesn't own.
    expect([...host.providers.keys()].sort()).toEqual(
      [CLAUDE_PROVIDER_ID, GO_PROVIDER_ID, COPILOT_PROVIDER_ID, IMAGES_PROVIDER_ID, JEV_PROVIDER_ID].sort(),
    )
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

  test("stretches OpenCode's retries of a 503 so they outlast a Gateway pod restart", async () => {
    const gateway = stubGateway(MODELS)
    cleanups.push(gateway.down)
    const host = fakeHost({ options: { gatewayURL: gateway.url, modelMetadataURL: false, refreshMs: 0 }, key: VIRTUAL_KEY })
    await start(host)

    const unavailable = { type: "provider.internal", message: "Service Unavailable", status: 503 }
    const delayOf = (decision: Record<string, unknown>) => (typeof decision.delay === "number" ? decision.delay : NaN)
    for (const providerID of [CLAUDE_PROVIDER_ID, GO_PROVIDER_ID]) {
      // OpenCode's own backoff for its first and fourth retries is about 2 s and 10 s.
      const waits: number[] = []
      for (let attempt = 2; attempt <= 11; attempt++) {
        const decision = await host.retry({
          providerID,
          error: unavailable,
          attempt,
          decision: { retry: true, delay: attempt <= 5 ? 2_000 * 2 ** (attempt - 2) : 10_000 },
        })
        expect(decision.retry).toBe(true)
        waits.push(delayOf(decision))
      }
      // Five waits double to 4 min, then the 5 min cap holds for the last five.
      expect(waits[0]).toBeGreaterThanOrEqual(11_250)
      expect(waits[0]).toBeLessThanOrEqual(15_000)
      expect(waits[4]).toBeGreaterThanOrEqual(180_000)
      expect(waits[4]).toBeLessThanOrEqual(240_000)
      expect(waits[5]).toBeGreaterThanOrEqual(225_000)
      expect(waits[9]).toBeGreaterThanOrEqual(225_000)
      expect(waits[9]).toBeLessThanOrEqual(300_000)
      // About 33 minutes in all, the time a homelab pod restart may take.
      const total = waits.reduce((sum, wait) => sum + wait, 0)
      expect(total).toBeGreaterThanOrEqual(24 * 60_000)
      expect(total).toBeLessThanOrEqual(33 * 60_000)
    }

    // A longer wait OpenCode chose stands, and a refusal is never overturned.
    const long = { retry: true, delay: 600_000 }
    expect(await host.retry({ providerID: GO_PROVIDER_ID, error: unavailable, decision: long })).toEqual(long)
    expect(await host.retry({ providerID: GO_PROVIDER_ID, error: unavailable, decision: { retry: false } })).toEqual({
      retry: false,
    })

    // Other statuses and other providers keep OpenCode's backoff.
    const backoff = { retry: true, delay: 2_000 }
    const internal = { type: "provider.internal", message: "Internal Server Error", status: 500 }
    expect(await host.retry({ providerID: GO_PROVIDER_ID, error: internal, decision: backoff })).toEqual(backoff)
    expect(await host.retry({ providerID: "anthropic", error: unavailable, decision: backoff })).toEqual(backoff)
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
    expect(discovered(host)).toBe(0)
  })

  test("drops malformed cache entries instead of crashing", async () => {
    const gateway = stubGateway(MODELS)
    gateway.down()
    const storage = new Map<string, unknown>([
      ["catalog", { providers: [{ providerID: GO_PROVIDER_ID, providerName: "x", package: "p", baseURL: `${gateway.url}/v1`, models: [{ id: "a", upstreamID: "a" }] }] }],
    ])
    const host = fakeHost({ options: { gatewayURL: gateway.url, modelMetadataURL: false, refreshMs: 0, coldWaitMs: 100 }, key: VIRTUAL_KEY, storage })
    await start(host)
    expect(discovered(host)).toBe(0)
  })

  test("waits for the first discovery on a cold start", async () => {
    const gateway = stubGateway(MODELS)
    cleanups.push(gateway.down)
    const host = fakeHost({ options: { gatewayURL: gateway.url, modelMetadataURL: false, refreshMs: 0 }, key: VIRTUAL_KEY })
    await start(host)
    expect(host.models.get(GO_PROVIDER_ID)?.has("kimi-k2")).toBe(true)
  })

  test("a copy that finds another copy's recent catalog adopts it instead of discovering", async () => {
    const gateway = stubGateway(MODELS)
    cleanups.push(gateway.down)
    const storage = new Map<string, unknown>()
    const options = { gatewayURL: gateway.url, modelMetadataURL: false, refreshMs: 300_000, startupJitterMs: 0 }
    await start(fakeHost({ options, key: VIRTUAL_KEY, storage }))
    const discoveries = () => gateway.seen.filter((r) => r.path === "/v1/models").length
    expect(discoveries()).toBe(1)

    // Another Location loads the plugin.
    const host = fakeHost({ options, key: VIRTUAL_KEY, storage })
    await start(host)
    await Bun.sleep(50)
    expect(discoveries()).toBe(1)
    expect(host.models.get(GO_PROVIDER_ID)?.has("kimi-k2")).toBe(true)
    expect(host.providers.get(GO_PROVIDER_ID)!.settings.apiKey).toBe(VIRTUAL_KEY)

    // One with another credential may see other models, so it discovers.
    await start(fakeHost({ options, key: "sk-bf-other", storage }))
    await eventually(() => expect(discoveries()).toBe(2))
  })

  test("a wave of copies starting together with a stale cache discovers once", async () => {
    const gateway = stubGateway(MODELS)
    cleanups.push(gateway.down)
    const storage = new Map<string, unknown>()
    const options = { gatewayURL: gateway.url, modelMetadataURL: false, refreshMs: 300_000, startupJitterMs: 2_000 }
    await start(fakeHost({ options: { ...options, refreshMs: 0 }, key: VIRTUAL_KEY, storage }))
    const stale = storage.get("catalog") as Record<string, unknown>
    storage.set("catalog", { ...stale, checkedAt: Date.now() - 600_000 })
    gateway.state.models = [...MODELS, "anthropic/claude-opus-5"]
    gateway.seen.length = 0

    // Each copy waits a different slice of the jitter window.
    const random = spyOn(Math, "random")
    const hosts = Array.from({ length: 10 }, () => fakeHost({ options, key: VIRTUAL_KEY, storage }))
    try {
      for (const [i, host] of hosts.entries()) {
        random.mockReturnValueOnce(i / 20)
        await start(host)
      }
    } finally {
      random.mockRestore()
    }

    for (const host of hosts)
      await eventually(() => expect(host.models.get(CLAUDE_PROVIDER_ID)?.has("claude-opus-5")).toBe(true))
    expect(gateway.seen.filter((r) => r.path === "/v1/models")).toHaveLength(1)
  })

  test("registers the integration and survives a missing key and unreachable Gateway", async () => {
    const gateway = stubGateway(MODELS)
    gateway.down()
    const host = fakeHost({
      options: { gatewayURL: gateway.url, modelMetadataURL: false, refreshMs: 0, coldWaitMs: 200 },
    })
    await start(host)
    expect(host.integrations[INTEGRATION_ID].name).toBe("Bifrost Gateway")
    expect(discovered(host)).toBe(0)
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
          "x-meridian-source": "fork-compaction",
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

describe("advisor", () => {
  const ADVISOR = { type: ADVISOR_TOOL, name: "advisor", model: "claude-opus-5-5" }

  async function advisorHost(options: Record<string, unknown> = {}) {
    const gateway = stubGateway(MODELS)
    cleanups.push(gateway.down)
    const host = fakeHost({
      options: { gatewayURL: gateway.url, modelMetadataURL: false, refreshMs: 0, advisorModel: "claude-opus-5-5", ...options },
      key: VIRTUAL_KEY,
    })
    await start(host)
    const send = async (input: { sessionID?: string; agent?: string; kind?: string; body?: unknown } = {}) => {
      const request = new Request(`${gateway.url}/anthropic_passthrough/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input.body ?? { model: "claude-sonnet-5-5", tools: [{ name: "read" }], messages: [] }),
      })
      const sent = await host.httpRequest({ providerID: CLAUDE_PROVIDER_ID, request, ...input })
      return (await sent.json()) as { model: string; tools?: unknown[] }
    }
    return { gateway, host, send }
  }

  test("adds the advisor to a top-level Session's primary turns when the option is on", async () => {
    const { host, send } = await advisorHost({ advisor: true })
    host.sessions.set("ses_1", { id: "ses_1" })
    expect((await send()).tools).toEqual([{ name: "read" }, ADVISOR])
  })

  test("leaves requests alone when the option is off and the Session has no choice", async () => {
    const { host, send } = await advisorHost()
    host.sessions.set("ses_1", { id: "ses_1" })
    expect((await send()).tools).toEqual([{ name: "read" }])
  })

  test("follows the Session's own choice over the option", async () => {
    const { host, send } = await advisorHost({ advisor: true })
    host.sessions.set("ses_off", { id: "ses_off", metadata: { [ADVISOR_METADATA_KEY]: false } })
    host.sessions.set("ses_on", { id: "ses_on", metadata: { [ADVISOR_METADATA_KEY]: true } })
    expect((await send({ sessionID: "ses_off" })).tools).toEqual([{ name: "read" }])

    const off = await advisorHost()
    off.host.sessions.set("ses_on", { id: "ses_on", metadata: { [ADVISOR_METADATA_KEY]: true } })
    expect((await off.send({ sessionID: "ses_on" })).tools).toEqual([{ name: "read" }, ADVISOR])
  })

  test("skips subagents, child Sessions, compaction and hidden one-shots", async () => {
    const { host, send } = await advisorHost({ advisor: true })
    host.sessions.set("ses_1", { id: "ses_1" })
    host.sessions.set("ses_child", { id: "ses_child", parentID: "ses_1" })
    const plain = [{ name: "read" }]
    expect((await send({ agent: "general" })).tools).toEqual(plain)
    expect((await send({ sessionID: "ses_child" })).tools).toEqual(plain)
    expect((await send({ kind: "compaction" })).tools).toEqual(plain)
    expect((await send({ agent: "title", kind: "title" })).tools).toEqual(plain)
    expect((await send({ agent: "summary" })).tools).toEqual(plain)
    expect((await send({ agent: "compaction" })).tools).toEqual(plain)
    expect((await send({ kind: "generate" })).tools).toEqual(plain)
  })

  test("skips a request whose model is the advisor's own", async () => {
    const { host, send } = await advisorHost({ advisor: true })
    host.sessions.set("ses_1", { id: "ses_1" })
    expect((await send({ body: { model: "claude-opus-5-5", messages: [] } })).tools).toBeUndefined()
  })

  test("a Session that can't be read keeps its last known answer, and gets no advisor without one", async () => {
    const { host, send } = await advisorHost({ advisor: true })
    expect((await send({ sessionID: "ses_unknown" })).tools).toEqual([{ name: "read" }])

    host.sessions.set("ses_1", { id: "ses_1" })
    expect((await send()).tools).toEqual([{ name: "read" }, ADVISOR])
    host.sessions.delete("ses_1")
    expect((await send()).tools).toEqual([{ name: "read" }, ADVISOR])

    host.sessions.set("ses_off", { id: "ses_off", metadata: { [ADVISOR_METADATA_KEY]: false } })
    expect((await send({ sessionID: "ses_off" })).tools).toEqual([{ name: "read" }])
    host.sessions.delete("ses_off")
    expect((await send({ sessionID: "ses_off" })).tools).toEqual([{ name: "read" }])
  })

  test("never touches Go requests", async () => {
    const { gateway, host } = await advisorHost({ advisor: true })
    host.sessions.set("ses_1", { id: "ses_1" })
    const request = new Request(`${gateway.url}/v1/chat/completions`, {
      method: "POST",
      body: JSON.stringify({ model: "opencode-go/kimi-k2", messages: [] }),
    })
    const sent = await host.httpRequest({ providerID: GO_PROVIDER_ID, request })
    expect(await sent.json()).toEqual({ model: "opencode-go/kimi-k2", messages: [] })
  })

  test("reaches the Gateway through the Anthropic SDK with the tool in the body", async () => {
    const { gateway, host } = await advisorHost({ advisor: true })
    host.sessions.set("ses_1", { id: "ses_1" })
    const claude = host.providers.get(CLAUDE_PROVIDER_ID)!.settings
    const anthropic = createAnthropic({
      baseURL: claude.baseURL as string,
      apiKey: claude.apiKey as string,
      fetch: host.viaHooks(CLAUDE_PROVIDER_ID) as typeof fetch,
    })
    await anthropic("claude-sonnet-5-5").doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }] } as any)
    const sent = gateway.seen.find((r) => r.path === "/anthropic_passthrough/v1/messages")!
    expect((sent.body as { tools: unknown[] }).tools).toEqual([ADVISOR])
  })
})

describe("Jev decision models", () => {
  test("registers OpenCode's Jev as decision models on the Gateway's System One route", async () => {
    const gateway = stubGateway(MODELS)
    cleanups.push(gateway.down)
    const host = fakeHost({ options: { gatewayURL: gateway.url, modelMetadataURL: false, refreshMs: 0 }, key: VIRTUAL_KEY })
    await start(host)

    const jev = host.providers.get(JEV_PROVIDER_ID)!
    expect(jev.package).toBe("@opencode/ai/providers/typesafe-ai/decisions")
    expect(jev.settings.baseURL).toBe(`${gateway.url}/typesafe/v1`)
    // OpenCode resolves the credential through the integration when it sends.
    expect(jev.settings.apiKey).toBeUndefined()
    expect(jev.integrationID).toBe(INTEGRATION_ID)

    const models = host.models.get(JEV_PROVIDER_ID)!
    expect([...models.keys()]).toEqual(["jev-1.14"])
    expect(models.get("jev-1.14")).toMatchObject({
      type: "decision",
      modelID: "opencode-jev/jev-1.14",
      name: "Jev 1.14",
      capabilities: { input: ["text"] },
      limit: { context: 64_000 },
    })
  })

  test("registers them before the first discovery, since the Gateway can't list them", async () => {
    const host = fakeHost({
      options: { gatewayURL: "http://127.0.0.1:9", modelMetadataURL: false, refreshMs: 0, coldWaitMs: 50 },
      key: VIRTUAL_KEY,
    })
    await start(host)

    expect(host.providers.get(CLAUDE_PROVIDER_ID)).toBeUndefined()
    expect([...host.models.get(JEV_PROVIDER_ID)!.keys()]).toEqual(["jev-1.14"])
  })

  test("names the machine in a provider header, since OpenCode runs no hook for a decision", async () => {
    const gateway = stubGateway(MODELS)
    cleanups.push(gateway.down)
    const host = fakeHost({
      options: { gatewayURL: gateway.url, modelMetadataURL: false, refreshMs: 0, machine: "devbox" },
      key: VIRTUAL_KEY,
    })
    await start(host)

    expect(host.providers.get(JEV_PROVIDER_ID)!.settings.headers).toEqual({ [MACHINE_HEADER]: "devbox" })
  })
})

describe("image models", () => {
  test("registers Console's image model as an image model on the Gateway's OpenAI images route", async () => {
    const gateway = stubGateway(MODELS)
    cleanups.push(gateway.down)
    const host = fakeHost({ options: { gatewayURL: gateway.url, modelMetadataURL: false, refreshMs: 0 }, key: VIRTUAL_KEY })
    await start(host)

    const images = host.providers.get(IMAGES_PROVIDER_ID)!
    expect(images.package).toBe("aisdk:@ai-sdk/openai-compatible")
    expect(images.settings.baseURL).toBe(`${gateway.url}/v1`)
    // OpenCode resolves the credential through the integration when it sends.
    expect(images.settings.apiKey).toBeUndefined()
    expect(images.integrationID).toBe(INTEGRATION_ID)

    const models = host.models.get(IMAGES_PROVIDER_ID)!
    expect([...models.keys()]).toEqual(["gemini-nano-banana-2.1"])
    expect(models.get("gemini-nano-banana-2.1")).toMatchObject({
      type: "image",
      modelID: "opencode-images/gemini-nano-banana-2.1",
      name: "Nano Banana 2.1",
      capabilities: { tools: false, input: ["text", "image"], output: ["image"] },
      limit: { context: 32_000 },
    })
  })

  test("names the machine in a provider header, since OpenCode runs no hook for an image request", async () => {
    const gateway = stubGateway(MODELS)
    cleanups.push(gateway.down)
    const host = fakeHost({
      options: { gatewayURL: gateway.url, modelMetadataURL: false, refreshMs: 0, machine: "devbox" },
      key: VIRTUAL_KEY,
    })
    await start(host)

    expect(host.providers.get(IMAGES_PROVIDER_ID)!.settings.headers).toEqual({ [MACHINE_HEADER]: "devbox" })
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

describe("machine", () => {
  test("names this machine from the hostname unless the options name another", () => {
    expect(readOptions().machine).toBe(machineName(undefined, hostname()))
    expect(readOptions({ machine: "" }).machine).toBe(machineName(undefined, hostname()))
    expect(readOptions({ machine: "Dev.Container" }).machine).toBe("dev-container")
    // An override with nothing usable sends no machine rather than the hostname.
    expect(readOptions({ machine: "___" }).machine).toBeUndefined()
  })

  test("sends the machine on discovery and every HTTP attempt", async () => {
    const gateway = stubGateway(MODELS)
    cleanups.push(gateway.down)
    const host = fakeHost({
      options: { gatewayURL: gateway.url, modelMetadataURL: false, refreshMs: 0, machine: "Build Box" },
      key: VIRTUAL_KEY,
    })
    await start(host)

    expect(gateway.seen.find((r) => r.path === "/v1/models")!.headers.get(MACHINE_HEADER)).toBe("build-box")
    for (const [providerID, path] of [
      [CLAUDE_PROVIDER_ID, "/anthropic_passthrough/v1/messages"],
      [GO_PROVIDER_ID, "/v1/chat/completions"],
    ] as const) {
      const request = await host.httpRequest({
        providerID,
        request: new Request(`${gateway.url}${path}`, { method: "POST", body: "{}" }),
      })
      expect(request.headers.get(MACHINE_HEADER)).toBe("build-box")
    }
  })

  test("sends no machine header when the name is unusable", async () => {
    const gateway = stubGateway(MODELS)
    cleanups.push(gateway.down)
    const host = fakeHost({
      options: { gatewayURL: gateway.url, modelMetadataURL: false, refreshMs: 0, machine: "..." },
      key: VIRTUAL_KEY,
    })
    await start(host)

    expect(gateway.seen.find((r) => r.path === "/v1/models")!.headers.has(MACHINE_HEADER)).toBe(false)
    const request = await host.httpRequest({
      providerID: CLAUDE_PROVIDER_ID,
      request: new Request(`${gateway.url}/anthropic_passthrough/v1/messages`, { method: "POST", body: "{}" }),
    })
    expect(request.headers.has(MACHINE_HEADER)).toBe(false)
  })
})

describe("Pocket ID sign-in", () => {
  const SIGN_IN_AGAIN = /sign in with Pocket ID again/i

  function signInSetup(options: { refreshMs?: number; key?: string; machine?: string } = {}) {
    const pocketID = stubPocketID()
    const gateway = stubGateway(MODELS, { accept: (credential) => credential === VIRTUAL_KEY || pocketID.accepts(credential) })
    cleanups.push(gateway.down, pocketID.stop)
    const host = fakeHost({
      options: {
        gatewayURL: gateway.url,
        modelMetadataURL: false,
        refreshMs: options.refreshMs ?? 0,
        coldWaitMs: 100,
        pocketIDIssuer: pocketID.issuer,
        pocketIDClientID: pocketID.clientID,
        pocketIDResource: pocketID.resource,
        ...(options.machine ? { machine: options.machine } : {}),
      },
      key: options.key,
    })
    return { pocketID, gateway, host }
  }

  /** One Claude and one Go request, each SDK built as OpenCode builds it for a model step. */
  async function sendBoth(host: ReturnType<typeof fakeHost>) {
    const credential: any = await host.resolve()
    const apiKey = credential?.type === "oauth" ? credential.access : credential?.key
    const claude = host.providers.get(CLAUDE_PROVIDER_ID)!.settings
    const go = host.providers.get(GO_PROVIDER_ID)!.settings
    const prompt = [{ role: "user", content: [{ type: "text", text: "hi" }] }]
    const anthropic = createAnthropic({ baseURL: claude.baseURL as string, apiKey, fetch: host.viaHooks(CLAUDE_PROVIDER_ID) })
    const openai = createOpenAICompatible({ name: "go", baseURL: go.baseURL as string, apiKey, fetch: host.viaHooks(GO_PROVIDER_ID) })
    return Promise.allSettled([
      anthropic("claude-sonnet-4-6").doGenerate({ prompt } as any),
      openai("opencode-go/kimi-k2").doGenerate({ prompt } as any),
    ])
  }

  const lastSent = (gateway: ReturnType<typeof stubGateway>) => ({
    claude: gateway.seen.findLast((r) => r.path === "/anthropic_passthrough/v1/messages")?.headers.get("x-api-key"),
    go: gateway.seen.findLast((r) => r.path === "/v1/chat/completions")?.headers.get("authorization"),
  })

  test("offers Sign in with Pocket ID next to the Virtual Key", async () => {
    const { host } = signInSetup()
    await start(host)
    const [key, pocketID] = host.integrations[INTEGRATION_ID].methods
    expect(key).toEqual({ type: "key", label: "Virtual Key" })
    expect(pocketID).toMatchObject({ id: "pocket-id", type: "oauth", label: "Sign in with Pocket ID" })
    expect(pocketID.form).toEqual([
      {
        type: "string",
        key: "flow",
        title: "How to sign in",
        options: [
          { value: "browser", label: "Browser on this machine" },
          { value: "device", label: "Device code", description: "For SSH sessions: enter a code on another device" },
        ],
        default: "browser",
      },
    ])
  })

  test("signs in through the browser with PKCE, naming the Gateway as the resource", async () => {
    const { pocketID, host } = signInSetup()
    await start(host)
    const before = Date.now()
    const credential = await host.signIn(pocketID)

    expect(credential).toMatchObject({ type: "oauth", methodID: "pocket-id" })
    expect(pocketID.accepts(credential.access)).toBe(true)
    expect(credential.refresh).toEqual(expect.any(String))
    expect(credential.expires).toBeGreaterThanOrEqual(before + 3_600_000)
    expect(credential.expires).toBeLessThanOrEqual(Date.now() + 3_600_000)
    expect(host.pocketID().label(credential)).toBe(pocketID.username)

    const authorize = pocketID.requests.find((r) => r.endpoint === "authorize")!.params
    expect(authorize.get("code_challenge_method")).toBe("S256")
    expect(new URL(authorize.get("redirect_uri")!).hostname).toBe("127.0.0.1")
    expect(pocketID.requests.map((r) => r.endpoint)).toEqual(["authorize", "token"])
    for (const request of pocketID.requests) expect(request.params.get("resource")).toBe(pocketID.resource)
  })

  test("signs in with a device code", async () => {
    const { pocketID, host } = signInSetup()
    await start(host)

    const authorization = await host.pocketID().authorize({ flow: "device" })
    expect(authorization.mode).toBe("auto")
    const code = deviceCode(authorization.instructions)
    expect(authorization.instructions).toContain(code)
    expect(authorization.instructions).toContain(`${pocketID.issuer}/device`)
    expect(authorization.url).toBe(`${pocketID.issuer}/device?user_code=${encodeURIComponent(code)}`)

    // The callback waits for the approval, not for the authorize call.
    const pending = Symbol("pending")
    const early = await Promise.race([
      authorization.callback.then(
        () => "resolved",
        (error: Error) => error,
      ),
      Bun.sleep(50).then(() => pending),
    ])
    expect(early).toBe(pending)

    pocketID.approveDevice(code)
    const credential = await authorization.callback
    expect(credential).toMatchObject({ type: "oauth", methodID: "pocket-id" })
    expect(pocketID.accepts(credential.access)).toBe(true)
    expect(host.pocketID().label(credential)).toBe(pocketID.username)

    const deviceRequests = pocketID.requests.filter((r) => r.endpoint === "device" || r.endpoint === "token")
    expect(deviceRequests.length).toBeGreaterThan(1)
    for (const request of deviceRequests) expect(request.params.get("resource")).toBe(pocketID.resource)
    expect(pocketID.requests.some((r) => r.endpoint === "authorize")).toBe(false)
  })

  test("ends a denied device-code login with a clear error", async () => {
    const { pocketID, host } = signInSetup()
    await start(host)
    const authorization = await host.pocketID().authorize({ flow: "device" })
    pocketID.denyDevice(deviceCode(authorization.instructions))
    await expect(authorization.callback).rejects.toThrow(/denied/)
  })

  test("ends an expired device-code login with a clear error", async () => {
    const { pocketID, host } = signInSetup()
    await start(host)
    const authorization = await host.pocketID().authorize({ flow: "device" })
    pocketID.expireDevice(deviceCode(authorization.instructions))
    await expect(authorization.callback).rejects.toThrow(/expired/)
  })

  test("refuses a callback whose state does not match", async () => {
    const { pocketID, host } = signInSetup()
    await start(host)
    const authorization = await host.pocketID().authorize({})
    const callback = authorization.callback.then(
      () => "signed in",
      (error: Error) => error.message,
    )

    expect((await pocketID.approve(authorization.url, { state: "forged" })).status).toBe(400)
    expect(await callback).toMatch(/state/)
    expect(pocketID.requests.some((r) => r.endpoint === "token")).toBe(false)
  })

  test("signs in as OpenCode's Pocket ID client unless the options name another", () => {
    expect(readOptions().pocketIDClientID).toBe(DEFAULT_POCKET_ID_CLIENT_ID)
    expect(readOptions({ pocketIDClientID: "" }).pocketIDClientID).toBe(DEFAULT_POCKET_ID_CLIENT_ID)
    expect(readOptions({ pocketIDClientID: "other" }).pocketIDClientID).toBe("other")
  })

  test("fills the model list right after sign-in, without a restart", async () => {
    const { pocketID, gateway, host } = signInSetup()
    await start(host)
    expect(discovered(host)).toBe(0)

    const { access } = await host.signIn(pocketID)
    await eventually(() => expect(host.models.get(CLAUDE_PROVIDER_ID)?.has("claude-sonnet-4-6")).toBe(true))
    expect(host.models.get(GO_PROVIDER_ID)?.has("kimi-k2")).toBe(true)
    expect(gateway.seen.findLast((r) => r.path === "/v1/models")!.headers.get("authorization")).toBe(`Bearer ${access}`)
  })

  test("sends the access token in each SDK's native header", async () => {
    const { pocketID, gateway, host } = signInSetup()
    await start(host)
    const { access } = await host.signIn(pocketID)
    await eventually(() => expect(discovered(host)).toBe(2))

    expect((await sendBoth(host)).map((r) => r.status)).toEqual(["fulfilled", "fulfilled"])
    expect(lastSent(gateway)).toEqual({ claude: access, go: `Bearer ${access}` })
  })

  test("sends the machine with the access token, so the Gateway can name the Virtual Key after it", async () => {
    const { pocketID, gateway, host } = signInSetup({ machine: "devbox" })
    await start(host)
    await host.signIn(pocketID)
    await eventually(() => expect(discovered(host)).toBe(2))

    expect((await sendBoth(host)).map((r) => r.status)).toEqual(["fulfilled", "fulfilled"])
    for (const path of ["/v1/models", "/anthropic_passthrough/v1/messages", "/v1/chat/completions"])
      expect(gateway.seen.findLast((r) => r.path === path)!.headers.get(MACHINE_HEADER)).toBe("devbox")
  })

  test("uses a refreshed token for the next request and discovery, without a restart", async () => {
    const { pocketID, gateway, host } = signInSetup({ refreshMs: 50 })
    await start(host)
    const first = await host.signIn(pocketID)
    await eventually(() => expect(discovered(host)).toBe(2))

    // An hour on, the token is due.
    host.auth.oauth = { ...host.auth.oauth, expires: Date.now() }
    expect((await sendBoth(host)).map((r) => r.status)).toEqual(["fulfilled", "fulfilled"])

    const refreshed = host.auth.oauth!
    expect(refreshed.access).not.toBe(first.access)
    expect(refreshed.expires).toBeGreaterThan(Date.now() + 3_000_000)
    expect(host.pocketID().label(refreshed)).toBe(pocketID.username)
    expect(lastSent(gateway)).toEqual({ claude: refreshed.access, go: `Bearer ${refreshed.access}` })
    await eventually(() =>
      expect(gateway.seen.findLast((r) => r.path === "/v1/models")!.headers.get("authorization")).toBe(
        `Bearer ${refreshed.access}`,
      ),
    )

    const refreshes = pocketID.requests.filter((r) => r.params.get("grant_type") === "refresh_token")
    expect(refreshes).toHaveLength(1)
    expect(refreshes[0]!.params.get("resource")).toBe(pocketID.resource)
  })

  test("refreshes and sends a device-code login like a browser login", async () => {
    const { pocketID, gateway, host } = signInSetup()
    await start(host)
    const first = await host.signInWithDeviceCode(pocketID)
    await eventually(() => expect(discovered(host)).toBe(2))

    host.auth.oauth = { ...host.auth.oauth, expires: Date.now() }
    expect((await sendBoth(host)).map((r) => r.status)).toEqual(["fulfilled", "fulfilled"])

    const refreshed = host.auth.oauth!
    expect(refreshed.access).not.toBe(first.access)
    expect(pocketID.accepts(refreshed.access)).toBe(true)
    expect(host.pocketID().label(refreshed)).toBe(pocketID.username)
    expect(lastSent(gateway)).toEqual({ claude: refreshed.access, go: `Bearer ${refreshed.access}` })

    const refreshes = pocketID.requests.filter((r) => r.params.get("grant_type") === "refresh_token")
    expect(refreshes).toHaveLength(1)
    expect(refreshes[0]!.params.get("resource")).toBe(pocketID.resource)
  })

  // OpenCode 2.0.18 does not lock refreshes, and Pocket ID rotates refresh tokens.
  test("refreshes once when OpenCode and the plugin both find the token due", async () => {
    const { pocketID, gateway, host } = signInSetup()
    await start(host)
    await host.signIn(pocketID)
    await eventually(() => expect(discovered(host)).toBe(2))
    host.auth.oauth = { ...host.auth.oauth, expires: Date.now() }

    const [resolved, request] = await Promise.all([
      host.resolve(),
      host.httpRequest({
        providerID: CLAUDE_PROVIDER_ID,
        request: new Request(`${gateway.url}/anthropic_passthrough/v1/messages`, { method: "POST", body: "{}" }),
      }),
    ])
    expect(pocketID.requests.filter((r) => r.params.get("grant_type") === "refresh_token")).toHaveLength(1)
    expect(pocketID.accepts((resolved as any).access)).toBe(true)
    expect(request.headers.get("x-api-key")).toBe((resolved as any).access)
  })

  test("never writes tokens to plugin storage", async () => {
    const { pocketID, host } = signInSetup({ refreshMs: 50 })
    await start(host)
    const first = await host.signIn(pocketID)
    await eventually(() => expect(host.storage.has("catalog")).toBe(true))
    host.auth.oauth = { ...host.auth.oauth, expires: Date.now() }
    await host.resolve()
    await Bun.sleep(120)

    const stored = JSON.stringify([...host.storage.entries()])
    for (const token of [first.access, first.refresh, host.auth.oauth!.access, host.auth.oauth!.refresh])
      expect(stored).not.toContain(token)
  })

  test("asks to sign in again when Pocket ID refuses the refresh", async () => {
    const { pocketID, host } = signInSetup()
    await start(host)
    await host.signIn(pocketID)
    pocketID.revoke()
    host.auth.oauth = { ...host.auth.oauth, expires: Date.now() }
    await expect(host.resolve()).rejects.toThrow(SIGN_IN_AGAIN)
  })

  test("logs the sign-in-again message when discovery fails on a lapsed login", async () => {
    const { pocketID, host } = signInSetup({ refreshMs: 50 })
    await start(host)
    await host.signIn(pocketID)
    await eventually(() => expect(discovered(host)).toBe(2))

    const warn = console.warn as unknown as Mock<typeof console.warn>
    warn.mockClear()
    pocketID.revoke()
    host.auth.oauth = { ...host.auth.oauth, expires: Date.now() }
    await eventually(() => expect(warn.mock.calls.flat().join("\n")).toMatch(SIGN_IN_AGAIN))
  })

  test("asks to sign in again when the Gateway rejects the token", async () => {
    const { pocketID, gateway, host } = signInSetup()
    await start(host)
    await host.signIn(pocketID)
    await eventually(() => expect(discovered(host)).toBe(2))

    // The Gateway Plugin refuses it, as after removal from the Pocket ID group.
    gateway.state.accept = () => false
    const results = await sendBoth(host)
    for (const result of results) {
      expect(result.status).toBe("rejected")
      expect(String((result as PromiseRejectedResult).reason?.message)).toMatch(SIGN_IN_AGAIN)
    }
  })

  test("asks to sign in again when the Gateway's pocket-id Plugin refuses the token", async () => {
    const { pocketID, gateway, host } = signInSetup()
    await start(host)
    await host.signIn(pocketID)
    await eventually(() => expect(discovered(host)).toBe(2))

    gateway.state.accept = () => false
    gateway.state.refusal = "invalid Pocket ID token: token expired"
    for (const result of await sendBoth(host)) {
      expect(String((result as PromiseRejectedResult).reason?.message)).toMatch(SIGN_IN_AGAIN)
    }
  })

  test("says the pocket-id Plugin is off, not to sign in again, when the Gateway wants a Virtual Key", async () => {
    const { pocketID, gateway, host } = signInSetup({ refreshMs: 50 })
    await start(host)
    await host.signIn(pocketID)
    await eventually(() => expect(discovered(host)).toBe(2))

    const warn = console.warn as unknown as Mock<typeof console.warn>
    warn.mockClear()
    // Bifrost's governance, with no Plugin to swap the token for a Virtual Key.
    gateway.state.accept = () => false
    gateway.state.refusal = "virtual key is required. Provide a virtual key via the x-bf-vk header."
    for (const result of await sendBoth(host)) {
      expect(result.status).toBe("rejected")
      const message = String((result as PromiseRejectedResult).reason?.message)
      expect(message).toMatch(/pocket-id Plugin is probably off/)
      expect(message).not.toMatch(SIGN_IN_AGAIN)
    }
    await eventually(() => expect(warn.mock.calls.flat().join("\n")).toMatch(/pocket-id Plugin is probably off/))
    expect(warn.mock.calls.flat().join("\n")).not.toMatch(SIGN_IN_AGAIN)
  })

  test("leaves a refused Virtual Key's 401 as it was", async () => {
    const { gateway, host } = signInSetup({ key: VIRTUAL_KEY })
    await start(host)
    gateway.state.accept = () => false
    for (const result of await sendBoth(host)) {
      expect(result.status).toBe("rejected")
      const error = (result as PromiseRejectedResult).reason
      expect(error.statusCode).toBe(401)
      expect(error.responseBody).toContain("invalid or missing credential")
      expect(String(error.message)).not.toMatch(SIGN_IN_AGAIN)
    }
  })
})
