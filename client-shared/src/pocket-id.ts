/**
 * Pocket ID sign-in shared by the Client Plugins: the OIDC authorization-code
 * flow with PKCE over a loopback callback, plus refresh-token rotation.
 */

import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"

export const DEFAULT_POCKET_ID_ISSUER = "https://id.jonmast.com"
export const DEFAULT_POCKET_ID_RESOURCE = "https://bifrost.homelab.jonmast.com"

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000
const DEFAULT_LOGIN_TIMEOUT_MS = 300_000
/** How long a rotated refresh token's result stays shareable with late callers. */
const REFRESH_GRACE_MS = 60_000

export type PocketIDConfig = {
  /** E.g. `https://id.jonmast.com`; a trailing slash is ignored. */
  issuer: string
  clientID: string
  /** The Gateway's audience, sent as `resource` on every authorize and token request. */
  resource: string
  /** Per HTTP request to Pocket ID. */
  timeoutMs?: number
}

/** What a login or refresh yields. `expires` is epoch milliseconds. */
export type PocketIDTokens = { access: string; refresh: string; expires: number; username?: string }

/** Pocket ID refused the grant (HTTP 400/401 from the token endpoint, e.g. `invalid_grant`): the login has expired or been revoked. */
export class LoginRefusedError extends Error {
  name = "LoginRefusedError"
}

export type BrowserLogin = {
  /** The Pocket ID authorize URL to open in the browser. */
  url: string
  /** Resolves once the loopback callback has been hit and the code exchanged; rejects on a bad callback, an `error` callback, a failed exchange or the timeout. */
  tokens: Promise<PocketIDTokens>
  /** Stops the callback server; a pending `tokens` rejects. Idempotent. */
  close(): void
}

type Endpoints = { authorization: string; token: string }

const discoveries = new Map<string, Promise<Endpoints>>()
const refreshes = new Map<string, Promise<PocketIDTokens>>()

/** Opens a browser login against Pocket ID and waits for its loopback callback. */
export async function startBrowserLogin(
  config: PocketIDConfig,
  options: { timeoutMs?: number } = {},
): Promise<BrowserLogin> {
  const issuer = normalizeIssuer(config.issuer)
  const endpoints = await discover(issuer, timeoutFor(config))
  const verifier = randomBase64URL()
  const challenge = await pkceChallenge(verifier)
  const state = randomBase64URL()

  let resolveTokens!: (tokens: PocketIDTokens) => void
  let rejectTokens!: (error: Error) => void
  const tokens = new Promise<PocketIDTokens>((resolve, reject) => {
    resolveTokens = resolve
    rejectTokens = reject
  })
  void tokens.catch(() => {})

  let redirectURI = ""
  let done = false
  let serverClosed = false
  let handled = false
  let timer: ReturnType<typeof setTimeout> | undefined

  const server = createServer((request, response) => {
    handleCallback(request, response).catch((error) => {
      if (!response.headersSent) respond(response, 500, page("Pocket ID sign-in failed"))
      settle(new Error(`Pocket ID sign-in failed: ${errorMessage(error)}`), true)
    })
  })

  function stopServer(force = false) {
    if (serverClosed) return
    serverClosed = true
    server.close()
    if (force) closeAllConnections(server)
  }

  function settle(result: PocketIDTokens | Error, force = false) {
    if (done) return
    done = true
    if (timer !== undefined) clearTimeout(timer)
    if (result instanceof Error) rejectTokens(result)
    else resolveTokens(result)
    stopServer(force)
  }

  async function handleCallback(request: IncomingMessage, response: ServerResponse) {
    const url = new URL(request.url ?? "/", "http://127.0.0.1")
    if (url.pathname !== "/callback") {
      respond(response, 404, page("Not found"))
      return
    }
    if (handled) {
      respond(response, 404, page("Already handled"))
      return
    }
    handled = true

    const params = url.searchParams
    const error = params.get("error")
    if (error) {
      const description = params.get("error_description") || error
      respond(response, 400, page(`Pocket ID sign-in failed: ${description}`))
      settle(new Error(`Pocket ID sign-in failed: ${description}`))
      return
    }
    if (params.get("state") !== state) {
      const message = "Pocket ID sign-in failed: the callback's state did not match"
      respond(response, 400, page(message))
      settle(new Error(message))
      return
    }
    const code = params.get("code")
    if (!code) {
      const message = "Pocket ID sign-in failed: the callback had no code"
      respond(response, 400, page(message))
      settle(new Error(message))
      return
    }

    try {
      const result = await exchangeCode(endpoints.token, {
        code,
        redirectURI,
        clientID: config.clientID,
        verifier,
        resource: config.resource,
        timeoutMs: timeoutFor(config),
      })
      if (done) return
      respond(response, 200, page("Signed in to the Gateway with Pocket ID. You can close this tab."))
      settle(result)
    } catch (error) {
      if (done) return
      const message = errorMessage(error)
      respond(response, 400, page(message))
      settle(error instanceof Error ? error : new Error(message))
    }
  }

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error)
    server.once("error", onError)
    server.listen(0, "127.0.0.1", () => {
      server.off("error", onError)
      resolve()
    })
  })

  const address = server.address()
  if (!address || typeof address === "string") {
    stopServer(true)
    throw new Error("Pocket ID callback server has no address")
  }
  redirectURI = `http://127.0.0.1:${address.port}/callback`

  const url = new URL(endpoints.authorization)
  url.searchParams.set("response_type", "code")
  url.searchParams.set("client_id", config.clientID)
  url.searchParams.set("redirect_uri", redirectURI)
  url.searchParams.set("scope", "openid profile")
  url.searchParams.set("state", state)
  url.searchParams.set("code_challenge", challenge)
  url.searchParams.set("code_challenge_method", "S256")
  url.searchParams.set("resource", config.resource)

  timer = setTimeout(
    () => settle(new Error("Pocket ID sign-in timed out"), true),
    options.timeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS,
  )
  unrefTimer(timer)

  return {
    url: url.toString(),
    tokens,
    close: () => settle(new Error("Pocket ID sign-in was cancelled"), true),
  }
}

