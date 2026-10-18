import { describe, expect, test } from "bun:test"
import { REQUEST_ID_HEADER, requestIDFetch, withRequestID } from "./telemetry.js"

describe("withRequestID", () => {
  test("adds a fresh request ID per call and keeps the body and other headers", async () => {
    const request = new Request("http://gateway/v1/messages", {
      method: "POST",
      headers: { "x-api-key": "vk", [REQUEST_ID_HEADER]: "stale" },
      body: '{"model":"m"}',
    })
    const first = withRequestID(request.clone())
    const second = withRequestID(request.clone())

    expect(first.headers.get(REQUEST_ID_HEADER)).not.toBe("stale")
    expect(first.headers.get(REQUEST_ID_HEADER)).not.toBe(second.headers.get(REQUEST_ID_HEADER))
    expect(first.headers.get("x-api-key")).toBe("vk")
    expect(first.method).toBe("POST")
    expect(await first.text()).toBe('{"model":"m"}')
  })
})

describe("requestIDFetch", () => {
  test("stamps every call, keeping the caller's headers whether they come in init or a Request", async () => {
    const seen: Headers[] = []
    const fetch = requestIDFetch(async (input, init) => {
      seen.push(new Headers(init?.headers))
      return new Response(null, { status: 204 })
    })

    await fetch("http://gateway/v1/messages", { headers: { "x-api-key": "vk" } })
    await fetch(new Request("http://gateway/v1/messages", { headers: { "x-session-affinity": "ses_1" } }))

    expect(seen[0]!.get("x-api-key")).toBe("vk")
    expect(seen[1]!.get("x-session-affinity")).toBe("ses_1")
    const ids = seen.map((headers) => headers.get(REQUEST_ID_HEADER))
    expect(ids.every((id) => /^[0-9a-f-]{36}$/.test(id ?? ""))).toBe(true)
    expect(new Set(ids).size).toBe(2)
  })
})
