// node --test meridian/patch-subagent-cache-ttl.test.mjs
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { patchDist, patchSource } from "./patch-subagent-cache-ttl.mjs"

// The lines around the anchor in Meridian 1.101.0's bundled dist/cli-*.js.
const BUNDLE = `
        const requestSource = c.req.header("x-meridian-source")?.slice(0, 64) || undefined;
        const declaredAgentMode = adapter.getAgentMode?.(c, body) ?? (adapter.baseName === "polytoken" || adapter.name === "polytoken" ? undefined : c.req.header("x-opencode-agent-mode")) ?? null;
        const isSubagentRequest = declaredAgentMode === "subagent" || requestSource?.startsWith("subagent-") === true;
        const agentMode = isSubagentRequest ? "subagent" : declaredAgentMode;
        const requestedModel = typeof body.model === "string" ? body.model : "sonnet";
        const benchSessionKey = adapter.getSessionId(c, body) || undefined;
        const benchParentSessionKey = adapter.getExtendedContextBenchParentSessionId?.(c, body) || undefined;
        let model = mapModelToClaudeModel(requestedModel, authStatus?.subscriptionType, agentMode, profile.id, benchSessionKey, benchParentSessionKey);
        attemptedModel = model;
        attemptedRequestModel = typeof body.model === "string" ? body.model : undefined;
        const cacheTtlEnv = requestMeta.auxiliaryRequest ? { FORCE_PROMPT_CACHING_5M: "1" } : cacheTtl.env;
        const requestEnvOverrides = cacheTtlEnv ? { ...explicitModelPin(requestedModel), ...cacheTtlEnv } : explicitModelPin(requestedModel);
        let envOverrides = requestEnvOverrides;
        const extractedClientWorkingDirectory = adapter.extractClientWorkingDirectory?.(body);
`

function explicitModelPin(requestedModel) {
  return requestedModel.startsWith("claude-") ? { ANTHROPIC_DEFAULT_SONNET_MODEL: requestedModel } : undefined
}

// Evaluates the patched cacheTtlEnv and envOverrides lines for one request; `headerEnv` is what
// an `x-meridian-cache-ttl` header gave (`cacheTtl.env`).
function envOverridesFor(source, isSubagentRequest, requestedModel, auxiliaryRequest = false, requestSource = undefined, headerEnv = undefined) {
  const lines = source.split("\n")
  const from = lines.findIndex((l) => l.includes("const cacheTtlEnv ="))
  const body = lines.slice(from, from + 3).join("\n")
  return new Function(
    "isSubagentRequest", "requestSource", "requestedModel", "explicitModelPin", "requestMeta", "cacheTtl", `${body}\nreturn envOverrides`,
  )(isSubagentRequest, requestSource, requestedModel, explicitModelPin, { auxiliaryRequest }, { env: headerEnv })
}

function dist(t, files) {
  const dir = mkdtempSync(join(tmpdir(), "meridian-dist-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text)
  return dir
}

test("subagent requests get a 5m prompt cache TTL", () => {
  const patched = patchSource(BUNDLE)
  assert.deepEqual(envOverridesFor(patched, true, "sonnet"), { CLAUDE_CODE_PROMPT_CACHE_TTL: "5m" })
})

test("subagent requests keep an explicit model pin", () => {
  const patched = patchSource(BUNDLE)
  assert.deepEqual(envOverridesFor(patched, true, "claude-sonnet-4-5"), {
    ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-4-5",
    CLAUDE_CODE_PROMPT_CACHE_TTL: "5m",
  })
})

test("compaction requests get a 5m prompt cache TTL", () => {
  const patched = patchSource(BUNDLE)
  assert.deepEqual(envOverridesFor(patched, false, "sonnet", false, "fork-compaction"), { CLAUDE_CODE_PROMPT_CACHE_TTL: "5m" })
})

test("main-thread requests are unchanged", () => {
  const patched = patchSource(BUNDLE)
  assert.equal(envOverridesFor(patched, false, "sonnet"), undefined)
  assert.deepEqual(envOverridesFor(patched, false, "claude-sonnet-4-5"), { ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-4-5" })
  assert.equal(envOverridesFor(patched, false, "sonnet", false, "fork-side-call"), undefined)
})

test("auxiliary requests keep Meridian's own 5m caching, subagent or not", () => {
  const patched = patchSource(BUNDLE)
  for (const isSubagentRequest of [false, true]) {
    assert.deepEqual(envOverridesFor(patched, isSubagentRequest, "sonnet", true), { FORCE_PROMPT_CACHING_5M: "1" })
  }
})

test("main-thread requests keep Meridian's x-meridian-cache-ttl header", () => {
  const patched = patchSource(BUNDLE)
  assert.deepEqual(envOverridesFor(patched, false, "claude-sonnet-4-5", false, undefined, { FORCE_PROMPT_CACHING_5M: "1" }), {
    ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-4-5",
    FORCE_PROMPT_CACHING_5M: "1",
  })
})

test("returns null when the anchor is absent", () => {
  assert.equal(patchSource("const unrelated = 1;\n"), null)
})

test("refuses a source with the anchor more than once", () => {
  assert.throws(() => patchSource(BUNDLE + BUNDLE), /2 times/)
})

test("refuses a source where isSubagentRequest isn't declared before the anchor", () => {
  const moved = BUNDLE.replace(/^.*const isSubagentRequest = .*\n/m, "")
  assert.throws(() => patchSource(moved), /isSubagentRequest/)
})

test("refuses a source where requestSource isn't declared before the anchor", () => {
  const moved = BUNDLE.replace(/^.*const requestSource = .*\n/m, "")
  assert.throws(() => patchSource(moved), /requestSource/)
})

test("patches the one bundle that has the anchor and leaves the rest alone", (t) => {
  const other = "export const x = 1;\n"
  const dir = dist(t, { "cli-aaaa.js": other, "cli-bbbb.js": BUNDLE, "notes.txt": BUNDLE })

  assert.equal(patchDist(dir), join(dir, "cli-bbbb.js"))
  assert.equal(readFileSync(join(dir, "cli-aaaa.js"), "utf8"), other)
  assert.equal(readFileSync(join(dir, "cli-bbbb.js"), "utf8"), patchSource(BUNDLE))
  assert.equal(readFileSync(join(dir, "notes.txt"), "utf8"), BUNDLE)
})

test("fails when no bundle has the anchor", (t) => {
  const dir = dist(t, { "cli-aaaa.js": "export const x = 1;\n" })
  assert.throws(() => patchDist(dir), /anchor not found/)
})

test("fails when more than one bundle has the anchor", (t) => {
  const dir = dist(t, { "cli-aaaa.js": BUNDLE, "cli-bbbb.js": BUNDLE })
  assert.throws(() => patchDist(dir), /2 bundles/)
})

test("fails on an already-patched dist", (t) => {
  const dir = dist(t, { "cli-bbbb.js": patchSource(BUNDLE) })
  assert.throws(() => patchDist(dir), /anchor not found/)
})
