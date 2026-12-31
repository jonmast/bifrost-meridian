// One gateway thing's live catalog: restored from its cache, revalidated on a schedule. It knows nothing of Chord;
// `catalog-server.ts` gives it the key, the cache and the place to publish.

import {
	BACKGROUND_CONTEXT,
	type Context,
	untilAborted,
	withAbortSignal,
	withCancel,
} from "@earendil-works/pi-roam/v1";
import type { Api, Model } from "@earendil-works/pi-roam/v1/server";
import { CheckSchedule } from "@earendil-works/pi-roam/v1/server/providers";
import {
	classifyModels,
	type DiscoveredModel,
	fetchGatewayModels,
	fetchMetadata,
	type GatewayKey,
	preserveMetadata,
} from "./catalog.ts";
import { chatModel } from "./catalog-models.ts";

/** How long the Gateway and models.dev have to answer. */
const TIMEOUT_MS = 10_000;
/** A session starting this soon after a check needs none of its own. */
const RECENT_MS = 60_000;

export type CatalogSettings = {
	readonly gatewayURL: string;
	readonly metadataURL: string;
	/** The longest a start with a cached catalog waits before revalidating it. */
	readonly startupJitterMs: number;
	/** How long after a check a session start asks for none; a minute by default. */
	readonly recentMs?: number;
};

/** What is cached: the models as discovered, and when. */
export type CachedCatalog = {
	readonly gatewayURL: string;
	readonly checkedAt: number;
	readonly models: DiscoveredModel[];
};

/** What the catalog shows: its chat models, when the Gateway last listed them (0: never), and the last failure. */
export type Listing = {
	readonly models: readonly Model<Api>[];
	readonly checkedAt: number;
	readonly error: string | null;
};

export const EMPTY_LISTING: Listing = { models: [], checkedAt: 0, error: null };

export const DEFAULT_REFRESH_MS = 5 * 60_000;

export type CatalogSources = {
	/** How often to revalidate (`0`: not periodically); read at each check. */
	refreshMs(context: Context): Promise<number | undefined>;
	/** The thing's key; `null` while nobody has signed in. */
	key(context: Context): Promise<GatewayKey | null>;
	load(context: Context): Promise<string | null>;
	save(cache: string, context: Context): Promise<void>;
	/** pi-ai's own Anthropic catalog. */
	anthropic(): Promise<readonly Model<Api>[]>;
	publish(listing: Listing): void;
	log(line: string): void;
};

/** `ms` ±10%, so servers started together drift apart. */
export const jittered = (ms: number) => ms * (0.9 + Math.random() * 0.2);

export class LiveCatalog {
	readonly #settings: CatalogSettings;
	readonly #sources: CatalogSources;
	readonly #schedule = new CheckSchedule();
	#listing = EMPTY_LISTING;
	#models: DiscoveredModel[] = [];
	#running: Promise<void> | undefined;
	/** Aborted at the catalog object's end: a check is the object's, never one caller's. */
	readonly #ended = new AbortController();
	#startedAt = 0;
	/** Whether a check for a start or a new key is already on its way. */
	#pending = false;
	#wakes = 0;

	constructor(settings: CatalogSettings, sources: CatalogSources) {
		this.#settings = settings;
		this.#sources = sources;
	}

	get listing(): Listing {
		return this.#listing;
	}

