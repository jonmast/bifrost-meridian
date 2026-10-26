import { afterEach, describe, expect, test } from "bun:test"
import { cacheView, getSessionCache, newestStep, stepMissed, type MissCause, type SessionCache, type TTLSource } from "./cache.js"

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
})

const ENDED = Date.parse("2026-10-18T12:00:00Z")
const min = 60_000

function sessionCache(ttl: { seconds: number; source: TTLSource }, endedAt = ENDED): SessionCache {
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

describe("cacheView", () => {
  test("counts up from the last request over its TTL, Warm then Cooling then Cold", () => {
    expect(cacheView({ cache: hour, now: ENDED + 12 * min + 4000 })).toEqual({ state: "warm", text: "cache 12m 04s / 1h" })
    expect(cacheView({ cache: hour, now: ENDED + 54 * min - 1000 })).toMatchObject({ state: "warm" })
    expect(cacheView({ cache: hour, now: ENDED + 55 * min + 10_000 })).toEqual({ state: "cooling", text: "cache 55m 10s / 1h" })
    expect(cacheView({ cache: hour, now: ENDED + 67 * min })).toEqual({ state: "cold", text: "cache 1h 07m / 1h" })
    const fiveMin = sessionCache({ seconds: 300, source: "inherited" })
    expect(cacheView({ cache: fiveMin, now: ENDED + 4 * min + 31_000 })).toEqual({ state: "cooling", text: "cache 4m 31s / 5m" })
    expect(cacheView({ cache: fiveMin, now: ENDED + 9000 })).toEqual({ state: "warm", text: "cache 9s / 5m" })
  })

  test("a step that ended after Sextant's newest request restarts the count at its TTL", () => {
    expect(cacheView({ cache: hour, step: { endMs: ENDED + 70 * min, written: 0 }, now: ENDED + 71 * min })).toEqual({
      state: "warm",
      text: "cache 1m 00s / 1h",
    })
    // An older local step doesn't move it back.
    expect(cacheView({ cache: hour, step: { endMs: ENDED - min, written: 0 }, now: ENDED + min })).toMatchObject({ text: "cache 1m 00s / 1h" })
  })

  test("without a known TTL the count still runs over an unknown period", () => {
    const now = ENDED + 3 * min + 20_000
    const unknown = { state: "unknown", text: "cache 3m 20s / ?" }
    expect(cacheView({ cache: sessionCache({ seconds: 0, source: "unknown" }), now })).toEqual(unknown)
    // Sextant unreachable, or it doesn't know the Session yet.
    expect(cacheView({ step: { endMs: ENDED, written: 0 }, now })).toEqual(unknown)
    expect(cacheView({ cache: null, step: { endMs: ENDED, written: 0 }, now })).toEqual(unknown)
    // Its newest request used no cache: not a Claude Session.
    expect(cacheView({ cache: sessionCache({ seconds: 0, source: "none" }), now })).toEqual(unknown)
  })

  test("a Session with no request yet shows none", () => {
    expect(cacheView({ now: ENDED })).toEqual({ state: "none", text: "cache —" })
    expect(cacheView({ cache: null, now: ENDED })).toEqual({ state: "none", text: "cache —" })
  })
})

describe("newestStep", () => {
  const assistant = (completed: number | undefined, read: number, write: number) => ({
    type: "assistant",
    time: { created: 0, completed },
    tokens: { cache: { read, write } },
  })

  test("is the newest completed assistant message, judged against the one before it", () => {
    const messages = [
      assistant(ENDED + 2000, 8999, 12_000),
      { type: "user", time: { created: 0 } },
      assistant(ENDED, 8000, 1000),
      // Still streaming.
      assistant(undefined, 0, 0),
    ]
    expect(newestStep(messages)).toEqual({
      step: { endMs: ENDED + 2000, missed: true, written: 12_000 },
      tokens: { read: 8999, write: 12_000 },
    })
    expect(newestStep([assistant(ENDED, 8000, 1000)])?.step).toEqual({ endMs: ENDED, missed: undefined, written: 1000 })
    expect(newestStep([{ type: "user", time: { created: 0 } }])).toBeUndefined()
  })
})

describe("stepMissed", () => {
  test("a step misses when it reads less than the previous step left in the cache", () => {
    expect(stepMissed({ read: 8000, write: 2000 }, { read: 10_000, write: 500 })).toBe(false)
    expect(stepMissed({ read: 8000, write: 2000 }, { read: 9999, write: 12_000 })).toBe(true)
  })
})

describe("cacheView's miss indicator", () => {
  const missed = (cause?: MissCause, written = 84_000): SessionCache => {
    const cache = sessionCache({ seconds: 3600, source: "write" })
    return { ...cache, last_request: { ...cache.last_request, classification: "miss", miss_cause: cause, cache_write_tokens: written } }
  }
  const now = ENDED + 2 * min + 10_000

  test("shows Sextant's Miss Cause and the tokens re-written for its newest request", () => {
    expect(cacheView({ cache: missed("expired"), now })).toEqual({
      state: "warm",
      text: "cache 2m 10s / 1h",
      miss: "miss Expired 84k",
    })
    expect(cacheView({ cache: missed("model_switch", 1_250_000), now }).miss).toBe("miss Model switch 1.3M")
    expect(cacheView({ cache: missed("compaction", 4200), now }).miss).toBe("miss Compaction 4.2k")
    expect(cacheView({ cache: missed(undefined, 900), now }).miss).toBe("miss 900")
    // The same request seen locally, its end a little apart on another clock.
    const step = { endMs: ENDED + 3000, missed: true, written: 84_000 }
    expect(cacheView({ cache: missed("expired"), step, now }).miss).toBe("miss Expired 84k")
  })

  test("a step Sextant hasn't copied yet shows a local miss without its cause, and a local hit clears it", () => {
    const later = ENDED + 60_000
    expect(cacheView({ cache: missed("expired"), step: { endMs: later, missed: true, written: 5000 }, now })).toMatchObject({
      text: "cache 1m 10s / 1h",
      miss: "miss 5k",
    })
    expect(cacheView({ cache: missed("expired"), step: { endMs: later, missed: false, written: 0 }, now }).miss).toBeUndefined()
    // Without a previous step to compare, a newer step says nothing either way.
    expect(cacheView({ cache: missed("expired"), step: { endMs: later, written: 0 }, now }).miss).toBeUndefined()
    expect(cacheView({ step: { endMs: later, missed: true, written: 12_000 }, now }).miss).toBe("miss 12k")
  })

  test("a hit has no indicator", () => {
    expect(cacheView({ cache: hour, now }).miss).toBeUndefined()
  })
})

describe("cacheView's detail levels", () => {
  const missed = (cause?: MissCause): SessionCache => {
    const cache = sessionCache({ seconds: 3600, source: "write" })
    return { ...cache, last_request: { ...cache.last_request, classification: "miss", miss_cause: cause, cache_write_tokens: 84_000 } }
  }
  const now = ENDED + 12 * min + 4000

  test("compact drops the label and the miss's tokens, unless it has no cause", () => {
    expect(cacheView({ cache: missed("expired"), now, detail: "compact" })).toEqual({ state: "warm", text: "12m 04s / 1h", miss: "miss Expired" })
    expect(cacheView({ cache: missed(undefined), now, detail: "compact" }).miss).toBe("miss 84k")
    expect(cacheView({ step: { endMs: ENDED, written: 0 }, now, detail: "compact" }).text).toBe("12m 04s / ?")
    expect(cacheView({ now, detail: "compact" }).text).toBe("cache —")
  })

  test("minimal keeps the elapsed time's largest unit and a bare miss", () => {
    expect(cacheView({ cache: missed("expired"), now, detail: "minimal" })).toEqual({ state: "warm", text: "12m", miss: "miss" })
    expect(cacheView({ cache: hour, now: ENDED + 67 * min, detail: "minimal" })).toEqual({ state: "cold", text: "1h" })
    expect(cacheView({ step: { endMs: ENDED, written: 0 }, now: ENDED + 9000, detail: "minimal" }).text).toBe("9s")
    expect(cacheView({ now, detail: "minimal" }).text).toBe("—")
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
