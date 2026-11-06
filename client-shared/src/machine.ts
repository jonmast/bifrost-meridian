/**
 * The machine a Client Plugin runs on, sent to the Gateway on every request.
 * With a Pocket ID token, the Gateway's pocket-id Plugin keeps one Virtual Key
 * per user, client and machine, named after all three.
 */

import { hostname } from "node:os"

export const MACHINE_HEADER = "x-bifrost-machine"

/** A DNS label's length limit, which the Gateway enforces. */
const MAX_LENGTH = 63

/**
 * The machine name to send, as a DNS label, or `undefined` to send none. An
 * override wins over the hostname, whose domain is dropped; the override's dots
 * become dashes instead. An override with no letters or digits sends no name
 * rather than falling back to the hostname.
 */
export function machineName(override: string | undefined, host: string = hostname()): string | undefined {
  if (override !== undefined) return toLabel(override)
  return toLabel(host.trim().toLowerCase().split(".")[0]!)
}

function toLabel(value: string): string | undefined {
  const label = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_LENGTH)
    .replace(/-+$/, "")
  return label || undefined
}
