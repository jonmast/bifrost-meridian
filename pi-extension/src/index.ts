import { mkdir, rename, writeFile } from "node:fs/promises"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import type { ExtensionAPI, ExtensionContext, ExtensionFactory } from "@earendil-works/pi-coding-agent"
import { getAgentDir, readStoredCredential } from "@earendil-works/pi-coding-agent"
import type { Credential } from "@earendil-works/pi-ai"
import { anthropicMessagesApi, createProvider, envApiKeyAuth, openAICompletionsApi } from "@earendil-works/pi-ai/compat"
import {
  credentialFingerprint,
  discoverModels,
  isFreshCatalog,
  isRecord,
  jitteredInterval,
  parseCachedModels,
  parseCatalogStamp,
  preserveMetadata,
  preserveVariants,
  type CatalogStamp,
  type ModelGroup,
} from "@jonmast/bifrost-client-shared/catalog"
import { withAdvisorTool } from "@jonmast/bifrost-client-shared/advisor"
import { MACHINE_HEADER } from "@jonmast/bifrost-client-shared/machine"
import { isPocketIDPluginOff, isPocketIDToken, POCKET_ID_PLUGIN_OFF } from "@jonmast/bifrost-client-shared/pocket-id"
import {
  changeSeverity,
  errorMessage,
  getQuota,
  getUsageSummary,
  refreshQuota,
  renderQuota,
  verdictTracker,
  warningTracker,
  type QuotaBody,
  type QuotaReading,
} from "@jonmast/bifrost-client-shared/quota"
import { advisorSwitch } from "./advisor.js"
import { cacheStatus } from "./cache-status.js"
import { QUOTA_OVERLAY_OPTIONS, QuotaOverlay } from "./quota-overlay.js"
import { classifyRequest, claudeHeaders, effortPayload, goHeaders, SUBAGENT_CHILD_ENV } from "./meridian.js"
import {
  CLASSIFIER_API,
  classifierModels,
  CLAUDE_API,
  claudeModel,
  claudeWirePayload,
  copilotModel,
  GO_API,
  goModel,
  PROVIDER_ID,
  systemOneClassifier,
  withClassifierFetch,
  withClassifierRequestIDs,
  withClaudeResponseModel,
  withFetch,
  withRequestHeaders,
  withRequestIDs,
  withRequestPayload,
} from "./models.js"
import { readOptions, type ExtensionOptions } from "./options.js"
import { pocketIDAuth, SIGN_IN_AGAIN, signInAgainFetch } from "./pocket-id.js"

export { PROVIDER_ID } from "./models.js"
export { readOptions, type ExtensionOptions } from "./options.js"

/** Environment variable the Virtual Key falls back to when none is stored with `/login`. */
export const KEY_ENV = "BIFROST_API_KEY"
/** Options file, in Pi's agent directory. */
export const OPTIONS_FILE = "bifrost.json"
/** Catalog cache, in Pi's agent directory. It never holds the Virtual Key. */
export const CATALOG_FILE = join("bifrost", "catalog.json")
const LOG_PREFIX = "[pi-bifrost]"

export type ExtensionDeps = {
  /** Pi's agent directory, holding the options file and the catalog cache. */
  agentDir: string
  /** Options; read from `<agentDir>/bifrost.json` when omitted. */
  options?: Record<string, unknown>
  env?: Record<string, string | undefined>
  /** The credential `/login` stored, for discovery before a session (and its model registry) exists. */
  storedCredential?: () => Credential | undefined
  /** How long after a turn the cache status refetches from Sextant, which copies the Gateway's logs every 30s. */
  cacheLagMs?: number
  /** The terminal's width, which sets how much of the cache status fits; `process.stdout.columns` when omitted. */
  terminalColumns?: () => number
}

/** Group IDs in the catalog cache. */
const CLAUDE = "claude"
const GO = "go"
const COPILOT = "copilot"

/** Before a session, an expired stored Pocket ID token leaves discovery to the session. */
const DEFER_TO_SESSION = Symbol("defer to session")
/** A key to discover with, no key at all, or a deferral to the session's registry. */
type DiscoveryKey = string | undefined | typeof DEFER_TO_SESSION

