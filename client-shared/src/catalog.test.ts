import { afterAll, describe, expect, test } from "bun:test"
import {
  credentialFingerprint,
  discoverModels,
  isFreshCatalog,
  jitteredInterval,
  parseCachedModels,
  parseCatalogStamp,
  preserveMetadata,
  preserveVariants,
  type ModelGroup,
} from "./catalog.js"
import modelsDev from "./fixtures/models-dev.json"
import { GO_REASONING_FALLBACK } from "./variants.js"

/** Headers of each model list request the stub Gateway served. */
const listed: Headers[] = []

/** Stub Gateway listing models the way Bifrost does: IDs only, no reasoning data. */
const gateway = Bun.serve({
  port: 0,
  fetch(req) {
    if (new URL(req.url).pathname !== "/v1/models") return new Response("not found", { status: 404 })
    listed.push(req.headers)
    return Response.json({
      object: "list",
      data: [
        "anthropic/claude-opus-5-5",
        "anthropic/claude-sonnet-4-6",
        "anthropic/claude-haiku-4-5",
        "anthropic/claude-mystery",
        "opencode-go/glm-5.3",
        "opencode-go/deepseek-v4-pro",
        "opencode-go/qwen3.7-max",
        "opencode-go/kimi-k2.6",
        "opencode-go/grok-4.7",
        "opencode-go/mystery-model",
        "github-copilot/gpt-5.5",
        "github-copilot/claude-haiku-4.5",
        "github-copilot/mystery-model",
        "openai/gpt-5",
      ].map((id) => ({ id, object: "model", owned_by: id.split("/")[0] })),
    })
  },
})

const metadataServer = Bun.serve({
  port: 0,
  fetch: (req) =>
    new URL(req.url).pathname === "/api.json" ? Response.json(modelsDev) : new Response("down", { status: 503 }),
})

afterAll(() => {
  gateway.stop(true)
  metadataServer.stop(true)
})

const gatewayURL = `http://127.0.0.1:${gateway.port}`

/** Discovers the stub Gateway's models, grouped the way a Client Plugin would. */
async function discover(metadataPath: string): Promise<ModelGroup[]> {
  const { claude, go, copilot } = await discoverModels({
    gatewayURL,
    metadataURL: `http://127.0.0.1:${metadataServer.port}${metadataPath}`,
    timeoutMs: 2_000,
  })
  return [
    { providerID: "claude", models: claude },
    { providerID: "go", models: go },
    { providerID: "copilot", models: copilot },
  ]
}

function modelsOf(providers: ModelGroup[], providerID: string) {
  return providers.find((p) => p.providerID === providerID)!.models
}

function goModels(providers: ModelGroup[]) {
  return modelsOf(providers, "go")
}

function variantsOf(providers: ModelGroup[], providerID = "go") {
  return Object.fromEntries(modelsOf(providers, providerID).map((m) => [m.id, m.variants.map((v) => v.id)]))
}

