// The live catalog on the server: one `GatewayCatalog` object per gateway thing, its cache in a table, and the kind's
// model definitions.

import {
	arr,
	epochOf,
	type FacetHost,
	type JsonValue,
	method,
	nul,
	obj,
	type PiRoamPrincipal,
	str,
	ThingId,
	union,
	unknown,
} from "@earendil-works/pi-roam/v1";
import { ModelCatalog, ModelsRefreshedAt, TypedModelInfo } from "@earendil-works/pi-roam/v1/providers";
import { loadProvider } from "@earendil-works/pi-roam/v1/server";
import {
	type ModelDefinitionSource,
	ModelRows,
	modelDefinition,
	modelInfo,
	modelRows,
	typedModelInfo,
} from "@earendil-works/pi-roam/v1/server/providers";
import { type CatalogSettings, EMPTY_LISTING, type Listing, LiveCatalog } from "./catalog-live.ts";
import { classifierModels } from "./catalog-models.ts";
import { DEFAULT_GATEWAY_URL, GatewayKind } from "./contract.ts";
import { messages } from "./messages.ts";
import { bifrostPlugin } from "./plugin.ts";
import { BifrostOptions } from "./pocket-id-config.ts";
import { GatewayCredential } from "./pocket-id-credentials.ts";

/** The server's environment may name another Gateway or metadata source (tests). */
function settings(): CatalogSettings {
	const env = process.env;
	return {
		gatewayURL: (env.PI_ROAM_BIFROST_GATEWAY || DEFAULT_GATEWAY_URL).replace(/\/+$/, ""),
		metadataURL: env.PI_ROAM_BIFROST_MODELS_DEV || "https://models.dev/api.json",
		startupJitterMs: 10_000,
	};
}

/** The cached catalog of each gateway thing, as JSON. */
const CatalogTable = bifrostPlugin.table("catalog", {
	version: 1,
	columns: { thing: ThingId, catalog: str() },
	key: ["thing"],
});

/** The table's object: one for the Pi, as only such an object may hold tables. */
const CatalogStore = bifrostPlugin.local("catalog-store", {
	version: 1,
	params: {},
	members: {
		get: method(obj({ thing: ThingId }), union([str(), nul()])),
		put: method(obj({ thing: ThingId, catalog: str() })),
		remove: method(obj({ thing: ThingId })),
	},
});

/** One gateway thing's live catalog. */
export const GatewayCatalog = bifrostPlugin.local("live-catalog", {
	version: 1,
	params: { thing: ThingId },
	members: {
		rows: ModelRows,
		typed: arr(TypedModelInfo),
		catalog: ModelCatalog,
		refreshedAt: ModelsRefreshedAt,
		/** The model's definition as plain JSON; `null`: not offered. */
		definition: method(obj({ model: str() }), unknown()),
		/** Asks the Gateway now; answers why it failed, or `null`. */
		refresh: method(obj({}), union([str(), nul()])),
		/** A new key: check again soon. */
		keyChanged: method(obj({}), nul()),
		remove: method(obj({})),
	},
});

/** Serves `GatewayCatalog`, its key the thing's credential. */
export function serveCatalog(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(CatalogStore, (_params, self) => {
		const table = self.table(CatalogTable);
		return {
			get: ({ thing }, ctx) => self.tx(async (tx) => (await tx.get(table, { thing }))?.catalog ?? null, ctx),
			put: (row, ctx) =>
				self.tx(async (tx) => {
					tx.put(table, row);
					return null;
				}, ctx),
			remove: ({ thing }, ctx) =>
				self.tx(async (tx) => {
					tx.delete(table, { thing });
					return null;
				}, ctx),
		};
	});

	host.serve(GatewayCatalog, ({ thing }, self) => {
		const config = settings();
		const store = self.get(CatalogStore, {});
		const credential = self.get(GatewayCredential, { thing });
		const options = self.get(BifrostOptions, {});
		const listing = self.writable<Listing>(EMPTY_LISTING);
		const classifiers = classifierModels(config.gatewayURL);
		const catalog = new LiveCatalog(config, {
			refreshMs: async (ctx) => (await options.read({}, ctx)).refreshMs,
			key: async (ctx) => {
				try {
					return await credential.auth({}, ctx);
				} catch (error) {
					// Nobody has signed in (or must again): nothing to ask the Gateway with.
					if (credential.signIn.value?.status === "signInAgain") return null;
					throw error;
				}
			},
			load: (ctx) => store.get({ thing }, ctx),
			save: async (text, ctx) => {
				await store.put({ thing, catalog: text }, ctx);
			},
			anthropic: async () => (await loadProvider("anthropic"))?.getModels() ?? [],
			publish: (next) => listing.set(next),
			log: (line) => console.warn(line),
		});
		self.open(
			(ctx) => catalog.restore(ctx),
			() => {},
		);
		self.onLive((ctx) => catalog.run(ctx));
		return {
			rows: modelRows(
				self,
				self.derive([listing], ([now]) => now.models.map(modelInfo)),
			),
			typed: self.derive([listing], () => classifiers.map(typedModelInfo)),
			catalog: self.derive([listing], ([now]): ModelCatalog => {
				// A cached catalog is served as it is; only having none to show is a failure.
				if (now.error === null || now.models.length > 0) return { kind: "listed" };
				return { kind: "failed", message: messages.message("modelsUnlisted"), details: now.error };
			}),
			refreshedAt: self.derive(
				[listing],
				([now]): ModelsRefreshedAt =>
					now.checkedAt === 0 ? { kind: "never" } : { kind: "refreshed", at: epochOf(now.checkedAt) },
			),
			definition: async ({ model }, ctx) => {
				// A session's worker asks as it starts on a model.
				catalog.sessionStarted();
				const find = () => [...catalog.listing.models, ...classifiers].find((known) => known.id === model);
				// Nothing listed yet (a first start): wait for the check.
				if (find() === undefined && catalog.listing.checkedAt === 0) await catalog.check(ctx);
				const found = find();
				return found === undefined ? null : modelDefinition(found);
			},
			refresh: async (_args, ctx) => {
				await catalog.check(ctx);
				return catalog.listing.error;
			},
			keyChanged: async () => {
				catalog.wake();
				return null;
			},
			remove: async (_args, ctx) => {
				await store.remove({ thing }, ctx);
				return null;
			},
		};
	});
}

/** The kind's model definitions: its chat models and classifiers as the thing's catalog has them now. */
export const GATEWAY_MODEL_DEFINITIONS: ModelDefinitionSource = {
	kind: GatewayKind.name,
	definition: async (thing, model, ctx) => {
		const catalog = await ctx.get(GatewayCatalog, { thing });
		return ((await catalog.definition({ model }, ctx)) ?? undefined) as JsonValue | undefined;
	},
	typed: async (thing, ctx) => (await ctx.get(GatewayCatalog, { thing })).typed.value,
};
