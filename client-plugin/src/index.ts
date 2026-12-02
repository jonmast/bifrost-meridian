import { Plugin, type Credential } from "@opencode/plugin"
import {
  buildProviders,
  CLAUDE_PROVIDER_ID,
  COPILOT_PROVIDER_ID,
  credentialFingerprint,
  discoverModels,
  GO_PROVIDER_ID,
  IMAGE_CONTEXT_WINDOW,
  IMAGES_PROVIDER_ID,
  imageProvider,
  isFreshCatalog,
  jitteredInterval,
  JEV_CONTEXT_WINDOW,
  JEV_PROVIDER_ID,
  jevProvider,
  normalizeGatewayURL,
  parseCachedCatalog,
  parseCatalogStamp,
  preserveMetadata,
  preserveVariants,
  type DiscoveredProvider,
} from "./catalog.js"
import {
  DEFAULT_POCKET_ID_ISSUER,
  DEFAULT_POCKET_ID_RESOURCE,
  isPocketIDPluginOff,
  isPocketIDToken,
  LoginRefusedError,
  POCKET_ID_PLUGIN_OFF,
  refreshTokens,
  startBrowserLogin,
  startDeviceLogin,
  type PocketIDConfig,
  type PocketIDTokens,
} from "@jonmast/bifrost-client-shared/pocket-id"
import { readAdvisorOptions, withAdvisorTool, type AdvisorOptions } from "@jonmast/bifrost-client-shared/advisor"
import { MACHINE_HEADER, machineName } from "@jonmast/bifrost-client-shared/machine"
import { PARENT_SESSION_HEADER, SESSION_HEADER, withRequestID } from "@jonmast/bifrost-client-shared/telemetry"
import { sessionAdvisor } from "./advisor.js"
import {
  applyMeridianHeaders,
  applyThinkingHeader,
  fallbackAgentTraits,
  GENERATE_IDENTITY_HEADERS,
  isHiddenAgent,
  meridianRetryAfterMs,
  type AgentTraits,
} from "./meridian.js"
import { unavailableRetryDelayMs } from "./unavailable.js"

export const DEFAULT_GATEWAY_URL = "https://bifrost.homelab.jonmast.com"
export const DEFAULT_QUOTA_URL = "https://quota.homelab.jonmast.com"
const DEFAULT_METADATA_URL = "https://models.dev/api.json"
/** OpenCode's client in Pocket ID: public, so not a secret. */
export const DEFAULT_POCKET_ID_CLIENT_ID = "a4af4108-1656-4643-8233-5d4097c2df62"
const DEFAULT_DISCOVERY_TIMEOUT_MS = 10_000
const DEFAULT_REFRESH_MS = 300_000
/** How long a start with no cached catalog waits for the first discovery. */
const DEFAULT_COLD_WAIT_MS = 3_000
/**
 * The longest a start with a cached catalog waits before revalidating it. When
 * many copies start at once (a multiplexer resuming every session), the first
 * to discover usually lands before the rest check, so they adopt its catalog.
 */
const DEFAULT_STARTUP_JITTER_MS = 10_000
/** How long an agent's resolved mode is trusted before it is looked up again. */
const TRAITS_CACHE_TTL_MS = 5_000
const TRAITS_CACHE_MAX = 256
/** A hung agent lookup must never hold up a model request. */
const TRAITS_LOOKUP_TIMEOUT_MS = 250
/** Likewise for the Session lookup that decides the advisor. */
const SESSION_LOOKUP_TIMEOUT_MS = 250
const SESSION_ADVISORS_MAX = 256

/** The integration `opencode auth login` stores the Virtual Key under. */
export const INTEGRATION_ID = "bifrost"
const POCKET_ID_METHOD_ID = "pocket-id"
const SIGN_IN_AGAIN =
  'Your Pocket ID login has expired or been revoked. Sign in with Pocket ID again: run `opencode auth login bifrost` and pick "Sign in with Pocket ID".'
const CATALOG_CACHE_KEY = "catalog"
const LOG_PREFIX = "[opencode-bifrost]"

