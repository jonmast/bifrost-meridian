// The Bifrost Gateway plugin on the server: sign-in flow, token storage, one hardcoded Claude model.

import {
	constant,
	defineFacet,
	invalid,
	type JsonValue,
	method,
	nul,
	obj,
	type PersonId,
	PluginError,
	str,
	ThingId,
	union,
} from "@earendil-works/pi-roam/v1";
import { flowOf } from "@earendil-works/pi-roam/v1/auth";
import {
	DEFAULT_PROMPT_CACHE,
	type ModelId,
	type ModelsRefreshedAt,
	PromptCache,
	type ProviderTypeId,
} from "@earendil-works/pi-roam/v1/providers";
import { thingServer } from "@earendil-works/pi-roam/v1/server";
import { CredentialFlows, saveSignInCredential } from "@earendil-works/pi-roam/v1/server/auth";
import {
	ModelDefinitions,
	ModelRows,
	modelInfo,
	modelRows,
	setPromptCache,
} from "@earendil-works/pi-roam/v1/server/providers";
import { Secrets, withSecret } from "@earendil-works/pi-roam/v1/server/secrets";
import { claudeBaseURL, DEFAULT_GATEWAY_URL, GatewayKind } from "./contract.ts";
import { messages } from "./messages.ts";
import { bifrostPlugin } from "./plugin.ts";

/** The pi-ai provider type id for our gateway (anthropic-messages API). */
const GATEWAY_PROVIDER_TYPE = "anthropic" as ProviderTypeId;

/** The one hardcoded Claude model (pi-ai's Model shape, plain JSON). */
const CLAUDE_MODEL = {
	id: "anthropic/claude-sonnet-4-6" as ModelId,
	name: "Claude Sonnet 4.6",
	api: "anthropic-messages",
	provider: GATEWAY_PROVIDER_TYPE,
	baseUrl: claudeBaseURL(DEFAULT_GATEWAY_URL),
	reasoning: false,
	input: ["text" as const, "image" as const],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 64_000,
};

/** ModelInfo summaries for the model list. */
const INFOS = [modelInfo(CLAUDE_MODEL)];

/** Table storing one Secrets token per gateway thing. */
const TokenTable = bifrostPlugin.table("tokens", {
	version: 1,
	columns: { thing: ThingId, token: str() },
	key: ["thing"],
});

/** Local service wrapping the token table: keyed reads and writes. */
const GatewayTokenStore = bifrostPlugin.local("token-store", {
	version: 1,
	params: {},
	members: {
		put: method(obj({ thing: ThingId, token: str({ max: 500 }) })),
		/** Returns the token or null when none is stored. */
		get: method(obj({ thing: ThingId }), union([str({ max: 500 }), nul()])),
		remove: method(obj({ thing: ThingId })),
	},
});

/** Local service serving the model rows (same list for every thing). */
const GatewayModelRows = bifrostPlugin.local("model-rows", {
	version: 1,
	params: {},
	members: { rows: ModelRows },
});

/** Prompt cache settings per gateway thing. */
const PromptCacheValue = bifrostPlugin.thingValue(GatewayKind, "prompt-cache", {
	version: 1,
	schema: PromptCache,
	empty: DEFAULT_PROMPT_CACHE,
});

/** The sign-in flow: one method (API key). Named as the kind. */
const flow = flowOf(GatewayKind);

