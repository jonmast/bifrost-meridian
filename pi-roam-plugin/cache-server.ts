// The server's side of the cache status: asks Sextant for a session's cache view.

import { type Admit, allow, constant, deny, type FacetHost, type PiRoamPrincipal } from "@earendil-works/pi-roam/v1";
import { callerKey, SessionAccess } from "@earendil-works/pi-roam/v1/server";
import { SessionCacheRemote } from "./cache-contract.ts";
import { getSessionCache } from "./cache-sextant.ts";
import { BifrostOptions } from "./pocket-id-config.ts";
import { quotaURL } from "./quota-url.ts";

const TIMEOUT_MS = 10_000;

const READ = allow({ granted: ["read" as const] });
const NO_ACCESS = deny("bifrost: no access to this session");

/** A person let in to read on the session's agent thing (live). */
const admit: Admit<typeof SessionCacheRemote, PiRoamPrincipal> = ({ session }, principal, self) => {
	if (principal.kind !== "person") return constant(principal.kind === "server" ? READ : NO_ACCESS);
	const { answer } = self.get(SessionAccess, { session, callerKey: callerKey(principal) });
	return self.derive([answer], ([given]) => (given?.ticks.includes("read") ? READ : NO_ACCESS));
};

export function serveSessionCache(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(
		SessionCacheRemote,
		({ session }, _principal, _admitted, self) => {
			const options = self.get(BifrostOptions, {});
			return {
				fetch: async (_args, ctx) => {
					const { quotaURL: configured } = await options.read({}, ctx);
					try {
						const timeout = AbortSignal.timeout(TIMEOUT_MS);
						const signal = ctx.abortSignal ? AbortSignal.any([ctx.abortSignal, timeout]) : timeout;
						return {
							reached: true,
							cache: await getSessionCache({ quotaURL: quotaURL(configured), session, signal }),
						};
					} catch {
						// Best-effort: without Sextant the count runs over an unknown period.
						return { reached: false, cache: null };
					}
				},
			};
		},
		{ admit },
	);
}
