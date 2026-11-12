import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { RGBA } from "@opentui/core"
import { testRender } from "@opentui/solid"
import serverPlugin, { CLAUDE_PROVIDER_ID } from "./index.js"
import {
  eventually,
  liveQuotaBody,
  quotaBody as body,
  QUOTA_WARNING as WARNING,
  stubQuota,
  usageSummaryBody,
} from "@jonmast/bifrost-client-shared/testing"
import clientPluginTui, { QUOTA_COMMAND_ID } from "./tui.js"

spyOn(console, "warn").mockImplementation(() => {})

type Toast = { title?: string; message: string; variant?: string }

function fakeTui(options: Record<string, unknown>) {
  const toasts: Toast[] = []
  const dialogs: Array<() => unknown> = []
  const commands: any[] = []
  // The host's Keymap context only exists inside a mounted render; `setup`
  // runs outside it. Mirror that so calling `keymap.layer` from setup throws
  // the same "Keymap.Provider is missing" the real host does.
  let inSlotRender = false
  const color = (hex: string) => RGBA.fromHex(hex)
  const tone = (hex: string) => ({ base: color(hex), muted: color(hex) })
  const ctx = {
    options,
    theme: {
      text: {
        base: color("#ffffff"),
        muted: color("#888888"),
        action: { primary: { base: color("#00aaff") } },
        feedback: { success: tone("#00ff00"), warning: tone("#ffaa00"), error: tone("#ff0000") },
      },
      border: { base: color("#444444") },
    },
    data: { on: () => () => {} },
    keymap: {
      layer: (fn: () => { commands?: readonly any[] }) => {
        if (!inSlotRender) throw new Error("Keymap.Provider is missing")
        commands.push(...(fn().commands ?? []))
      },
    },
    ui: {
      toast: { show: (t: Toast) => void toasts.push(t) },
      dialog: { show: (render: () => unknown) => void dialogs.push(render), set: () => {} },
      // The host runs slot renders under the Keymap provider; the fake invokes
      // the `app` render immediately so `keymap.layer` runs as it does at
      // runtime. Other slots render JSX, which needs the host's renderer.
      slot: (claim: { append?: string; render: () => unknown }) => {
        if (claim.append !== "app") return () => {}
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
    dialogs,
    /** The last dialog, rendered as text. */
    shown: async () => {
      const render = dialogs.at(-1)
      if (!render) throw new Error("no dialog shown")
      const view = await testRender(render as any, { width: 120, height: 40 })
      cleanups.push(view.dispose)
      await view.renderOnce()
      return view.captureCharFrame()
    },
    run: async () => {
      const command = commands.find((c) => c.id === QUOTA_COMMAND_ID)
      if (!command) throw new Error("Quota command not registered")
      await command.run()
    },
  }
}

function stub() {
  const quota = stubQuota()
  quota.state.body = liveQuotaBody()
  return quota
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
    const quota = stub()
    cleanups.push(quota.stop)
    const tui = fakeTui({ quotaURL: quota.url, quotaPollMs: 0 })
    await startTui(tui)

    await tui.run()

    expect(quota.calls).toEqual(["POST /v1/quota/refresh"])
    expect(tui.dialogs).toHaveLength(1)
    const shown = await tui.shown()
    expect(shown).toContain("claude")
    expect(shown).toMatch(/5h +█{6}▓{3}░{11} +43% +● on track +resets in 2h 30m/)
    expect(shown).toContain("deficit 13% · runs out in 1h 30m · →112% at reset")
    expect(shown).toContain("opencode-go")
    expect(shown).toMatch(/weekly +█{2}░{18} +10%/)
    expect(shown).not.toContain("Not fresh")
    expect(shown).not.toContain("today")
  })

  test("shows stale, last error and not-fresh states", async () => {
    const quota = stub()
    quota.state.fresh = false
    cleanups.push(quota.stop)
    const tui = fakeTui({ quotaURL: quota.url, quotaPollMs: 0 })
    await startTui(tui)

    await tui.run()

    const shown = await tui.shown()
    expect(shown).toContain("Not fresh")
    expect(shown).toContain("last error: opencode.ai: HTTP 502")
    expect(shown).toMatch(/weekly .*\[stale\]/)
  })

  test("shows an Upstream's warning", async () => {
    const quota = stub()
    quota.state.body.upstreams.claude!.warning = WARNING
    cleanups.push(quota.stop)
    const tui = fakeTui({ quotaURL: quota.url, quotaPollMs: 0 })
    await startTui(tui)

    await tui.run()

    expect(await tui.shown()).toContain("warning: Claude login expires")
  })

  test("still shows the latest data when the refresh fails", async () => {
    const quota = stub()
    quota.state.refreshStatus = 500
    cleanups.push(quota.stop)
    const tui = fakeTui({ quotaURL: quota.url, quotaPollMs: 0 })
    await startTui(tui)

    await tui.run()

    expect(quota.calls).toEqual(["POST /v1/quota/refresh", "GET /v1/quota"])
    const shown = await tui.shown()
    expect(shown).toContain("Refresh failed (POST /v1/quota/refresh: HTTP 500)")
    expect(shown).toMatch(/5h .* 43%/)
  })

  test("reports a Quota Service that is down as an error, without throwing", async () => {
    const quota = stub()
    quota.state.down = true
    cleanups.push(quota.stop)
    const tui = fakeTui({ quotaURL: quota.url, quotaPollMs: 0 })
    await startTui(tui)

    await tui.run()

    expect(tui.dialogs).toHaveLength(0)
    expect(tui.toasts).toHaveLength(1)
    expect(tui.toasts[0]!.variant).toBe("error")
    expect(tui.toasts[0]!.message).toContain("Quota Service unavailable")
  })
})