export type ClientPluginOptions = AdvisorOptions & {
  gatewayURL: string
  /** Used by the Quota command (a later ticket). */
  quotaURL: string
  /** models.dev-compatible metadata URL, or `false` to skip enrichment. */
  modelMetadataURL: string | false
  discoveryTimeoutMs: number
  /**
   * Background revalidation interval; `0` disables polling. Each copy of the
   * plugin (one per Location) polls, but skips a discovery another copy made
   * recently with the same credential.
   */
  refreshMs: number
  coldWaitMs: number
  startupJitterMs: number
  pocketIDIssuer: string
  pocketIDClientID: string
  /** The Gateway's API resource in Pocket ID, which every token is issued for. */
  pocketIDResource: string
  /**
   * This machine's name, sent as `x-bifrost-machine`: the `machine` option, or
   * else the hostname. `undefined` sends none.
   */
  machine: string | undefined
}

export function readOptions(input?: Record<string, unknown>): ClientPluginOptions {
  const num = (value: unknown, fallback: number) =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback
  return {
    gatewayURL: normalizeGatewayURL(stringOption(input?.gatewayURL) ?? DEFAULT_GATEWAY_URL),
    quotaURL: normalizeGatewayURL(stringOption(input?.quotaURL) ?? DEFAULT_QUOTA_URL),
    pocketIDIssuer: stringOption(input?.pocketIDIssuer) ?? DEFAULT_POCKET_ID_ISSUER,
    pocketIDClientID: stringOption(input?.pocketIDClientID) ?? DEFAULT_POCKET_ID_CLIENT_ID,
    pocketIDResource: stringOption(input?.pocketIDResource) ?? DEFAULT_POCKET_ID_RESOURCE,
    modelMetadataURL:
      input?.modelMetadataURL === false ? false : (stringOption(input?.modelMetadataURL) ?? DEFAULT_METADATA_URL),
    discoveryTimeoutMs: num(input?.discoveryTimeoutMs, DEFAULT_DISCOVERY_TIMEOUT_MS) || DEFAULT_DISCOVERY_TIMEOUT_MS,
    refreshMs: num(input?.refreshMs, DEFAULT_REFRESH_MS),
    coldWaitMs: num(input?.coldWaitMs, DEFAULT_COLD_WAIT_MS),
    startupJitterMs: num(input?.startupJitterMs, DEFAULT_STARTUP_JITTER_MS),
    machine: machineName(stringOption(input?.machine)),
    ...readAdvisorOptions(input),
  }
}

const OWNED_PROVIDERS = new Set<string>([
  CLAUDE_PROVIDER_ID,
  GO_PROVIDER_ID,
  COPILOT_PROVIDER_ID,
  IMAGES_PROVIDER_ID,
])

