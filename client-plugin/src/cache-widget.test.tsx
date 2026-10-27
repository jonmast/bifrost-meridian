import { afterEach, expect, test } from "bun:test"
import { RGBA } from "@opentui/core"
import { testRender } from "@opentui/solid"
import { registerCacheWidget } from "./cache-widget.js"

const min = 60_000
const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
})

/**
 * Sextant's `/v1/cache/{id}`: `ses_warm` hit 12 minutes ago at a 1h TTL,
 * `ses_miss` missed then as Expired; anything else is unknown.
 */
function stubSextant() {
  const calls: string[] = []
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const id = new URL(request.url).pathname.replace("/v1/cache/", "")
      calls.push(id)
      if (id !== "ses_warm" && id !== "ses_miss") return Response.json({}, { status: 404 })
      const ended = Date.now() - 12 * min
      const miss = id === "ses_miss" ? { classification: "miss", miss_cause: "expired" } : { classification: "hit" }
      return Response.json({
        cache_expiry: { expires_at: new Date(ended + 60 * min).toISOString(), ttl_seconds: 3600, ttl_source: "write", expired: false },
        last_request: { at: new Date(ended - 1000).toISOString(), ended_at: new Date(ended).toISOString(), cache_write_tokens: 84_000, ...miss },
      })
    },
  })
  cleanups.push(() => server.stop(true))
  return { url: `http://127.0.0.1:${server.port}`, calls }
}

type Message = { type: string; time: { created: number; completed?: number }; tokens?: { cache: { read: number; write: number } } }

/** `messages` are OpenCode's, per Session, as `data.session.message` lists them once synced. */
function fakeContext(messages: Record<string, Message[]>) {
  const claims: Array<{ append?: string; render: (input: any) => any }> = []
  let onStep: ((event: any) => void) | undefined
  const color = (hex: string) => RGBA.fromHex(hex)
  const ctx = {
    data: {
      on: (type: string, handler: (event: any) => void) => {
        if (type === "session.step.ended") onStep = handler
        return () => {}
      },
      session: { message: { sync: async () => {}, list: (sessionID: string) => messages[sessionID] ?? [] } },
    },
    theme: {
      text: {
        muted: color("#888888"),
        feedback: { success: { base: color("#00ff00") }, warning: { base: color("#ffaa00") }, error: { base: color("#ff0000") } },
      },
    },
    ui: { slot: (claim: any) => (claims.push(claim), () => {}) },
  }
  const step = (sessionID: string, cache = { read: 0, write: 0 }) =>
    onStep?.({ created: Date.now(), data: { sessionID, tokens: { input: 0, output: 0, reasoning: 0, cache } } })
  return { ctx: ctx as any, claims, step }
}

async function mount(
  quotaURL: string,
  sessionID?: string,
  opts: { messages?: Record<string, Message[]>; sextantLagMs?: number; width?: number; onClick?: () => void } = {},
) {
  const fake = fakeContext(opts.messages ?? {})
  cleanups.push(registerCacheWidget(fake.ctx, { quotaURL, timeoutMs: 2000, sextantLagMs: opts.sextantLagMs, onClick: opts.onClick }))
  const claim = fake.claims.find((c) => c.append === "prompt.footer.status")
  if (!claim) throw new Error("cache widget not in prompt.footer.status")
  const view = await testRender(() => claim.render({ sessionID, mode: "normal", showDetails: false }), {
    width: opts.width ?? 120,
    height: 1,
  })
  cleanups.push(view.dispose)
  return { ...fake, view }
}

type View = Awaited<ReturnType<typeof mount>>["view"]

/**
 * waitForFrame gives up after a fixed number of render passes, which a slow
 * runner can spend before the stub Sextant answers; retry until a deadline.
 */
async function waitFor(view: View, predicate: (frame: string) => boolean, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      return await view.waitForFrame(predicate)
    } catch (err) {
      if (Date.now() > deadline) throw err
      await Bun.sleep(10)
    }
  }
}

