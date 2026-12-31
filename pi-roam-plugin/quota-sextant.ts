// The HTTP calls to Sextant (the Telemetry Hub) for Quota. Server only.

import type { QuotaBody, QuotaReading, UsageSummary } from "./quota.ts";

export type Sextant = { readonly quotaURL: string; readonly timeoutMs: number; readonly signal?: AbortSignal };

export async function getQuota(sextant: Sextant): Promise<QuotaBody> {
	return parseBody(await call(sextant, "/v1/quota", "GET"));
}

/** Refreshes; if that fails, the current `GET /v1/quota` with the refresh error. Throws when both fail. */
export async function refreshQuota(sextant: Sextant): Promise<QuotaReading> {
	try {
		const body = parseBody(await call(sextant, "/v1/quota/refresh", "POST")) as QuotaBody & { fresh?: boolean };
		return { body: { upstreams: body.upstreams }, fresh: body.fresh !== false };
	} catch (error) {
		return { body: await getQuota(sextant), fresh: false, refreshError: errorMessage(error) };
	}
}

export async function getUsageSummary(sextant: Sextant): Promise<UsageSummary> {
	const usage = (await call(sextant, "/v1/usage/summary", "GET")) as UsageSummary | null;
	if (!usage?.totals || !usage.last_30m || !Array.isArray(usage.top_models)) {
		throw new Error("Sextant returned no usage summary");
	}
	return usage;
}

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

async function call({ quotaURL, timeoutMs, signal }: Sextant, path: string, method: string): Promise<unknown> {
	const timeout = AbortSignal.timeout(timeoutMs);
	const response = await fetch(`${quotaURL}${path}`, {
		method,
		signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
	});
	if (!response.ok) throw new Error(`${method} ${path}: HTTP ${response.status}`);
	return response.json();
}

function parseBody(value: unknown): QuotaBody {
	const upstreams = (value as { upstreams?: unknown } | null)?.upstreams;
	if (!upstreams || typeof upstreams !== "object") throw new Error("Sextant returned no upstreams");
	return value as QuotaBody;
}
