/**
 * Sign-in with Pocket ID as the provider's `oauth` auth, beside the Virtual
 * Key. The flow and the refresh come from the shared login in client-shared.
 */

import type { OAuthAuth, OAuthCredential } from "@earendil-works/pi-ai"
import {
  isPocketIDPluginOff,
  isPocketIDToken,
  LoginRefusedError,
  POCKET_ID_PLUGIN_OFF,
  refreshTokens,
  startBrowserLogin,
  startDeviceLogin,
  type PocketIDConfig,
  type PocketIDTokens,
} from "@jonmast/bifrost-client-shared/pocket-id"
import type { ExtensionOptions } from "./options.js"

const POCKET_ID_LOGIN_LABEL = "Sign in with Pocket ID"
export const SIGN_IN_AGAIN = `Your Pocket ID login has expired or been revoked. Sign in with Pocket ID again: run \`/login\`, pick Bifrost Gateway and "${POCKET_ID_LOGIN_LABEL}".`

/** `signedIn` runs once a Pocket ID sign-in completes, by browser or device code. */
export function pocketIDAuth(options: ExtensionOptions, signedIn: (credential: OAuthCredential) => void): OAuthAuth {
  // The shared refresh is single-flight, so concurrent refreshes with one
  // rotating refresh token share one Pocket ID request.
  const refresh = async (credential: OAuthCredential): Promise<OAuthCredential> => {
    let tokens: PocketIDTokens
    try {
      tokens = await refreshTokens(pocketIDConfig(options), credential.refresh)
    } catch (error) {
      if (!(error instanceof LoginRefusedError)) throw error
      throw new Error(SIGN_IN_AGAIN, { cause: error })
    }
    return toCredential(tokens, credential)
  }

  const auth: OAuthAuth = {
    name: "Pocket ID",
    loginLabel: POCKET_ID_LOGIN_LABEL,
    login: async (interaction) => {
      const config = pocketIDConfig(options)
      const method = await interaction.prompt({
        type: "select",
        message: "How do you want to sign in with Pocket ID?",
        options: [
          { id: "browser", label: "Browser on this machine" },
          { id: "device", label: "Device code", description: "For SSH sessions: enter a code on another device" },
        ],
      })

      let tokens: PocketIDTokens
      if (method === "device") {
        const login = await startDeviceLogin(config, { signal: interaction.signal })
        interaction.notify({
          type: "device_code",
          userCode: login.userCode,
          verificationUri: login.verificationURI,
          intervalSeconds: login.interval,
          expiresInSeconds: Math.max(0, Math.round((login.expiresAt - Date.now()) / 1000)),
        })
        tokens = await login.tokens
      } else {
        const login = await startBrowserLogin(config)
        interaction.notify({
          type: "auth_url",
          url: login.url,
          instructions: "Approve the sign-in with Pocket ID in your browser.",
        })
        tokens = await login.tokens
      }

      const credential = toCredential(tokens)
      // Pi stops waiting on a cancelled login, so it never stores this credential.
      interaction.signal.throwIfAborted()
      signedIn(credential)
      return credential
    },
    // Pi refreshes through its own store, which persists the rotated token.
    refresh,
    // Pi sends the token natively: `x-api-key` to Claude, `Authorization: Bearer` to Go.
    toAuth: async (credential) => ({ apiKey: credential.access }),
  }

  return auth
}

function pocketIDConfig(options: ExtensionOptions): PocketIDConfig {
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
 * instead of a bare 401, or, when the refusal says the Gateway's pocket-id
 * Plugin is off, says that instead. The body is in Anthropic's error shape,
 * which the OpenAI SDK also reads (`error.message`).
 */
export function signInAgainFetch<F extends Fetch>(fetch: F): F {
  const wrapped: Fetch = async (input, init) => {
    const response = await fetch(input, init)
    if (response.status !== 401) return response
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    const sent = headers.get("x-api-key") ?? headers.get("authorization")?.replace(/^Bearer\s+/i, "")
    if (!isPocketIDToken(sent)) return response
    const body = await response.text().catch(() => "")
    const message = isPocketIDPluginOff(body) ? POCKET_ID_PLUGIN_OFF : SIGN_IN_AGAIN
    return Response.json({ type: "error", error: { type: "authentication_error", message } }, { status: 401 })
  }
  return wrapped as F
}
