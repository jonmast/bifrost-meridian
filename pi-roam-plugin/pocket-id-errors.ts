// The Gateway's 401 on a Pocket ID token, said as what to do about it, on the worker's request code.

import { createAssistantMessageEventStream, type Provider } from "@earendil-works/pi-roam/v1/worker";
import { isPocketIDPluginOff, isPocketIDToken, POCKET_ID_PLUGIN_OFF } from "./pocket-id.ts";

export const SIGN_IN_AGAIN =
	"Your Pocket ID login has expired or been revoked. Sign in with Pocket ID again in the Bifrost Gateway's settings.";

/** What a failed request's error says instead, if it is the Gateway refusing a Pocket ID token. */
export function signInMessage(error: string, key: string | undefined): string | undefined {
	if (!isPocketIDToken(key) || !/\b401\b/.test(error)) return undefined;
	return isPocketIDPluginOff(error) ? POCKET_ID_PLUGIN_OFF : SIGN_IN_AGAIN;
}

type Stream = Provider["streamSimple"];

function explained<S extends Provider["stream"] | Stream>(stream: S): S {
	const run = stream as Stream;
	const wrapped: Stream = (model, context, options) => {
		const source = run(model, context, options);
		const out = createAssistantMessageEventStream();
		void (async () => {
			for await (const event of source) {
				const message =
					event.type === "error" ? signInMessage(event.error.errorMessage ?? "", options?.apiKey) : undefined;
				out.push(
					event.type === "error" && message !== undefined
						? { ...event, error: { ...event.error, errorMessage: message } }
						: event,
				);
			}
			out.end();
		})();
		return out;
	};
	return wrapped as S;
}

/** `provider` with the Gateway's refusals of a Pocket ID token explained. */
export function withSignInErrors(provider: Provider): Provider {
	return { ...provider, stream: explained(provider.stream), streamSimple: explained(provider.streamSimple) };
}
