// The Bifrost Gateway plugin on the server: sign-in and the live model catalog.

import {
	type Ctx,
	defineFacet,
	type IdOf,
	invalid,
	type PersonId,
	type PiRoamPrincipal,
	PluginError,
} from "@earendil-works/pi-roam/v1";
import type { AttemptId } from "@earendil-works/pi-roam/v1/auth";
import { DEFAULT_PROMPT_CACHE, PromptCache } from "@earendil-works/pi-roam/v1/providers";
import { thingServer } from "@earendil-works/pi-roam/v1/server";
import { CredentialFlows, saveSignInCredential } from "@earendil-works/pi-roam/v1/server/auth";
import { ModelDefinitions, setPromptCache } from "@earendil-works/pi-roam/v1/server/providers";
import { serveSessionCache } from "./cache-server.ts";
import { GATEWAY_PROVIDER_TYPE } from "./catalog-models.ts";
import { GATEWAY_MODEL_DEFINITIONS, GatewayCatalog, serveCatalog } from "./catalog-server.ts";
import { GatewayKind } from "./contract.ts";
import { messages } from "./messages.ts";
import { bifrostPlugin } from "./plugin.ts";
import { GatewayCredential, machineHeaders, type StoredSecret, serveCredentials } from "./pocket-id-credentials.ts";
import { flow, gatewayFlow } from "./pocket-id-flow.ts";
import { serveQuota } from "./quota-server.ts";

/** Prompt cache settings per gateway thing. */
const PromptCacheValue = bifrostPlugin.thingValue(GatewayKind, "prompt-cache", {
	version: 1,
	schema: PromptCache,
	empty: DEFAULT_PROMPT_CACHE,
});

export default defineFacet((host, self) => {
	serveCredentials(host, self);

	serveCatalog(host);
	serveSessionCache(host);
	serveQuota(host);

	thingServer(host, GatewayKind, {
		values: [PromptCacheValue],
		implement: ({ thing, caller, self: object }) => {
			const promptCache = PromptCacheValue.at(object, thing);

			const credential = object.get(GatewayCredential, { thing });

			const catalog = object.get(GatewayCatalog, { thing });

			return {
				info: object.derive([credential.signIn, catalog.catalog], ([signIn, listed]) => ({
					providerType: GATEWAY_PROVIDER_TYPE,
					providerName: "Bifrost Gateway",
					...signIn,
					catalog: listed,
				})),
				models: object.list("models", catalog.rows).value,
				authorize: async (_args, ctx) => {
					const { apiKey, machine } = await credential.auth({}, ctx);
					return { auth: { apiKey, ...machineHeaders(machine) } };
				},
				signInAgain: async ({ attempt }, ctx) => {
					await credential.select(await adopt(personOf(caller), attempt, thing, ctx), ctx);
					await catalog.keyChanged({}, ctx);
					return null;
				},
				modelsRefreshedAt: object.derive([catalog.refreshedAt], ([at]) => at),
				refreshModels: async (_args, ctx) => {
					const failure = await catalog.refresh({}, ctx);
					if (failure !== null) {
						throw new PluginError(bifrostPlugin.id("refresh-failed"), `bifrost: ${failure}`, {
							message: messages.message("modelsUnlisted"),
						});
					}
					return null;
				},
				promptCache: promptCache.value,
				setPromptCache: (change, ctx) => setPromptCache(promptCache, change, ctx),
			};
		},
		making: async ({ thing, input, by }, ctx) => {
			// A make without an attempt is valid: the person signs in after via signInAgain.
			if (!input.attempt) return;
			const selected = await adopt(personOf(by), input.attempt, thing, ctx);
			await (await ctx.get(GatewayCredential, { thing })).select(selected, ctx);
			// The catalog may have opened before there was a key.
			await (await ctx.get(GatewayCatalog, { thing })).keyChanged({}, ctx);
		},
		deleted: async (thing, ctx) => {
			await (await ctx.get(GatewayCredential, { thing })).remove({}, ctx);
			await (await ctx.get(GatewayCatalog, { thing })).remove({}, ctx);
		},
	});

	self.contribute(CredentialFlows, [gatewayFlow]);

	self.contribute(ModelDefinitions, [GATEWAY_MODEL_DEFINITIONS]);
});

/** Stores the finished sign-in in Secrets under `thing`; its token and how it signs in. */
async function adopt(person: PersonId, attempt: AttemptId, thing: IdOf<typeof GatewayKind>, ctx: Ctx<PiRoamPrincipal>) {
	const { token, metadata } = await saveSignInCredential(
		{ person, attempt, flow, thing, binding: "unbound" },
		(credential) => ({ value: credential, metadata: (credential as StoredSecret).type }),
		ctx,
	);
	return { token, method: metadata };
}

/** Extract PersonId from a Source/Caller; throws if it isn't a person. */
function personOf(by: unknown): PersonId {
	const src = by as { kind?: string; person?: PersonId };
	if (src.kind !== "person" || !src.person) {
		throw invalid("args", "bifrost: only a person may sign in");
	}
	return src.person;
}
