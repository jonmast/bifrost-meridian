import { afterAll, describe, expect, test } from "bun:test"
import {
  buildProviders,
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
        "anthropic/claude-sonnet-4-6",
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

function variantsOf(providers: DiscoveredProvider[]) {
  const go = providers.find((p) => p.providerID === GO_PROVIDER_ID)!
  return Object.fromEntries(go.models.map((m) => [m.id, m.variants.map((v) => v.id)]))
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

  test("models.dev describing no effort levels means no variants, even over the fallback", async () => {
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

  test("Claude models get no Go variants", async () => {
    const providers = await discover("/api.json")
    for (const provider of providers.filter((p) => p.providerID !== GO_PROVIDER_ID)) {
      for (const model of provider.models) expect(model.variants).toEqual([])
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
