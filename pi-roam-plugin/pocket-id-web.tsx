// Signing in on the page: the Make step, the status line and Settings' "Sign in again".

import type { InputOf } from "@earendil-works/pi-roam/v1";
import { type AttemptId, flowOf } from "@earendil-works/pi-roam/v1/auth";
import {
	ErrorLine,
	type MakeProps,
	type ThingSettingsProps,
	useAction,
	useMakeState,
	useMessages,
} from "@earendil-works/pi-roam/v1/web";
import { SignInForm, SignInResume } from "@earendil-works/pi-roam/v1/web/auth";
import { useState } from "react";
import { GatewayKind } from "./contract.ts";
import { messages } from "./messages.ts";
import { QuotaSettings } from "./quota-web.tsx";

const flow = flowOf(GatewayKind);

export const STATUS_READ = ["info"] as const;
export const SETTINGS_READ = ["info"] as const;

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

export function GatewaySettings({ held }: ThingSettingsProps<typeof GatewayKind, typeof SETTINGS_READ>) {
	const { t } = useMessages(messages);
	const manage = held.can.manage;
	const action = useAction(held);
	if (manage === undefined) return <QuotaSettings />;
	return (
		<div>
			<SignInForm
				flow={flow}
				label={t("signInAgain")}
				name={t("kindTitle")}
				onDone={(attempt) => void action.run((ctx) => manage.signInAgain({ attempt }, ctx))}
				press="choices"
			/>
			<ErrorLine text={action.error} />
			<QuotaSettings />
		</div>
	);
}
