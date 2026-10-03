import { afterEach, describe, expect, spyOn, test } from "bun:test"
import serverPlugin, { CLAUDE_PROVIDER_ID } from "./index.js"
import { renderQuota, type QuotaBody } from "./quota.js"
import clientPluginTui, { QUOTA_COMMAND_ID } from "./tui.js"

spyOn(console, "warn").mockImplementation(() => {})

const RESETS = "2026-09-27T15:00:00Z"
const NOW = new Date("2026-09-27T12:30:00Z")

function body(verdicts: { claude5h?: string; goWeekly?: string } = {}, extra: Partial<QuotaBody> = {}): QuotaBody {
  return {
    upstreams: {
      claude: {
        last_error: null,
        windows: {
          "5h": {
            utilization: 42.5,
            resets_at: RESETS,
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
            resets_at: RESETS,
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
function stubQuota() {
  const calls: string[] = []
  const state = {
    body: body(),
    fresh: true,
    refreshStatus: 200,
    down: false,
    hang: false,
  }
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname
      calls.push(`${req.method} ${path}`)
      if (state.hang) await new Promise(() => {})
      if (state.down) return new Response("unavailable", { status: 503 })
      if (req.method === "POST" && path === "/v1/quota/refresh") {
        if (state.refreshStatus !== 200) return new Response("nope", { status: state.refreshStatus })
        return Response.json({ ...state.body, fresh: state.fresh })
      }
      if (req.method === "GET" && path === "/v1/quota") return Response.json(state.body)
      return new Response("not found", { status: 404 })
    },
  })
  return { url: `http://127.0.0.1:${server.port}`, calls, state, stop: () => server.stop(true) }
}

type Toast = { title?: string; message: string; variant?: string }

function fakeTui(options: Record<string, unknown>) {
  const toasts: Toast[] = []
  const alerts: Array<{ title: string; message: string }> = []
  const commands: any[] = []
  // The host's Keymap context only exists inside a mounted render; `setup`
  // runs outside it. Mirror that so calling `keymap.layer` from setup throws
  // the same "Keymap.Provider is missing" the real host does.
  let inSlotRender = false
  const ctx = {
    options,
    keymap: {
      layer: (fn: () => { commands?: readonly any[] }) => {
        if (!inSlotRender) throw new Error("Keymap.Provider is missing")
        commands.push(...(fn().commands ?? []))
      },
    },
    ui: {
      toast: { show: (t: Toast) => void toasts.push(t) },
      dialog: { alert: async (a: { title: string; message: string }) => void alerts.push(a) },
      // The host runs slot renders under the Keymap provider; the fake invokes
      // the render immediately so `keymap.layer` runs as it does at runtime.
      slot: (claim: { render: () => unknown }) => {
        inSlotRender = true
        try {
          claim.render()
        } finally {
          inSlotRender = false
        }
        return () => {}
      },
    },
  }
  return {
    ctx,
    toasts,
    alerts,
    run: async () => {
      const command = commands.find((c) => c.id === QUOTA_COMMAND_ID)
      if (!command) throw new Error("Quota command not registered")
      await command.run()
    },
  }
}

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
})

async function startTui(tui: ReturnType<typeof fakeTui>) {
  const cleanup = await clientPluginTui.setup(tui.ctx as any)
  if (cleanup) cleanups.push(cleanup)
}

describe("Quota command", () => {
  test("registers /quota and shows the refreshed reading", async () => {
    const quota = stubQuota()
    cleanups.push(quota.stop)
    const tui = fakeTui({ quotaURL: quota.url, quotaPollMs: 0 })
    await startTui(tui)

    await tui.run()

    expect(quota.calls).toEqual(["POST /v1/quota/refresh"])
    expect(tui.alerts).toHaveLength(1)
    const shown = tui.alerts[0]!.message
    expect(shown).toContain("claude")
    expect(shown).toContain("5h: 42.5%")
    expect(shown).toContain("opencode-go")
    expect(shown).toContain("weekly: 10%")
    expect(shown).not.toContain("Not fresh")
  })

  test("shows stale, last error and not-fresh states", async () => {
    const quota = stubQuota()
    quota.state.fresh = false
    cleanups.push(quota.stop)
    const tui = fakeTui({ quotaURL: quota.url, quotaPollMs: 0 })
    await startTui(tui)

    await tui.run()

    const shown = tui.alerts[0]!.message
    expect(shown).toContain("Not fresh")
    expect(shown).toContain("last error: opencode.ai: HTTP 502")
    expect(shown).toMatch(/weekly: .*\[stale\]$/m)
    expect(shown).toMatch(/5h: .*on_track \(high confidence\)/)
  })

  test("still shows the latest data when the refresh fails", async () => {
    const quota = stubQuota()
    quota.state.refreshStatus = 500
    cleanups.push(quota.stop)
    const tui = fakeTui({ quotaURL: quota.url, quotaPollMs: 0 })
    await startTui(tui)

    await tui.run()

    expect(quota.calls).toEqual(["POST /v1/quota/refresh", "GET /v1/quota"])
    expect(tui.alerts[0]!.message).toContain("Refresh failed (POST /v1/quota/refresh: HTTP 500)")
    expect(tui.alerts[0]!.message).toContain("5h: 42.5%")
  })

  test("reports a Quota Service that is down as an error, without throwing", async () => {
    const quota = stubQuota()
    quota.state.down = true
    cleanups.push(quota.stop)
    const tui = fakeTui({ quotaURL: quota.url, quotaPollMs: 0 })
    await startTui(tui)

    await tui.run()

    expect(tui.alerts).toHaveLength(0)
    expect(tui.toasts).toHaveLength(1)
    expect(tui.toasts[0]!.variant).toBe("error")
    expect(tui.toasts[0]!.message).toContain("Quota Service unavailable")
  })
})

describe("verdict-change toast", () => {
  test("fires only when a window's verdict changes", async () => {
    const quota = stubQuota()
    cleanups.push(quota.stop)
    const tui = fakeTui({ quotaURL: quota.url, quotaPollMs: 20 })
    await startTui(tui)

    // Several unchanged readings: no toast.
    await Bun.sleep(100)
    expect(tui.toasts).toHaveLength(0)

    quota.state.body = body({ claude5h: "tight" })
    await eventually(() => expect(tui.toasts).toHaveLength(1))
    expect(tui.toasts[0]!.message).toBe("claude 5h: on_track → tight")
    expect(tui.toasts[0]!.variant).toBe("warning")

    quota.state.body = body({ claude5h: "will_exhaust" })
    await eventually(() => expect(tui.toasts).toHaveLength(2))
    expect(tui.toasts[1]!.variant).toBe("error")

    // The new verdict holds: no further toasts.
    await Bun.sleep(100)
    expect(tui.toasts).toHaveLength(2)
  })

  test("the command's reading also counts as the last seen verdict", async () => {
    const quota = stubQuota()
    cleanups.push(quota.stop)
    const tui = fakeTui({ quotaURL: quota.url, quotaPollMs: 0 })
    await startTui(tui)

    await tui.run()
    await tui.run()
    expect(tui.toasts).toHaveLength(0)

    quota.state.body = body({ goWeekly: "will_exhaust" })
    await tui.run()
    expect(tui.toasts.map((t) => t.message)).toEqual(["opencode-go weekly: on_track → will_exhaust"])
  })
})

describe("request path", () => {
  test("chat request hooks don't wait on a hung Quota Service", async () => {
    const quota = stubQuota()
    quota.state.hang = true
    cleanups.push(quota.stop)
    const tui = fakeTui({ quotaURL: quota.url, quotaPollMs: 10, quotaTimeoutMs: 60_000 })
    await startTui(tui)
    const pending = tui.run()
    await eventually(() => expect(quota.calls.length).toBeGreaterThan(0))

    const hooks: Array<{ name: string; callback: (input: any) => unknown }> = []
    const ctx = {
      options: { gatewayURL: "http://127.0.0.1:9", quotaURL: quota.url, refreshMs: 0, coldWaitMs: 0 },
      storage: { get: async () => undefined, set: async () => {} },
      integration: {
        transform: async () => ({ dispose: async () => {} }),
        connection: { active: async () => undefined, resolve: async () => undefined },
      },
      provider: { transform: async () => ({ dispose: async () => {} }), reload: async () => {} },
      agent: {
        get: async ({ agentID }: { agentID: string }) => ({
          data: { id: agentID, mode: "primary", hidden: false },
        }),
      },
      session: {
        hook: async (name: string, callback: (input: any) => unknown) => {
          hooks.push({ name, callback })
          return { dispose: async () => {} }
        },
      },
    }
    const cleanup = await serverPlugin.setup(ctx as any)
    if (cleanup) cleanups.push(cleanup)

    const request = {
      sessionID: "ses_1",
      agent: "build",
      model: { id: "m", providerID: CLAUDE_PROVIDER_ID },
      kind: "primary",
      headers: {} as Record<string, string>,
    }
    const started = performance.now()
    for (const hook of hooks) if (hook.name === "model.request") await hook.callback(request)
    expect(performance.now() - started).toBeLessThan(500)
    expect(request.headers["x-opencode-session"]).toBe("ses_1")
    quota.stop()
    await pending
    expect(tui.toasts.at(-1)?.variant).toBe("error")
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

async function eventually(check: () => void, timeoutMs = 2_000) {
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
