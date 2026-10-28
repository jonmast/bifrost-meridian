/**
 * Sign-in with Pocket ID as the provider's `oauth` auth, beside the Virtual
 * Key. The flow and the refresh come from the shared login in client-shared.
 */

import type { OAuthAuth, OAuthCredential } from "@earendil-works/pi-ai"
import {
  isPocketIDToken,
  LoginRefusedError,
  refreshTokens,
  startBrowserLogin,
  type PocketIDConfig,
  type PocketIDTokens,
} from "@jonmast/bifrost-client-shared/pocket-id"
import type { ExtensionOptions } from "./options.js"

export const POCKET_ID_LOGIN_LABEL = "Sign in with Pocket ID"
export const SIGN_IN_AGAIN = `Your Pocket ID login has expired or been revoked. Sign in with Pocket ID again: run \`/login\`, pick Bifrost Gateway and "${POCKET_ID_LOGIN_LABEL}".`
/** Pi refreshes a token due within 5 minutes; discovery before a session does the same. */
const MIN_VALIDITY_MS = 5 * 60_000

export type PocketIDHooks = {
  /** A browser sign-in completed. */
  signedIn: (credential: OAuthCredential) => void
  /** Pocket ID refused a refresh: the login has expired or been revoked. */
  refused: () => void
}

export function pocketIDAuth(options: ExtensionOptions, hooks: PocketIDHooks) {
  // Discovery before a session refreshes outside Pi's credential store, so Pi
  // still holds the spent refresh token. Each rotation is kept here, keyed by
  // the refresh token it replaced, and handed to Pi when it refreshes.
  const rotated = new Map<string, OAuthCredential>()

  /** A credential valid for at least 5 more minutes, refreshing if needed. */
  const current = async (credential: OAuthCredential): Promise<OAuthCredential> => {
    let latest = credential
    for (let next = rotated.get(latest.refresh); next; next = rotated.get(latest.refresh)) latest = next
    if (Date.now() + MIN_VALIDITY_MS < latest.expires) return latest

    let tokens: PocketIDTokens
    try {
      tokens = await refreshTokens(pocketIDConfig(options), latest.refresh)
    } catch (error) {
      if (!(error instanceof LoginRefusedError)) throw error
      hooks.refused()
      throw new Error(SIGN_IN_AGAIN, { cause: error })
    }
    const refreshed = toCredential(tokens, latest)
    rotated.set(latest.refresh, refreshed)
    return refreshed
  }

  const auth: OAuthAuth = {
    name: "Pocket ID",
    loginLabel: POCKET_ID_LOGIN_LABEL,
    login: async (interaction) => {
      const login = await startBrowserLogin(pocketIDConfig(options))
      interaction.notify({
        type: "auth_url",
        url: login.url,
        instructions: "Approve the sign-in with Pocket ID in your browser.",
      })
      const credential = toCredential(await login.tokens)
      hooks.signedIn(credential)
      return credential
    },
    // The shared refresh is single-flight, so concurrent refreshes with one
    // rotating refresh token share one Pocket ID request.
    refresh: (credential) => current(credential),
    // Pi sends the token natively: `x-api-key` to Claude, `Authorization: Bearer` to Go.
    toAuth: async (credential) => ({ apiKey: credential.access }),
  }

  return { auth, current }
}

function pocketIDConfig(options: ExtensionOptions): PocketIDConfig {
  if (!options.pocketIDClientID)
    throw new Error(
      "Sign in with Pocket ID needs the `pocketIDClientID` option in bifrost.json: the client ID of Pi's client in Pocket ID.",
    )
  return { issuer: options.pocketIDIssuer, clientID: options.pocketIDClientID, resource: options.pocketIDResource }
}

function toCredential(tokens: PocketIDTokens, previous?: OAuthCredential): OAuthCredential {
  const username = tokens.username ?? (typeof previous?.username === "string" ? previous.username : undefined)
  return {
    type: "oauth",
    access: tokens.access,
    refresh: tokens.refresh,
    expires: Math.floor(tokens.expires),
    ...(username ? { username } : {}),
  }
}

type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

/**
 * Wraps `fetch` so a Gateway 401 on a Pocket ID token says to sign in again
 * instead of a bare 401. The body is in Anthropic's error shape, which the
 * OpenAI SDK also reads (`error.message`).
 */
export function signInAgainFetch<F extends Fetch>(fetch: F): F {
  const wrapped: Fetch = async (input, init) => {
    const response = await fetch(input, init)
    if (response.status !== 401) return response
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    const sent = headers.get("x-api-key") ?? headers.get("authorization")?.replace(/^Bearer\s+/i, "")
    if (!isPocketIDToken(sent)) return response
    await response.body?.cancel()
    return Response.json(
      { type: "error", error: { type: "authentication_error", message: SIGN_IN_AGAIN } },
      { status: 401 },
    )
  }
  return wrapped as F
}
