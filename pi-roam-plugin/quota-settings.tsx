// Quota in the provider's Settings: a meter per window against an even pace, then today's Gateway traffic. Holding the
// server's watcher keeps it polling while this is open.

import {
	ActionRow,
	ErrorLine,
	RefreshIcon,
	RowHeading,
	RowList,
	useAction,
	useHeld,
	useMessages,
} from "@earendil-works/pi-roam/v1/web";
import { type CSSProperties, useEffect, useEffectEvent } from "react";
import { messages } from "./messages.ts";
import { count } from "./quota.ts";
import { QuotaRemote } from "./quota-contract.ts";
import { clamp, formatSpan, paceOf, type UpstreamView, type UsageView, type WindowView } from "./quota-view.ts";

const READ = ["status"] as const;

const SECONDARY = "var(--semantic-color-text-secondary)";
const WARNING = "var(--semantic-color-text-warning)";
const NEGATIVE = "var(--semantic-color-text-negative)";
const TRACK = "var(--semantic-color-border-secondary)";

const small: CSSProperties = { font: "var(--semantic-typography-ui-secondary)", color: SECONDARY, margin: 0 };
const stack = (gap: string): CSSProperties => ({
	display: "flex",
	flexDirection: "column",
	gap: `var(--semantic-dimension-space-gap-${gap})`,
});
/** Beside a window's name. */
const label: CSSProperties = { marginInlineStart: "var(--semantic-dimension-space-gap-small)" };
/** Two ends of one line; the second goes under the first where there is no room. */
const spread: CSSProperties = {
	display: "flex",
	flexWrap: "wrap",
	justifyContent: "space-between",
	columnGap: "var(--semantic-dimension-space-gap-medium)",
};

const VERDICTS = {
	on_track: { text: "quotaOnTrack", color: "var(--semantic-color-text-positive)" },
	tight: { text: "quotaTight", color: WARNING },
	will_exhaust: { text: "quotaWillExhaust", color: NEGATIVE },
} as const;

const verdictOf = (verdict: string | null) =>
	verdict !== null && verdict in VERDICTS ? VERDICTS[verdict as keyof typeof VERDICTS] : undefined;

const percent = (value: number) => `${Math.round(value)}%`;

/** The section; `readOnly`: without Refresh. */
export function QuotaSettings({ readOnly = false }: { readonly readOnly?: boolean }) {
	const { t } = useMessages(messages);
	const hold = useHeld(QuotaRemote, {}, READ);
	const held = hold.kind === "ready" ? hold.held : undefined;
	const action = useAction();
	const read = held?.can.read;
	const refresh = () => {
		if (read === undefined) return;
		void action.run(async (ctx) => {
			const answer = await read.report({}, ctx);
			if (!answer.ok) throw new Error(answer.error);
		});
	};
	// Opening it asks for a fresh reading and today's traffic, which polls leave out.
	const ready = read !== undefined;
	const opened = useEffectEvent(refresh);
	useEffect(() => {
		if (ready) opened();
	}, [ready]);
	if (held === undefined) return null;
	const { last, usage, failed } = held.data.status;
	return (
		<section data-bifrost-quota-settings="">
			<RowHeading>{t("quota")}</RowHeading>
			<div
				style={{
					...stack("large"),
					padding:
						"var(--semantic-dimension-space-padding-small) 0.375rem var(--semantic-dimension-space-padding-large)",
				}}
			>
				{failed ? <p style={{ ...small, color: WARNING }}>{t("quotaFailed")}</p> : null}
				{last === null ? <p style={small}>{t("quotaNone")}</p> : null}
				{last?.upstreams.map((upstream) => (
					<Upstream key={upstream.name} upstream={upstream} />
				))}
				{last === null ? null : (
					<p style={small}>
						{t("quotaReadAt", new Date(last.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }))}
					</p>
				)}
				{usage === null ? null : <Today usage={usage} />}
			</div>
			{read === undefined || readOnly ? null : (
				<RowList>
					<ActionRow Icon={RefreshIcon} disabled={action.pending} label={t("quotaRefresh")} onChoose={refresh} />
				</RowList>
			)}
			<ErrorLine text={action.error} />
		</section>
	);
}

function Upstream({ upstream }: { readonly upstream: UpstreamView }) {
	const { t } = useMessages(messages);
	return (
		<div data-bifrost-quota-upstream={upstream.name} style={stack("small")}>
			<strong>{upstream.name}</strong>
			{upstream.warning === null ? null : <p style={{ ...small, color: WARNING }}>{upstream.warning}</p>}
			{upstream.error === null ? null : <p style={{ ...small, color: NEGATIVE }}>{upstream.error}</p>}
			{upstream.windows.length === 0 ? <p style={small}>{t("quotaUnread")}</p> : null}
			{upstream.windows.map((window) => (
				<Window key={window.name} window={window} />
			))}
		</div>
	);
}