export default Plugin.define({
  id: "opencode-bifrost",
  setup: async (ctx) => {
    const options = readOptions(ctx.options)

    /** Pocket ID refused the last refresh; a failed discovery then says to sign in again. */
    let loginRefused = false

    /** A login's tokens as OpenCode's credential; a successful sign-in clears a lapsed-login report. */
    const signIn = (tokens: Promise<PocketIDTokens>) =>
      tokens.then((tokens) => {
        loginRefused = false
        return toCredential(tokens)
      })

    // Registered first so `opencode auth login` works even when discovery
    // fails for want of a key.
    await ctx.integration.transform((draft) => {
      draft.update(INTEGRATION_ID, (integration) => {
        integration.name = "Bifrost Gateway"
      })
      draft.method.update({
        integrationID: INTEGRATION_ID,
        method: { type: "key", label: "Virtual Key" },
      })
      draft.method.update({
        integrationID: INTEGRATION_ID,
        method: {
          id: POCKET_ID_METHOD_ID,
          type: "oauth",
          label: "Sign in with Pocket ID",
          form: [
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
          ],
        },
        authorize: async (answer) => {
          if (answer.flow === "device") {
            const login = await startDeviceLogin(pocketIDConfig(options))
            return {
              mode: "auto",
              url: login.verificationURIComplete ?? login.verificationURI,
              instructions: `Enter code ${login.userCode} at ${login.verificationURI} to sign in with Pocket ID.`,
              expiresAt: login.expiresAt,
              callback: signIn(login.tokens),
            }
          }
          const login = await startBrowserLogin(pocketIDConfig(options))
          return {
            mode: "auto",
            url: login.url,
            instructions: "Approve the sign-in with Pocket ID in your browser.",
            expiresAt: login.expiresAt,
            callback: signIn(login.tokens),
          }
        },
        // OpenCode calls this when it resolves a credential due within 5
        // minutes. The shared refresh is single-flight, since OpenCode 2.0.18
        // can refresh twice at once with the same rotating refresh token.
        refresh: async (credential) => {
          try {
            const refreshed = toCredential(await refreshTokens(pocketIDConfig(options), credential.refresh), credential)
            loginRefused = false
            return refreshed
          } catch (error) {
            if (!(error instanceof LoginRefusedError)) throw error
            loginRefused = true
            throw new Error(SIGN_IN_AGAIN, { cause: error })
          }
        },
        label: (credential) => stringOption(credential.metadata?.username),
      })
    })

    let apiKey = virtualKey(await readCredential(ctx))
    /** The catalog every copy of the plugin shares; storage is the plugin's, not the Location's. */
    const readCache = async () => {
      const cached = await ctx.storage.get(CATALOG_CACHE_KEY)
      // A cache from another Gateway would point requests at the old URL.
      const providers = parseCachedCatalog(cached).filter((provider) => provider.baseURL.startsWith(`${options.gatewayURL}/`))
      return { providers, stamp: providers.length > 0 ? parseCatalogStamp(cached) : undefined }
    }
    let providers = (await readCache()).providers

    await ctx.provider.transform((draft) => {
      for (const provider of providers) {
        draft.update(provider.providerID, (p) => {
          p.name = provider.providerName
          p.package = provider.package
          p.integrationID = INTEGRATION_ID as unknown as typeof p.integrationID
          // `apiKey` is sent natively by each SDK: `x-api-key` by Anthropic,
          // `Authorization: Bearer` by OpenAI-compatible. The `http.request`
          // hook replaces it with the credential stored when each request is
          // sent. A Pocket ID token is short-lived, so it is never kept here.
          p.settings = { ...p.settings, baseURL: provider.baseURL, ...(apiKey ? { apiKey } : {}) }
          if (provider.providerID === CLAUDE_PROVIDER_ID) {
            p.settings.headers = { ...(p.settings.headers as Record<string, string> | undefined), ...GENERATE_IDENTITY_HEADERS }
          }
        })
        for (const model of provider.models) {
          draft.models.update(provider.providerID, model.id, (m) => {
            m.modelID = model.upstreamID as unknown as typeof m.modelID
            m.name = model.name
            m.capabilities.tools = model.tools
            m.capabilities.input = [...model.input] as typeof m.capabilities.input
            m.capabilities.output = [...model.output] as typeof m.capabilities.output
            m.limit.context = model.limit.context
            m.limit.output = model.limit.output
            if (model.variants.length > 0) {
              m.variants = model.variants.map((v) => ({ id: v.id, body: { ...v.body } })) as unknown as typeof m.variants
            }
          })
        }
      }

      // Registered without discovery: the Gateway can't list them. OpenCode
      // runs no plugin hook for a decision request (as for its other generate
      // requests), so it has no request ID, and the credential is the one
      // OpenCode resolves through the integration when it sends, refreshed
      // Pocket ID tokens included; a key kept here could only go stale.
      const jev = jevProvider(options.gatewayURL)
      draft.update(jev.providerID, (p) => {
        p.name = jev.providerName
        p.package = jev.package
        p.integrationID = INTEGRATION_ID as unknown as typeof p.integrationID
        p.settings = { ...p.settings, baseURL: jev.baseURL }
        if (options.machine) {
          p.settings.headers = { ...(p.settings.headers as Record<string, string> | undefined), [MACHINE_HEADER]: options.machine }
        }
      })
      for (const model of jev.models) {
        draft.models.update(jev.providerID, model.id, (m) => {
          m.type = "decision"
          m.modelID = model.upstreamID as unknown as typeof m.modelID
          m.name = model.name
          // OpenCode's Jev takes text only.
          m.capabilities.input = ["text"] as typeof m.capabilities.input
          m.limit.context = JEV_CONTEXT_WINDOW
        })
      }

      // Same hardcoding, for the same reason: OpenCode's Console model list
      // omits image models. The type is what makes `generate_image` offer
      // them; without it OpenCode treats every catalog model as chat.
      const images = imageProvider(options.gatewayURL)
      draft.update(images.providerID, (p) => {
        p.name = images.providerName
        p.package = images.package
        p.integrationID = INTEGRATION_ID as unknown as typeof p.integrationID
        p.settings = { ...p.settings, baseURL: images.baseURL }
        if (options.machine) {
          p.settings.headers = { ...(p.settings.headers as Record<string, string> | undefined), [MACHINE_HEADER]: options.machine }
        }
      })
      for (const model of images.models) {
        draft.models.update(images.providerID, model.id, (m) => {
          m.type = "image"
          m.modelID = model.upstreamID as unknown as typeof m.modelID
          m.name = model.name
          m.capabilities.tools = false
          m.capabilities.input = ["text", "image"] as typeof m.capabilities.input
          m.capabilities.output = ["image"] as typeof m.capabilities.output
          m.limit.context = IMAGE_CONTEXT_WINDOW
        })
      }
    })

    // Meridian keys a subagent as `session#agent` and picks the 200k tier from
    // `x-opencode-agent-mode`, and it detaches hidden title/summary one-shots
    // via `x-meridian-source`. An agent's mode is only authoritative from the
    // running catalog: a transform registered here runs before OpenCode layers
    // the config agents on, so it would miss every agent the user defines.
    const traitsCache = new Map<string, { expiresAt: number; token: symbol; pending: Promise<AgentTraits> }>()
    const resolveTraits = (agent: string): Promise<AgentTraits> => {
      const cached = traitsCache.get(agent)
      if (cached && cached.expiresAt > Date.now()) return cached.pending
      const token = Symbol(agent)
      const pending = (async () => {
        const traits = await readAgentTraits(ctx, agent)
        if (traits) return traits
        // A failed lookup is not cached, so the next request retries it.
        if (traitsCache.get(agent)?.token === token) traitsCache.delete(agent)
        return fallbackAgentTraits(agent)
      })()
      traitsCache.delete(agent)
      traitsCache.set(agent, { expiresAt: Date.now() + TRAITS_CACHE_TTL_MS, token, pending })
      while (traitsCache.size > TRAITS_CACHE_MAX) {
        const oldest = traitsCache.keys().next().value
        if (oldest === undefined) break
        traitsCache.delete(oldest)
      }
      return pending
    }

    // The session ID changes per request, so only a per-request hook can supply
    // it. Claude requests also need Meridian's agent identity; Go requests need
    // only the session header, for opencode.ai's sticky routing. Both name
    // their Session and its parent for Sextant, the parent read before
    // Meridian's headers replace it.
    await ctx.session.hook("model.request", async (request) => {
      if (!OWNED_PROVIDERS.has(request.model.providerID)) return
      const parent = readHeader(request.headers, "x-opencode-parent-session-id") ?? readHeader(request.headers, "x-parent-session-id")
      if (request.model.providerID === CLAUDE_PROVIDER_ID) {
        applyMeridianHeaders(request.headers, {
          sessionID: request.sessionID,
          agent: request.agent,
          kind: request.kind,
          traits: await resolveTraits(request.agent),
        })
        applyThinkingHeader(request.headers)
      } else if (!hasHeader(request.headers, "x-opencode-session")) {
        request.headers["x-opencode-session"] = request.sessionID
      }
      // A detached one-shot belongs to no Session, so it is logged without one.
      if (!hasHeader(request.headers, "x-opencode-session")) return
      request.headers[SESSION_HEADER] = request.sessionID
      if (parent) request.headers[PARENT_SESSION_HEADER] = parent
    })

    // Only a primary turn of a top-level Session gets the advisor: subagents,
    // compaction and hidden one-shots don't. A Session that can't be read
    // keeps its last known answer, and gets no advisor if it has none: a slow
    // lookup must not turn on an advisor the Session turned off.
    const sessionAdvisors = new Map<string, boolean>()
    const advisorOn = async (event: { sessionID: string; agent: string; kind: string }) => {
      if (event.kind !== "primary" || isHiddenAgent(event.agent)) return false
      if ((await resolveTraits(event.agent)).mode !== "primary") return false
      const session = await readSession(ctx, event.sessionID)
      if (!session) return sessionAdvisors.get(event.sessionID) ?? false
      const on = !session.parentID && sessionAdvisor(session.metadata, options)
      sessionAdvisors.delete(event.sessionID)
      sessionAdvisors.set(event.sessionID, on)
      while (sessionAdvisors.size > SESSION_ADVISORS_MAX) {
        const oldest = sessionAdvisors.keys().next().value
        if (oldest === undefined) break
        sessionAdvisors.delete(oldest)
      }
      return on
    }

    // Retries reuse the model request, so the request ID is set per HTTP attempt.
    // The credential is read then too, so a replaced key or a refreshed
    // Pocket ID token is used at once. The machine goes with every credential.
    for (const providerID of OWNED_PROVIDERS) {
      await ctx.session.hook(
        "http.request",
        async (event) => {
          let request = withRequestID(event.request)
          const credential = await readCredential(ctx)
          if (credential) setCredential(request.headers, providerID, credential.value)
          if (options.machine) request.headers.set(MACHINE_HEADER, options.machine)
          if (providerID === CLAUDE_PROVIDER_ID && (await advisorOn(event)))
            request = await withAdvisor(request, options.advisorModel)
          event.request = request
        },
        { providerID },
      )
      // A Pocket ID token the Gateway refuses means the login is over, unless
      // the refusal says its pocket-id Plugin is off; a bare 401 wouldn't say
      // what to do about either.
      await ctx.session.hook(
        "http.response",
        async (event) => {
          if (event.response.status !== 401 || !isPocketIDToken(sentCredential(event.request.headers, providerID))) return
          const body = await event.response.text().catch(() => "")
          event.response = refusedTokenResponse(providerID, isPocketIDPluginOff(body) ? POCKET_ID_PLUGIN_OFF : SIGN_IN_AGAIN)
        },
        { providerID },
      )
    }

    // Without this, a Claude rate limit retries on OpenCode's own backoff
    // (about 80 s in all) and fails long before Meridian said it would lift.
    await ctx.session.hook(
      "retry",
      (event) => {
        const wait = meridianRetryAfterMs(event.error)
        if (event.decision.retry && wait !== undefined && wait > event.decision.delay)
          event.decision = { retry: true, delay: wait }
      },
      { providerID: CLAUDE_PROVIDER_ID },
    )

    // A 503 is the Gateway's pod being down. OpenCode retries it, but its
    // backoff (ten retries from 2 s, capped at 10 s) ends in about 84 s,
    // before the pod is back.
    for (const providerID of OWNED_PROVIDERS) {
      await ctx.session.hook(
        "retry",
        (event) => {
          const wait = unavailableRetryDelayMs(event.error, event.attempt)
          if (event.decision.retry && wait !== undefined && wait > event.decision.delay)
            event.decision = { retry: true, delay: wait }
        },
        { providerID },
      )
    }

    const report = diagnostics()
    const adopt = async (next: DiscoveredProvider[], key: string | undefined) => {
      const changed = key !== apiKey || JSON.stringify(next) !== JSON.stringify(providers)
      providers = next
      apiKey = key
      if (changed) await ctx.provider.reload()
    }
    /** A sign-in discovers at once; otherwise a recent discovery by another copy is adopted instead. */
    const discoverOnce = async (signIn: boolean) => {
      const credential = await readCredential(ctx)
      const key = virtualKey(credential)
      const fingerprint = credentialFingerprint(credential?.value)
      if (!signIn) {
        const shared = await readCache().catch(() => undefined)
        if (shared && isFreshCatalog(shared.stamp, fingerprint, options.refreshMs)) {
          report.recovered()
          return adopt(shared.providers, key)
        }
      }
      const fresh = await discover(options, credential?.value).catch((error: unknown) => {
        const detail = error instanceof Error ? error.message : String(error)
        const refused = credential?.kind === "oauth" && /HTTP 401\b/.test(detail)
        if (loginRefused) report.failed(SIGN_IN_AGAIN)
        else if (refused) report.failed(isPocketIDPluginOff(detail) ? POCKET_ID_PLUGIN_OFF : SIGN_IN_AGAIN)
        else report.failed(detail)
        return undefined
      })
      if (!fresh) return
      if (fresh.length === 0) return report.failed("the Gateway listed no Claude, Go or Copilot models")
      report.recovered()

      const merged = preserveVariants(preserveMetadata(fresh, providers), providers)
      const cache = { providers: merged, checkedAt: Date.now(), credential: fingerprint }
      await ctx.storage.set(CATALOG_CACHE_KEY, JSON.parse(JSON.stringify(cache))).catch(() => {})
      await adopt(merged, key)
    }
    let inFlight = false
    let rerun = false
    /** After a sign-in, a discovery already running is followed by another, since it may predate the sign-in. */
    const revalidate = async (afterSignIn = false) => {
      if (inFlight) {
        rerun ||= afterSignIn
        return
      }
      inFlight = true
      try {
        let signIn = afterSignIn
        do {
          rerun = false
          await discoverOnce(signIn)
          signIn = true
        } while (rerun)
      } finally {
        inFlight = false
      }
    }

    // A sign-in brings the models in at once, not at the next poll.
    const events = new AbortController()
    void (async () => {
      for await (const event of ctx.event.subscribe({ signal: events.signal })) {
        if (event.type === "credential.switched" && event.data.integrationID === INTEGRATION_ID)
          void revalidate(true).catch(() => {})
      }
    })().catch(() => {})

    // A warm cache is already registered, so revalidation runs in the
    // background, after a random wait that spreads out copies starting
    // together. A cold one has nothing to serve, so setup waits (capped) for
    // the first discovery; otherwise a one-shot `opencode run -m` would resolve
    // its model against an empty catalog.
    const warm = providers.length > 0
    const startupWait = deadline(warm && options.refreshMs > 0 ? Math.random() * options.startupJitterMs : 0)
    const first = startupWait.promise.then(() => revalidate()).catch(() => {})
    if (!warm) {
      const cap = deadline(options.coldWaitMs)
      await Promise.race([first, cap.promise])
      cap.cancel()
    }

    let timer: ReturnType<typeof setTimeout> | undefined
    const poll = () => {
      timer = setTimeout(() => {
        poll()
        void revalidate().catch(() => {})
      }, jitteredInterval(options.refreshMs))
    }
    if (options.refreshMs > 0) poll()
    return () => {
      events.abort()
      startupWait.cancel()
      clearTimeout(timer)
    }
  },
})