export function createBifrostExtension(deps: ExtensionDeps): ExtensionFactory {
  return async (pi: ExtensionAPI) => {
    const env = deps.env ?? process.env
    const options = readOptions(deps.options ?? readOptionsFile(deps.agentDir))
    const cachePath = join(deps.agentDir, CATALOG_FILE)
    const childProcess = env[SUBAGENT_CHILD_ENV] === "1"

    // A sign-in brings the models in at once, not at the next poll.
    const pocketID = pocketIDAuth(options, (credential) => void revalidate(async () => credential.access, true))
    /**
     * Before a session: a stored Pocket ID token while it is still valid, then
     * `BIFROST_API_KEY`, then a stored Virtual Key. An expired token defers to the
     * session, whose registry refreshes it in Pi's store.
     */
    const fallbackKey = async (): Promise<DiscoveryKey> => {
      const stored = deps.storedCredential?.()
      if (stored?.type === "oauth") return stored.expires > Date.now() ? stored.access : DEFER_TO_SESSION
      return env[KEY_ENV] || literalKey(stored)
    }
    /** In a session: the key Pi resolves, including `!command` keys, and refreshing a stored Pocket ID token in Pi's own store. */
    const sessionKey = async (ctx: ExtensionContext): Promise<DiscoveryKey> => {
      // Refreshing a stored Pocket ID token here as well would spend its
      // refresh token outside Pi's store, so its errors are final.
      const oauth = deps.storedCredential?.()?.type === "oauth"
      try {
        const key = (await ctx.modelRegistry.getProviderAuth(PROVIDER_ID))?.auth.apiKey
        if (key || oauth) return key || undefined
      } catch (error) {
        if (oauth) throw error
      }
      return fallbackKey()
    }

    let groups = readCatalog(cachePath, options.gatewayURL).groups
    // The session whose requests are primary turns. pi-subagents children
    // stream through this same provider under their own session IDs.
    let primarySessionId: string | undefined
    const advisor = advisorSwitch(pi, options)
    /** Only the current session's primary turns carry the advisor: not compaction or subagents. */
    const advised = (params: Record<string, unknown>, request: { sessionId?: string; cacheRetention?: string }) => {
      if (!advisor.enabled()) return params
      const kind = classifyRequest({ ...request, primarySessionId, childProcess })
      return kind === "primary" ? (withAdvisorTool(params, options.advisorModel) ?? params) : params
    }

    const claudeStreams = withRequestPayload(
      withClaudeResponseModel(
        withRequestHeaders(withRequestIDs(withFetch(anthropicMessagesApi(), signInAgainFetch)), (headers, request) =>
          claudeHeaders(headers, {
            sessionId: request.sessionId,
            primarySessionId,
            cacheRetention: request.cacheRetention,
            childProcess,
            machine: options.machine,
          }),
        ),
      ),
      (params, request) => advised(effortPayload(claudeWirePayload(params)), request),
    )
    const goStreams = withRequestHeaders(withRequestIDs(withFetch(openAICompletionsApi(), signInAgainFetch)), (headers, request) =>
      goHeaders(headers, { sessionId: request.sessionId, primarySessionId, childProcess, machine: options.machine }),
    )
    const systemOne = systemOneClassifier()
    const classifier = systemOne && withClassifierRequestIDs(withClassifierFetch(systemOne, signInAgainFetch))
    // Registered even with no models, so `/login bifrost` works before the
    // first discovery.
    const register = () =>
      pi.registerProvider(
        createProvider({
          id: PROVIDER_ID,
          name: "Bifrost Gateway",
          baseUrl: options.gatewayURL,
          // Pi sends the key or token natively: `x-api-key` for Anthropic,
          // `Authorization: Bearer` for OpenAI-compatible.
          auth: { apiKey: envApiKeyAuth("Bifrost Virtual Key", [KEY_ENV]), oauth: pocketID },
          models: [
            ...modelsOf(groups, CLAUDE).map((model) => claudeModel(options.gatewayURL, model)),
            ...modelsOf(groups, GO).map((model) => goModel(options.gatewayURL, model)),
            ...modelsOf(groups, COPILOT).map((model) => copilotModel(options.gatewayURL, model)),
            ...(classifier ? classifierModels(options.gatewayURL) : []),
          ],
          api: { [CLAUDE_API]: claudeStreams, [GO_API]: goStreams },
          classifiers: classifier && { [CLASSIFIER_API]: classifier },
        }),
      )
    register()

    const report = diagnostics()
    let discovered = false
    const adopt = (next: ModelGroup[]) => {
      const changed = JSON.stringify(next) !== JSON.stringify(groups)
      groups = next
      if (changed) register()
    }
    /** A sign-in discovers at once; otherwise a recent discovery by another Pi process is adopted instead. */
    const discoverOnce = async (key: () => Promise<DiscoveryKey>, signIn: boolean) => {
      let sent: string | undefined
      let fresh: Awaited<ReturnType<typeof discoverModels>>
      try {
        const resolved = await key()
        if (resolved === DEFER_TO_SESSION) return
        sent = resolved
        if (!signIn) {
          const shared = readCatalog(cachePath, options.gatewayURL)
          if (isFreshCatalog(shared.stamp, credentialFingerprint(sent), options.refreshMs)) {
            report.recovered()
            discovered = true
            return adopt(shared.groups)
          }
        }
        fresh = await discoverModels({
          gatewayURL: options.gatewayURL,
          apiKey: sent,
          headers: options.machine ? { [MACHINE_HEADER]: options.machine } : undefined,
          metadataURL: options.modelMetadataURL,
          timeoutMs: options.discoveryTimeoutMs,
        })
      } catch (error) {
        const detail = errorMessage(error)
        if (detail.includes(SIGN_IN_AGAIN)) return report.failed(SIGN_IN_AGAIN)
        if (!isPocketIDToken(sent) || !/HTTP 401\b/.test(detail)) return report.failed(detail)
        return report.failed(isPocketIDPluginOff(detail) ? POCKET_ID_PLUGIN_OFF : SIGN_IN_AGAIN)
      }
      if (fresh.claude.length + fresh.go.length + fresh.copilot.length === 0)
        return report.failed("the Gateway listed no Claude, Go or Copilot models")
      report.recovered()
      discovered = true

      const freshGroups = [
        { providerID: CLAUDE, models: fresh.claude },
        { providerID: GO, models: fresh.go },
        { providerID: COPILOT, models: fresh.copilot },
      ]
      const merged = preserveVariants(preserveMetadata(freshGroups, groups), groups)
      const stamp = { checkedAt: Date.now(), credential: credentialFingerprint(sent) }
      await writeCatalog(cachePath, options.gatewayURL, merged, stamp).catch(() => {})
      adopt(merged)
    }
    let inFlight = false
    let rerun: (() => Promise<DiscoveryKey>) | undefined
    /** After a sign-in, a discovery already running is followed by one with the new token, since it may predate the sign-in. */
    const revalidate = async (key: () => Promise<DiscoveryKey>, afterSignIn = false) => {
      if (inFlight) {
        if (afterSignIn) rerun = key
        return
      }
      inFlight = true
      try {
        let next: typeof rerun = key
        let signIn = afterSignIn
        while (next) {
          rerun = undefined
          await discoverOnce(next, signIn)
          next = rerun
          signIn = true
        }
      } finally {
        inFlight = false
      }
    }

    const quota = quotaFeature(pi, options)
    const cache = cacheStatus(pi, options, { lagMs: deps.cacheLagMs, terminalColumns: deps.terminalColumns })

    let startupTimer: ReturnType<typeof setTimeout> | undefined
    let pollTimer: ReturnType<typeof setTimeout> | undefined
    const stop = () => {
      clearTimeout(startupTimer)
      clearTimeout(pollTimer)
      quota.stop()
      cache.stop()
      advisor.stop()
    }

    pi.on("session_start", (_event, ctx) => {
      primarySessionId = ctx.sessionManager.getSessionId()
      stop()
      advisor.start(ctx)
      // Children are short-lived and their parent already polls.
      if (childProcess) return
      const key = () => sessionKey(ctx)
      if (!discovered) {
        // A warm cache is already registered, so revalidation waits a random
        // while that spreads out Pi processes starting together.
        const warm = groups.some((group) => group.models.length > 0)
        if (warm && options.refreshMs > 0)
          startupTimer = setTimeout(() => void revalidate(key), Math.random() * options.startupJitterMs)
        else void revalidate(key)
      }
      if (options.refreshMs > 0) {
        const poll = () => {
          pollTimer = setTimeout(() => {
            poll()
            void revalidate(key)
          }, jitteredInterval(options.refreshMs))
        }
        poll()
      }
      quota.start(ctx)
      cache.start(ctx)
    })
    pi.on("session_shutdown", stop)

    // A warm cache is already registered and revalidates once a session
    // starts. A cold one has nothing to serve, so loading waits (capped) for
    // the first discovery; otherwise `pi -p --model bifrost/...` would resolve
    // its model against an empty catalog. An expired Pocket ID token defers
    // discovery to the session, so loading returns at once.
    if (groups.every((group) => group.models.length === 0)) {
      const first = revalidate(fallbackKey).catch(() => {})
      const cap = deadline(options.coldWaitMs)
      await Promise.race([first, cap.promise])
      cap.cancel()
    }
  }
}

