/**
 * Headers that let Sextant join one request across the Gateway's request log
 * and Meridian's telemetry (ADR 0005).
 *
 * Bifrost takes `x-request-id` as its log ID, and `/anthropic_passthrough`
 * forwards it to Meridian, which takes it as its `requestId`. Without it each
 * side mints its own ID and the two never match. Each HTTP attempt gets a fresh
 * one: a retry is a separate log row, and Bifrost's log ID is unique.
 */
export const REQUEST_ID_HEADER = "x-request-id"

/**
 * The request's Session, for the log's `session_id`. Bifrost would otherwise
 * guess it from harness headers, and the one Go requests carry,
 * `x-opencode-session`, isn't among them. It also always names the Session
 * itself, where OpenCode's affinity headers can name a forked Session's root.
 * Never forwarded to an Upstream.
 */
export const SESSION_HEADER = "x-bf-session-id"

/**
 * The Session a subagent's Session was spawned from. Bifrost copies
 * `x-bf-lh-*` headers into the request log's metadata only (unlike
 * `x-bf-dim-*`, not into traces or metric labels) and never forwards `x-bf-*`
 * to an Upstream, so Meridian can't mistake it for its own
 * `x-parent-session-id`.
 */
export const PARENT_SESSION_HEADER = "x-bf-lh-parent-session-id"

type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

/** Returns `request` with a fresh request ID. */
export function withRequestID(request: Request): Request {
  const headers = new Headers(request.headers)
  headers.set(REQUEST_ID_HEADER, crypto.randomUUID())
  return new Request(request, { headers })
}

/**
 * Wraps `fetch` so every call, retries included, carries a fresh request ID.
 * Typed as the `fetch` it wraps for callers that ask for `typeof fetch`; only
 * the call itself is wrapped, not extras like Bun's `fetch.preconnect`.
 */
export function requestIDFetch<F extends Fetch>(fetch: F): F {
  const stamped: Fetch = (input, init) => {
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    headers.set(REQUEST_ID_HEADER, crypto.randomUUID())
    return fetch(input, { ...init, headers })
  }
  return stamped as F
}