async function discover(options: ClientPluginOptions, apiKey: string | undefined): Promise<DiscoveredProvider[]> {
  const discovered = await discoverModels({
    gatewayURL: options.gatewayURL,
    apiKey,
    headers: options.machine ? { [MACHINE_HEADER]: options.machine } : undefined,
    metadataURL: options.modelMetadataURL,
    timeoutMs: options.discoveryTimeoutMs,
  })
  return buildProviders(options.gatewayURL, discovered)
}

type GatewayCredential = { kind: "key" | "oauth"; value: string }

/** The stored Virtual Key or Pocket ID access token; OpenCode refreshes the token first if it is due. */
async function readCredential(ctx: Pick<Plugin.Context, "integration">): Promise<GatewayCredential | undefined> {
  try {
    const connection = await ctx.integration.connection.active(INTEGRATION_ID)
    if (!connection) return
    const credential = await ctx.integration.connection.resolve(connection)
    if (credential?.type === "key") {
      const value = stringOption(credential.key)
      return value ? { kind: "key", value } : undefined
    }
    if (credential?.type === "oauth" && credential.methodID === POCKET_ID_METHOD_ID) {
      const value = stringOption(credential.access)
      return value ? { kind: "oauth", value } : undefined
    }
  } catch {
    return
  }
}

