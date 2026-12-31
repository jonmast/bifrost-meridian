// The Bifrost Gateway plugin's texts.

import { bifrostPlugin } from "./plugin.ts";

export const messages = bifrostPlugin.messages({
	en: {
		kindTitle: "Bifrost Gateway",
		apiKey: "Virtual Key",
		noAttempt: "Sign in to the Bifrost Gateway first.",
		notSignedIn: "Not signed in to the Bifrost Gateway.",
	},
});
