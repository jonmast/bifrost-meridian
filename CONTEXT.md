# bifrost-meridian

Self-hosted LLM gateway stack: a client-facing gateway, with a Claude-subscription bridge as one of its upstream providers, and custom request-pipeline plugins.

## Language

**Gateway**:
Bifrost, the single client-facing LLM API endpoint. Clients talk only to the Gateway.
_Avoid_: proxy, router

**Meridian**:
The bridge that exposes a Claude subscription as an Anthropic/OpenAI-compatible API. It is an **Upstream** of the Gateway, not a client entry point.
_Avoid_: Claude proxy, CC gateway

**Upstream**:
A provider the Gateway forwards requests to (Meridian, or a direct vendor API).

**Virtual Key**:
The credential a client presents to the Gateway, one per client. The Gateway mints and owns it; it is not an Upstream's key.
_Avoid_: API key, token

**Plugin**:
Custom code loaded into the Gateway's request pipeline, built and versioned together with the Gateway binary it runs in.
_Avoid_: extension, middleware

**Client Plugin**:
Code loaded into a client, not the Gateway: the OpenCode Client Plugin, and the Pi extension (Pi's word for one). Distinct from a **Plugin**.
_Avoid_: calling it a "Plugin" unqualified

**Quota**:
An Upstream's own usage allowance for our subscription (e.g. Claude 5h/7d windows plus per-model weekly windows like 7d Fable, OpenCode Go rolling/weekly/monthly), set by the vendor. Not the Gateway's self-imposed budgets or rate limits.
_Avoid_: budget, rate limit (those are Gateway governance)

**Quota Service**:
The standalone service that polls each Upstream's **Quota**, keeps its history, and projects exhaustion.
_Avoid_: quota plugin
