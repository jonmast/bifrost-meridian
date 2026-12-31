// One Pocket ID login's access token, refreshed when it is about to expire. Pocket ID rotates the refresh token at each
// exchange and refuses a spent one, so everything from reading the stored tokens to saving the new ones is one flight
// per login, and a rotation that could not be saved is kept here until it can.

import { LoginRefusedError, type PocketIDTokens } from "./pocket-id.ts";

/** A token this close to its expiry is refreshed before use. */
export const REFRESH_MARGIN_MS = 5 * 60_000;

/** A login's tokens where they are kept. */
export type LoginStore = {
	load(): Promise<PocketIDTokens>;
	save(tokens: PocketIDTokens): Promise<void>;
	exchange(refresh: string): Promise<PocketIDTokens>;
	/** A rotation was not saved. Told no error: it may carry what was written. */
	saveFailed(): void;
};

export function pocketIDRefresher() {
	const flights = new Map<string, Promise<string>>();
	const unsaved = new Map<string, PocketIDTokens>();

	const keep = async (login: string, store: LoginStore, tokens: PocketIDTokens) => {
		try {
			await store.save(tokens);
			unsaved.delete(login);
		} catch {
			unsaved.set(login, tokens);
			store.saveFailed();
		}
	};

	const run = async (login: string, store: LoginStore) => {
		// Read inside the flight: tokens read before it may have been spent by the one that just ended.
		const kept = unsaved.get(login);
		const current = kept ?? (await store.load());
		if (kept !== undefined) await keep(login, store, kept);
		if (current.expires - Date.now() > REFRESH_MARGIN_MS) return current.access;
		let next: PocketIDTokens;
		try {
			next = await store.exchange(current.refresh);
		} catch (error) {
			// Pocket ID out of reach: the token still works until it expires.
			if (!(error instanceof LoginRefusedError) && current.expires > Date.now()) return current.access;
			throw error;
		}
		await keep(login, store, next);
		return next.access;
	};

	return {
		/** `login`'s access token; `login` names one sign-in, never another's. */
		access(login: string, store: LoginStore): Promise<string> {
			let flight = flights.get(login);
			if (flight === undefined) {
				flight = run(login, store).finally(() => flights.delete(login));
				flights.set(login, flight);
			}
			return flight;
		},
		/** Drops what is kept of a login that was replaced or removed. */
		forget(login: string): void {
			unsaved.delete(login);
		},
	};
}
