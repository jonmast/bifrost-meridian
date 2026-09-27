# PROTOTYPE: Phoenix trace fidelity (throwaway)

Answers [Phoenix trace fidelity](https://github.com/jonmast/bifrost-meridian/issues/15). Stack: Bifrost `v2.2.3` (built-in `otel`, `genai_extension`, OTLP/HTTP) → Phoenix `20.10.0` (auth off locally), Meridian `1.76.5`. Run with `./up.sh`, then send requests; `./down.sh` to tear down.

Traffic: one real `opencode run` (2.0.18, haiku, one tool call) on `/anthropic_passthrough`, plus one curl on translated `/anthropic` for comparison.

| Check | Passthrough (chosen route) | Translated `/anthropic` |
|---|---|---|
| Span kind | root `LLM`, child `passthrough_stream` = `UNKNOWN` | root + `chat` child = `LLM` |
| Prompts / completions | **absent entirely** (no `gen_ai.*.messages` emitted) | raw `gen_ai.*.messages` stored, **not rendered** (no `llm.input_messages`; validator drop confirmed) |
| Tool definitions | **absent** | absent |
| Token counts | **absent** (only `gen_ai.usage.cost`) | present (`llm.token_count.*`) |
| Session grouping | ✅ `session.id` = OpenCode `ses_…` on root span, no extra config | ✅ via `x-bf-session-id` |
| Meridian correlation | ✅ `bifrost.request.id` on root == Meridian telemetry `requestId` | ❌ ids differ |
| Noise | 26 `plugin.*` UNKNOWN spans per request | same |

Verdict: on passthrough, Phoenix gets a latency/cost/session timeline with a join key into Meridian, nothing more. Content and tokens live in Bifrost's log store (MinIO bodies) and Meridian telemetry.