test("shows the viewed Session's time since its last request over Sextant's TTL", async () => {
  const { view, step } = await mount(stubSextant().url, "ses_warm")
  await waitFor(view, (frame) => /cache 1[12]m \d\ds \/ 1h/.test(frame))

  // A step that just ended restarts the count without waiting for Sextant.
  step("ses_warm")
  await waitFor(view, (frame) => /cache [01]s \/ 1h/.test(frame))
})

test("a Session Sextant doesn't know counts from its last step over an unknown period", async () => {
  const { view, step } = await mount(stubSextant().url, "ses_new")
  await waitFor(view, (frame) => frame.includes("cache —"))
  step("ses_new")
  await waitFor(view, (frame) => /cache [01]s \/ \?/.test(frame))
})

test("shows Sextant's Miss Cause, then a newer local miss without one, cleared by a hit", async () => {
  const { view, step } = await mount(stubSextant().url, "ses_miss")
  await waitFor(view, (frame) => /cache 1[12]m \d\ds \/ 1h · miss Expired 84k/.test(frame))

  step("ses_miss", { read: 0, write: 20_000 })
  await waitFor(view, (frame) => /cache [01]s \/ 1h/.test(frame) && !frame.includes("miss"))
  step("ses_miss", { read: 8000, write: 12_000 })
  await waitFor(view, (frame) => /cache [01]s \/ 1h · miss 12k/.test(frame))
  step("ses_miss", { read: 20_000, write: 100 })
  await waitFor(view, (frame) => /cache [01]s \/ 1h/.test(frame) && !frame.includes("miss"))
})

test("a Session shown before any step ended here starts from its newest message", async () => {
  const ended = Date.now() - 2 * min
  const assistant = (completed: number, read: number, write: number) => ({ type: "assistant", time: { created: completed, completed }, tokens: { cache: { read, write } } })
  const messages = { ses_new: [assistant(ended - min, 8000, 1000), assistant(ended, 4000, 12_000)] }
  const { view, step } = await mount(stubSextant().url, "ses_new", { messages })
  await waitFor(view, (frame) => /cache 2m \d\ds \/ \? · miss 12k/.test(frame))

  // The first step here is judged against that message.
  step("ses_new", { read: 15_000, write: 0 })
  await waitFor(view, (frame) => /cache [01]s \/ \? · miss 0/.test(frame))
})

test("an agent loop still refetches from Sextant while steps keep coming", async () => {
  const sextant = stubSextant()
  const { step } = await mount(sextant.url, "ses_warm", { sextantLagMs: 100 })
  for (let i = 0; i < 10; i++) {
    step("ses_warm")
    await Bun.sleep(40)
  }
  await Bun.sleep(150)
  // Once when shown, then at least every 100ms of the 400ms loop.
  expect(sextant.calls.length).toBeGreaterThanOrEqual(4)
})

test("trims to the terminal's width", async () => {
  const compact = await mount(stubSextant().url, "ses_miss", { width: 100 })
  await waitFor(compact.view, (frame) => /^1[12]m \d\ds \/ 1h · miss Expired\s*$/.test(frame.trim()))
  const minimal = await mount(stubSextant().url, "ses_miss", { width: 60 })
  await waitFor(minimal.view, (frame) => /^1[12]m · miss$/.test(frame.trim()))
})

test("a click runs onClick", async () => {
  let clicks = 0
  const { view } = await mount(stubSextant().url, "ses_warm", { onClick: () => clicks++ })
  await waitFor(view, (frame) => frame.includes("cache 1"))
  await view.mockMouse.click(2, 0)
  expect(clicks).toBe(1)
})

test("renders nothing outside a Session", async () => {
  const { view } = await mount(stubSextant().url)
  await view.renderOnce()
  expect(view.captureCharFrame().trim()).toBe("")
})
