// Whose request it is, on a session's worker. Durable gives each conversation a provider session ID
// (`StreamOptions.sessionId`). The main conversation is the Pi Roam session and goes by its ID; every other
// conversation (a subagent's) goes by its own, with the Pi Roam session as its parent, so Meridian keeps them apart.

import { BACKGROUND_CONTEXT } from "@earendil-works/pi-roam/v1";
import { conversationId } from "@earendil-works/pi-roam/v1/harness";
import { ProviderDoc } from "@earendil-works/pi-roam/v1/worker";
import type { OpenHarness, SessionSettings } from "@earendil-works/pi-roam/v1/worker/harness";
import type { RequestIdentity } from "./headers.ts";

export async function identifyRequest(
	session: string,
	harness: OpenHarness | undefined,
	settings: SessionSettings | null | undefined,
	sessionId: string | undefined,
): Promise<RequestIdentity> {
	const primary = { sessionId: session, affinity: sessionId !== undefined };
	if (sessionId === undefined || harness === undefined || !settings?.known) return primary;
	// The main conversation's ID is committed before its first request, so no match means another conversation.
	const main = await harness.durable.snapshot(ProviderDoc, conversationId(settings.main), BACKGROUND_CONTEXT);
	return main?.sessionId === sessionId ? primary : { sessionId, parentSessionId: session, affinity: true };
}
