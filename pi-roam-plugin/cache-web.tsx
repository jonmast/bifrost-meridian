// The cache status in the title bar, for the session on screen: the time since its last Bifrost reply over its prompt
// cache TTL, ticking. Ported from `pi-extension/src/cache-status.ts`. It is mounted by the session's composer (the one
// part a plugin has in every session view of the coding app), and reads the main conversation only, so subagents' replies
// never touch it.

import type { SessionId } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { AgentConversation } from "@earendil-works/pi-roam/v1/sessions";
import { useAction, useHeld, useNarrowViewport } from "@earendil-works/pi-roam/v1/web";
import { TitleBarItem } from "@earendil-works/pi-roam/v1/web/chrome";
import { useMainConversation } from "@earendil-works/pi-roam/v1/web/sessions";
import { type ComposerButtonProps, composerPart } from "@earendil-works/pi-roam/v1/web/transcript";
import { type CSSProperties, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import {
	bifrostReplies,
	type CacheState,
	cacheView,
	type Entry,
	newestStep,
	retryDelay,
	SEXTANT_LAG_MS,
	sextantHasNewest,
} from "./cache.ts";
import { type SessionCache, SessionCacheRemote } from "./cache-contract.ts";
import { bifrostPlugin } from "./plugin.ts";

const NO_READ = [] as const;
const VIEW = ["view"] as const;

const STYLES: Record<Exclude<CacheState, "none">, CSSProperties> = {
	warm: { color: "var(--semantic-color-text-positive)" },
	cooling: { color: "var(--semantic-color-text-warning)" },
	cold: { color: "var(--semantic-color-text-negative)", textDecoration: "line-through" },
	unknown: { color: "var(--semantic-color-text-secondary)", fontStyle: "italic" },
};

/** The composer's part: nothing outside a session, nor in a subagent's composer. */
function CacheStatusPart({ where }: ComposerButtonProps) {
	const { session, conversation } = where;
	if (session === undefined || conversation === undefined) return null;
	return <MainOnly conversation={conversation} session={session} />;
}

function MainOnly({ session, conversation }: { readonly session: SessionId; readonly conversation: ConversationKey }) {
	const main = useMainConversation(session);
	if (main.kind !== "ready" || main.main !== conversation) return null;
	return <CacheStatus conversation={conversation} key={`${session}/${conversation}`} session={session} />;
}

export function CacheStatus({
	session,
	conversation,
	lagMs = SEXTANT_LAG_MS,
}: {
	readonly session: SessionId;
	readonly conversation: ConversationKey;
	readonly lagMs?: number;
}) {
	const step = useNewestStep(session, conversation);
	const cache = useSextant(session, step?.entry, step?.endMs, lagMs);
	const narrow = useNarrowViewport();
	const [, tick] = useState(0);
	const view = cacheView({ cache, step, now: Date.now(), detail: narrow ? "compact" : "full" });
	const shown = view.state !== "none";
	useEffect(() => {
		if (!shown) return;
		const timer = setInterval(() => tick((n) => n + 1), 1000);
		return () => clearInterval(timer);
	}, [shown]);
	if (view.state === "none") return null;
	return (
		<TitleBarItem id={bifrostPlugin.id("cache")}>
			<span data-bifrost-cache={view.state} style={{ whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" }}>
				<span data-bifrost-cache-time="" style={STYLES[view.state]}>
					{view.text}
				</span>
				{view.miss === undefined ? null : (
					<span data-bifrost-cache-miss="" style={{ color: "var(--semantic-color-text-negative)" }}>
						{` · ${view.miss}`}
					</span>
				)}
			</span>
		</TitleBarItem>
	);
}

/** The newest Bifrost reply in the conversation: ended when the page saw it arrive, else when it started. */
function useNewestStep(session: SessionId, conversation: ConversationKey) {
	const hold = useHeld(AgentConversation, { session, conversation }, VIEW);
	const value = hold.kind === "ready" ? (hold.held.data.view as { readonly entries: readonly Entry[] } | null) : null;
	const entries = value?.entries;
	// The newest entry the first view held: what is newer arrived while the page watched.
	const first = useRef<number>(undefined);
	if (entries !== undefined && first.current === undefined) first.current = entries.at(-1)?.id ?? 0;
	const replies = useMemo(() => bifrostReplies(entries ?? []), [entries]);
	const newest = replies.at(-1)?.entry;
	const seen = useMemo(
		() => (newest !== undefined && newest > (first.current ?? 0) ? Date.now() : undefined),
		[newest],
	);
	return useMemo(() => newestStep(replies, seen), [replies, seen]);
}

/**
 * Sextant's view of the session: read once held, again `lagMs` after a reply, and then until Sextant has that reply
 * (`retryDelay`). Later replies don't push a read already due back, so an agent loop still refetches.
 */
function useSextant(session: SessionId, entry: number | undefined, endMs: number | undefined, lagMs: number) {
	const hold = useHeld(SessionCacheRemote, { session }, NO_READ);
	const reader = hold.kind === "ready" ? hold.held.can.read : undefined;
	const action = useAction(hold.kind === "ready" ? hold.held : undefined);
	const [cache, setCache] = useState<SessionCache | null>();
	// Counts the reads that ended, so each one is looked at again, whatever it answered.
	const [reads, setReads] = useState(0);
	const pending = useRef<ReturnType<typeof setTimeout>>(undefined);
	/** The reads made for the newest reply. */
	const tried = useRef({ entry, count: 0 });
	const read = useEffectEvent(async () => {
		if (reader === undefined) return;
		if (tried.current.entry !== entry) tried.current = { entry, count: 0 };
		const answer = await action.overlap((ctx) => reader.fetch({}, ctx));
		if (answer.kind !== "failed" && answer.value.reached) setCache(answer.value.cache);
		tried.current.count++;
		setReads((n) => n + 1);
	});
	const ready = reader !== undefined;
	useEffect(() => {
		if (ready) void read();
	}, [ready]);
	/** How long until the next read; `undefined`: none is needed. */
	const wait = useEffectEvent(() => {
		if (endMs === undefined || sextantHasNewest(cache, endMs)) return undefined;
		const left = endMs + lagMs - Date.now();
		if (left > 0) return left;
		return tried.current.entry === entry && tried.current.count > 0 ? retryDelay(tried.current.count) : 0;
	});
	// biome-ignore lint/correctness/useExhaustiveDependencies: `reads` looks again after each read.
	useEffect(() => {
		if (!ready || entry === undefined || pending.current !== undefined) return;
		const ms = wait();
		if (ms === undefined) return;
		pending.current = setTimeout(() => {
			pending.current = undefined;
			void read();
		}, ms);
	}, [ready, entry, lagMs, reads]);
	useEffect(
		() => () => {
			clearTimeout(pending.current);
			pending.current = undefined;
		},
		[],
	);
	return cache;
}

/** Adds the status to every session's composer. */
export function cacheStatusPart(self: Parameters<typeof composerPart>[0]): void {
	composerPart(self, { slot: "footer", part: bifrostPlugin.id("cache"), component: CacheStatusPart });
}
