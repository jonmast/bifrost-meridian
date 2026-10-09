import { afterEach, describe, expect, test } from "bun:test"
import { refreshQuota, renderQuota, verdictChanges, verdictsOf } from "./quota.js"
import { QUOTA_NOW as NOW, quotaBody as body, stubQuota } from "./testing.js"

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
})

describe("refreshQuota", () => {
  test("refreshes, then falls back to the latest reading when the refresh fails", async () => {
    const quota = stubQuota()
    cleanups.push(quota.stop)
    expect(await refreshQuota({ quotaURL: quota.url, timeoutMs: 2_000 })).toEqual({ body: body(), fresh: true })

    quota.state.refreshStatus = 500
    const reading = await refreshQuota({ quotaURL: quota.url, timeoutMs: 2_000 })
    expect(reading).toMatchObject({ body: body(), fresh: false, refreshError: "POST /v1/quota/refresh: HTTP 500" })
    expect(quota.calls).toEqual(["POST /v1/quota/refresh", "POST /v1/quota/refresh", "GET /v1/quota"])
  })
})

describe("verdictChanges", () => {
  test("reports only windows whose verdict changed", () => {
    const before = verdictsOf(body())
    const after = verdictsOf(body({ claude5h: "will_exhaust" }))
    expect(verdictChanges(before, after)).toEqual([
      { upstream: "claude", window: "5h", from: "on_track", to: "will_exhaust" },
    ])
    expect(verdictChanges(new Map(), after)).toEqual([])
  })
})

describe("renderQuota", () => {
  test("renders reset and exhaustion times relative to now", () => {
    const text = renderQuota({ body: body(), fresh: true }, NOW)
    expect(text).toContain("resets in 2h 30m (2026-09-27T15:00:00Z)")
    expect(text).toContain("exhausts in 1h 30m (2026-09-27T14:00:00Z)")
  })

  test("flags seeded windows once the Quota Service reports them", () => {
    const b = body()
    b.upstreams.claude!.windows["5h"]!.seeded = true
    expect(renderQuota({ body: b, fresh: true }, NOW)).toMatch(/5h: .*\[seeded\]/)
  })

  test("says when an Upstream has no readings yet", () => {
    const text = renderQuota({ body: { upstreams: { claude: { last_error: "boom", windows: {} } } }, fresh: true }, NOW)
    expect(text).not.toContain("seeded")
    expect(text).toBe("claude\n  last error: boom\n  no readings yet")
  })
})