describe("discovery", () => {
  test("splits the Gateway's models by Upstream and sends Go and Copilot models with their prefix", async () => {
    const [claude, go, copilot] = await discover("/api.json")
    expect(claude!.models.find((m) => m.id === "claude-sonnet-4-6")?.upstreamID).toBe("claude-sonnet-4-6")
    expect(go!.models.find((m) => m.id === "glm-5.3")?.upstreamID).toBe("opencode-go/glm-5.3")
    expect(copilot!.models.find((m) => m.id === "gpt-5.5")?.upstreamID).toBe("github-copilot/gpt-5.5")
  })

  test("sends the caller's headers to the Gateway beside the key", async () => {
    await discoverModels({
      gatewayURL,
      apiKey: "sk-bf-test",
      headers: { "x-bifrost-machine": "devbox" },
      metadataURL: false,
      timeoutMs: 2_000,
    })
    const sent = listed.at(-1)!
    expect(sent.get("authorization")).toBe("Bearer sk-bf-test")
    expect(sent.get("x-bifrost-machine")).toBe("devbox")
  })

  test("enriches from models.dev, including whether a model reasons", async () => {
    const glm = goModels(await discover("/api.json")).find((m) => m.id === "glm-5.3")!
    expect(glm.enriched).toBe(true)
    expect(glm.reasoning).toBe(true)
    const mystery = goModels(await discover("/api.json")).find((m) => m.id === "mystery-model")!
    expect(mystery).toMatchObject({ enriched: false, name: "mystery-model", limit: { context: 128_000, output: 8_192 } })
    expect(mystery.reasoning).toBeUndefined()
  })

  test("a models.dev outage restores the cached metadata", async () => {
    const good = await discover("/api.json")
    const cached = [{ providerID: "go", models: parseCachedModels(JSON.parse(JSON.stringify(goModels(good)))) }]
    const degraded = await discover("/unreachable.json")
    const merged = preserveMetadata(degraded, cached)
    expect(goModels(merged).find((m) => m.id === "glm-5.3")).toEqual(goModels(good).find((m) => m.id === "glm-5.3")!)
  })

  test("drops malformed cached models", () => {
    const valid = { id: "a", upstreamID: "a", name: "A", tools: true, input: [], output: [], limit: { context: 1, output: 1 } }
    expect(parseCachedModels([valid, { id: "b" }, null, { ...valid, limit: { context: 0, output: 1 } }])).toEqual([
      { ...valid, variants: [] },
    ])
    expect(parseCachedModels("nope")).toEqual([])
  })
})

describe("Go reasoning variants", () => {
  test("come from models.dev, sent as reasoning_effort", async () => {
    const providers = await discover("/api.json")
    const variants = variantsOf(providers)
    expect(variants["glm-5.3"]).toEqual(["low", "high", "max"])
    expect(variants["deepseek-v4-pro"]).toEqual(["high", "max"])
    const glm = goModels(providers).find((m) => m.id === "glm-5.3")!
    expect(glm.variants[0]).toEqual({ id: "low", body: { reasoning_effort: "low" } })
  })

  test("a model models.dev describes without effort levels gets no variants", async () => {
    const variants = variantsOf(await discover("/api.json"))
    expect(variants["qwen3.7-max"]).toEqual([]) // toggle and budget only
    expect(variants["kimi-k2.6"]).toEqual([]) // empty reasoning_options
  })

  test("the static fallback fills a model models.dev lacks", async () => {
    const variants = variantsOf(await discover("/api.json"))
    expect(variants["grok-4.7"]).toEqual([...GO_REASONING_FALLBACK["grok-4.7"]!])
  })

  test("the static fallback applies when models.dev is unreachable", async () => {
    const variants = variantsOf(await discover("/unreachable.json"))
    expect(variants["glm-5.3"]).toEqual([...GO_REASONING_FALLBACK["glm-5.3"]!])
    expect(variants["deepseek-v4-pro"]).toEqual([...GO_REASONING_FALLBACK["deepseek-v4-pro"]!])
  })

  test("a model with no reasoning data gets no variants and no error", async () => {
    for (const path of ["/api.json", "/unreachable.json"]) {
      expect(variantsOf(await discover(path))["mystery-model"]).toEqual([])
    }
  })
})

describe("Claude reasoning variants", () => {
  test("come from models.dev, sent as output_config.effort", async () => {
    const providers = await discover("/api.json")
    const variants = variantsOf(providers, "claude")
    expect(variants["claude-opus-5-5"]).toEqual(["low", "medium", "high", "xhigh", "max"])
    expect(variants["claude-sonnet-4-6"]).toEqual(["low", "medium", "high", "max"])
    const opus = modelsOf(providers, "claude").find((m) => m.id === "claude-opus-5-5")!
    expect(opus.variants[0]).toEqual({ id: "low", body: { output_config: { effort: "low" } } })
  })

  test("a budget-only model or one with no reasoning data gets no variants and no error", async () => {
    const variants = variantsOf(await discover("/api.json"), "claude")
    expect(variants["claude-haiku-4-5"]).toEqual([])
    expect(variants["claude-mystery"]).toEqual([])
  })

  test("there is no static fallback when models.dev is unreachable", async () => {
    const variants = variantsOf(await discover("/unreachable.json"), "claude")
    for (const levels of Object.values(variants)) expect(levels).toEqual([])
  })
})

