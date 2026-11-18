import { afterEach, expect, test } from "bun:test"
import { RGBA } from "@opentui/core"
import { testRender } from "@opentui/solid"
import { createStore } from "solid-js/store"
import { ADVISOR_METADATA_KEY } from "./advisor.js"
import { advisorFeature } from "./advisor-tui.js"
import { CLAUDE_PROVIDER_ID, GO_PROVIDER_ID } from "./catalog.js"

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
})

type Session = { id: string; parentID?: string; metadata?: Record<string, unknown> }

/** A TUI host whose Sessions live in a store, as OpenCode's synced data does. */
function fakeContext(input: { options?: Record<string, unknown>; sessions: Session[]; route?: string; providerID?: string }) {
  const [sessions, setSessions] = createStore<Record<string, Session>>(
    Object.fromEntries(input.sessions.map((session) => [session.id, session])),
  )
  const [model, setModel] = createStore({ providerID: input.providerID ?? CLAUDE_PROVIDER_ID, modelID: "claude-sonnet-5-5" })
  /** Sessions the server has but the TUI hasn't synced. */
  const unsynced = new Map<string, Session>()
  const claims: Array<{ append?: string; render: (input: any) => any }> = []
  const toasts: Array<{ message: string; variant?: string }> = []
  const updates: Array<{ sessionID: string; metadata: Record<string, unknown> }> = []
  const ctx = {
    options: { advisorModel: "claude-opus-5-5", ...input.options },
    client: {
      session: {
        get: async ({ sessionID }: { sessionID: string }) => {
          const session = unsynced.get(sessionID)
          if (!session) throw new Error(`session ${sessionID} not found`)
          return session
        },
        update: async (update: { sessionID: string; metadata: Record<string, unknown> }) => {
          updates.push(update)
          setSessions(update.sessionID, "metadata", update.metadata)
        },
      },
    },
    data: { session: { get: (sessionID: string) => sessions[sessionID] } },
    theme: { text: { muted: RGBA.fromHex("#888888") } },
    ui: {
      slot: (claim: any) => (claims.push(claim), () => {}),
      toast: { show: (toast: { message: string; variant?: string }) => toasts.push(toast) },
      router: { current: () => (input.route ? { type: "session", sessionID: input.route } : { type: "home" }) },
      model: { current: () => ({ providerID: model.providerID, modelID: model.modelID }) },
    },
  }
  const feature = advisorFeature(ctx as any)
  cleanups.push(feature.dispose)
  return { feature, claims, toasts, updates, sessions, setModel, unsynced }
}

async function footer(fake: ReturnType<typeof fakeContext>, sessionID: string) {
  const claim = fake.claims.find((c) => c.append === "prompt.footer.status")
  if (!claim) throw new Error("advisor not in prompt.footer.status")
  const view = await testRender(() => claim.render({ sessionID, mode: "normal", showDetails: false }), { width: 80, height: 1 })
  cleanups.push(view.dispose)
  return view
}

test("/advisor toggles the viewed Session's own choice, starting from the option", async () => {
  const fake = fakeContext({ options: { advisor: true }, sessions: [{ id: "ses_1", metadata: { other: 1 } }], route: "ses_1" })
  await fake.feature.command.run()
  expect(fake.updates).toEqual([{ sessionID: "ses_1", metadata: { other: 1, [ADVISOR_METADATA_KEY]: false } }])
  expect(fake.toasts.at(-1)).toMatchObject({ message: "Advisor off for this session", variant: "info" })

  await fake.feature.command.run()
  expect(fake.sessions.ses_1!.metadata).toEqual({ other: 1, [ADVISOR_METADATA_KEY]: true })
  expect(fake.toasts.at(-1)?.message).toBe("Advisor on for this session (claude-opus-5-5)")
})

test("/advisor on and off set the choice, and anything else is refused", async () => {
  const fake = fakeContext({ sessions: [{ id: "ses_1" }], route: "ses_1" })
  await fake.feature.command.run(" ON ")
  await fake.feature.command.run("on")
  expect(fake.sessions.ses_1!.metadata).toEqual({ [ADVISOR_METADATA_KEY]: true })
  await fake.feature.command.run("off")
  expect(fake.sessions.ses_1!.metadata).toEqual({ [ADVISOR_METADATA_KEY]: false })
  await fake.feature.command.run("maybe")
  expect(fake.updates).toHaveLength(3)
  expect(fake.toasts.at(-1)?.variant).toBe("warning")
})

test("/advisor refuses outside a Session and in a subagent's", async () => {
  const home = fakeContext({ sessions: [] })
  await home.feature.command.run()
  expect(home.updates).toEqual([])
  expect(home.toasts.at(-1)?.variant).toBe("warning")

  const child = fakeContext({ sessions: [{ id: "ses_child", parentID: "ses_1" }], route: "ses_child" })
  await child.feature.command.run("on")
  expect(child.updates).toEqual([])
  expect(child.toasts.at(-1)?.message).toBe("Subagent sessions don't use the advisor")
})

test("names the advisor in the footer while a Claude Session uses it", async () => {
  const fake = fakeContext({ sessions: [{ id: "ses_1" }], route: "ses_1" })
  const view = await footer(fake, "ses_1")
  expect(await view.captureCharFrame()).not.toContain("advisor")

  await fake.feature.command.run("on")
  await view.waitForFrame((frame) => frame.includes("advisor claude-opus-5-5"))

  // Opus doesn't advise itself, so its requests carry no advisor.
  fake.setModel("modelID", "claude-opus-5-5")
  await view.waitForFrame((frame) => !frame.includes("advisor"))
  fake.setModel("modelID", "claude-sonnet-5-5")
  await view.waitForFrame((frame) => frame.includes("advisor claude-opus-5-5"))

  fake.setModel("providerID", GO_PROVIDER_ID)
  await view.waitForFrame((frame) => !frame.includes("advisor"))
})

test("/advisor keeps the metadata of a Session the TUI hasn't synced, and refuses one it can't read", async () => {
  const fake = fakeContext({ sessions: [], route: "ses_1" })
  await fake.feature.command.run("on")
  expect(fake.updates).toEqual([])
  expect(fake.toasts.at(-1)?.variant).toBe("error")

  fake.unsynced.set("ses_1", { id: "ses_1", metadata: { other: 1 } })
  await fake.feature.command.run("on")
  expect(fake.updates).toEqual([{ sessionID: "ses_1", metadata: { other: 1, [ADVISOR_METADATA_KEY]: true } }])
})
