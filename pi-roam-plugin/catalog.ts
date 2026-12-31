// The Gateway's model list, enriched from models.dev. Ported from client-shared/src/catalog.ts and variants.ts: the
// plugin installs on its own, so it can't import the workspace package.

import { MACHINE_HEADER } from "./machine.ts";

/** What a request to the Gateway is made with: the Virtual Key or token, and this machine's name. */
export type GatewayKey = { readonly apiKey: string; readonly machine?: string | undefined };

/** Context and output limits for models no metadata source knows. */
export const FALLBACK_LIMIT = { context: 128_000, output: 8_192 };

/** The Upstreams served, by the prefix the Gateway lists their models under. */
export const UPSTREAMS = ["anthropic", "opencode-go", "github-copilot"] as const;
export type Upstream = (typeof UPSTREAMS)[number];

export type Cost = { input: number; output: number; cacheRead: number; cacheWrite: number };

export type DiscoveredModel = {
	upstream: Upstream;
	/** The Gateway's ID without its provider prefix. */
	id: string;
	name: string;
	/** Whether models.dev says the model reasons; absent when it does not say. */
	reasoning?: boolean;
	/** Reasoning effort levels (none: no selectable level). */
	efforts: string[];
	input: string[];
	limit: { context: number; output: number };
	cost: Cost;
	/** Whether metadata described this model: a previously enriched copy wins over one that isn't. */
	enriched: boolean;
};

type Metadata = Partial<Pick<DiscoveredModel, "name" | "reasoning" | "efforts" | "input" | "limit" | "cost">>;

/** models.dev metadata, by models.dev provider ID then model ID. */
export type MetadataCatalog = Record<string, Record<string, Metadata>>;

/**
 * Effort levels per Go model, for models.dev being unreachable or not knowing one. The same table as
 * client-shared/src/variants.ts (snapshotted from models.dev, 2026-09-27).
 */
const GO_REASONING_FALLBACK: Readonly<Record<string, readonly string[]>> = {
	"deepseek-v4-flash": ["low", "high", "max"],
	"deepseek-v4-flash-vision-exp": ["low", "high", "max"],
	"deepseek-v4-pro": ["high", "max"],
	"deepseek-v4.1-flash": ["low", "high", "max"],
	"glm-5.2": ["high", "max"],
	"glm-5.3": ["low", "high", "max"],
	"glm-5.3-flash": ["low", "high", "max"],
	"gpt-5.6-luna": ["none", "low", "medium", "high", "xhigh", "max"],
	"gpt-6-luna": ["none", "low", "medium", "high", "xhigh", "max"],
	"grok-4.6": ["low", "medium", "high", "xhigh"],
	"grok-4.7": ["low", "medium", "high", "xhigh"],
	hy3: ["none", "low", "high"],
	"hy4-preview": ["none", "high"],
	"kimi-k3": ["max"],
	"muse-spark-1.2-contributor": ["minimal", "low", "medium", "high", "xhigh"],
	"muse-spark-1.3-contributor": ["minimal", "low", "medium", "high", "xhigh"],
	"qwen3.8-flash": ["low", "medium", "xhigh"],
	"qwen3.8-max": ["low", "medium", "xhigh"],
	"space-bunny-free": ["low", "medium", "high", "xhigh", "max"],
};

/** The Gateway's model IDs (`<provider>/<model>`), deduplicated; throws when the Gateway can't list them. */
export async function fetchGatewayModels(
	gatewayURL: string,
	{ apiKey, machine }: GatewayKey,
	signal: AbortSignal,
): Promise<string[]> {
	const response = await fetch(`${gatewayURL}/v1/models`, {
		headers: { Authorization: `Bearer ${apiKey}`, ...(machine === undefined ? {} : { [MACHINE_HEADER]: machine }) },
		signal,
	});
	if (!response.ok) {
		const detail = (await response.text()).trim().slice(0, 300).replaceAll(apiKey, "[key]");
		throw new Error(`Gateway model discovery failed with HTTP ${response.status}${detail ? `: ${detail}` : ""}`);
	}
	const body: unknown = await response.json();
	if (!isRecord(body) || !Array.isArray(body.data)) throw new Error("Gateway model list is missing the data array");
	const ids = body.data.flatMap((item) => (isRecord(item) && typeof item.id === "string" ? [item.id] : []));
	return [...new Set(ids)];
}

