// The identity and telemetry headers on every Gateway request, ported from `pi-extension/src/meridian.ts`
// and `client-shared/src/telemetry.ts` (the plugin is installed alone, so it can't depend on those packages).
//
// They go in through `fetch`, which pi-ai runs once per HTTP attempt, so retries get their own request ID.

import type { Api, Provider } from "@earendil-works/pi-roam/v1";
import { MACHINE_HEADER } from "./machine.ts";

/** Whose request this is. */
export type RequestIdentity = {
	/** The id of the session the request belongs to: the conversation's own, or the Pi Roam session's. */
	readonly sessionId: string;
	/** The session it was spawned from: subagents only. */
	readonly parentSessionId?: string;
	/** Whether the request named a session at all (a one-shot, such as a classification, doesn't). */
	readonly affinity: boolean;
};

export type HeaderDeps = {
	/** The identity of a request with `StreamOptions.sessionId` `sessionId`. */
	identify(sessionId: string | undefined): Promise<RequestIdentity>;
	/** This machine's name for the Gateway. */
	readonly machine: string | undefined;
};

type RequestInfo = {
	readonly api: Api;
	readonly identity: RequestIdentity;
	readonly cacheRetention: string | undefined;
	readonly machine: string | undefined;
};

/** Headers replaced on every request, so a stale or spoofed value never reaches the Gateway. */
const OWNED_HEADERS = [
	"x-meridian-agent",
	"x-meridian-source",
	"x-session-affinity",
	"x-session-id",
	"x-parent-session-id",
	"x-opencode-session",
	"x-opencode-client",
	"x-opencode-agent-mode",
	"x-opencode-agent-name",
	"x-meridian-opencode-turn",
	"x-request-id",
	"x-bf-session-id",
	"x-bf-lh-parent-session-id",
];

/** Sets one HTTP attempt's headers on `headers`. */
export function applyHeaders(headers: Headers, request: RequestInfo): void {
	const { api, identity, machine } = request;
	for (const name of OWNED_HEADERS) headers.delete(name);
	headers.set("x-request-id", crypto.randomUUID());
	headers.set("x-bf-session-id", identity.sessionId);
	if (identity.parentSessionId !== undefined) headers.set("x-bf-lh-parent-session-id", identity.parentSessionId);
	// The server's `authorize` sends the configured `machine` option, which a worker can't read: it wins.
	if (machine !== undefined && !headers.has(MACHINE_HEADER)) headers.set(MACHINE_HEADER, machine);
	if (api === "anthropic-messages") {
		headers.set("x-meridian-agent", "pi");
		if (identity.affinity) headers.set("x-session-affinity", identity.sessionId);
		// A subagent's compaction stays a subagent's request. A `fork-` source keeps the conversation's model tier.
		if (identity.parentSessionId !== undefined) headers.set("x-meridian-source", "subagent-pi");
		else if (identity.affinity && request.cacheRetention === "none")
			headers.set("x-meridian-source", "fork-compaction");
	} else if (api === "openai-completions") {
		headers.set("x-opencode-client", "pi");
		if (identity.affinity) headers.set("x-opencode-session", identity.sessionId);
	}
}

type Options = { fetch?: typeof fetch; sessionId?: string; cacheRetention?: string };

/** `options` whose `fetch` sets the headers for a request of `api`. */
function stamped<O extends Options>(api: Api, options: O | undefined, deps: HeaderDeps): O {
	const next = options?.fetch ?? fetch;
	const send = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
		const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
		applyHeaders(headers, {
			api,
			identity: await deps.identify(options?.sessionId),
			cacheRetention: options?.cacheRetention,
			machine: deps.machine,
		});
		return next(input, { ...init, headers });
	};
	return { ...options, fetch: send } as O;
}

/** `provider` with every request it makes carrying the Gateway's headers. */
export function withGatewayHeaders(provider: Provider, deps: HeaderDeps): Provider {
	const { classify, generateImages } = provider;
	return {
		...provider,
		stream: (model, context, options) => provider.stream(model, context, stamped(model.api, options, deps)),
		streamSimple: (model, context, options) =>
			provider.streamSimple(model, context, stamped(model.api, options, deps)),
		...(classify && {
			classify: (model, context, options) => classify(model, context, stamped(model.api, options, deps)),
		}),
		...(generateImages && {
			generateImages: (model, context, options) => generateImages(model, context, stamped(model.api, options, deps)),
		}),
	};
}
