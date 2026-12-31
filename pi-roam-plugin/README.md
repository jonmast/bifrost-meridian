# Bifrost Gateway

Bifrost Gateway model provider: Claude, Go and Copilot models through the Gateway.

## Signing in

With Pocket ID (in a browser, or by device code over SSH) or a Virtual Key. With neither, the server's
`BIFROST_API_KEY` is used. A browser sign-in calls back to `127.0.0.1` on the server's machine, so use a device code
from anywhere else.

Options go in `jonmast.bifrost.json` in the Pi's config folder: `pocketIDIssuer`, `pocketIDClientID`,
`pocketIDResource`, `machine` (the name sent as `x-bifrost-machine`; default: the hostname), and `refreshMs` (how
often the model list is revalidated, ±10%; default 300000, `0`: not periodically).

## Models

The Claude, Go and Copilot models the Gateway's `/v1/models` lists, described by models.dev (Claude's thinking levels
by Pi Roam's own catalog), and the Jev classifier. The last list is kept, so it is served while the Gateway is down.

## Cache status

A session's title bar shows the time since its last Bifrost reply over its prompt cache TTL (from Sextant, at the
`quotaURL` option; default `https://quota.homelab.jonmast.com`), and the last Cache Miss.

## Quota

The agents' `quota` tool refreshes and shows each Upstream's Quota windows and today's Gateway traffic. The provider's
Settings show a meter per window against an even pace, and today's traffic. While a session is on screen, Quota is polled and the title bar tells verdict changes
and Upstream warnings until someone dismisses them. Options: `quotaURL`, `quotaPollMs` (default 60000, `0`: off) and
`quotaTimeoutMs` (default 10000).

## Develop

```sh
npm install --ignore-scripts
npm run format
npm run check
npm test
npm run test:page
```

`npm run test:page` runs the view in a page of a real browser: it needs Chrome or Chromium (`CHROMIUM_BIN` names one it
doesn't find by itself).
