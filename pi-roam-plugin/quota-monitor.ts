// The Pi's one Quota watcher: it polls Sextant while someone has it running, keeps the last reading, and turns verdict
// changes and Upstream warnings into notices. Its trackers outlive a run, so a warning is announced once. Server only.

import { setTimeout as sleep } from "node:timers/promises";
import { changeSeverity, type QuotaBody, renderQuota, type Severity, verdictTracker, warningTracker } from "./quota.ts";
import { errorMessage, getQuota, getUsageSummary, refreshQuota, type Sextant } from "./quota-sextant.ts";
import { type UpstreamView, type UsageView, upstreamViews, usageView } from "./quota-view.ts";

export const DEFAULT_QUOTA_POLL_MS = 60_000;
export const DEFAULT_QUOTA_TIMEOUT_MS = 10_000;

export type MonitorOptions = { readonly quotaURL: string; readonly pollMs: number; readonly timeoutMs: number };

export type Notice = { id: number; severity: Severity; text: string };

export type QuotaView = {
	/** The last reading, and when it was read; `null` before the first. */
	last: { upstreams: UpstreamView[]; at: number } | null;
	/** Today's Gateway traffic as the last report had it: polls don't ask for it. */
	usage: UsageView | null;
	/** Whether the newest poll or reading failed, so `last` is old. */
	failed: boolean;
	/** What to tell people, until dismissed: one per window and per Upstream warning. */
	notices: Notice[];
};

export type QuotaReport = { ok: true; report: string } | { ok: false; error: string };

export function quotaMonitor() {
	const verdicts = verdictTracker();
	const warnings = warningTracker();
	const notices = new Map<string, Notice>();
	const listeners = new Set<(view: QuotaView) => void>();
	let last: QuotaView["last"] = null;
	let usage: UsageView | null = null;
	let failed = false;
	let nextID = 0;
	let shown = 0;
	let polling: Promise<void> | undefined;

	const view = (): QuotaView => ({ last, usage, failed, notices: [...notices.values()] });
	const publish = () => {
		const now = view();
		for (const listener of listeners) listener(now);
	};

	const observe = (ticket: number, body: QuotaBody) => {
		if (ticket < shown) return;
		shown = ticket;
		for (const change of verdicts.observe(ticket, body)) {
			notices.set(`${change.upstream}/${change.window}`, {
				id: ++nextID,
				severity: changeSeverity(change),
				text: `Quota: ${change.upstream} ${change.window}: ${change.from} → ${change.to}`,
			});
		}
		// A warning that is gone no longer needs saying.
		for (const [upstream, info] of Object.entries(body.upstreams)) {
			if (!info?.warning) notices.delete(`${upstream}/warning`);
		}
		for (const { upstream, text } of warnings.observe(ticket, body)) {
			notices.set(`${upstream}/warning`, { id: ++nextID, severity: "warning", text: `Quota: ${upstream}: ${text}` });
		}
		last = { upstreams: upstreamViews(body), at: Date.now() };
		failed = false;
		publish();
	};

	const pollOnce = async (sextant: Sextant) => {
		const ticket = verdicts.ticket();
		try {
			observe(ticket, await getQuota(sextant));
		} catch {
			// Best-effort: an outage notifies nobody; the report says what is wrong.
			if (sextant.signal?.aborted || ticket < shown) return;
			failed = true;
			publish();
		}
	};

	/** One background reading; a call while one is under way shares it. */
	const poll = (sextant: Sextant): Promise<void> => {
		polling ??= pollOnce(sextant).finally(() => {
			polling = undefined;
		});
		return polling;
	};

	return {
		view,
		poll,
		subscribe(listener: (view: QuotaView) => void): () => void {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		dismiss(id: number): void {
			for (const [key, notice] of notices) if (notice.id === id) notices.delete(key);
			publish();
		},
		/** Refreshes and reads Quota and today's traffic, as asked for; it feeds the trackers like a poll. */
		async report(sextant: Sextant): Promise<QuotaReport> {
			const ticket = verdicts.ticket();
			const traffic = getUsageSummary(sextant).catch(() => undefined);
			try {
				const reading = await refreshQuota(sextant);
				const today = await traffic;
				if (today !== undefined) usage = usageView(today);
				observe(ticket, reading.body);
				return { ok: true, report: renderQuota(reading, new Date(), today) };
			} catch (error) {
				failed = true;
				publish();
				return { ok: false, error: `Telemetry Hub unavailable: ${errorMessage(error)}` };
			}
		},
		/** Polls until `signal` aborts; returns at once while polling is off (`pollMs` 0). */
		async run(options: () => Promise<MonitorOptions>, signal: AbortSignal): Promise<void> {
			while (!signal.aborted) {
				const { quotaURL, pollMs, timeoutMs } = await options();
				if (pollMs === 0 || signal.aborted) return;
				await poll({ quotaURL, timeoutMs, signal });
				// `setTimeout` takes at most 2^31 - 1 ms.
				await sleep(Math.min(pollMs, 2 ** 31 - 1), undefined, { signal }).catch(() => {});
			}
		},
	};
}
