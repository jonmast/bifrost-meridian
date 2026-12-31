// The kind's sign-in flow: Pocket ID (browser, or a device code) and a Virtual Key.

import type { JsonValue } from "@earendil-works/pi-roam/v1";
import { flowOf } from "@earendil-works/pi-roam/v1/auth";
import type { CredentialFlow, CredentialInteraction } from "@earendil-works/pi-roam/v1/server/auth";
import { GatewayKind } from "./contract.ts";
import { messages } from "./messages.ts";
import { type PocketIDConfig, type PocketIDTokens, startBrowserLogin, startDeviceLogin } from "./pocket-id.ts";
import { BifrostOptions } from "./pocket-id-config.ts";
import type { StoredSecret } from "./pocket-id-credentials.ts";

export const flow = flowOf(GatewayKind);

/** Signs in with Pocket ID by the way the person picks; a browser unless they ask for a code. */
export async function signInWithPocketID(
	config: PocketIDConfig,
	interaction: CredentialInteraction,
): Promise<PocketIDTokens> {
	const way = await interaction.prompt({
		type: "select",
		message: "How do you want to sign in with Pocket ID?",
		options: [
			{ id: "browser", label: "Browser on this machine" },
			{ id: "device", label: "Device code" },
		],
		default: "browser",
	});
	if (way === "device") {
		const login = await startDeviceLogin(config, { signal: interaction.signal });
		interaction.notify({
			type: "device_code",
			userCode: login.userCode,
			verificationUri: login.verificationURI,
			...(login.verificationURIComplete === undefined
				? {}
				: { verificationUriComplete: login.verificationURIComplete }),
			intervalSeconds: login.interval,
			expiresInSeconds: Math.max(0, Math.round((login.expiresAt - Date.now()) / 1000)),
		});
		return login.tokens;
	}
	const login = await startBrowserLogin(config, interaction.signal);
	interaction.notify({ type: "auth_url", url: login.url });
	return login.tokens;
}

export const gatewayFlow: CredentialFlow = {
	flow,
	methods: [
		{ method: "oauth", label: messages.message("signInPocketID"), browser: true },
		{ method: "api_key", label: messages.message("signInApiKey") },
	],
	failures: "own",
	run: async (interaction, { method }, ctx) => {
		if (method === "oauth") {
			const options = await (await ctx.get(BifrostOptions, {})).read({}, ctx);
			const tokens = await signInWithPocketID(options, interaction);
			return { type: "oauth", ...tokens } satisfies StoredSecret as JsonValue;
		}
		const key = await interaction.prompt({ type: "secret", message: "Virtual Key for the Bifrost Gateway" });
		return { type: "api_key", key: key.trim() } satisfies StoredSecret;
	},
};