function virtualKey(credential: GatewayCredential | undefined) {
  return credential?.kind === "key" ? credential.value : undefined
}

function pocketIDConfig(options: ClientPluginOptions): PocketIDConfig {
  return { issuer: options.pocketIDIssuer, clientID: options.pocketIDClientID, resource: options.pocketIDResource }
}

function toCredential(tokens: PocketIDTokens, previous?: Credential.OAuth): Credential.OAuth {
  const username = tokens.username ?? stringOption(previous?.metadata?.username)
  return {
    type: "oauth",
    methodID: POCKET_ID_METHOD_ID as Credential.OAuth["methodID"],
    access: tokens.access,
    refresh: tokens.refresh,
    expires: Math.floor(tokens.expires),
    ...(username ? { metadata: { username } } : {}),
  }
}

function sentCredential(headers: Headers, providerID: string) {
  if (providerID === CLAUDE_PROVIDER_ID) return headers.get("x-api-key") ?? undefined
  return headers.get("authorization")?.replace(/^Bearer\s+/i, "")
}

/** A 401 in each SDK's own error shape, so OpenCode shows the message. */
function refusedTokenResponse(providerID: string, message: string) {
  const body =
    providerID === CLAUDE_PROVIDER_ID
      ? { type: "error", error: { type: "authentication_error", message } }
      : { error: { type: "authentication_error", message } }
  return Response.json(body, { status: 401 })
}

