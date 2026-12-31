// The plugin's options, from `jonmast.bifrost.json` in the Pi's config folder (the device policy's over it). A sign-in
// runs before there is a gateway thing, so these are the Pi's, not a thing's.

import { method, num, obj, opt, str } from "@earendil-works/pi-roam/v1";
import { ConfigFiles, configFile, defineConfigFile } from "@earendil-works/pi-roam/v1/server";
import { machineName } from "./machine.ts";
import { bifrostPlugin } from "./plugin.ts";
import {
	DEFAULT_POCKET_ID_CLIENT_ID,
	DEFAULT_POCKET_ID_ISSUER,
	DEFAULT_POCKET_ID_RESOURCE,
	type PocketIDConfig,
} from "./pocket-id.ts";

const Options = obj({
	pocketIDIssuer: opt(str()),
	pocketIDClientID: opt(str()),
	pocketIDResource: opt(str()),
	machine: opt(str()),
	refreshMs: opt(num()),
	/** Sextant: see `quota-url.ts`, which holds the default. */
	quotaURL: opt(str()),
	/** How often Quota is polled while a session is on screen (default 60000, 0: off), and each call's time limit. */
	quotaPollMs: opt(num()),
	quotaTimeoutMs: opt(num()),
});

const ConfigFile = defineConfigFile({
	name: "jonmast.bifrost.json",
	format: "jsonc",
	schema: Options,
	display: {},
	reporters: [],
});

/** The options with their defaults. */
export const BifrostOptions = bifrostPlugin.local("options", {
	version: 1,
	params: {},
	members: {
		read: method(
			obj({}),
			obj({
				issuer: str(),
				clientID: str(),
				resource: str(),
				machine: opt(str()),
				refreshMs: opt(num()),
				quotaURL: opt(str()),
				quotaPollMs: opt(num()),
				quotaTimeoutMs: opt(num()),
			}),
		),
	},
});

export type ResolvedOptions = PocketIDConfig & {
	readonly machine?: string;
	readonly refreshMs?: number;
	readonly quotaURL?: string;
	readonly quotaPollMs?: number;
	readonly quotaTimeoutMs?: number;
};

export function resolveOptions(input: {
	readonly pocketIDIssuer?: string;
	readonly pocketIDClientID?: string;
	readonly pocketIDResource?: string;
	readonly machine?: string;
	readonly refreshMs?: number;
	readonly quotaURL?: string;
	readonly quotaPollMs?: number;
	readonly quotaTimeoutMs?: number;
}): ResolvedOptions {
	const machine = machineName(input.machine);
	return {
		issuer: input.pocketIDIssuer || DEFAULT_POCKET_ID_ISSUER,
		clientID: input.pocketIDClientID || DEFAULT_POCKET_ID_CLIENT_ID,
		resource: input.pocketIDResource || DEFAULT_POCKET_ID_RESOURCE,
		...(machine === undefined ? {} : { machine }),
		...(input.refreshMs === undefined ? {} : { refreshMs: input.refreshMs }),
		...(input.quotaURL === undefined ? {} : { quotaURL: input.quotaURL }),
		...(input.quotaPollMs === undefined ? {} : { quotaPollMs: input.quotaPollMs }),
		...(input.quotaTimeoutMs === undefined ? {} : { quotaTimeoutMs: input.quotaTimeoutMs }),
	};
}

export function serveOptions(
	host: Parameters<Parameters<typeof import("@earendil-works/pi-roam/v1").defineFacet>[0]>[0],
	self: Parameters<Parameters<typeof import("@earendil-works/pi-roam/v1").defineFacet>[0]>[1],
): void {
	self.contribute(ConfigFiles, [ConfigFile]);
	host.serve(BifrostOptions, (_params, object) => {
		const state = object.follow(configFile(object, ConfigFile).attach);
		return {
			read: async () => {
				const { admin, pi } = state.value.layers;
				return resolveOptions({
					...(pi.kind === "read" ? pi.value : {}),
					...(admin.kind === "read" ? admin.value : {}),
				});
			},
		};
	});
}
