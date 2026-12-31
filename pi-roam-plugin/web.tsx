// The Bifrost Gateway plugin on the page: kind title and icon.

import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { CloudIcon, thingPage } from "@earendil-works/pi-roam/v1/web";
import { cacheStatusPart } from "./cache-web.tsx";
import { GatewayKind } from "./contract.ts";
import { messages } from "./messages.ts";
import { GatewayMake, GatewaySettings, GatewayStatus, SETTINGS_READ, STATUS_READ } from "./pocket-id-web.tsx";
import { quotaNoticesPart } from "./quota-web.tsx";

export default defineFacet((_host, self) => {
	thingPage(self, GatewayKind, {
		title: messages.message("kindTitle"),
		icon: CloudIcon,
		views: [],
		make: { component: GatewayMake },
		status: { component: GatewayStatus, read: STATUS_READ },
		settings: { component: GatewaySettings, read: SETTINGS_READ },
	});
	self.contribute(Translations, messages.translations);
	cacheStatusPart(self);
	quotaNoticesPart(self);
});
