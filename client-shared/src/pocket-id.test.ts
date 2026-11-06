import { afterEach, describe, expect, test } from "bun:test"
import { isPocketIDPluginOff, isPocketIDToken, refreshTokens, startDeviceLogin, type PocketIDConfig } from "./pocket-id.js"
import { eventually, stubPocketID, type StubPocketID } from "./testing.js"

describe("isPocketIDToken", () => {
  test("accepts three non-empty dot-separated segments", () => {
    expect(isPocketIDToken("a.b.c")).toBe(true)
  })

  test("rejects Virtual Keys, even in other case", () => {
    expect(isPocketIDToken("sk-bf-a.b.c")).toBe(false)
    expect(isPocketIDToken("SK-BF-a.b.c")).toBe(false)
  })

  test("rejects empty segments", () => {
    expect(isPocketIDToken("a..c")).toBe(false)
  })

  test("rejects the wrong number of segments", () => {
    expect(isPocketIDToken("a.b")).toBe(false)
    expect(isPocketIDToken("a.b.c.d")).toBe(false)
  })

  test("rejects missing and empty values", () => {
    expect(isPocketIDToken(undefined)).toBe(false)
    expect(isPocketIDToken("")).toBe(false)
  })
})

describe("isPocketIDPluginOff", () => {
  test("recognises Bifrost's governance 401", () => {
    const body = JSON.stringify({
      error: { message: "virtual key is required. Provide a virtual key via the x-bf-vk header." },
    })
    expect(isPocketIDPluginOff(body)).toBe(true)
    expect(isPocketIDPluginOff(`Gateway model discovery failed with HTTP 401: ${body}`)).toBe(true)
  })

  test("leaves the pocket-id Plugin's own refusals alone", () => {
    expect(isPocketIDPluginOff(JSON.stringify({ error: { message: "invalid Pocket ID token: token expired" } }))).toBe(false)
    expect(isPocketIDPluginOff("")).toBe(false)
  })
})

