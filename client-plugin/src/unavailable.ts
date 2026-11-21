/**
 * A 503 from the Gateway usually means it has no pod to answer: its pod is
 * restarting or rescheduled, which takes minutes, not the seconds OpenCode's
 * own backoff covers. OpenCode treats the 503 as retryable, but gives up after
 * about 84 s, before the pod is back, and fails the Session.
 *
 * OpenCode runs the `retry` hook only for the retries it schedules, so the
 * count stays OpenCode's; each of them is stretched instead. It makes ten
 * retries, so the waits below span about 33 minutes.
 */
const FIRST_WAIT_MS = 15_000
const MAX_WAIT_MS = 300_000

/**
 * The wait, in ms, before retry `attempt` of a 503 (OpenCode counts the first
 * retry as attempt 2): 15 s doubling to a 5 min cap, so OpenCode's ten retries
 * span about 33 minutes. Each wait is cut by up to a quarter at random, so
 * clients that all lost the Gateway together don't hit the new pod together.
 */
export function unavailableRetryDelayMs(
  error: { status?: number },
  attempt: number,
  random: () => number = Math.random,
): number | undefined {
  if (error.status !== 503) return undefined
  const wait = Math.min(MAX_WAIT_MS, FIRST_WAIT_MS * 2 ** Math.max(0, attempt - 2))
  return Math.ceil(wait * (1 - random() * 0.25))
}