function Window({ window: w }: { readonly window: WindowView }) {
	const { t } = useMessages(messages);
	const now = Date.now();
	const verdict = verdictOf(w.verdict);
	const pace = paceOf(w);
	const runsOut = w.runsOutAt !== null && w.runsOutAt > now ? w.runsOutAt - now : undefined;
	const used = w.used === null ? "?" : percent(w.used);
	const detail = [
		runsOut === undefined ? undefined : t("quotaRunsOut", formatSpan(runsOut)),
		pace === undefined
			? undefined
			: pace.kind === "on"
				? t("quotaOnPace")
				: t(pace.kind === "over" ? "quotaOverPace" : "quotaUnderPace", String(pace.points)),
		w.projected === null ? undefined : t("quotaProjected", percent(w.projected)),
	].filter((part) => part !== undefined);
	return (
		<div data-bifrost-quota-window={w.name} style={stack("x-small")}>
			<div style={spread}>
				<span>
					{w.name}
					{verdict === undefined ? null : (
						<span style={{ ...small, ...label, color: verdict.color }}>{t(verdict.text)}</span>
					)}
					{w.stale ? <span style={{ ...small, ...label, color: WARNING }}>{t("quotaStale")}</span> : null}
				</span>
				<span style={{ fontVariantNumeric: "tabular-nums" }}>{t("quotaUsed", used)}</span>
			</div>
			<Bar color={verdict?.color ?? SECONDARY} mark={w.pace} value={w.used ?? 0} />
			<div style={{ ...small, ...spread }}>
				<span style={runsOut === undefined ? undefined : { color: NEGATIVE }}>{detail.join(" · ")}</span>
				{w.resetsAt === null ? null : (
					<span>{w.resetsAt > now ? t("quotaResets", formatSpan(w.resetsAt - now)) : t("quotaResetPassed")}</span>
				)}
			</div>
		</div>
	);
}

/** A bar filled to `value` percent, with a line at `mark`. The words beside it say the same, so it is hidden from readers. */
function Bar({
	value,
	mark,
	color,
}: {
	readonly value: number;
	readonly mark?: number | null;
	readonly color: string;
}) {
	return (
		<div aria-hidden="true" style={{ position: "relative", blockSize: "0.5rem" }}>
			<div style={{ blockSize: "100%", borderRadius: "0.25rem", overflow: "hidden", background: TRACK }}>
				<div style={{ blockSize: "100%", inlineSize: `${clamp(value)}%`, background: color }} />
			</div>
			{mark == null ? null : (
				<div
					style={{
						position: "absolute",
						insetBlock: "-0.1875rem",
						insetInlineStart: `calc(${clamp(mark)}% - 1px)`,
						inlineSize: "2px",
						background: "var(--semantic-color-text-primary)",
					}}
				/>
			)}
		</div>
	);
}

function Today({ usage }: { readonly usage: UsageView }) {
	const { t } = useMessages(messages);
	const top = Math.max(1, ...usage.models.map((model) => model.tokens));
	return (
		<div data-bifrost-quota-today="" style={stack("small")}>
			<strong>{t("quotaToday")}</strong>
			<div style={{ display: "flex", flexWrap: "wrap", gap: "var(--semantic-dimension-space-gap-large)" }}>
				<Stat label={t("quotaCalls")} value={count(usage.calls)} />
				{usage.failed > 0 ? <Stat label={t("quotaFailedCalls")} value={count(usage.failed)} /> : null}
				<Stat label={t("quotaTokens")} value={count(usage.tokens)} />
				{usage.cached === null ? null : <Stat label={t("quotaCached")} value={percent(usage.cached)} />}
			</div>
			{usage.models.map((model) => (
				<div key={model.name} style={stack("xx-small")}>
					<div style={spread}>
						<span>{model.name}</span>
						<span style={small}>{t("quotaModelTraffic", count(model.tokens))}</span>
					</div>
					<Bar color={SECONDARY} value={(model.tokens / top) * 100} />
				</div>
			))}
		</div>
	);
}

function Stat({ label, value }: { readonly label: string; readonly value: string }) {
	return (
		<div style={stack("xx-small")}>
			<span style={small}>{label}</span>
			<strong style={{ fontVariantNumeric: "tabular-nums" }}>{value}</strong>
		</div>
	);
}
