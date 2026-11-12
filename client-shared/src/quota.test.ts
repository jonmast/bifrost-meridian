import { afterEach, describe, expect, test } from "bun:test"
import {
  refreshQuota,
  renderQuota,
  verdictChanges,
  verdictsOf,
  verdictTracker,
  warningTracker,
  type QuotaBody,
} from "./quota.js"
import { QUOTA_NOW as NOW, QUOTA_WARNING as WARNING, quotaBody as body, stubQuota } from "./testing.js"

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

describe("verdictTracker", () => {
  const reading = (verdict: string, projected?: number) => {
    const b = body({ claude5h: verdict })
    b.upstreams.claude!.windows["5h"]!.projected_used_percent = projected
    return b
  }
  const observeAll = (...readings: ReturnType<typeof reading>[]) => {
    const tracker = verdictTracker()
    return readings.flatMap((r) => tracker.observe(tracker.ticket(), r).map((c) => `${c.from} → ${c.to}`))
  }

  test("reports escalations at once", () => {
    expect(observeAll(reading("on_track", 80), reading("tight", 90), reading("will_exhaust", 100.5))).toEqual([
      "on_track → tight",
      "tight → will_exhaust",
    ])
  })

  test("holds a verdict while the projection hovers just below its floor", () => {
    expect(
      observeAll(
        reading("tight", 95),
        reading("will_exhaust", 100.5),
        reading("tight", 99.5),
        reading("will_exhaust", 101),
        reading("tight", 96),
      ),
    ).toEqual(["tight → will_exhaust"])
  })

  test("reports an easing once the projection clears the margin", () => {
    expect(observeAll(reading("will_exhaust", 120), reading("tight", 94), reading("on_track", 86), reading("on_track", 84))).toEqual([
      "will_exhaust → tight",
      "tight → on_track",
    ])
  })

  test("falls back to the raw verdict without a projection", () => {
    expect(observeAll(reading("tight"), reading("on_track"))).toEqual(["tight → on_track"])
  })
})

describe("warningTracker", () => {
  const warned = (warning?: string | null) => {
    const b = body()
    b.upstreams.claude!.warning = warning
    return b
  }
  const observeAll = (...readings: QuotaBody[]) => {
    const tracker = warningTracker()
    let ticket = 0
    return readings.flatMap((r) => tracker.observe(++ticket, r).map((w) => `${w.upstream}: ${w.text}`))
  }

  test("announces each distinct warning once", () => {
    expect(observeAll(warned(WARNING), warned(WARNING), warned(WARNING))).toEqual([`claude: ${WARNING}`])
  })

  test("announces a changed warning, but not one that comes back unchanged", () => {
    const expired = WARNING.replace("expires", "expired")
    expect(observeAll(warned(WARNING), warned(expired), warned(), warned(WARNING), warned(expired))).toEqual([
      `claude: ${WARNING}`,
      `claude: ${expired}`,
    ])
  })

  test("drops a reading older than the last one observed", () => {
    const tracker = warningTracker()
    expect(tracker.observe(2, warned(WARNING))).toHaveLength(1)
    expect(tracker.observe(1, warned(WARNING.replace("expires", "expired")))).toEqual([])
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

  test("renders an Upstream's warning after its name and before its last error", () => {
    const b = body()
    b.upstreams.claude!.warning = WARNING
    b.upstreams.claude!.last_error = "boom"
    expect(renderQuota({ body: b, fresh: true }, NOW)).toContain(`claude\n  warning: ${WARNING}\n  last error: boom\n`)
  })

  test("says when an Upstream has no readings yet", () => {
    const text = renderQuota({ body: { upstreams: { claude: { last_error: "boom", windows: {} } } }, fresh: true }, NOW)
    expect(text).not.toContain("seeded")
    expect(text).toBe("claude\n  last error: boom\n  no readings yet")
  })
})
