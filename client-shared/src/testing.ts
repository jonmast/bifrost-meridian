/** Test helpers shared by the Client Plugins' suites. Not bundled into either plugin. */

import { createHash } from "node:crypto"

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

type DeviceStatus = "pending" | "approved" | "denied" | "expired" | "used"

export type StubPocketID = {
  /** `http://127.0.0.1:<port>` */
  issuer: string
  clientID: string
  resource: string
  username: string
  /** Every authorize, device authorization and token request, in order: `params` is the query (authorize) or the form body (device and token). */
  requests: Array<{ endpoint: "authorize" | "device" | "token"; params: URLSearchParams }>
  /** Access tokens issued so far, in order. */
  issued: string[]
  /** Acts as the browser: GETs `authorizeURL` on the stub, which approves and redirects to the loopback callback; follows that redirect, optionally replacing `state`, and returns the callback's response. */
  approve(authorizeURL: string, override?: { state?: string }): Promise<Response>
  /** Approves the device login waiting with this user code; an unknown code throws. */
  approveDevice(userCode: string): void
  /** Denies the device login waiting with this user code; an unknown code throws. */
  denyDevice(userCode: string): void
  /** Expires the device login waiting with this user code; an unknown code throws. */
  expireDevice(userCode: string): void
  /** The next `times` (default 1) device-code polls are answered with 400 slow_down. */
  slowDown(times?: number): void
  /** The next `times` (default 1) device-code polls are answered with 503 and no OAuth error. */
  failPolls(times?: number): void
  /** From now on every refresh is refused with 400 invalid_grant. */
  revoke(): void
  /** Whether a token is a live access token issued by this stub. */
  accepts(token: string | null | undefined): boolean
  stop(): void
}

