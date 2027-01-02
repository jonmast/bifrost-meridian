# Stopgap OpenCode config

How to point stock OpenCode at the Gateway without the Client Plugin (`client-plugin/`). Model lists are written by hand, so new models don't appear until you add them.

Replace `https://bifrost.homelab.jonmast.com` if your Gateway lives elsewhere.

## `opencode.json`

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    // Claude through Blood Meridian, on the passthrough route. Stock provider, unprefixed model IDs.
    "anthropic": {
      "options": {
        "baseURL": "https://bifrost.homelab.jonmast.com/anthropic_passthrough/v1"
      },
      "models": {
        "claude-sonnet-4-6": {},
        "claude-opus-4-7": {}
      }
    },
    // OpenCode Go through the Gateway's native opencode-go provider.
    // The provider ID MUST start with "opencode" (see below), but not be OpenCode's
    // built-in "opencode-go", whose models and base URL would merge into this one.
    "opencode-bifrost-go": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "OpenCode Go (Gateway)",
      "options": {
        "baseURL": "https://bifrost.homelab.jonmast.com/v1"
      },
      "models": {
        // The Gateway routes on the "opencode-go/" prefix, so `id` carries it.
        "glm-5.3": { "id": "opencode-go/glm-5.3" },
        "kimi-k2.6": { "id": "opencode-go/kimi-k2.6" },
        "deepseek-v4-pro": { "id": "opencode-go/deepseek-v4-pro" },
        "qwen3.7-max": { "id": "opencode-go/qwen3.7-max" }
      }
    }
  }
}
```

`curl -H "Authorization: Bearer <virtual key>" <gateway>/v1/models` lists what the Gateway serves. Go models appear as `opencode-go/<model>`.

## Store the Virtual Key

Run `opencode auth login` twice, pasting your Virtual Key each time:

1. Pick **Anthropic** and choose to enter an API key manually.
2. Pick **Other** and enter the provider ID `opencode-bifrost-go`.

OpenCode then sends the key as `x-api-key` (Anthropic) and `Authorization: Bearer` (`/v1`). The Gateway accepts both as a Virtual Key and never forwards it.

## Why the Go provider ID still starts with `opencode`

opencode.ai needs `x-opencode-session` on every Go request for sticky routing, prompt caching and usage accounting. Since Bifrost 2.6.0 the `opencode-go` provider resolves it itself (bifrost#7052): a client-sent value wins, namespaced with the Virtual Key (`<vk-id>:<value>`); with no client value it generates a fresh per-request UUID, which keeps the request compliant but carries no affinity across turns. Bifrost 2.5.1 and older did not add the header at all (bifrost#6815). OpenCode sends its `x-opencode-session`, `x-opencode-request`, `x-opencode-client` and `x-opencode-project` headers only when the **provider ID starts with `opencode`** (its `opencode/<version>` User-Agent goes with every request). The chart's `client.header_filter_config.allowlist` then forwards them, and the User-Agent, to opencode.ai under their bare names.

So with the provider ID `opencode-bifrost-go` (the Client Plugin's ID too), the headers reach opencode.ai. With any other ID they are never sent, and every Go request relies on Bifrost's per-request fallback: accepted, but a cold backend each turn. The stock `anthropic` provider doesn't send them either, which the Claude route tolerates.

The `x-opencode-*` allowlist entries stay: they forward OpenCode's own values (and the sibling headers) under their bare names, which is what keeps one conversation on one backend.
