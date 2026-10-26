import { describe, expect, test } from "bun:test"
import type { QuotaWindow } from "./quota.js"
import { formatCount, formatSpan, meter, pacing } from "./quota-chart.js"

const window = (fields: Partial<QuotaWindow>): QuotaWindow => ({
  utilization: 0,
  resets_at: null,
  fetched_at: "2026-09-27T12:00:00Z",
  stale: false,
  projected_exhaustion: null,
  verdict: null,
  confidence: null,
  ...fields,
})

const draw = (w: QuotaWindow) => meter(w, 20).map((s) => `${s.kind}:${s.text}`)

describe("meter", () => {
  test("ahead of pace, the gap from pace to utilization is a deficit", () => {
    expect(draw(window({ utilization: 73, elapsed_fraction: 0.594 }))).toEqual(["used:████████████", "deficit:▓▓▓", "empty:░░░░░"])
  })

  test("behind pace, the gap from utilization to pace is a reserve", () => {
    expect(draw(window({ utilization: 20, elapsed_fraction: 0.5 }))).toEqual(["used:████", "reserve:▒▒▒▒▒▒", "empty:░░░░░░░░░░"])
  })

  test("on pace or without pacing it is just used and empty", () => {
    expect(draw(window({ utilization: 85, elapsed_fraction: 0.8649 }))).toEqual(["used:█████████████████", "empty:░░░"])
    expect(draw(window({ utilization: 8 }))).toEqual(["used:██", "empty:░░░░░░░░░░░░░░░░░░"])
    expect(draw(window({ utilization: 100 }))).toEqual(["used:████████████████████"])
  })
})

test("pacing compares utilization with an even burn", () => {
  expect(pacing(window({ utilization: 73, elapsed_fraction: 0.594 }))).toMatchObject({ state: "deficit" })
  expect(pacing(window({ utilization: 20, elapsed_fraction: 0.5 }))).toEqual({ pacePercent: 50, points: -30, state: "reserve" })
  expect(pacing(window({ utilization: 50.5, elapsed_fraction: 0.5 }))).toMatchObject({ state: "on_pace" })
  expect(pacing(window({ utilization: 50 }))).toBeUndefined()
})

test("formats spans and counts compactly", () => {
  expect([9_000, 12 * 60_000, 126 * 60_000, (3 * 24 + 4) * 3_600_000].map(formatSpan)).toEqual(["9s", "12m", "2h 06m", "3d 4h"])
  expect([900, 4200, 84_000, 1_250_000, 507_414_315, 2.1e9].map(formatCount)).toEqual(["900", "4.2k", "84k", "1.3M", "507M", "2.1B"])
})