/** An in-process Pocket ID for sign-in tests. */
export function stubPocketID(
  options: { expiresIn?: number; deviceInterval?: number; deviceExpiresIn?: number } = {},
): StubPocketID {
  const clientID = "bifrost-test-client"
  const resource = "https://gateway.test"
  const username = "jonmast"
  const expiresIn = options.expiresIn ?? 3600
  const deviceInterval = options.deviceInterval ?? 0.01
  const deviceExpiresIn = options.deviceExpiresIn ?? 300
  const requests: StubPocketID["requests"] = []
  const issued: string[] = []
  const codes = new Map<string, { challenge: string; redirectURI: string; resource: string; used: boolean }>()
  const refreshTokens = new Map<string, { used: boolean }>()
  const devices = new Map<string, { userCode: string; resource: string; status: DeviceStatus }>()
  let revoked = false
  let slowDowns = 0
  let failedPolls = 0
  let counter = 0

  const server = Bun.serve({
    port: 0,
    async fetch(req): Promise<Response> {
      const url = new URL(req.url)
      if (req.method === "GET" && url.pathname === "/.well-known/openid-configuration") {
        return Response.json({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/api/oidc/token`,
          device_authorization_endpoint: `${issuer}/api/oidc/device/authorize`,
        })
      }

      if (req.method === "GET" && url.pathname === "/authorize") {
        const params = url.searchParams
        requests.push({ endpoint: "authorize", params })
        const redirectURI = params.get("redirect_uri") ?? ""
        const challenge = params.get("code_challenge") ?? ""
        if (
          params.get("response_type") !== "code" ||
          params.get("client_id") !== clientID ||
          params.get("code_challenge_method") !== "S256" ||
          challenge === "" ||
          !redirectURI.startsWith("http://127.0.0.1:")
        ) {
          return new Response("bad authorize request", { status: 400 })
        }
        const code = `code-${crypto.randomUUID()}`
        codes.set(code, { challenge, redirectURI, resource: params.get("resource") ?? "", used: false })
        const location = new URL(redirectURI)
        location.searchParams.set("code", code)
        const state = params.get("state")
        if (state !== null) location.searchParams.set("state", state)
        return new Response(null, { status: 302, headers: { Location: location.toString() } })
      }

      if (req.method === "POST" && url.pathname === "/api/oidc/device/authorize") {
        const params = new URLSearchParams(await req.text())
        requests.push({ endpoint: "device", params })
        if (params.get("client_id") !== clientID) return oauthError(401, "invalid_client")

        let userCode = randomUserCode()
        while ([...devices.values()].some((entry) => entry.userCode === userCode)) userCode = randomUserCode()
        const deviceCode = `device-${crypto.randomUUID()}`
        devices.set(deviceCode, { userCode, resource: params.get("resource") ?? "", status: "pending" })
        return Response.json({
          device_code: deviceCode,
          user_code: userCode,
          verification_uri: `${issuer}/device`,
          verification_uri_complete: `${issuer}/device?user_code=${encodeURIComponent(userCode)}`,
          expires_in: deviceExpiresIn,
          interval: deviceInterval,
        })
      }

      if (req.method === "POST" && url.pathname === "/api/oidc/token") {
        const params = new URLSearchParams(await req.text())
        requests.push({ endpoint: "token", params })
        if (params.get("client_id") !== clientID) return oauthError(401, "invalid_client")

        const grant = params.get("grant_type")
        if (grant === "authorization_code") {
          const entry = codes.get(params.get("code") ?? "")
          const challenge = createHash("sha256").update(params.get("code_verifier") ?? "").digest("base64url")
          if (
            !entry ||
            entry.used ||
            params.get("redirect_uri") !== entry.redirectURI ||
            params.get("resource") !== entry.resource ||
            challenge !== entry.challenge
          ) {
            return oauthError(400, "invalid_grant")
          }
          entry.used = true
          return Response.json(issueTokens())
        }

        if (grant === "urn:ietf:params:oauth:grant-type:device_code") {
          const entry = devices.get(params.get("device_code") ?? "")
          if (!entry) return oauthError(400, "invalid_grant")
          if (failedPolls > 0) {
            failedPolls -= 1
            return new Response("unavailable", { status: 503 })
          }
          if (slowDowns > 0) {
            slowDowns -= 1
            return oauthError(400, "slow_down")
          }
          if (entry.status === "pending") return oauthError(400, "authorization_pending")
          if (entry.status === "denied") return oauthError(400, "access_denied")
          if (entry.status === "expired") return oauthError(400, "expired_token")
          if (entry.status === "approved") {
            if (params.get("resource") !== entry.resource) return oauthError(400, "invalid_grant")
            entry.status = "used"
            return Response.json(issueTokens())
          }
          return oauthError(400, "invalid_grant")
        }

        if (grant === "refresh_token") {
          const entry = refreshTokens.get(params.get("refresh_token") ?? "")
          if (revoked || !entry || entry.used) return oauthError(400, "invalid_grant")
          entry.used = true
          return Response.json(issueTokens())
        }

        return oauthError(400, "unsupported_grant_type")
      }

      return new Response("not found", { status: 404 })
    },
  })
  const issuer: string = `http://127.0.0.1:${server.port}`

  function deviceForUserCode(userCode: string) {
    for (const entry of devices.values()) if (entry.userCode === userCode) return entry
    throw new Error(`unknown device user code: ${userCode}`)
  }

  function issueTokens() {
    counter += 1
    const access = stubJWT({ sub: "user-1", n: counter, aud: resource })
    const refresh = `refresh-${crypto.randomUUID()}`
    issued.push(access)
    refreshTokens.set(refresh, { used: false })
    return {
      access_token: access,
      refresh_token: refresh,
      expires_in: expiresIn,
      token_type: "Bearer",
      id_token: stubJWT({ sub: "user-1", preferred_username: username }),
    }
  }

  return {
    issuer,
    clientID,
    resource,
    username,
    requests,
    issued,
    async approve(authorizeURL, override = {}) {
      const authorized = await fetch(authorizeURL, { redirect: "manual" })
      const location = authorized.headers.get("location")
      if (!location) return authorized
      const callback = new URL(location)
      if (override.state !== undefined) callback.searchParams.set("state", override.state)
      return fetch(callback)
    },
    approveDevice(userCode) {
      deviceForUserCode(userCode).status = "approved"
    },
    denyDevice(userCode) {
      deviceForUserCode(userCode).status = "denied"
    },
    expireDevice(userCode) {
      deviceForUserCode(userCode).status = "expired"
    },
    slowDown(times = 1) {
      slowDowns = times
    },
    failPolls(times = 1) {
      failedPolls = times
    },
    revoke() {
      revoked = true
    },
    accepts(token) {
      return typeof token === "string" && issued.includes(token)
    },
    stop() {
      server.stop(true)
    },
  }
}

function oauthError(status: number, error: string) {
  return Response.json({ error }, { status })
}

const USER_CODE_LETTERS = "BCDFGHJKLMNPQRSTVWXZ"

function randomUserCode(): string {
  const pick = (alphabet: string, count: number) =>
    Array.from(crypto.getRandomValues(new Uint8Array(count)), (byte) => alphabet.charAt(byte % alphabet.length)).join("")
  return `${pick(USER_CODE_LETTERS, 4)}-${pick("0123456789", 4)}`
}

function stubJWT(payload: Record<string, unknown>): string {
  return [stubBase64url({ alg: "none" }), stubBase64url(payload), stubBase64url("sig")].join(".")
}

function stubBase64url(value: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value))
  let binary = ""
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}