	/** Shows the cached catalog, with no request, and schedules the first check: at once without one. */
	async restore(context: Context): Promise<void> {
		this.#endWith(context);
		const cached = parseCache(await this.#sources.load(context), this.#settings.gatewayURL);
		if (cached !== undefined) {
			this.#models = cached.models;
			await this.#publish(cached.checkedAt, null);
		}
		this.#pending = true;
		this.#schedule.dueIn(cached === undefined ? 0 : Math.random() * this.#settings.startupJitterMs);
	}

	/** Checks whenever one is due, until `context` ends. */
	run(context: Context): Promise<void> {
		this.#endWith(context);
		return this.#schedule.run((context) => this.check(context), context);
	}

	/** Makes a check due at once (a new key), after one under way. */
	wake(): void {
		this.#wakes++;
		this.#pending = true;
		this.#schedule.dueAt(0);
	}

	/** A session started on these models: checks soon, with startup jitter, unless one ran just now or is coming. */
	sessionStarted(): void {
		const { startupJitterMs, recentMs = RECENT_MS } = this.#settings;
		if (this.#running || this.#pending || Date.now() - this.#startedAt < recentMs) return;
		this.#pending = true;
		this.#schedule.dueIn(Math.random() * startupJitterMs);
	}

	/**
	 * Asks the Gateway now, joining a check under way. A failure keeps the last catalog, told in `listing.error`.
	 * `context` only says how long this caller waits: its end leaves the check running for the others.
	 */
	async check(context: Context): Promise<void> {
		this.#running ??= this.#check(withAbortSignal(this.#ended.signal, BACKGROUND_CONTEXT)).finally(() => {
			this.#running = undefined;
		});
		if (context.abortSignal === undefined) return this.#running;
		const { context: waiting, cancel } = withCancel(context);
		try {
			await Promise.race([this.#running, untilAborted(waiting)]);
			context.abortSignal.throwIfAborted();
		} finally {
			cancel();
		}
	}

	#endWith(context: Context): void {
		context.abortSignal?.addEventListener("abort", () => this.#ended.abort(), { once: true });
	}

	async #check(context: Context): Promise<void> {
		const wakes = this.#wakes;
		this.#startedAt = Date.now();
		this.#pending = false;
		let refreshMs = DEFAULT_REFRESH_MS;
		try {
			refreshMs = (await this.#sources.refreshMs(context)) ?? DEFAULT_REFRESH_MS;
			await this.#discover(context);
		} catch (error) {
			if (context.abortSignal?.aborted) return;
			const detail = error instanceof Error ? error.message : String(error);
			if (this.#listing.error === null) {
				this.#sources.log(`bifrost: model discovery failed, serving the cached catalog: ${detail}`);
			}
			this.#listing = { ...this.#listing, error: detail };
			this.#sources.publish(this.#listing);
		} finally {
			// A key that changed meanwhile is checked right after.
			const next = refreshMs > 0 ? jittered(refreshMs) : Number.POSITIVE_INFINITY;
			this.#schedule.dueIn(wakes === this.#wakes ? next : 0);
		}
	}

	async #discover(context: Context): Promise<void> {
		const { gatewayURL, metadataURL } = this.#settings;
		const key = await this.#sources.key(context);
		if (key === null) return;
		const timeout = AbortSignal.timeout(TIMEOUT_MS);
		const signal = context.abortSignal ? AbortSignal.any([timeout, context.abortSignal]) : timeout;
		const [ids, metadata] = await Promise.all([
			fetchGatewayModels(gatewayURL, key, signal),
			fetchMetadata(metadataURL, signal),
		]);
		this.#models = preserveMetadata(classifyModels(ids, metadata), this.#models);
		const checkedAt = Date.now();
		const recovered = this.#listing.error !== null;
		await this.#publish(checkedAt, null);
		if (recovered) this.#sources.log("bifrost: model discovery recovered");
		const cache: CachedCatalog = { gatewayURL, checkedAt, models: this.#models };
		await this.#sources.save(JSON.stringify(cache), context);
	}

	async #publish(checkedAt: number, error: string | null): Promise<void> {
		const anthropic = await this.#sources.anthropic();
		const models = this.#models.map((model) => chatModel(this.#settings.gatewayURL, model, anthropic));
		this.#listing = { models, checkedAt, error };
		this.#sources.publish(this.#listing);
	}
}

/** The cache as saved, unless it is unreadable or another Gateway's. */
function parseCache(text: string | null, gatewayURL: string): CachedCatalog | undefined {
	if (text === null) return;
	try {
		const cache = JSON.parse(text) as CachedCatalog;
		return cache.gatewayURL === gatewayURL && Array.isArray(cache.models) ? cache : undefined;
	} catch {
		return;
	}
}
