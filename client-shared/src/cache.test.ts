import { afterEach, describe, expect, test } from "bun:test"
import { cacheWidget, getSessionCache, type SessionCache } from "./cache.js"

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
})

const ENDED = Date.parse("2026-10-18T12:00:00Z")
const min = 60_000

function sessionCache(ttl: { seconds: number; source: string }, endedAt = ENDED): SessionCache {
  return {
    cache_expiry: {
      expires_at: ttl.seconds ? new Date(endedAt + ttl.seconds * 1000).toISOString() : null,
      ttl_seconds: ttl.seconds,
      ttl_source: ttl.source,
      expired: false,
    },
    last_request: {
      at: new Date(endedAt - 2000).toISOString(),
      ended_at: new Date(endedAt).toISOString(),
      classification: "hit",
      cache_write_tokens: 0,
    },
  }
}

const hour = sessionCache({ seconds: 3600, source: "write" })

describe("cacheWidget", () => {
  test("counts up from the last request over its TTL, Warm then Cooling then Cold", () => {
    expect(cacheWidget({ cache: hour, now: ENDED + 12 * min + 4000 })).toEqual({ state: "warm", text: "cache 12m 04s / 1h" })
    expect(cacheWidget({ cache: hour, now: ENDED + 54 * min - 1000 })).toMatchObject({ state: "warm" })
    expect(cacheWidget({ cache: hour, now: ENDED + 55 * min + 10_000 })).toEqual({ state: "cooling", text: "cache 55m 10s / 1h" })
    expect(cacheWidget({ cache: hour, now: ENDED + 67 * min })).toEqual({ state: "cold", text: "cache 1h 07m / 1h" })
    const fiveMin = sessionCache({ seconds: 300, source: "inherited" })
    expect(cacheWidget({ cache: fiveMin, now: ENDED + 4 * min + 31_000 })).toEqual({ state: "cooling", text: "cache 4m 31s / 5m" })
    expect(cacheWidget({ cache: fiveMin, now: ENDED + 9000 })).toEqual({ state: "warm", text: "cache 9s / 5m" })
  })

  test("a step that ended after Sextant's newest request restarts the count at its TTL", () => {
    expect(cacheWidget({ cache: hour, lastEndMs: ENDED + 70 * min, now: ENDED + 71 * min })).toEqual({
      state: "warm",
      text: "cache 1m 00s / 1h",
    })
    // An older local step doesn't move it back.
    expect(cacheWidget({ cache: hour, lastEndMs: ENDED - min, now: ENDED + min })).toMatchObject({ text: "cache 1m 00s / 1h" })
  })

  test("without a known TTL the count still runs over an unknown period", () => {
    const now = ENDED + 3 * min + 20_000
    const unknown = { state: "unknown", text: "cache 3m 20s / ?" }
    expect(cacheWidget({ cache: sessionCache({ seconds: 0, source: "unknown" }), now })).toEqual(unknown)
    // Sextant unreachable, or it doesn't know the Session yet.
    expect(cacheWidget({ lastEndMs: ENDED, now })).toEqual(unknown)
    expect(cacheWidget({ cache: null, lastEndMs: ENDED, now })).toEqual(unknown)
    // The newest request Sextant saw used no cache, but a later one may have.
    expect(cacheWidget({ cache: sessionCache({ seconds: 0, source: "none" }), lastEndMs: ENDED + 1000, now })).toMatchObject({
      state: "unknown",
    })
  })

  test("a Session whose newest request used no cache, or with no request yet, shows none", () => {
    expect(cacheWidget({ cache: sessionCache({ seconds: 0, source: "none" }), now: ENDED + min })).toEqual({
      state: "none",
      text: "cache —",
    })
    expect(cacheWidget({ now: ENDED })).toEqual({ state: "none", text: "cache —" })
  })
})

describe("getSessionCache", () => {
  test("reads /v1/cache/{id}, null for a Session Sextant doesn't know", async () => {
    const calls: string[] = []
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname
        calls.push(path)
        if (path === "/v1/cache/ses_a%2Fb") return Response.json(hour)
        if (path === "/v1/cache/ses_down") return new Response("down", { status: 503 })
        return Response.json({ error: "no requests" }, { status: 404 })
      },
    })
    cleanups.push(() => server.stop(true))
    const quotaURL = `http://127.0.0.1:${server.port}`

    expect(await getSessionCache({ quotaURL, sessionID: "ses_a/b", timeoutMs: 2000 })).toEqual(hour)
    expect(await getSessionCache({ quotaURL, sessionID: "ses_nope", timeoutMs: 2000 })).toBeNull()
    await expect(getSessionCache({ quotaURL, sessionID: "ses_down", timeoutMs: 2000 })).rejects.toThrow("HTTP 503")
    expect(calls).toEqual(["/v1/cache/ses_a%2Fb", "/v1/cache/ses_nope", "/v1/cache/ses_down"])
  })
})
