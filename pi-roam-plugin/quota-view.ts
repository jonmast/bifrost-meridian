// Quota as the page draws it: the numbers behind each meter and today's traffic, and their wording. Pure, and imports no
// code, so the page loads it too.

import type { QuotaBody, QuotaWindow, UsageSummary } from "./quota.ts";

/** One window's meter; percentages are 0–100 and times epoch milliseconds, `null` when Sextant doesn't say. */
export type WindowView = {
	name: string;
	used: number | null;
	/** Where an even burn would be by now. */
	pace: number | null;
	verdict: string | null;
	resetsAt: number | null;
	runsOutAt: number | null;
	projected: number | null;
	stale: boolean;
};

export type UpstreamView = { name: string; warning: string | null; error: string | null; windows: WindowView[] };

type Traffic = { calls: number; tokens: number; cached: number | null };
export type UsageView = Traffic & { failed: number; models: (Traffic & { name: string })[] };

const TOP_MODELS = 5;

export function upstreamViews(body: QuotaBody): UpstreamView[] {
	return Object.entries(body.upstreams)
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([name, upstream]) => ({
			name: upstreamName(name),
			warning: upstream?.warning || null,
			error: upstream?.last_error || null,
			windows: Object.entries(upstream?.windows ?? {}).map(([window, w]) => windowView(window, w)),
		}));
}

function windowView(name: string, w: QuotaWindow): WindowView {
	const elapsed = finite(w.elapsed_fraction);
	return {
		name: windowName(name),
		used: finite(w.utilization),
		pace: elapsed === null ? null : clamp(elapsed * 100),
		verdict: w.verdict || null,
		resetsAt: time(w.resets_at),
		runsOutAt: time(w.projected_exhaustion),
		projected: finite(w.projected_used_percent),
		stale: w.stale === true,
	};
}

export function usageView({ totals, top_models }: UsageSummary): UsageView {
	return {
		calls: totals.calls,
		failed: totals.failures,
		tokens: totals.total_tokens,
		cached: cached(totals),
		models: top_models
			.filter((m) => m.model && m.tokens > 0)
			.slice(0, TOP_MODELS)
			.map((m) => ({ name: m.model, calls: m.calls, tokens: m.tokens, cached: cached(m) })),
	};
}

/** Cache reads as a percentage of input tokens. */
function cached(t: { input_tokens?: number; cache_read_tokens?: number }): number | null {
	return t.input_tokens && t.cache_read_tokens !== undefined ? (t.cache_read_tokens / t.input_tokens) * 100 : null;
}

const UPSTREAM_NAMES: Record<string, string> = { claude: "Claude", copilot: "Copilot", "opencode-go": "OpenCode Go" };
const upstreamName = (name: string) => UPSTREAM_NAMES[name] ?? name;

const UNITS: Record<string, string> = { h: "hour", d: "day" };

/** `7d_fable` as `7-day · Fable`, `monthly` as `Monthly`. */
export function windowName(name: string): string {
	const [head = "", ...rest] = name.split("_");
	const span = /^(\d+)([hd])$/.exec(head);
	const label = span ? `${span[1]}-${UNITS[span[2] ?? ""]}` : capital(head);
	return [label, ...rest.map(capital)].join(" · ");
}

const capital = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);

export const clamp = (value: number) => Math.max(0, Math.min(100, value));

export type Pace = { kind: "on" } | { kind: "over" | "under"; points: number };

/** How far from an even burn a window is; within a point of it is on pace. */
export function paceOf(w: Pick<WindowView, "used" | "pace">): Pace | undefined {
	if (w.used === null || w.pace === null) return undefined;
	const points = w.used - w.pace;
	if (Math.abs(points) < 1) return { kind: "on" };
	return { kind: points > 0 ? "over" : "under", points: Math.round(Math.abs(points)) };
}

/** `12m`, `2h 6m`, `3d 4h`. */
export function formatSpan(ms: number): string {
	const minutes = Math.max(1, Math.round(ms / 60_000));
	const [d, h, m] = [Math.floor(minutes / 1440), Math.floor((minutes % 1440) / 60), minutes % 60];
	const parts = d > 0 ? [d && `${d}d`, h && `${h}h`] : [h && `${h}h`, m && `${m}m`];
	return parts.filter(Boolean).join(" ");
}

function finite(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function time(iso: string | null | undefined): number | null {
	return iso ? finite(Date.parse(iso)) : null;
}
