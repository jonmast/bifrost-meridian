// The Bifrost Gateway plugin on the page: kind title and icon.

import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { CloudIcon, thingPage } from "@earendil-works/pi-roam/v1/web";
import { GatewayKind } from "./contract.ts";
import { messages } from "./messages.ts";

export default defineFacet((_host, self) => {
	thingPage(self, GatewayKind, {
		title: messages.message("kindTitle"),
		icon: CloudIcon,
		views: [],
	});
	self.contribute(Translations, messages.translations);
});