/** Quota is shown on demand and polled for verdict changes and warnings, never on the request path. */
function quotaFeature(pi: ExtensionAPI, options: ExtensionOptions) {
  const verdicts = verdictTracker()
  const warnings = warningTracker()
  let current: ExtensionContext | undefined
  let timer: ReturnType<typeof setInterval> | undefined

  const observe = (ticket: number, body: QuotaBody, ctx: ExtensionContext | undefined) => {
    for (const change of verdicts.observe(ticket, body)) {
      if (!ctx?.hasUI) continue
      ctx.ui.notify(`Quota: ${change.upstream} ${change.window}: ${change.from} → ${change.to}`, changeSeverity(change))
    }
    for (const warning of warnings.observe(ticket, body)) {
      if (!ctx?.hasUI) continue
      ctx.ui.notify(`Quota: ${warning.upstream}: ${warning.text}`, "warning")
    }
  }

  pi.registerCommand("quota", {
    description: "Refresh and show Quota for every Upstream and window",
    handler: async (_args, ctx) => {
      const ticket = verdicts.ticket()
      const telemetry = { quotaURL: options.quotaURL, timeoutMs: options.quotaTimeoutMs }
      // RPC has a UI but can't draw a component; print and JSON have neither.
      const overlay = ctx.mode === "tui"
      // Today's traffic is an extra: without it the overlay still shows the reading.
      const usage = overlay ? getUsageSummary(telemetry).catch(() => undefined) : undefined
      let reading: QuotaReading
      try {
        reading = await refreshQuota(telemetry)
      } catch (error) {
        return show(ctx, `Telemetry Hub unavailable: ${errorMessage(error)}`, "error")
      }
      observe(ticket, reading.body, ctx)
      if (!overlay) return show(ctx, `Quota\n\n${renderQuota(reading)}`, "info")
      const data = { reading, usage: await usage, now: new Date() }
      await ctx.ui.custom<void>((_tui, theme, _keybindings, done) => new QuotaOverlay(theme, data, done), QUOTA_OVERLAY_OPTIONS)
    },
  })

  let polling = false
  const poll = async () => {
    if (polling) return
    polling = true
    const ticket = verdicts.ticket()
    try {
      observe(ticket, await getQuota({ quotaURL: options.quotaURL, timeoutMs: options.quotaTimeoutMs }), current)
    } catch {
      // The background check is best-effort; the command reports errors.
    } finally {
      polling = false
    }
  }

  return {
    start: (ctx: ExtensionContext) => {
      current = ctx
      // Without a UI (print and JSON modes) there is nowhere to notify.
      if (options.quotaPollMs === 0 || !ctx.hasUI) return
      void poll()
      timer = setInterval(() => void poll(), options.quotaPollMs)
    },
    stop: () => {
      current = undefined
      clearInterval(timer)
      timer = undefined
    },
  }
}