/** Logs discovery health on transitions only, so an outage is one line, not one per poll. */
function diagnostics() {
  let failing = false
  return {
    failed: (detail: string) => {
      if (failing) return
      failing = true
      console.warn(`${LOG_PREFIX} model discovery failed, serving the cached catalog: ${detail}`)
    },
    recovered: () => {
      if (!failing) return
      failing = false
      console.warn(`${LOG_PREFIX} model discovery recovered`)
    },
  }
}

function deadline(ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined
  return {
    promise: new Promise<void>((resolve) => {
      if (ms === 0) return resolve()
      timer = setTimeout(resolve, ms)
    }),
    cancel: () => clearTimeout(timer),
  }
}

function hasHeader(headers: Record<string, string>, name: string) {
  return Object.keys(headers).some((key) => key.toLowerCase() === name)
}

function readHeader(headers: Record<string, string>, name: string) {
  const key = Object.keys(headers).find((key) => key.toLowerCase() === name)
  return key === undefined ? undefined : headers[key]?.trim() || undefined
}

function setCredential(headers: Headers, providerID: string, key: string) {
  if (providerID === CLAUDE_PROVIDER_ID) headers.set("x-api-key", key)
  else headers.set("authorization", `Bearer ${key}`)
}

/** Resolves an agent's mode from the running catalog, or `undefined` if it is unavailable. */
async function readAgentTraits(ctx: Pick<Plugin.Context, "agent">, agent: string): Promise<AgentTraits | undefined> {
  try {
    const result = await withTimeout(ctx.agent.get({ agentID: agent }), TRAITS_LOOKUP_TIMEOUT_MS)
    const info = isRecord(result) && isRecord(result.data) ? result.data : undefined
    if (!info) return undefined
    if (info.mode !== "primary" && info.mode !== "subagent" && info.mode !== "all") return undefined
    return { mode: info.mode === "subagent" ? "subagent" : "primary" }
  } catch {
    return undefined
  }
}

