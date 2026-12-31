// The Bifrost Gateway plugin's texts.

import { bifrostPlugin } from "./plugin.ts";

export const messages = bifrostPlugin.messages({
	en: {
		kindTitle: "Bifrost Gateway",
		quota: "Quota",
		quotaDismiss: "Dismiss the Quota notice",
		quotaFailed: "The Telemetry Hub couldn’t be read; this reading is old.",
		quotaNone: "No Quota reading yet.",
		quotaReadAt: (at: string) => `Read at ${at}`,
		quotaRefresh: "Refresh Quota",
		signInPocketID: "Sign in with Pocket ID",
		signInApiKey: "Sign in with an API key",
		pocketIDAgain: "Sign in with Pocket ID again.",
		signedInPocketID: "Signed in · Pocket ID",
		signedInApiKey: "Signed in · API key",
		signInNeeded: "Sign in",
		signInAgain: "Sign in again",
		finishSignIn: "Finish signing in first.",
		noAttempt: "Sign in to the Bifrost Gateway first.",
		notSignedIn: "Not signed in to the Bifrost Gateway.",
		modelsUnlisted: "The Gateway’s models couldn’t be listed.",
	},
});
