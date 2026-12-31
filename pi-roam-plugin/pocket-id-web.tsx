// Signing in on the page: the Make step, the status line and Settings' "Sign in again".

import type { InputOf } from "@earendil-works/pi-roam/v1";
import { type AttemptId, flowOf } from "@earendil-works/pi-roam/v1/auth";
import {
	ErrorLine,
	type MakeProps,
	RefreshIcon,
	RowList,
	type ThingSettingsProps,
	useAction,
	useMakeState,
	useMessages,
} from "@earendil-works/pi-roam/v1/web";
import { SignInForm, SignInResume } from "@earendil-works/pi-roam/v1/web/auth";
import { ModelsRefreshedRow, ModelsRow } from "@earendil-works/pi-roam/v1/web/providers";
import { useState } from "react";
import { GatewayKind } from "./contract.ts";
import { messages } from "./messages.ts";
import { QuotaSettings } from "./quota-settings.tsx";

const flow = flowOf(GatewayKind);

export const STATUS_READ = ["info"] as const;
export const SETTINGS_READ = ["info", "models", "modelsRefreshedAt"] as const;

/** Only a sign-in finished in this form enables Make. */
export function GatewayMake({ onState, blocked }: MakeProps<InputOf<typeof GatewayKind>>) {
	const { t } = useMessages(messages);
	const [done, setDone] = useState<AttemptId | undefined>(undefined);
	useMakeState(
		onState,
		() =>
			done === undefined
				? { kind: "missing", line: t("finishSignIn") }
				: { kind: "ready", input: { attempt: done } },
		[done, t],
	);
	return (
		<div inert={blocked}>
			<SignInResume value="started-here">
				<SignInForm
					flow={flow}
					name={t("kindTitle")}
					onDone={setDone}
					onUndone={() => setDone(undefined)}
					press="choices"
				/>
			</SignInResume>
		</div>
	);
}

export function GatewayStatus({ held }: ThingSettingsProps<typeof GatewayKind, typeof STATUS_READ>) {
	const { t } = useMessages(messages);
	const { method, status } = held.data.info;
	const pocketID = method === "oauth";
	return (
		<span>
			{status === "signedIn"
				? t(pocketID ? "signedInPocketID" : "signedInApiKey")
				: t(pocketID ? "pocketIDAgain" : "signInNeeded")}
		</span>
	);
}

export function GatewaySettings({ held, readOnly }: ThingSettingsProps<typeof GatewayKind, typeof SETTINGS_READ>) {
	const { t } = useMessages(messages);
	const manage = readOnly ? undefined : held.can.manage;
	const action = useAction(held);
	// Its own action: a refresh under way never makes Sign in again busy.
	const refreshing = useAction(held);
	const { info, models, modelsRefreshedAt } = held.data;
	return (
		<div style={{ display: "flex", flexDirection: "column", alignSelf: "stretch" }}>
			<RowList>
				<ModelsRow models={models.rows} providerName={info.providerName} />
				<ModelsRefreshedRow
					refreshedAt={modelsRefreshedAt}
					{...(manage === undefined
						? {}
						: {
								refresh: {
									run: () => void refreshing.run((ctx) => manage.refreshModels({}, ctx)),
									pending: refreshing.pending,
								},
							})}
				/>
			</RowList>
			<ErrorLine text={refreshing.error} />
			{manage === undefined ? null : (
				<>
					<SignInForm
						Icon={RefreshIcon}
						flow={flow}
						label={t("signInAgain")}
						name={t("kindTitle")}
						onDone={(attempt) => void action.run((ctx) => manage.signInAgain({ attempt }, ctx))}
						press="row"
					/>
					<ErrorLine text={action.error} />
				</>
			)}
			<QuotaSettings readOnly={readOnly} />
		</div>
	);
}