export default defineFacet((host, self) => {
	// Serve the token store.
	host.serve(GatewayTokenStore, (_params, object) => {
		const tokens = object.table(TokenTable);
		return {
			put: ({ thing, token }, ctx) =>
				object.tx(async (tx) => {
					tx.put(tokens, { thing, token });
					return null;
				}, ctx),
			get: ({ thing }, ctx) => object.tx(async (tx) => (await tx.get(tokens, { thing }))?.token ?? null, ctx),
			remove: ({ thing }, ctx) =>
				object.tx(async (tx) => {
					tx.delete(tokens, { thing });
					return null;
				}, ctx),
		};
	});

	// Serve model rows (same list for every gateway thing).
	host.serve(GatewayModelRows, (_params, object) => ({
		rows: modelRows(object, constant(INFOS)),
	}));

	thingServer(host, GatewayKind, {
		values: [PromptCacheValue],
		implement: ({ thing, caller, self: object }) => {
			const promptCache = PromptCacheValue.at(object, thing);

			return {
				// Always report signedIn; authorize fails at request time if no key is stored.
				info: constant({
					providerType: GATEWAY_PROVIDER_TYPE,
					providerName: "Bifrost Gateway",
					method: "api_key" as const,
					status: "signedIn" as const,
					catalog: { kind: "listed" as const },
				}),
				models: object.list("models", object.get(GatewayModelRows, {}).rows).value,
				authorize: async (_args, ctx) => {
					const tokenStore = object.get(GatewayTokenStore, {});
					const token = await tokenStore.get({ thing }, ctx);
					if (!token) {
						throw new PluginError(
							bifrostPlugin.id("sign-in-again"),
							"bifrost: not signed in to the Bifrost Gateway",
							{ message: messages.message("notSignedIn") },
						);
					}
					// Resolve Secrets lazily so the test (no secrets plugin) can hold the kind.
					return withSecret(
						object.get(Secrets, {}),
						{ thing, token },
						(bytes) => {
							const credential = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as {
								type: string;
								key: string;
							};
							if (credential.type !== "api_key" || !credential.key) {
								throw new PluginError(
									bifrostPlugin.id("sign-in-again"),
									"bifrost: stored credential is invalid",
									{ message: messages.message("notSignedIn") },
								);
							}
							return { auth: { apiKey: credential.key } };
						},
						ctx,
					);
				},
				signInAgain: async ({ attempt }, ctx) => {
					const person = personOf(caller);
					const tokenStore = object.get(GatewayTokenStore, {});
					const { token } = await saveSignInCredential(
						{ person, attempt, flow, thing, binding: "unbound" },
						(credential) => ({ value: credential as JsonValue, metadata: null }),
						ctx,
					);
					await tokenStore.put({ thing, token }, ctx);
					return null;
				},
				modelsRefreshedAt: constant<ModelsRefreshedAt>({ kind: "none" }),
				refreshModels: async () => {
					throw invalid("args", "bifrost: no live catalog to refresh");
				},
				promptCache: promptCache.value,
				setPromptCache: (change, ctx) => setPromptCache(promptCache, change, ctx),
			};
		},
		making: async ({ thing, input, by }, ctx) => {
			// A make without an attempt is valid: the person signs in after via signInAgain.
			if (!input.attempt) return;
			const person = personOf(by);
			const { token } = await saveSignInCredential(
				{ person, attempt: input.attempt, flow, thing, binding: "unbound" },
				(credential) => ({ value: credential as JsonValue, metadata: null }),
				ctx,
			);
			const tokenStore = await ctx.get(GatewayTokenStore, {});
			await tokenStore.put({ thing, token }, ctx);
		},
		deleted: async (thing, ctx) => {
			await (await ctx.get(GatewayTokenStore, {})).remove({ thing }, ctx);
		},
	});

	// Register the API-key sign-in flow for this kind.
	self.contribute(CredentialFlows, [
		{
			flow,
			methods: [{ method: "api_key" as const, label: messages.message("apiKey") }],
			failures: "own" as const,
			run: async (interaction) => {
				const key = await interaction.prompt({
					type: "secret",
					message: "Virtual Key for the Bifrost Gateway",
				});
				const credential: JsonValue = { type: "api_key", key };
				return credential;
			},
		},
	]);

	// Register model definitions so SessionModels can resolve our model.
	self.contribute(ModelDefinitions, [
		{
			kind: GatewayKind.name,
			definition: async (_thing, model) =>
				CLAUDE_MODEL.id === model ? (CLAUDE_MODEL as unknown as JsonValue) : undefined,
		},
	]);
});

/** Extract PersonId from a Source/Caller; throws if it isn't a person. */
function personOf(by: unknown): PersonId {
	const src = by as { kind?: string; person?: PersonId };
	if (src.kind !== "person" || !src.person) {
		throw invalid("args", "bifrost: only a person may sign in");
	}
	return src.person;
}
