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

export type StubPocketID = {
  /** `http://127.0.0.1:<port>` */
  issuer: string
  clientID: string
  resource: string
  username: string
  /** Every authorize and token request, in order: `params` is the query (authorize) or the form body (token). */
  requests: Array<{ endpoint: "authorize" | "token"; params: URLSearchParams }>
  /** Access tokens issued so far, in order. */
  issued: string[]
  /** Acts as the browser: GETs `authorizeURL` on the stub, which approves and redirects to the loopback callback; follows that redirect, optionally replacing `state`, and returns the callback's response. */
  approve(authorizeURL: string, override?: { state?: string }): Promise<Response>
  /** From now on every refresh is refused with 400 invalid_grant. */
  revoke(): void
  /** Whether a token is a live access token issued by this stub. */
  accepts(token: string | null | undefined): boolean
  stop(): void
}

/** An in-process Pocket ID for sign-in tests. */
export function stubPocketID(options: { expiresIn?: number } = {}): StubPocketID {
  const clientID = "bifrost-test-client"
  const resource = "https://gateway.test"
  const username = "jonmast"
  const expiresIn = options.expiresIn ?? 3600
  const requests: StubPocketID["requests"] = []
  const issued: string[] = []
  const codes = new Map<string, { challenge: string; redirectURI: string; resource: string; used: boolean }>()
  const refreshTokens = new Map<string, { used: boolean }>()
  let revoked = false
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

      if (req.method === "POST" && url.pathname === "/api/oidc/token") {
        const params = new URLSearchParams(await req.text())
        requests.push({ endpoint: "token", params })
        if (params.get("client_id") !== clientID) return invalidGrant(401, "invalid_client")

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
            return invalidGrant(400, "invalid_grant")
          }
          entry.used = true
          return Response.json(issueTokens())
        }

        if (grant === "refresh_token") {
          const entry = refreshTokens.get(params.get("refresh_token") ?? "")
          if (revoked || !entry || entry.used) return invalidGrant(400, "invalid_grant")
          entry.used = true
          return Response.json(issueTokens())
        }

        return invalidGrant(400, "unsupported_grant_type")
      }

      return new Response("not found", { status: 404 })
    },
  })
  const issuer: string = `http://127.0.0.1:${server.port}`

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

function invalidGrant(status: number, error: string) {
  return Response.json({ error }, { status })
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