test("adds today's traffic when the Quota Service has it", async () => {
  const quota = stub()
  cleanups.push(quota.stop)
  quota.state.usage = usageSummaryBody()
  const tui = fakeTui({ quotaURL: quota.url, quotaPollMs: 0 })
  await startTui(tui)

  await tui.run()

  const shown = await tui.shown()
  expect(shown).toMatch(/15k calls +35 failed +507M tokens +96% cache read +24 rpm +1\.4M tpm/)
  expect(shown).toMatch(/claude-opus-5-5 +█{20} 293M · 3k calls · 95% cache read/)
  expect(shown).toMatch(/deepseek-v4\.1-flash +█{10}░{10} 146M · 3k calls *$/m)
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

  test("toasts each new warning once", async () => {
    const quota = stubQuota()
    quota.state.body.upstreams.claude!.warning = WARNING
    cleanups.push(quota.stop)
    const tui = fakeTui({ quotaURL: quota.url, quotaPollMs: 20 })
    await startTui(tui)

    await eventually(() => expect(tui.toasts).toHaveLength(1))
    expect(tui.toasts[0]).toMatchObject({ title: "Quota", message: `claude: ${WARNING}`, variant: "warning" })

    // The unchanged warning holds: no further toasts.
    await Bun.sleep(100)
    expect(tui.toasts).toHaveLength(1)

    const expired = WARNING.replace("expires", "expired")
    quota.state.body = body()
    quota.state.body.upstreams.claude!.warning = expired
    await eventually(() => expect(tui.toasts).toHaveLength(2))
    expect(tui.toasts[1]!.message).toBe(`claude: ${expired}`)
  })

  test("the command's reading also fires the warning toast", async () => {
    const quota = stubQuota()
    cleanups.push(quota.stop)
    const tui = fakeTui({ quotaURL: quota.url, quotaPollMs: 0 })
    await startTui(tui)

    await tui.run()
    expect(tui.toasts).toHaveLength(0)

    quota.state.body = body()
    quota.state.body.upstreams.claude!.warning = WARNING
    await tui.run()
    expect(tui.toasts.map((t) => t.message)).toEqual([`claude: ${WARNING}`])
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