function show(ctx: ExtensionContext, message: string, type: "info" | "error") {
  if (ctx.hasUI) ctx.ui.notify(message, type)
  else if (type === "error") console.error(message)
  else console.log(message)
}

function modelsOf(groups: ModelGroup[], providerID: string) {
  return groups.find((group) => group.providerID === providerID)?.models ?? []
}

/**
 * Restores the catalog every Pi process shares, and when it was discovered; a
 * cache from another Gateway would point requests at the old URL.
 */
export function readCatalog(path: string, gatewayURL: string): { groups: ModelGroup[]; stamp?: CatalogStamp } {
  try {
    const cached: unknown = JSON.parse(readFileSync(path, "utf8"))
    if (!isRecord(cached) || cached.gatewayURL !== gatewayURL || !isRecord(cached.models)) return { groups: [] }
    const models = cached.models
    const groups = [CLAUDE, GO, COPILOT].map((providerID) => ({ providerID, models: parseCachedModels(models[providerID]) }))
    return { groups, stamp: parseCatalogStamp(cached) }
  } catch {
    return { groups: [] }
  }
}

async function writeCatalog(path: string, gatewayURL: string, groups: ModelGroup[], stamp: CatalogStamp) {
  const models = Object.fromEntries(groups.map((group) => [group.providerID, group.models]))
  await mkdir(join(path, ".."), { recursive: true })
  const temp = `${path}.${process.pid}.tmp`
  await writeFile(temp, `${JSON.stringify({ gatewayURL, models, ...stamp }, null, 2)}\n`)
  await rename(temp, path)
}

function readOptionsFile(agentDir: string): Record<string, unknown> | undefined {
  const path = join(agentDir, OPTIONS_FILE)
  let text: string
  try {
    text = readFileSync(path, "utf8")
  } catch {
    return undefined
  }
  try {
    const parsed: unknown = JSON.parse(text)
    if (isRecord(parsed)) return parsed
  } catch {}
  console.warn(`${LOG_PREFIX} ignoring ${path}: not a JSON object`)
  return undefined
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

/** A literal key stored with `/login`. A `!command` key resolves only through a session's model registry. */
function literalKey(credential: Credential | undefined): string | undefined {
  if (credential?.type !== "api_key" || !credential.key || credential.key.startsWith("!")) return undefined
  return credential.key
}

export default createBifrostExtension({
  agentDir: getAgentDir(),
  storedCredential: () => readStoredCredential(PROVIDER_ID),
})
