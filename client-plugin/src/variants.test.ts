import { afterAll, describe, expect, test } from "bun:test"
import {
  buildProviders,
  CLAUDE_PROVIDER_ID,
  fetchGatewayModels,
  fetchMetadata,
  GO_PROVIDER_ID,
  parseCachedCatalog,
  preserveMetadata,
  preserveVariants,
  type DiscoveredProvider,
  type MetadataCatalog,
} from "./catalog.js"
import modelsDev from "./fixtures/models-dev.json"
import { GO_REASONING_FALLBACK } from "./variants.js"

/** Stub Gateway listing models the way Bifrost does: IDs only, no reasoning data. */
const gateway = Bun.serve({
  port: 0,
  fetch(req) {
    if (new URL(req.url).pathname !== "/v1/models") return new Response("not found", { status: 404 })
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

async function discover(metadataPath: string) {
  const [ids, metadata] = await Promise.all([
    fetchGatewayModels({ gatewayURL, timeoutMs: 2_000 }),
    fetchMetadata({ url: `http://127.0.0.1:${metadataServer.port}${metadataPath}`, timeoutMs: 2_000 }).catch(
      (): MetadataCatalog => ({}),
    ),
  ])
  return buildProviders(gatewayURL, ids, metadata)
}

function variantsOf(providers: DiscoveredProvider[], providerID = GO_PROVIDER_ID) {
  const provider = providers.find((p) => p.providerID === providerID)!
  return Object.fromEntries(provider.models.map((m) => [m.id, m.variants.map((v) => v.id)]))
}

describe("Go reasoning variants", () => {
  test("come from models.dev, sent as reasoning_effort", async () => {
    const providers = await discover("/api.json")
    const variants = variantsOf(providers)
    expect(variants["glm-5.3"]).toEqual(["low", "high", "max"])
    expect(variants["deepseek-v4-pro"]).toEqual(["high", "max"])
    const glm = providers.find((p) => p.providerID === GO_PROVIDER_ID)!.models.find((m) => m.id === "glm-5.3")!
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

  test("models.dev variants survive the catalog cache and a later models.dev outage", async () => {
    const good = await discover("/api.json")
    const cached = parseCachedCatalog(JSON.parse(JSON.stringify({ providers: good })))
    expect(variantsOf(cached)).toEqual(variantsOf(good))

    const degraded = await discover("/unreachable.json")
    const merged = preserveVariants(preserveMetadata(degraded, cached), cached)
    expect(variantsOf(merged)).toEqual(variantsOf(good))
  })
})

describe("Claude reasoning variants", () => {
  test("come from models.dev, sent as output_config.effort", async () => {
    const providers = await discover("/api.json")
    const variants = variantsOf(providers, CLAUDE_PROVIDER_ID)
    expect(variants["claude-opus-5-5"]).toEqual(["low", "medium", "high", "xhigh", "max"])
    expect(variants["claude-sonnet-4-6"]).toEqual(["low", "medium", "high", "max"])
    const opus = providers
      .find((p) => p.providerID === CLAUDE_PROVIDER_ID)!
      .models.find((m) => m.id === "claude-opus-5-5")!
    expect(opus.variants[0]).toEqual({ id: "low", body: { output_config: { effort: "low" } } })
  })

  test("a budget-only model or one with no reasoning data gets no variants and no error", async () => {
    const variants = variantsOf(await discover("/api.json"), CLAUDE_PROVIDER_ID)
    expect(variants["claude-haiku-4-5"]).toEqual([])
    expect(variants["claude-mystery"]).toEqual([])
  })

  test("there is no static fallback when models.dev is unreachable", async () => {
    const variants = variantsOf(await discover("/unreachable.json"), CLAUDE_PROVIDER_ID)
    for (const levels of Object.values(variants)) expect(levels).toEqual([])
  })

  test("models.dev variants survive the catalog cache and a later models.dev outage", async () => {
    const good = await discover("/api.json")
    const cached = parseCachedCatalog(JSON.parse(JSON.stringify({ providers: good })))
    expect(variantsOf(cached, CLAUDE_PROVIDER_ID)).toEqual(variantsOf(good, CLAUDE_PROVIDER_ID))

    const degraded = await discover("/unreachable.json")
    const merged = preserveVariants(preserveMetadata(degraded, cached), cached)
    expect(variantsOf(merged, CLAUDE_PROVIDER_ID)).toEqual(variantsOf(good, CLAUDE_PROVIDER_ID))
  })
})
