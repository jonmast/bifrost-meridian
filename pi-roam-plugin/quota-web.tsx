// Quota on the page: notices in the title bar while a session is on screen, and a summary in the provider's Settings.
// Both hold the server's watcher, which is what keeps it polling.

import type { SessionId } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { ErrorLine, useAction, useHeld, useMessages } from "@earendil-works/pi-roam/v1/web";
import { TitleBarItem } from "@earendil-works/pi-roam/v1/web/chrome";
import { useMainConversation } from "@earendil-works/pi-roam/v1/web/sessions";
import { type ComposerButtonProps, composerPart } from "@earendil-works/pi-roam/v1/web/transcript";
import type { CSSProperties } from "react";
import { messages } from "./messages.ts";
import { bifrostPlugin } from "./plugin.ts";
import { QuotaRemote } from "./quota-contract.ts";

const READ = ["status"] as const;

const COLORS: Record<"info" | "warning" | "error", CSSProperties> = {
	info: { color: "var(--semantic-color-text-secondary)" },
	warning: { color: "var(--semantic-color-text-warning)" },
	error: { color: "var(--semantic-color-text-negative)" },
};

/** The composer's part: nothing outside a session, nor in a subagent's composer. */
function QuotaNoticesPart({ where }: ComposerButtonProps) {
	const { session, conversation } = where;
	if (session === undefined || conversation === undefined) return null;
	return <MainOnly conversation={conversation} session={session} />;
}

function MainOnly({ session, conversation }: { readonly session: SessionId; readonly conversation: ConversationKey }) {
	const main = useMainConversation(session);
	if (main.kind !== "ready" || main.main !== conversation) return null;
	return <QuotaNotices />;
}

/** The newest notice, and how many more wait behind it. Dismissing one dismisses it for every session. */
export function QuotaNotices() {
	const { t } = useMessages(messages);
	const hold = useHeld(QuotaRemote, {}, READ);
	const held = hold.kind === "ready" ? hold.held : undefined;
	const action = useAction();
	const notices = held?.data.status.notices ?? [];
	const notice = notices.at(-1);
	if (notice === undefined) return null;
	const dismiss = held?.can.read;
	return (
		<TitleBarItem id={bifrostPlugin.id("quota")}>
			<output aria-live="polite" data-bifrost-quota={notice.severity} style={COLORS[notice.severity]}>
				{notice.text}
				{notices.length > 1 ? ` (+${notices.length - 1})` : ""}
			</output>
			{dismiss === undefined ? null : (
				<button
					aria-label={t("quotaDismiss")}
					onClick={() => void action.run((ctx) => dismiss.dismiss({ id: notice.id }, ctx))}
					type="button"
				>
					×
				</button>
			)}
		</TitleBarItem>
	);
}

/** The Settings section: the last reading, and a refresh. */
export function QuotaSettings() {
	const { t } = useMessages(messages);
	const hold = useHeld(QuotaRemote, {}, READ);
	const held = hold.kind === "ready" ? hold.held : undefined;
	const action = useAction();
	if (held === undefined) return null;
	const { last, failed, notices } = held.data.status;
	const read = held.can.read;
	return (
		<section data-bifrost-quota-settings="">
			<h3>{t("quota")}</h3>
			{notices.map((notice) => (
				<p key={notice.id} style={COLORS[notice.severity]}>
					{notice.text}
				</p>
			))}
			{failed ? <p style={COLORS.warning}>{t("quotaFailed")}</p> : null}
			{last === null ? (
				<p>{t("quotaNone")}</p>
			) : (
				<>
					<p style={COLORS.info}>{t("quotaReadAt", new Date(last.at).toLocaleTimeString())}</p>
					<pre style={{ whiteSpace: "pre-wrap" }}>{last.text}</pre>
				</>
			)}
			{read === undefined ? null : (
				<button
					disabled={action.pending}
					onClick={() =>
						void action.run(async (ctx) => {
							const answer = await read.report({}, ctx);
							if (!answer.ok) throw new Error(answer.error);
						})
					}
					type="button"
				>
					{t("quotaRefresh")}
				</button>
			)}
			<ErrorLine text={action.error} />
		</section>
	);
}

/** Adds the notices to every session's composer. */
export function quotaNoticesPart(self: Parameters<typeof composerPart>[0]): void {
	composerPart(self, { slot: "footer", part: bifrostPlugin.id("quota"), component: QuotaNoticesPart });
}
