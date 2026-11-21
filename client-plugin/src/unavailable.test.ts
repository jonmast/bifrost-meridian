import { expect, test } from "bun:test"
import { unavailableRetryDelayMs } from "./unavailable.js"

const unavailable = { status: 503 }

test("doubles from 15 s, holds at 5 min, and clamps earlier attempts to the first wait", () => {
  const waits = Array.from({ length: 11 }, (_, index) => unavailableRetryDelayMs(unavailable, index + 1, () => 0))
  expect(waits).toEqual([
    15_000, 15_000, 30_000, 60_000, 120_000, 240_000, 300_000, 300_000, 300_000, 300_000, 300_000,
  ])
})

test("cuts each wait by up to a quarter", () => {
  expect(unavailableRetryDelayMs(unavailable, 4, () => 0.999)).toBe(45_015)
})

test("leaves other statuses alone", () => {
  expect(unavailableRetryDelayMs({ status: 500 }, 2)).toBeUndefined()
  expect(unavailableRetryDelayMs({}, 2)).toBeUndefined()
})
