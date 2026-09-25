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

**Plugin**:
Custom code loaded into the Gateway's request pipeline, built and versioned together with the Gateway binary it runs in.
_Avoid_: extension, middleware
