import { mkdir, rename, writeFile } from "node:fs/promises"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import type { ExtensionAPI, ExtensionContext, ExtensionFactory } from "@earendil-works/pi-coding-agent"
import { getAgentDir, readStoredCredential } from "@earendil-works/pi-coding-agent"
import { anthropicMessagesApi, createProvider, envApiKeyAuth, openAICompletionsApi } from "@earendil-works/pi-ai/compat"
import {
  discoverModels,
  isRecord,
  parseCachedModels,
  preserveMetadata,
  preserveVariants,
  type ModelGroup,
} from "@jonmast/bifrost-client-shared/catalog"
import {
  changeSeverity,
  errorMessage,
  getQuota,
  refreshQuota,
  renderQuota,
  verdictTracker,
  type QuotaBody,
} from "@jonmast/bifrost-client-shared/quota"
import { claudeHeaders, effortPayload, goHeaders, SUBAGENT_CHILD_ENV } from "./meridian.js"
import {
  CLAUDE_API,
  claudeModel,
  claudeWirePayload,
  GO_API,
  goModel,
  PROVIDER_ID,
  withClaudeResponseModel,
  withRequestHeaders,
  withRequestIDs,
  withRequestPayload,
} from "./models.js"
import { readOptions, type ExtensionOptions } from "./options.js"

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
  /** The key `/login` stored, for discovery before a session (and its model registry) exists. */
  storedKey?: () => string | undefined
}

/** Group IDs in the catalog cache. */
const CLAUDE = "claude"
const GO = "go"

export function createBifrostExtension(deps: ExtensionDeps): ExtensionFactory {
  return async (pi: ExtensionAPI) => {
    const env = deps.env ?? process.env
    const options = readOptions(deps.options ?? readOptionsFile(deps.agentDir))
    const cachePath = join(deps.agentDir, CATALOG_FILE)
    const childProcess = env[SUBAGENT_CHILD_ENV] === "1"
    const fallbackKey = () => env[KEY_ENV] || deps.storedKey?.()

    let groups = readCatalog(cachePath, options.gatewayURL)
    // The session whose requests are primary turns. pi-subagents children
    // stream through this same provider under their own session IDs.
    let primarySessionId: string | undefined

    const claudeStreams = withRequestPayload(
      withClaudeResponseModel(
        withRequestHeaders(withRequestIDs(anthropicMessagesApi()), (headers, request) =>
          claudeHeaders(headers, {
            sessionId: request.sessionId,
            primarySessionId,
            cacheRetention: request.cacheRetention,
            childProcess,
          }),
        ),
      ),
      (params) => effortPayload(claudeWirePayload(params)),
    )
    const goStreams = withRequestHeaders(withRequestIDs(openAICompletionsApi()), (headers, request) =>
      goHeaders(headers, { sessionId: request.sessionId, primarySessionId, childProcess }),
    )
    // Registered even with no models, so `/login bifrost` works before the
    // first discovery.
    const register = () =>
      pi.registerProvider(
        createProvider({
          id: PROVIDER_ID,
          name: "Bifrost Gateway",
          baseUrl: options.gatewayURL,
          // Pi sends the key natively: `x-api-key` for Anthropic,
          // `Authorization: Bearer` for OpenAI-compatible.
          auth: { apiKey: envApiKeyAuth("Bifrost Virtual Key", [KEY_ENV]) },
          models: [
            ...modelsOf(groups, CLAUDE).map((model) => claudeModel(options.gatewayURL, model)),
            ...modelsOf(groups, GO).map((model) => goModel(options.gatewayURL, model)),
          ],
          api: { [CLAUDE_API]: claudeStreams, [GO_API]: goStreams },
        }),
      )
    register()

    const report = diagnostics()
    let inFlight = false
    let discovered = false
    const revalidate = async (key: string | undefined) => {
      if (inFlight) return
      inFlight = true
      try {
        const fresh = await discoverModels({
          gatewayURL: options.gatewayURL,
          apiKey: key,
          metadataURL: options.modelMetadataURL,
          timeoutMs: options.discoveryTimeoutMs,
        }).catch((error: unknown) => {
          report.failed(errorMessage(error))
          return undefined
        })
        if (!fresh) return
        if (fresh.claude.length + fresh.go.length === 0) return report.failed("the Gateway listed no Claude or Go models")
        report.recovered()
        discovered = true

        const freshGroups = [
          { providerID: CLAUDE, models: fresh.claude },
          { providerID: GO, models: fresh.go },
        ]
        const merged = preserveVariants(preserveMetadata(freshGroups, groups), groups)
        const changed = JSON.stringify(merged) !== JSON.stringify(groups)
        groups = merged
        await writeCatalog(cachePath, options.gatewayURL, groups).catch(() => {})
        if (changed) register()
      } finally {
        inFlight = false
      }
    }

    const quota = quotaFeature(pi, options)

    let timers: ReturnType<typeof setInterval>[] = []
    const stop = () => {
      for (const timer of timers) clearInterval(timer)
      timers = []
      quota.stop()
    }

    pi.on("session_start", (_event, ctx) => {
      primarySessionId = ctx.sessionManager.getSessionId()
      stop()
      // Children are short-lived and their parent already polls.
      if (childProcess) return
      const key = () => sessionKey(ctx).then((key) => key ?? fallbackKey())
      if (!discovered) void key().then(revalidate)
      if (options.refreshMs > 0) {
        timers.push(setInterval(() => void key().then(revalidate), options.refreshMs))
      }
      quota.start(ctx)
    })
    pi.on("session_shutdown", stop)

    // A warm cache is already registered and revalidates once a session
    // starts. A cold one has nothing to serve, so loading waits (capped) for
    // the first discovery; otherwise `pi -p --model bifrost/...` would resolve
    // its model against an empty catalog.
    if (groups.every((group) => group.models.length === 0)) {
      const first = revalidate(fallbackKey()).catch(() => {})
      const cap = deadline(options.coldWaitMs)
      await Promise.race([first, cap.promise])
      cap.cancel()
    }
  }
}

