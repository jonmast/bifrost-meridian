import { readAdvisorOptions, type AdvisorOptions } from "@jonmast/bifrost-client-shared/advisor"
import { normalizeGatewayURL } from "@jonmast/bifrost-client-shared/catalog"
import { machineName } from "@jonmast/bifrost-client-shared/machine"
import { DEFAULT_POCKET_ID_ISSUER, DEFAULT_POCKET_ID_RESOURCE } from "@jonmast/bifrost-client-shared/pocket-id"

export const DEFAULT_GATEWAY_URL = "https://bifrost.homelab.jonmast.com"
export const DEFAULT_QUOTA_URL = "https://quota.homelab.jonmast.com"
const DEFAULT_METADATA_URL = "https://models.dev/api.json"
/** Pi's client in Pocket ID: public, so not a secret. */
export const DEFAULT_POCKET_ID_CLIENT_ID = "432b337d-2b69-44b0-9bf2-462f7d455771"
const DEFAULT_DISCOVERY_TIMEOUT_MS = 10_000
const DEFAULT_REFRESH_MS = 300_000
/** How long a start with no cached catalog waits for the first discovery. */
const DEFAULT_COLD_WAIT_MS = 3_000
/**
 * The longest a session with a cached catalog waits before revalidating it.
 * When many Pi processes start at once (a multiplexer resuming every
 * session), the first to discover usually lands before the rest check, so
 * they adopt its catalog.
 */
const DEFAULT_STARTUP_JITTER_MS = 10_000
const DEFAULT_QUOTA_POLL_MS = 60_000
const DEFAULT_QUOTA_TIMEOUT_MS = 10_000

/** The OpenCode Client Plugin's options, under the same names and defaults. */
export type ExtensionOptions = AdvisorOptions & {
  gatewayURL: string
  quotaURL: string
  /** models.dev-compatible metadata URL, or `false` to skip enrichment. */
  modelMetadataURL: string | false
  discoveryTimeoutMs: number
  /**
   * Background revalidation interval; `0` disables polling. Each Pi process
   * polls, but skips a discovery another made recently with the same credential.
   */
  refreshMs: number
  coldWaitMs: number
  startupJitterMs: number
  /** How often verdicts are checked for the change notification; `0` disables it. */
  quotaPollMs: number
  quotaTimeoutMs: number
  pocketIDIssuer: string
  pocketIDClientID: string
  /** The Gateway's API resource in Pocket ID, which every token is issued for. */
  pocketIDResource: string
  /**
   * This machine's name, sent as `x-bifrost-machine`: the `machine` option, or
   * else the hostname. `undefined` sends none.
   */
  machine: string | undefined
}

export function readOptions(input?: Record<string, unknown>): ExtensionOptions {
  const num = (value: unknown, fallback: number) =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback
  return {
    gatewayURL: normalizeGatewayURL(stringOption(input?.gatewayURL) ?? DEFAULT_GATEWAY_URL),
    quotaURL: normalizeGatewayURL(stringOption(input?.quotaURL) ?? DEFAULT_QUOTA_URL),
    modelMetadataURL:
      input?.modelMetadataURL === false ? false : (stringOption(input?.modelMetadataURL) ?? DEFAULT_METADATA_URL),
    discoveryTimeoutMs: num(input?.discoveryTimeoutMs, DEFAULT_DISCOVERY_TIMEOUT_MS) || DEFAULT_DISCOVERY_TIMEOUT_MS,
    refreshMs: num(input?.refreshMs, DEFAULT_REFRESH_MS),
    coldWaitMs: num(input?.coldWaitMs, DEFAULT_COLD_WAIT_MS),
    startupJitterMs: num(input?.startupJitterMs, DEFAULT_STARTUP_JITTER_MS),
    quotaPollMs: num(input?.quotaPollMs, DEFAULT_QUOTA_POLL_MS),
    quotaTimeoutMs: num(input?.quotaTimeoutMs, DEFAULT_QUOTA_TIMEOUT_MS) || DEFAULT_QUOTA_TIMEOUT_MS,
    pocketIDIssuer: stringOption(input?.pocketIDIssuer) ?? DEFAULT_POCKET_ID_ISSUER,
    pocketIDClientID: stringOption(input?.pocketIDClientID) ?? DEFAULT_POCKET_ID_CLIENT_ID,
    pocketIDResource: stringOption(input?.pocketIDResource) ?? DEFAULT_POCKET_ID_RESOURCE,
    machine: machineName(stringOption(input?.machine)),
    ...readAdvisorOptions(input),
  }
}

function stringOption(value: unknown) {
  return typeof value === "string" && value.trim() !== "" ? value : undefined
}
