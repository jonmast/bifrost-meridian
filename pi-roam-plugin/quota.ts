// Quota logic, ported from `client-shared/src/quota.ts` and the pieces of `quota-chart.ts` the report needs (the plugin
// is installed alone, so it can't depend on them): the reading's shape, its text, and what changed between readings.
// Pure: no I/O.

/** One window of `GET /v1/quota`. */
export type QuotaWindow = {
	utilization: number;
	resets_at: string | null;
	stale: boolean;
	projected_exhaustion: string | null;
	verdict: string | null;
	confidence: string | null;
	/** The utilization projected at reset that `verdict` is based on. */
	projected_used_percent?: number | null;
	/** How far through the window the reading is, 0–1. */
	elapsed_fraction?: number | null;
	seeded?: boolean;
};

export type QuotaUpstream = {
	last_error: string | null;
	/** Something to tell the user that isn't an error, e.g. a login that expires; stable while the situation holds. */
	warning?: string | null;
	windows: Record<string, QuotaWindow>;
};

export type QuotaBody = { upstreams: Record<string, QuotaUpstream> };

export type QuotaReading = {
	body: QuotaBody;
	/** `false` when Sextant throttled the refresh and returned its latest data instead, or a call failed. */
	fresh: boolean;
	/** Set when the refresh call itself failed; `body` is still the current `GET /v1/quota`. */
	refreshError?: string;
};

/** `GET /v1/usage/summary`: the Gateway's traffic since the start of today. */
export type UsageSummary = {
	totals: {
		calls: number;
		failures: number;
		total_tokens: number;
		input_tokens: number;
		cache_read_tokens: number;
	};
	last_30m: { rpm: number; tpm: number };
	top_models: Array<{
		model: string;
		calls: number;
		tokens: number;
		input_tokens?: number;
		cache_read_tokens?: number;
	}>;
};

export type VerdictChange = { upstream: string; window: string; from: string; to: string };

/** Verdicts from least to most severe. */
const VERDICT_ORDER = ["on_track", "tight", "will_exhaust"];
/** Projected percent at which each verdict starts (Sextant's `verdictFor`). */
const VERDICT_FLOOR: Record<string, number> = { tight: 90, will_exhaust: 100 };
/** How far below a verdict's floor the projection must fall before an easing is reported. */
export const VERDICT_HYSTERESIS = 5;

/**
 * The verdict to report for a window. Escalations are reported at once; an easing only once the projection has fallen
 * `VERDICT_HYSTERESIS` points below the current verdict's floor, so one hovering on a boundary stays quiet.
 */
export function settleVerdict(
	previous: string | undefined,
	next: string,
	projected: number | null | undefined,
): string {
	if (previous === undefined || typeof projected !== "number" || !Number.isFinite(projected)) return next;
	const from = VERDICT_ORDER.indexOf(previous);
	const to = VERDICT_ORDER.indexOf(next);
	if (from < 0 || to < 0 || to >= from) return next;
	const floor = VERDICT_FLOOR[previous];
	if (floor === undefined || projected < floor - VERDICT_HYSTERESIS) return next;
	return previous;
}

/**
 * Remembers the last reported verdict of every window and reports changes. Readings are observed in the order they were
 * requested, so a slow poll can't flip a verdict back after a newer reading: take a ticket before each request and
 * observe its reading with it. A window seen for the first time is not a change; one missing keeps its verdict.
 */
export function verdictTracker() {
	const seen = new Map<string, string>();
	let requested = 0;
	let observed = 0;
	return {
		ticket: () => ++requested,
		observe: (ticket: number, body: QuotaBody): VerdictChange[] => {
			if (ticket < observed) return [];
			observed = ticket;
			const changes: VerdictChange[] = [];
			for (const [upstream, info] of Object.entries(body.upstreams)) {
				for (const [window, w] of Object.entries(info?.windows ?? {})) {
					if (typeof w?.verdict !== "string" || !w.verdict) continue;
					const key = `${upstream}/${window}`;
					const from = seen.get(key);
					const to = settleVerdict(from, w.verdict, w.projected_used_percent);
					seen.set(key, to);
					if (from !== undefined && from !== to) changes.push({ upstream, window, from, to });
				}
			}
			return changes;
		},
	};
}

export type Severity = "info" | "warning" | "error";

/** How loudly to announce a verdict change. */
export function changeSeverity(change: VerdictChange): Severity {
	return change.to === "on_track" ? "info" : change.to === "will_exhaust" ? "error" : "warning";
}

export type QuotaWarning = { upstream: string; text: string };

/**
 * Reports each Upstream's warnings once: the text is stable while the situation holds, so a changed text is a new warning
 * and one that disappears and comes back unchanged isn't. `observe` takes the reading's ticket from `verdictTracker`.
 */