/** Quota is shown on demand and polled for verdict changes, never on the request path. */
function quotaFeature(pi: ExtensionAPI, options: ExtensionOptions) {
  const verdicts = verdictTracker()
  let current: ExtensionContext | undefined
  let timer: ReturnType<typeof setInterval> | undefined

  const observe = (ticket: number, body: QuotaBody, ctx: ExtensionContext | undefined) => {
    for (const change of verdicts.observe(ticket, body)) {
      if (!ctx?.hasUI) continue
      ctx.ui.notify(`Quota: ${change.upstream} ${change.window}: ${change.from} → ${change.to}`, changeSeverity(change))
    }
  }

  pi.registerCommand("quota", {
    description: "Refresh and show Quota for every Upstream and window",
    handler: async (_args, ctx) => {
      const ticket = verdicts.ticket()
      try {
        const reading = await refreshQuota({ quotaURL: options.quotaURL, timeoutMs: options.quotaTimeoutMs })
        observe(ticket, reading.body, ctx)
        show(ctx, `Quota\n\n${renderQuota(reading)}`, "info")
      } catch (error) {
        show(ctx, `Quota Service unavailable: ${errorMessage(error)}`, "error")
      }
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

/** The key Pi resolves for the provider, including `!command` keys and the env fallback. */
async function sessionKey(ctx: ExtensionContext): Promise<string | undefined> {
  try {
    return (await ctx.modelRegistry.getApiKeyForProvider(PROVIDER_ID)) || undefined
  } catch {
    return undefined
  }
}

function modelsOf(groups: ModelGroup[], providerID: string) {
  return groups.find((group) => group.providerID === providerID)?.models ?? []
}

/** Restores the cached catalog; a cache from another Gateway would point requests at the old URL. */
export function readCatalog(path: string, gatewayURL: string): ModelGroup[] {
  try {
    const cached: unknown = JSON.parse(readFileSync(path, "utf8"))
    if (!isRecord(cached) || cached.gatewayURL !== gatewayURL || !isRecord(cached.models)) return []
    const models = cached.models
    return [CLAUDE, GO].map((providerID) => ({ providerID, models: parseCachedModels(models[providerID]) }))
  } catch {
    return []
  }
}

async function writeCatalog(path: string, gatewayURL: string, groups: ModelGroup[]) {
  const models = Object.fromEntries(groups.map((group) => [group.providerID, group.models]))
  await mkdir(join(path, ".."), { recursive: true })
  const temp = `${path}.${process.pid}.tmp`
  await writeFile(temp, `${JSON.stringify({ gatewayURL, models }, null, 2)}\n`)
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
function storedLiteralKey(): string | undefined {
  const credential = readStoredCredential(PROVIDER_ID)
  if (credential?.type !== "api_key" || !credential.key || credential.key.startsWith("!")) return undefined
  return credential.key
}

export default createBifrostExtension({ agentDir: getAgentDir(), storedKey: storedLiteralKey })
