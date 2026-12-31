// The Bifrost Gateway plugin's contract: the gateway kind implementing ModelProvider.

import { editor, obj, opt } from "@earendil-works/pi-roam/v1";
import { AttemptId } from "@earendil-works/pi-roam/v1/auth";
import { ModelProvider } from "@earendil-works/pi-roam/v1/providers";
import { bifrostPlugin } from "./plugin.ts";

/** Default gateway URL. */
export const DEFAULT_GATEWAY_URL = "https://bifrost.homelab.jonmast.com";

/**
 * Base URL for Claude requests: pi-ai's Anthropic SDK appends `/v1/messages`,
 * and the Gateway's passthrough endpoint serves `/v1/messages`.
 */
export const claudeBaseURL = (gatewayURL: string) => `${gatewayURL}/anthropic_passthrough`;

/**
 * The Bifrost Gateway kind (`jonmast.bifrost.gateway`): a model provider people
 * make by signing in with a Virtual Key. One hardcoded Claude model for now.
 */
export const GatewayKind = bifrostPlugin.thing("gateway", {
	implements: ModelProvider,
	version: 1,
	make: { atLeast: editor, for: "people" },
	ticks: {},
	input: obj({ attempt: opt(AttemptId) }),
});
