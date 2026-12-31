// The name of the machine the server runs on, sent to the Gateway as `x-bifrost-machine`: the Gateway's pocket-id
// plugin keeps one Virtual Key per user, client and machine.

import { hostname } from "node:os";

export const MACHINE_HEADER = "x-bifrost-machine";

/** A DNS label's length limit, which the Gateway enforces. */
const MAX_LENGTH = 63;

/**
 * The machine name as a DNS label, `undefined` to send none. `override` (the `machine` option) wins over the hostname,
 * whose domain is dropped; the override's dots become dashes.
 */
export function machineName(override?: string, host: string = hostname()): string | undefined {
	const value = override ?? host.trim().split(".")[0]!;
	const label = value
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, MAX_LENGTH)
		.replace(/-+$/, "");
	return label || undefined;
}
