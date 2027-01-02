# bifrost-meridian

Self-hosted LLM gateway stack: a client-facing gateway, with a Claude-subscription bridge as one of its upstream providers, and custom request-pipeline plugins.

## Language

**Gateway**:
Bifrost, the single client-facing LLM API endpoint. Clients talk only to the Gateway.
_Avoid_: proxy, router

**Blood Meridian**:
The bridge that exposes a Claude subscription as an Anthropic-compatible API, keeping one Claude Code process per **Session**. It is the Gateway's one Claude-subscription **Upstream**, not a client entry point. Written in Blood as a reimplementation of **Meridian**, which it replaced.
_Avoid_: Claude proxy, CC gateway, Meridian 2, the Blood port

**Meridian**:
The open-source Node bridge (rynfar/meridian) this stack ran as its Claude-subscription **Upstream** before **Blood Meridian**. It is no longer deployed. Its name lives on in the `MERIDIAN_*` settings, the `x-meridian-*` headers and the `meridian-*` Secrets, which Blood Meridian kept.

**Upstream**:
A provider the Gateway forwards requests to (Blood Meridian, or a direct vendor API).

**Virtual Key**:
The Gateway's credential for one user's client, or for one user's client on one machine when the Gateway creates it on a Pocket ID sign-in. The Gateway mints and owns it; it is not an Upstream's key. Clients present a Virtual Key or a Pocket ID token, which the Gateway swaps for the Virtual Key of that user, client and machine, so the Gateway attributes every request to a Virtual Key.
_Avoid_: API key, token

**Pocket ID token**:
The short-lived access token a client gets by signing in with Pocket ID and presents to the Gateway instead of a **Virtual Key**. It is a credential for the Gateway only, never for an Upstream.
_Avoid_: JWT, login token

**Plugin**:
Custom code loaded into the Gateway's request pipeline, built and versioned together with the Gateway binary it runs in.
_Avoid_: extension, middleware

**Client Plugin**:
Code loaded into a client, not the Gateway: the OpenCode Client Plugin, and the Pi extension (Pi's word for one). Distinct from a **Plugin**.
_Avoid_: calling it a "Plugin" unqualified

**Quota**:
An Upstream's own usage allowance for our subscription (e.g. Claude 5h/7d windows plus per-model weekly windows like 7d Fable, OpenCode Go rolling/weekly/monthly, Copilot premium requests per month), set by the vendor. Not the Gateway's self-imposed budgets or rate limits.
_Avoid_: budget, rate limit (those are Gateway governance)

**Claude Login**:
The full Claude account sign-in that the **Telemetry Hub** holds only to read Claude **Quota**. It renews itself, but it expires on a fixed date, so someone has to sign in again every few weeks. It is distinct from Blood Meridian's setup-token, which serves inference and never expires that way.
_Avoid_: usage login, credentials file

**Telemetry Hub**:
Sextant, the standalone service that keeps history the Gateway and Upstreams don't: each Upstream's **Quota** with projected exhaustion, and every request joined across the Gateway and Blood Meridian.
_Avoid_: Quota Service (its old name), quota plugin

**Session**:
A client's conversation, identified by the client's own session ID (an OpenCode session). A subagent runs in its own Session, linked to the Session that spawned it. Some clients (Hermes, Claude Code) send one Session ID for a conversation together with its subagents and side calls; Blood Meridian runs each conversation within it on its own **Lane**. Not Blood Meridian's internal Claude Code session.
_Avoid_: conversation, thread

**Lane**:
One conversation within a **Session** in Blood Meridian, on its own Claude Code process: a request continues the Lane whose last request and reply it repeats, else starts a new one. A Session holds up to `BLOOD_MERIDIAN_LANES_PER_SESSION` Lanes.
_Avoid_: sub-session, slot (a slot is the pool's place for any process)

**Detached one-shot**:
A Claude request that belongs to no **Session**: a client's side call, such as OpenCode's title or summary, sent without a Session ID. It is answered once and nothing carries over from it.
_Avoid_: sessionless request

**Cache Miss**:
A request that reads less from the prompt cache than the previous request in its **Session** left there. Distinct from the Gateway's own response cache.
_Avoid_: cache bust

**Cache Expiry**:
The moment a **Session**'s prompt cache goes cold if no further request reads it: its newest request's end plus the TTL that request wrote at (or the TTL of the Session's last write). Before it the Session is **Warm**, after it **Cold**. It is a prediction; whether the next request actually hits is told by **Cache Miss**.
_Avoid_: cache TTL (that's the setting, not the moment), cache countdown

**Warm** / **Cold**:
Which side of its **Cache Expiry** a Session is on now. A Session with no known TTL is neither.

**Cooling**:
**Warm**, but in the last tenth of its TTL before its **Cache Expiry**: the next request soon stops being a cheap cache read.

**Miss Cause**:
Why a **Cache Miss** happened, as best we can tell, taking the first that fits: Model switch (a different model from the previous request), Compaction (inferred: the context shrank below half the previous request's, as when it was summarized), Expired (sent after the previous request's **Cache Expiry**), or Unknown. A Compaction miss is still a Cache Miss: the tokens were really re-written.
_Avoid_: miss reason (clashes with reasoning variants)
