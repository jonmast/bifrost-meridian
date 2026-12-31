// Serves the Pi's one Quota watcher. Chord keeps the object while someone holds it, so polling starts with the first
// session on screen and stops after the last one leaves.

import { type Admit, allow, constant, type FacetHost, type PiRoamPrincipal } from "@earendil-works/pi-roam/v1";
import { BifrostOptions } from "./pocket-id-config.ts";
import { QuotaRemote } from "./quota-contract.ts";
import { DEFAULT_QUOTA_POLL_MS, DEFAULT_QUOTA_TIMEOUT_MS, quotaMonitor } from "./quota-monitor.ts";
import { quotaURL } from "./quota-url.ts";

// Quota is the Pi's, not a session's: anyone signed in, a session's agents and the server may read it.
const admit: Admit<typeof QuotaRemote, PiRoamPrincipal> = () => constant(allow({ granted: ["read" as const] }));

export function serveQuota(host: FacetHost<PiRoamPrincipal>): void {
	const monitor = quotaMonitor();
	host.serve(
		QuotaRemote,
		(_params, _principal, _admitted, self) => {
			const options = self.get(BifrostOptions, {});
			const status = self.writable(monitor.view());
			const resolve = async (ctx: Parameters<typeof options.read>[1]) => {
				const configured = await options.read({}, ctx);
				const ms = (value: number | undefined, fallback: number) =>
					value !== undefined && value >= 0 ? value : fallback;
				return {
					quotaURL: quotaURL(configured.quotaURL),
					pollMs: ms(configured.quotaPollMs, DEFAULT_QUOTA_POLL_MS),
					timeoutMs: ms(configured.quotaTimeoutMs, DEFAULT_QUOTA_TIMEOUT_MS) || DEFAULT_QUOTA_TIMEOUT_MS,
				};
			};
			self.onLive(async (ctx) => {
				const signal = ctx.abortSignal;
				if (signal === undefined) return;
				const unsubscribe = monitor.subscribe((view) => status.set(view));
				signal.addEventListener("abort", unsubscribe, { once: true });
				status.set(monitor.view());
				await monitor.run(() => resolve(ctx), signal);
			});
			return {
				status: () => self.derive([status], ([view]) => view),
				report: async (_args, ctx) => {
					const sextant = await resolve(ctx);
					return monitor.report({ ...sextant, ...(ctx.abortSignal ? { signal: ctx.abortSignal } : {}) });
				},
				dismiss: async ({ id }) => {
					monitor.dismiss(id);
					return null;
				},
			};
		},
		{ admit },
	);
}
