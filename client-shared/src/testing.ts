/** Test helpers shared by the Client Plugins' suites. Not bundled into either plugin. */

import type { QuotaBody, UsageSummary } from "./quota.js"

export const QUOTA_RESETS = "2026-09-27T15:00:00Z"
export const QUOTA_NOW = new Date("2026-09-27T12:30:00Z")

/** A `GET /v1/quota` body with a Claude 5h window and a stale Go weekly window. */
export function quotaBody(
  verdicts: { claude5h?: string; goWeekly?: string } = {},
  extra: Partial<QuotaBody> = {},
): QuotaBody {
  return {
    upstreams: {
      claude: {
        last_error: null,
        windows: {
          "5h": {
            utilization: 42.5,
            resets_at: QUOTA_RESETS,
            fetched_at: "2026-09-27T12:29:00Z",
            stale: false,
            projected_exhaustion: "2026-09-27T14:00:00Z",
            verdict: verdicts.claude5h ?? "on_track",
            confidence: "high",
          },
        },
      },
      "opencode-go": {
        last_error: "opencode.ai: HTTP 502",
        windows: {
          weekly: {
            utilization: 10,
            resets_at: QUOTA_RESETS,
            fetched_at: "2026-09-27T11:00:00Z",
            stale: true,
            projected_exhaustion: null,
            verdict: verdicts.goWeekly ?? "on_track",
            confidence: "medium",
          },
        },
      },
    },
    ...extra,
  }
}

/** A stub Quota Service that records call order and can fail, hang or throttle refreshes. */
export function stubQuota() {
  const calls: string[] = []
  const state = {
    body: quotaBody(),
    fresh: true,
    refreshStatus: 200,
    down: false,
    hang: false,
    usage: undefined as UsageSummary | undefined,
  }
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname
      // The dialog's usage call runs beside the refresh, in no fixed order; tests watch the quota calls.
      if (path !== "/v1/usage/summary") calls.push(`${req.method} ${path}`)
      if (state.hang) await new Promise(() => {})
      if (state.down) return new Response("unavailable", { status: 503 })
      if (req.method === "POST" && path === "/v1/quota/refresh") {
        if (state.refreshStatus !== 200) return new Response("nope", { status: state.refreshStatus })
        return Response.json({ ...state.body, fresh: state.fresh })
      }
      if (req.method === "GET" && path === "/v1/quota") return Response.json(state.body)
      if (req.method === "GET" && path === "/v1/usage/summary") {
        return state.usage ? Response.json(state.usage) : new Response("unavailable", { status: 503 })
      }
      return new Response("not found", { status: 404 })
    },
  })
  return { url: `http://127.0.0.1:${server.port}`, calls, state, stop: () => server.stop(true) }
}

/** Retries `check` until it passes or the timeout runs out. */
export async function eventually<T>(check: () => T, timeoutMs = 2_000): Promise<T> {
  const end = Date.now() + timeoutMs
  for (;;) {
    try {
      return check()
    } catch (error) {
      if (Date.now() > end) throw error
      await Bun.sleep(10)
    }
  }
}