/** Exchanges a refresh token for new tokens. Concurrent calls with the same token share one request. */
export function refreshTokens(config: PocketIDConfig, refreshToken: string): Promise<PocketIDTokens> {
  const issuer = normalizeIssuer(config.issuer)
  const key = `${issuer}\n${config.clientID}\n${refreshToken}`
  const existing = refreshes.get(key)
  if (existing) return existing

  const pending = performRefresh(config, refreshToken)
  refreshes.set(key, pending)
  pending.then(
    () => {
      const timer = setTimeout(() => {
        if (refreshes.get(key) === pending) refreshes.delete(key)
      }, REFRESH_GRACE_MS)
      unrefTimer(timer)
    },
    () => {
      if (refreshes.get(key) === pending) refreshes.delete(key)
    },
  )
  return pending
}

async function performRefresh(config: PocketIDConfig, refreshToken: string): Promise<PocketIDTokens> {
  const endpoints = await discover(normalizeIssuer(config.issuer), timeoutFor(config))
  const { response, body } = await tokenRequest(
    endpoints.token,
    {
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: config.clientID,
      resource: config.resource,
    },
    timeoutFor(config),
  )

  if (response.status === 400 || response.status === 401) {
    const detail = oauthDetail(body)
    throw new LoginRefusedError(`Pocket ID refused the refresh token${detail ? `: ${detail}` : ""}`)
  }
  if (!response.ok) throw tokenRequestError(response.status, body)
  return parseTokens(body, refreshToken)
}

async function exchangeCode(
  endpoint: string,
  input: { code: string; redirectURI: string; clientID: string; verifier: string; resource: string; timeoutMs: number },
): Promise<PocketIDTokens> {
  const { response, body } = await tokenRequest(
    endpoint,
    {
      grant_type: "authorization_code",
      code: input.code,
      redirect_uri: input.redirectURI,
      client_id: input.clientID,
      code_verifier: input.verifier,
      resource: input.resource,
    },
    input.timeoutMs,
  )
  if (!response.ok) throw tokenRequestError(response.status, body)
  return parseTokens(body)
}

async function tokenRequest(
  endpoint: string,
  params: Record<string, string>,
  timeoutMs: number,
): Promise<{ response: Response; body: Record<string, unknown> }> {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params).toString(),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const body: unknown = await response.json().catch(() => ({}))
  return { response, body: isRecord(body) ? body : {} }
}