/** models.dev's metadata; empty when it can't be read, which leaves the models on fallbacks. */
export async function fetchMetadata(url: string, signal: AbortSignal): Promise<MetadataCatalog> {
	try {
		const response = await fetch(url, { signal });
		return response.ok ? parseMetadata(await response.json()) : {};
	} catch {
		return {};
	}
}

export function parseMetadata(input: unknown): MetadataCatalog {
	if (!isRecord(input)) return {};
	const catalog: MetadataCatalog = {};
	for (const upstream of UPSTREAMS) {
		const provider = input[upstream];
		if (!isRecord(provider) || !isRecord(provider.models)) continue;
		catalog[upstream] = Object.fromEntries(
			Object.entries(provider.models).flatMap(([id, model]) =>
				isRecord(model) ? [[id, parseModelMetadata(model)]] : [],
			),
		);
	}
	return catalog;
}

/** The models of the served Upstreams among `modelIDs`; any other Upstream's are ignored. */
export function classifyModels(modelIDs: readonly string[], metadata: MetadataCatalog): DiscoveredModel[] {
	return modelIDs.flatMap((gatewayID) => {
		const slash = gatewayID.indexOf("/");
		const upstream = UPSTREAMS.find((known) => known === gatewayID.slice(0, slash));
		const id = gatewayID.slice(slash + 1);
		if (slash < 0 || upstream === undefined || id === "") return [];
		const known = metadata[upstream]?.[id];
		return [
			{
				upstream,
				id,
				name: known?.name ?? id,
				...(known?.reasoning === undefined ? {} : { reasoning: known.reasoning }),
				// The static table is OpenCode Go's: a bare ID another Upstream serves has other levels.
				efforts: known?.efforts ?? (upstream === "opencode-go" ? [...(GO_REASONING_FALLBACK[id] ?? [])] : []),
				input: known?.input ?? ["text"],
				limit: known?.limit ?? FALLBACK_LIMIT,
				cost: known?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				enriched: known !== undefined,
			},
		];
	});
}

/** Restores models a metadata outage stripped to fallbacks, so a degraded reading never overwrites a good one. */
export function preserveMetadata(
	fresh: readonly DiscoveredModel[],
	previous: readonly DiscoveredModel[],
): DiscoveredModel[] {
	const known = new Map(previous.filter((m) => m.enriched).map((m) => [`${m.upstream}/${m.id}`, m]));
	return fresh.map((model) => (model.enriched ? model : (known.get(`${model.upstream}/${model.id}`) ?? model)));
}

function parseModelMetadata(model: Record<string, unknown>): Metadata {
	const limit = isRecord(model.limit) ? model.limit : undefined;
	const modalities = isRecord(model.modalities) ? model.modalities : undefined;
	const input = stringArray(modalities?.input);
	const cost = isRecord(model.cost) ? model.cost : undefined;
	const price = (value: unknown) => (typeof value === "number" && value >= 0 ? value : 0);
	// Absent: unknown. Empty: models.dev describes the reasoning but offers no effort levels.
	const efforts = Array.isArray(model.reasoning_options)
		? [
				...new Set(
					model.reasoning_options.flatMap((option) =>
						isRecord(option) && option.type === "effort" ? (stringArray(option.values) ?? []) : [],
					),
				),
			]
		: undefined;
	return {
		...(typeof model.name === "string" && model.name.trim() !== "" ? { name: model.name } : {}),
		...(typeof model.reasoning === "boolean" ? { reasoning: model.reasoning } : {}),
		...(limit && isPositiveInteger(limit.context) && isPositiveInteger(limit.output)
			? { limit: { context: limit.context, output: limit.output } }
			: {}),
		...(input ? { input } : {}),
		...(cost
			? {
					cost: {
						input: price(cost.input),
						output: price(cost.output),
						cacheRead: price(cost.cache_read),
						cacheWrite: price(cost.cache_write),
					},
				}
			: {}),
		...(efforts ? { efforts } : {}),
	};
}

function stringArray(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return;
	const items = value.filter((item): item is string => typeof item === "string" && item !== "");
	return items.length > 0 ? items : undefined;
}

function isPositiveInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value > 0;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
