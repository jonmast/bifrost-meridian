// A gateway thing's credential: a Virtual Key or Pocket ID tokens in Secrets, the row selecting it, and one request's
// auth from it (the Pocket ID access token refreshed when it is about to expire, `pocket-id-refresh.ts`).

import {
	BACKGROUND_CONTEXT,
	type Ctx,
	lit,
	method,
	nul,
	obj,
	opt,
	type PiRoamPrincipal,
	PluginError,
	reportError,
	type Static,
	str,
	ThingId,
	union,
} from "@earendil-works/pi-roam/v1";
import { SignInMethod } from "@earendil-works/pi-roam/v1/providers";
import { ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { Secrets, withSecret } from "@earendil-works/pi-roam/v1/server/secrets";
import { MACHINE_HEADER } from "./machine.ts";
import { messages } from "./messages.ts";
import { bifrostPlugin } from "./plugin.ts";
import { LoginRefusedError, type PocketIDTokens, refreshTokens } from "./pocket-id.ts";
import { BifrostOptions, type ResolvedOptions, serveOptions } from "./pocket-id-config.ts";
import { type LoginStore, pocketIDRefresher } from "./pocket-id-refresh.ts";

/** What Secrets holds. */
export type StoredSecret =
	| { readonly type: "api_key"; readonly key: string }
	| ({ readonly type: "oauth" } & PocketIDTokens);

const Status = union([lit("signedIn"), lit("signInAgain")]);

/** How the thing signs in now, as its `info` says it. */
export const SignInState = obj({ method: SignInMethod, status: Status });

const RequestHeaders = obj({ apiKey: str(), machine: opt(str()) });

const Table = bifrostPlugin.table("credentials", {
	version: 1,
	columns: { thing: ThingId, token: str(), method: str(), status: str() },
	key: ["thing"],
});

const Row = obj({ token: str({ max: 500 }), method: SignInMethod, status: Status });
type Row = Static<typeof Row>;

/** The rows' one owner: a table needs a local of no params. */
const CredentialRows = bifrostPlugin.local("credential-rows", {
	version: 1,
	params: {},
	members: {
		get: method(obj({ thing: ThingId }), union([Row, nul()])),
		/** Writes the thing's row; `null` deletes it. */
		set: method(obj({ thing: ThingId, row: union([Row, nul()]) })),
	},
});

export const GatewayCredential = bifrostPlugin.local("credential", {
	version: 1,
	params: { thing: ThingId },
	members: {
		signIn: SignInState,
		/** Selects the secret at `token`; the one it replaces is removed. */
		select: method(obj({ token: str({ max: 500 }), method: SignInMethod })),
		/** One request's key: throws `jonmast.bifrost.sign-in-again` while a person has to sign in. */
		auth: method(obj({}), RequestHeaders),
		remove: method(obj({})),
	},
});

const decode = (bytes: Uint8Array) =>
	JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as StoredSecret;

/** The fallback Virtual Key of the server's environment. */
const envKey = () => process.env.BIFROST_API_KEY?.trim() || undefined;

const stateOf = (row: Row | null) =>
	row === null
		? { method: "api_key" as const, status: envKey() ? ("signedIn" as const) : ("signInAgain" as const) }
		: { method: row.method, status: row.status };

function signInAgainError(text: "notSignedIn" | "pocketIDAgain"): PluginError {
	return new PluginError(bifrostPlugin.id("sign-in-again"), "bifrost: sign in to the Bifrost Gateway again", {
		message: messages.message(text),
	});
}

export function requestKey(apiKey: string, options: Pick<ResolvedOptions, "machine">) {
	return { apiKey, ...(options.machine === undefined ? {} : { machine: options.machine }) };
}

/** `auth.headers` of a request: the machine's name. */
export const machineHeaders = (machine: string | undefined) =>
	machine === undefined ? {} : { headers: { [MACHINE_HEADER]: machine } };

export function serveCredentials(host: Parameters<typeof serveOptions>[0], self: Parameters<typeof serveOptions>[1]) {
	serveOptions(host, self);
	host.serve(CredentialRows, (_params, object) => {
		const table = object.table(Table);
		return {
			get: ({ thing }, ctx) =>
				object.tx(async (tx) => {
					const found = await tx.get(table, { thing });
					if (found === undefined) return null;
					return { token: found.token, method: found.method, status: found.status } as Row;
				}, ctx),
			set: ({ thing, row }, ctx) =>
				object.tx(async (tx) => {
					if (row === null) tx.delete(table, { thing });
					else tx.put(table, { thing, ...row });
					return null;
				}, ctx),
		};
	});
	// Outlives each credential object, so an unsaved rotation is not lost with one that closed.
	const refresher = pocketIDRefresher();
	host.serve(GatewayCredential, ({ thing }, object) => {
		const rows = object.get(CredentialRows, {});
		const runtime = object.registry(ServerRuntime);
		const state = object.writable(stateOf(null));
		let row: Row | null = null;
		const show = (next: Row | null) => {
			row = next;
			state.set(stateOf(next));
		};
		const loaded = Promise.withResolvers<void>();
		object.onLive(async (ctx) => {
			show(await rows.get({ thing }, ctx));
			loaded.resolve();
		});

		/** Writes `next` while the row still selects `token`. */
		const settle = async (token: string, next: Row) => {
			if (row?.token !== token) return;
			await rows.set({ thing, row: next }, BACKGROUND_CONTEXT);
			show(next);
		};

		// The host's own contexts: a flight is shared, and its rotation is saved whether or not a caller still waits.
		const inRoot = <T>(fn: (root: Ctx<PiRoamPrincipal>) => Promise<T>) =>
			runtime.value.host.root(fn, BACKGROUND_CONTEXT);
		const storeOf = (token: string, options: ResolvedOptions): LoginStore => ({
			load: () =>
				inRoot(async (root) => withSecret(await root.get(Secrets, {}), { thing, token }, decode, root)) as Promise<
					Extract<StoredSecret, { type: "oauth" }>
				>,
			save: (tokens) =>
				inRoot(async (root) => {
					const value = Buffer.from(JSON.stringify({ type: "oauth", ...tokens } satisfies StoredSecret), "utf8");
					try {
						await (await root.get(Secrets, {})).replace({ thing, token, value }, root);
					} catch (error) {
						// A sign-in that took the row removed this token: nothing is lost.
						if (row?.token === token) throw error;
					}
				}),
			exchange: (refresh) => refreshTokens(options, refresh),
			saveFailed: () => {
				void inRoot(async (root) => {
					reportError(`bifrost: ${thing}: its rotated Pocket ID token`, "not saved; kept in memory", root);
				});
			},
		});

		return {
			signIn: object.derive([state], ([now]) => now),
			select: async ({ token, method: how }, ctx) => {
				await loaded.promise;
				const previous = row?.token;
				const next: Row = { token, method: how, status: "signedIn" };
				await rows.set({ thing, row: next }, ctx);
				show(next);
				if (previous !== undefined) {
					refresher.forget(`${thing} ${previous}`);
					await (await ctx.get(Secrets, {})).remove({ thing, token: previous }, ctx);
				}
				return null;
			},
			auth: async (_args, ctx) => {
				await loaded.promise;
				const options = await (await ctx.get(BifrostOptions, {})).read({}, ctx);
				// Again whenever another sign-in took the row meanwhile: its caller never gets the previous login's token.
				for (;;) {
					const current = row;
					if (current === null) {
						const key = envKey();
						if (key === undefined) throw signInAgainError("notSignedIn");
						return requestKey(key, options);
					}
					const { token } = current;
					if (current.status === "signInAgain") throw signInAgainError("pocketIDAgain");
					try {
						let apiKey: string;
						if (current.method === "oauth") {
							apiKey = await refresher.access(`${thing} ${token}`, storeOf(token, options));
						} else {
							const secret = await withSecret(await ctx.get(Secrets, {}), { thing, token }, decode, ctx);
							apiKey = (secret as Extract<StoredSecret, { type: "api_key" }>).key;
						}
						if (row?.token === token) return requestKey(apiKey, options);
					} catch (error) {
						if (row?.token !== token) continue;
						if (!(error instanceof LoginRefusedError)) throw error;
						await settle(token, { ...current, status: "signInAgain" });
						if (row?.token === token) throw signInAgainError("pocketIDAgain");
					}
				}
			},
			remove: async (_args, ctx) => {
				const previous = row?.token;
				await rows.set({ thing, row: null }, ctx);
				show(null);
				if (previous !== undefined) refresher.forget(`${thing} ${previous}`);
				return null;
			},
		};
	});
}
