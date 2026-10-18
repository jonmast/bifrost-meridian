import { describe, expect, test } from "bun:test"
import type { ProviderStreams } from "@earendil-works/pi-ai"
import { withRequestHeaders, withRequestIDs, withRequestPayload } from "./models.js"

/** Builds a fake `ProviderStreams` whose stream/streamSimple capture the options they receive. */
function fakeStreams(capture: { stream?: unknown; streamSimple?: unknown }): ProviderStreams {
  return {
    stream: capture.stream ??
      ((_model, _context, _options) => {
        throw new Error("stream was not expected")
      }),
    streamSimple: capture.streamSimple ??
      ((_model, _context, _options) => {
        throw new Error("streamSimple was not expected")
      }),
  } as ProviderStreams
}

describe("withRequestHeaders", () => {
  test("applies headers on both stream and streamSimple", () => {
    const calls: Array<{ path: string; headers: Record<string, string> | undefined }> = []
    const streams = fakeStreams({
      stream: (_m, _c, options) => {
        calls.push({ path: "stream", headers: options?.headers as Record<string, string> | undefined })
        return {} as never
      },
      streamSimple: (_m, _c, options) => {
        calls.push({ path: "streamSimple", headers: options?.headers as Record<string, string> | undefined })
        return {} as never
      },
    })
    const wrapped = withRequestHeaders(streams, () => ({ "x-meridian-agent": "pi" }))
    wrapped.stream({} as never, {} as never, { headers: { existing: "x" } })
    wrapped.streamSimple({} as never, {} as never, { headers: undefined })
    expect(calls).toEqual([
      { path: "stream", headers: { "x-meridian-agent": "pi" } },
      { path: "streamSimple", headers: { "x-meridian-agent": "pi" } },
    ])
  })
})

describe("withRequestIDs", () => {
  test("gives each fetch a request ID of its own, so a retry isn't logged under its first attempt's", async () => {
    const ids: Array<string | null> = []
    const streams = fakeStreams({
      // Stands in for pi-ai retrying: two fetches for one stream call.
      stream: async (_m, _c, options) => {
        await options!.fetch!("http://gateway/v1/messages")
        await options!.fetch!("http://gateway/v1/messages")
      },
    })
    const callerFetch = async (_input: unknown, init?: RequestInit) => {
      ids.push(new Headers(init?.headers).get("x-request-id"))
      return new Response(null, { status: 204 })
    }
    await withRequestIDs(streams).stream({} as never, {} as never, { fetch: callerFetch as never })
    expect(ids).toHaveLength(2)
    expect(ids[0]).not.toBeNull()
    expect(ids[0]).not.toBe(ids[1])
  })
})

describe("withRequestPayload", () => {
  /** Captures the `onPayload` the wrapper hands to the underlying stream. */
  function captureStreamOnPayload(wrapped: ProviderStreams): (p: Record<string, unknown>) => Promise<unknown> {
    let captured: unknown
    const capturing: ProviderStreams = {
      stream: (_m, _c, options) => {
        captured = options?.onPayload
        return {} as never
      },
      streamSimple: () => {
        throw new Error("not used")
      },
    } as ProviderStreams
    const w = withRequestPayload(capturing, wrapped === capturing ? () => ({} as never) : (p) => p)
    void w
    void wrapped
    // The capture happens through a real fakeStreams call below; this is a
    // placeholder kept for symmetry.
    return captured as never
  }

  test("applies the payload transform on stream and streamSimple", async () => {
    const onPayload: Array<((p: Record<string, unknown>) => Promise<unknown>) | undefined> = []
    const streams = fakeStreams({
      stream: (_m, _c, options) => {
        onPayload[0] = options?.onPayload as never
        return {} as never
      },
      streamSimple: (_m, _c, options) => {
        onPayload[1] = options?.onPayload as never
        return {} as never
      },
    })
    const wrapped = withRequestPayload(streams, (params) => ({ ...params, output_config: { effort: "low" } }))
    wrapped.stream({} as never, {} as never, {})
    wrapped.streamSimple({} as never, {} as never, {})
    expect(onPayload).toHaveLength(2)
    for (const hook of onPayload) {
      const out = await hook!({ messages: [] })
      expect(out).toEqual({ messages: [], output_config: { effort: "low" } })
    }
    void captureStreamOnPayload
  })

  test("composes a caller's onPayload on top of the fixed body", async () => {
    let captured: ((p: Record<string, unknown>) => Promise<unknown>) | undefined
    const streams: ProviderStreams = {
      stream: (_m, _c, options) => {
        captured = options?.onPayload as never
        return {} as never
      },
      streamSimple: () => ({}) as never,
    } as ProviderStreams
    const wrapped = withRequestPayload(streams, (params) => {
      const output = { ...(params.output_config as Record<string, unknown> | undefined) }
      output.effort = "low"
      return { ...params, output_config: output }
    })
    wrapped.stream({} as never, {} as never, {
      onPayload: (params: Record<string, unknown>) => ({ ...params, extra: "tag" }),
    })
    const out = (await captured!({ messages: [], output_config: { effort: "high" } })) as Record<string, unknown>
    expect(out).toEqual({ messages: [], output_config: { effort: "low" }, extra: "tag" })
  })

  test("the caller's onPayload returning undefined still uses the fixed body", async () => {
    let captured: ((p: Record<string, unknown>) => Promise<unknown>) | undefined
    const streams: ProviderStreams = {
      stream: (_m, _c, options) => {
        captured = options?.onPayload as never
        return {} as never
      },
      streamSimple: () => ({}) as never,
    } as ProviderStreams
    const wrapped = withRequestPayload(streams, (params) => ({ ...params, output_config: { effort: "low" } }))
    wrapped.stream({} as never, {} as never, {
      onPayload: () => undefined as unknown as Record<string, unknown>,
    })
    const out = (await captured!({ messages: [] })) as Record<string, unknown>
    expect(out).toEqual({ messages: [], output_config: { effort: "low" } })
  })

  test("passes through when the caller has no onPayload", async () => {
    let captured: ((p: Record<string, unknown>) => Promise<unknown>) | undefined
    const streams: ProviderStreams = {
      stream: (_m, _c, options) => {
        captured = options?.onPayload as never
        return {} as never
      },
      streamSimple: () => ({}) as never,
    } as ProviderStreams
    const wrapped = withRequestPayload(streams, (params) => ({ ...params, output_config: { effort: "low" } }))
    wrapped.stream({} as never, {} as never, {})
    const out = (await captured!({ messages: [] })) as Record<string, unknown>
    expect(out).toEqual({ messages: [], output_config: { effort: "low" } })
  })
})