describe("Copilot reasoning variants", () => {
  test("come from models.dev, sent as reasoning_effort, with no Go fallback", async () => {
    const providers = await discover("/api.json")
    const variants = variantsOf(providers, "copilot")
    expect(variants["gpt-5.5"]).toEqual(["none", "low", "medium", "high", "xhigh"])
    expect(variants["claude-haiku-4.5"]).toEqual([]) // budget only
    expect(variants["mystery-model"]).toEqual([])
    const gpt = modelsOf(providers, "copilot").find((m) => m.id === "gpt-5.5")!
    expect(gpt.variants[0]).toEqual({ id: "none", body: { reasoning_effort: "none" } })
  })

  test("are empty when models.dev is unreachable", async () => {
    const variants = variantsOf(await discover("/unreachable.json"), "copilot")
    expect(variants["gpt-5.5"]).toEqual([])
    expect(variants["mystery-model"]).toEqual([])
  })
})

test.each(["go", "claude", "copilot"])(
  "%s models.dev variants survive the catalog cache and a later models.dev outage",
  async (providerID) => {
    const good = await discover("/api.json")
    const cached = good.map((p) => ({ ...p, models: parseCachedModels(JSON.parse(JSON.stringify(p.models))) }))
    expect(variantsOf(cached, providerID)).toEqual(variantsOf(good, providerID))

    const degraded = await discover("/unreachable.json")
    const merged = preserveVariants(preserveMetadata(degraded, cached), cached)
    expect(variantsOf(merged, providerID)).toEqual(variantsOf(good, providerID))
  },
)

describe("Shared catalog freshness", () => {
  const KEY = "sk-bf-secret"

  test("a credential is fingerprinted, never stored as itself", () => {
    expect(credentialFingerprint(KEY)).toBe(credentialFingerprint(KEY))
    expect(credentialFingerprint(KEY)).not.toContain(KEY)
    expect(credentialFingerprint(KEY)).not.toBe(credentialFingerprint("sk-bf-other"))
    expect(credentialFingerprint(undefined)).toBe("none")
  })

  test("another copy's catalog stands in only while recent and for the same credential", () => {
    const now = 1_000_000
    const stamp = { checkedAt: now - 1_000, credential: credentialFingerprint(KEY) }
    expect(isFreshCatalog(stamp, credentialFingerprint(KEY), 300_000, now)).toBe(true)
    expect(isFreshCatalog(stamp, credentialFingerprint("sk-bf-other"), 300_000, now)).toBe(false)
    expect(isFreshCatalog({ ...stamp, checkedAt: now - 300_000 }, stamp.credential, 300_000, now)).toBe(false)
    expect(isFreshCatalog(undefined, stamp.credential, 300_000, now)).toBe(false)
    // With polling off, every start discovers.
    expect(isFreshCatalog(stamp, stamp.credential, 0, now)).toBe(false)
  })

  test("a copy's own discovery is stale by its next poll", () => {
    for (let i = 0; i < 100; i++) {
      const interval = jitteredInterval(300_000)
      expect(interval).toBeGreaterThanOrEqual(270_000)
      expect(interval).toBeLessThanOrEqual(330_000)
      expect(isFreshCatalog({ checkedAt: 0, credential: "c" }, "c", 300_000, interval)).toBe(false)
    }
  })

  test("a cache written before stamps existed has none", () => {
    expect(parseCatalogStamp({ providers: [] })).toBeUndefined()
    expect(parseCatalogStamp({ providers: [], checkedAt: 5, credential: "c" })).toEqual({ checkedAt: 5, credential: "c" })
  })
})