export function warningTracker() {
	const announced = new Set<string>();
	let observed = 0;
	return {
		observe: (ticket: number, body: QuotaBody): QuotaWarning[] => {
			if (ticket < observed) return [];
			observed = ticket;
			const warnings: QuotaWarning[] = [];
			for (const [upstream, info] of Object.entries(body.upstreams)) {
				const text = info?.warning;
				if (typeof text !== "string" || text === "") continue;
				const key = JSON.stringify([upstream, text]);
				if (announced.has(key)) continue;
				announced.add(key);
				warnings.push({ upstream, text });
			}
			return warnings;
		},
	};
}

/** The reading as text: every Upstream's windows against an even pace, then today's traffic when `usage` is given. */
export function renderQuota(reading: QuotaReading, now = new Date(), usage?: UsageSummary): string {
	const lines: string[] = [];
	if (reading.refreshError) lines.push(`Refresh failed (${reading.refreshError}); showing the latest data.`);
	else if (!reading.fresh)
		lines.push("Not fresh: the refresh was throttled or a poll failed; showing the latest data.");

	const upstreams = Object.entries(reading.body.upstreams).sort(([a], [b]) => a.localeCompare(b));
	if (upstreams.length === 0) lines.push("No Upstreams reported.");
	for (const [name, upstream] of upstreams) {
		if (lines.length > 0) lines.push("");
		lines.push(name);
		if (upstream?.warning) lines.push(`  warning: ${upstream.warning}`);
		if (upstream?.last_error) lines.push(`  last error: ${upstream.last_error}`);
		const windows = Object.entries(upstream?.windows ?? {});
		if (windows.length === 0) lines.push("  no readings yet");
		for (const [window, w] of windows) lines.push(`  ${renderWindow(window, w, now)}`);
	}
	if (usage) lines.push("", ...renderUsage(usage));
	return lines.join("\n");
}

function renderWindow(name: string, w: QuotaWindow, now: Date) {
	const parts = [`${name}: ${percent(w.utilization)}`];
	if (w.resets_at) parts.push(`resets ${when(w.resets_at, now)}`);
	if (w.verdict) parts.push(w.confidence ? `${w.verdict} (${w.confidence} confidence)` : w.verdict);
	const pace = paceText(w);
	if (pace) parts.push(pace);
	if (w.projected_exhaustion) parts.push(`exhausts ${when(w.projected_exhaustion, now)}`);
	if (finite(w.projected_used_percent)) parts.push(`→${percent(w.projected_used_percent)} at reset`);
	const flags = [w.stale && "stale", w.seeded && "seeded"].filter(Boolean);
	if (flags.length > 0) parts.push(`[${flags.join(", ")}]`);
	return parts.join(" · ");
}

/** Utilization against an even burn over the window so far; within a point of it is on pace. */
function paceText(w: QuotaWindow): string | undefined {
	if (!finite(w.elapsed_fraction) || !finite(w.utilization)) return undefined;
	const points = w.utilization - Math.max(0, Math.min(100, w.elapsed_fraction * 100));
	if (Math.abs(points) < 1) return "on pace";
	return `${Math.round(Math.abs(points))} points ${points > 0 ? "ahead of" : "behind"} pace`;
}

function renderUsage({ totals, last_30m, top_models }: UsageSummary): string[] {
	const share = (t: { input_tokens?: number; cache_read_tokens?: number }) =>
		t.input_tokens && t.cache_read_tokens !== undefined
			? ` (${percent((t.cache_read_tokens / t.input_tokens) * 100)} of input from cache)`
			: "";
	const lines = [
		"Today through the Gateway",
		`  ${count(totals.calls)} calls (${count(totals.failures)} failed) · ${count(totals.total_tokens)} tokens${share(totals)}`,
		`  last 30m: ${count(last_30m.rpm)} requests/min · ${count(last_30m.tpm)} tokens/min`,
	];
	for (const m of top_models.filter((m) => m.model && m.tokens > 0).slice(0, 5)) {
		lines.push(`  ${m.model}: ${count(m.tokens)} tokens, ${count(m.calls)} calls${share(m)}`);
	}
	return lines;
}

function finite(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function percent(value: number | null | undefined) {
	return finite(value) ? `${Math.round(value * 10) / 10}%` : "?";
}

/** `900`, `4.2k`, `84k`, `1.3M`, `2.1B`. */
export function count(n: number): string {
	for (const [size, suffix] of [
		[1e9, "B"],
		[1e6, "M"],
		[1e3, "k"],
	] as const) {
		if (n < size) continue;
		const v = n / size;
		return `${v < 10 ? v.toFixed(1).replace(/\.0$/, "") : Math.round(v)}${suffix}`;
	}
	return String(Math.round(n * 10) / 10);
}

function when(iso: string, now: Date) {
	const at = new Date(iso);
	if (Number.isNaN(at.getTime())) return iso;
	const minutes = Math.round((at.getTime() - now.getTime()) / 60_000);
	if (minutes <= 0) return `${iso} (passed)`;
	const d = Math.floor(minutes / 1440);
	const h = Math.floor((minutes % 1440) / 60);
	const m = minutes % 60;
	const span = [d && `${d}d`, h && `${h}h`, (m || (!d && !h)) && `${m}m`].filter(Boolean).join(" ");
	return `in ${span} (${iso})`;
}