function tokenRequestError(status: number, body: Record<string, unknown>): Error {
  const detail = oauthDetail(body)
  return new Error(`Pocket ID token request failed with HTTP ${status}${detail ? `: ${detail}` : ""}`)
}

function parseTokens(body: Record<string, unknown>, previousRefresh?: string): PocketIDTokens {
  const access = body.access_token
  if (typeof access !== "string" || access === "") throw new Error("Pocket ID returned no access token")

  const refresh = typeof body.refresh_token === "string" && body.refresh_token !== "" ? body.refresh_token : previousRefresh
  if (!refresh) throw new Error("Pocket ID returned no refresh token")

  const expiresIn = typeof body.expires_in === "number" && Number.isFinite(body.expires_in) ? body.expires_in : 3600
  const username = usernameFromIDToken(body.id_token)
  return {
    access,
    refresh,
    expires: Date.now() + expiresIn * 1000,
    ...(username !== undefined ? { username } : {}),
  }
}

function usernameFromIDToken(idToken: unknown): string | undefined {
  if (typeof idToken !== "string") return
  const payload = idToken.split(".")[1]
  if (!payload) return
  try {
    const decoded: unknown = JSON.parse(new TextDecoder().decode(base64urlBytes(payload)))
    if (!isRecord(decoded)) return
    for (const key of ["preferred_username", "name", "email"]) {
      const value = decoded[key]
      if (typeof value === "string" && value !== "") return value
    }
  } catch {
    return
  }
}

function oauthDetail(body: Record<string, unknown>): string | undefined {
  for (const key of ["error_description", "error"]) {
    const value = body[key]
    if (typeof value === "string" && value !== "") return value
  }
}

function discover(issuer: string, timeoutMs: number): Promise<Endpoints> {
  const cached = discoveries.get(issuer)
  if (cached) return cached

  const pending = fetchDiscovery(issuer, timeoutMs)
  discoveries.set(issuer, pending)
  pending.catch(() => {
    if (discoveries.get(issuer) === pending) discoveries.delete(issuer)
  })
  return pending
}

async function fetchDiscovery(issuer: string, timeoutMs: number): Promise<Endpoints> {
  const response = await fetch(`${issuer}/.well-known/openid-configuration`, {
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok) throw new Error(`Pocket ID discovery failed with HTTP ${response.status}`)
  const body: unknown = await response.json().catch(() => undefined)
  const authorization = isRecord(body) ? body.authorization_endpoint : undefined
  const token = isRecord(body) ? body.token_endpoint : undefined
  if (typeof authorization !== "string" || typeof token !== "string") {
    throw new Error("Pocket ID discovery did not report its authorization and token endpoints")
  }
  return { authorization, token }
}

function normalizeIssuer(issuer: string): string {
  return issuer.endsWith("/") ? issuer.slice(0, -1) : issuer
}

function timeoutFor(config: PocketIDConfig): number {
  return config.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
}

async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))
  return base64url(new Uint8Array(digest))
}

function randomBase64URL(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(32)))
}

function base64url(bytes: Uint8Array): string {
  let binary = ""
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

function base64urlBytes(value: string): Uint8Array {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(value.length / 4) * 4, "=")
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

function respond(response: ServerResponse, status: number, body: string) {
  if (response.writableEnded || response.destroyed) return
  response.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": String(new TextEncoder().encode(body).byteLength),
    Connection: "close",
  })
  response.end(body)
}

function page(message: string): string {
  return `<!doctype html><meta charset="utf-8"><title>Pocket ID</title><p>${escapeHTML(message)}</p>`
}

const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
}

function escapeHTML(value: string): string {
  return value.replace(/[&<>"']/g, (character) => HTML_ESCAPES[character] ?? character)
}

function unrefTimer(timer: ReturnType<typeof setTimeout>) {
  const unref = (timer as { unref?: () => void }).unref
  if (typeof unref === "function") unref.call(timer)
}

function closeAllConnections(server: ReturnType<typeof createServer>) {
  const close = (server as { closeAllConnections?: () => void }).closeAllConnections
  if (typeof close === "function") close.call(server)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