/** A Session's parent and metadata, or `undefined` if the lookup fails. */
async function readSession(
  ctx: Pick<Plugin.Context, "session">,
  sessionID: string,
): Promise<{ parentID?: string; metadata?: unknown } | undefined> {
  try {
    const session: unknown = await withTimeout(ctx.session.get({ sessionID }), SESSION_LOOKUP_TIMEOUT_MS)
    if (!isRecord(session)) return undefined
    return { parentID: stringOption(session.parentID), metadata: session.metadata }
  } catch {
    return undefined
  }
}

/** The request with the advisor tool added to its body, or as it was if the body takes none. */
async function withAdvisor(request: Request, advisorModel: string): Promise<Request> {
  let body: unknown
  try {
    body = JSON.parse(await request.clone().text())
  } catch {
    return request
  }
  const advised = withAdvisorTool(body, advisorModel)
  if (!advised) return request
  const headers = new Headers(request.headers)
  headers.delete("content-length")
  return new Request(request, { headers, body: JSON.stringify(advised) })
}

async function withTimeout<T>(pending: Promise<T>, timeoutMs: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), timeoutMs)
  })
  try {
    return await Promise.race([pending, timedOut])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function stringOption(value: unknown) {
  return typeof value === "string" && value.trim() !== "" ? value : undefined
}

export {
  CLAUDE_PROVIDER_ID,
  COPILOT_PROVIDER_ID,
  GO_PROVIDER_ID,
  IMAGES_PROVIDER_ID,
  JEV_PROVIDER_ID,
} from "./catalog.js"