describe("device code login", () => {
  const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code"
  const cleanups: Array<() => unknown> = []

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup()
  })

  function setup(options: Parameters<typeof stubPocketID>[0] = {}): StubPocketID {
    const pocketID = stubPocketID(options)
    cleanups.push(pocketID.stop)
    return pocketID
  }

  function config(pocketID: StubPocketID): PocketIDConfig {
    return { issuer: pocketID.issuer, clientID: pocketID.clientID, resource: pocketID.resource }
  }

  /** The injected sleep: records the requested delay, yields so requests can run, and never waits long. */
  function recordingSleep(sleeps: number[]) {
    return async (ms: number) => {
      sleeps.push(ms)
      await Bun.sleep(0)
    }
  }

  const tokenPolls = (pocketID: StubPocketID) =>
    pocketID.requests.filter((request) => request.params.get("grant_type") === DEVICE_GRANT)

  test("reports the user code and signs in once approved", async () => {
    const pocketID = setup()
    const started = Date.now()
    const login = await startDeviceLogin(config(pocketID), { sleep: recordingSleep([]) })

    expect(login.userCode).toMatch(/^[A-Z]{4}-[0-9]{4}$/)
    expect(login.verificationURI).toBe(`${pocketID.issuer}/device`)
    expect(login.verificationURIComplete).toBe(`${pocketID.issuer}/device?user_code=${login.userCode}`)
    expect(login.interval).toBe(0.01)
    expect(login.expiresAt).toBeGreaterThanOrEqual(started + 300_000)
    expect(login.expiresAt).toBeLessThanOrEqual(Date.now() + 300_000)

    await eventually(() => expect(tokenPolls(pocketID).length).toBeGreaterThan(0))
    pocketID.approveDevice(login.userCode)
    const tokens = await login.tokens

    expect(pocketID.accepts(tokens.access)).toBe(true)
    expect(tokens.username).toBe(pocketID.username)
    expect(tokens.refresh).toEqual(expect.any(String))
    expect(tokens.expires).toBeGreaterThanOrEqual(started + 3_600_000)
    expect(tokens.expires).toBeLessThanOrEqual(Date.now() + 3_600_000)

    const device = pocketID.requests.find((request) => request.endpoint === "device")!.params
    expect(device.get("client_id")).toBe(pocketID.clientID)
    expect(device.get("resource")).toBe(pocketID.resource)
    expect(device.get("scope")).toBe("openid profile")

    for (const poll of tokenPolls(pocketID)) {
      expect(poll.params.get("grant_type")).toBe(DEVICE_GRANT)
      expect(poll.params.get("device_code")).toEqual(expect.any(String))
      expect(poll.params.get("client_id")).toBe(pocketID.clientID)
      expect(poll.params.get("resource")).toBe(pocketID.resource)
    }
  })

  test("honours the server interval and slow_down", async () => {
    const pocketID = setup({ deviceInterval: 2 })
    const sleeps: number[] = []
    pocketID.slowDown(1)
    const login = await startDeviceLogin(config(pocketID), { sleep: recordingSleep(sleeps) })

    await eventually(() => expect(tokenPolls(pocketID).length).toBeGreaterThanOrEqual(2))
    pocketID.approveDevice(login.userCode)
    await login.tokens

    expect(sleeps[0]).toBe(2000)
    expect(sleeps.length).toBeGreaterThan(1)
    expect(sleeps.slice(1).every((ms) => ms === 7000)).toBe(true)
  })

  test("retries a poll that gets a 5xx at the same interval", async () => {
    const pocketID = setup({ deviceInterval: 2 })
    const sleeps: number[] = []
    pocketID.failPolls(2)
    const login = await startDeviceLogin(config(pocketID), { sleep: recordingSleep(sleeps) })

    await eventually(() => expect(tokenPolls(pocketID).length).toBeGreaterThanOrEqual(3))
    pocketID.approveDevice(login.userCode)
    await login.tokens

    expect(sleeps.every((ms) => ms === 2000)).toBe(true)
  })

  test("retries a poll that fails on the network", async () => {
    const pocketID = setup()
    const realFetch = globalThis.fetch
    let failures = 2
    globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
      if (failures > 0 && new URLSearchParams(String(init?.body)).get("grant_type") === DEVICE_GRANT) {
        failures -= 1
        throw new TypeError("fetch failed")
      }
      return realFetch(input, init)
    }, realFetch)
    cleanups.push(() => {
      globalThis.fetch = realFetch
    })
    const login = await startDeviceLogin(config(pocketID), { sleep: recordingSleep([]) })

    await eventually(() => expect(tokenPolls(pocketID).length).toBeGreaterThan(0))
    expect(failures).toBe(0)
    pocketID.approveDevice(login.userCode)
    expect(pocketID.accepts((await login.tokens).access)).toBe(true)
  })

  test("keeps retrying failed polls until the code expires", async () => {
    const pocketID = setup({ deviceExpiresIn: 1, deviceInterval: 0.2 })
    pocketID.failPolls(Number.MAX_SAFE_INTEGER)
    const login = await startDeviceLogin(config(pocketID), { sleep: (ms) => Bun.sleep(ms) })

    await expect(login.tokens).rejects.toThrow(/expired/)
    expect(tokenPolls(pocketID).length).toBeGreaterThan(1)
  })

  test("rejects when the user denies the sign-in", async () => {
    const pocketID = setup()
    const login = await startDeviceLogin(config(pocketID), { sleep: recordingSleep([]) })

    await eventually(() => expect(tokenPolls(pocketID).length).toBeGreaterThan(0))
    pocketID.denyDevice(login.userCode)
    await expect(login.tokens).rejects.toThrow(/denied/)
  })

  test("rejects once Pocket ID says the device code expired", async () => {
    const pocketID = setup()
    const login = await startDeviceLogin(config(pocketID), { sleep: recordingSleep([]) })

    await eventually(() => expect(tokenPolls(pocketID).length).toBeGreaterThan(0))
    pocketID.expireDevice(login.userCode)
    await expect(login.tokens).rejects.toThrow(/expired/)
  })

  test("polls once more at the deadline, then reports the code expired", async () => {
    const pocketID = setup({ deviceExpiresIn: 1, deviceInterval: 2 })
    const sleeps: number[] = []
    const login = await startDeviceLogin(config(pocketID), {
      sleep: async (ms) => {
        sleeps.push(ms)
        await Bun.sleep(ms)
      },
    })

    expect(login.interval).toBe(2)
    await expect(login.tokens).rejects.toThrow(/expired/)
    expect(sleeps).toHaveLength(1)
    expect(sleeps[0]).toBeGreaterThan(0)
    expect(sleeps[0]).toBeLessThanOrEqual(1000)
    expect(tokenPolls(pocketID)).toHaveLength(1)
  })

  test("falls back to a positive interval and expiry", async () => {
    const pocketID = setup({ deviceInterval: 0, deviceExpiresIn: 0 })
    const controller = new AbortController()
    const login = await startDeviceLogin(config(pocketID), {
      signal: controller.signal,
      sleep: recordingSleep([]),
    })

    expect(login.interval).toBe(5)
    expect(login.expiresAt - Date.now()).toBeGreaterThan(299_000)

    const settled = login.tokens.then(
      () => new Error("signed in"),
      (error: Error) => error,
    )
    controller.abort()
    expect((await settled).message).toMatch(/cancel/)
  })

  test("stops polling when the signal aborts", async () => {
    const pocketID = setup()
    const controller = new AbortController()
    const login = await startDeviceLogin(config(pocketID), {
      signal: controller.signal,
      sleep: recordingSleep([]),
    })

    await eventually(() => expect(tokenPolls(pocketID).length).toBeGreaterThan(0))
    const settled = login.tokens.then(
      () => new Error("signed in"),
      (error: Error) => error,
    )
    controller.abort()
    expect((await settled).message).toMatch(/cancel/)

    const polls = tokenPolls(pocketID).length
    await Bun.sleep(20)
    expect(tokenPolls(pocketID).length).toBe(polls)
  })

  test("a device login's refresh token works like a browser login's", async () => {
    const pocketID = setup()
    const login = await startDeviceLogin(config(pocketID), { sleep: recordingSleep([]) })
    pocketID.approveDevice(login.userCode)
    const tokens = await login.tokens

    const refreshed = await refreshTokens(config(pocketID), tokens.refresh)
    expect(refreshed.access).not.toBe(tokens.access)
    expect(pocketID.accepts(refreshed.access)).toBe(true)
    expect(refreshed.username).toBe(pocketID.username)

    const grant = pocketID.requests.findLast((request) => request.params.get("grant_type") === "refresh_token")!
    expect(grant.params.get("resource")).toBe(pocketID.resource)
    expect(grant.params.get("client_id")).toBe(pocketID.clientID)
  })

  test("explains when Pocket ID offers no device endpoint", async () => {
    // Discovery is cached per issuer and ports get reused, so a bare origin could
    // hit an earlier stub's cached endpoints.
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        const origin = new URL(request.url).origin
        return Response.json({
          issuer: `${origin}/no-device`,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
        })
      },
    })
    cleanups.push(() => server.stop(true))

    await expect(
      startDeviceLogin({ issuer: `http://127.0.0.1:${server.port}/no-device`, clientID: "client", resource: "resource" }),
    ).rejects.toThrow(/does not offer device/)
  })
})
