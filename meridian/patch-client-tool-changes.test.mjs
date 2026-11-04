// node --test meridian/patch-client-tool-changes.test.mjs
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { patchDist, patchSource } from "./patch-client-tool-changes.mjs"

// The lines around each anchor in Meridian 1.83.1's bundled dist/cli-*.js.
const BUNDLE = `
function createPassthroughMcpServer(tools, coreToolNames, serverName = PASSTHROUGH_MCP_NAME, pinnedAutoDefer) {
  const threshold = getAutoDeferThreshold();
}
function toolChangeText(block) {
  if (block.type !== "tool_addition" && block.type !== "tool_removal")
    return;
  const tool = record4(block.tool) ? block.tool : undefined;
  const name = typeof block.name === "string" ? block.name : typeof tool?.name === "string" ? tool.name : "unknown";
  return \`[Client \${block.type === "tool_addition" ? "added" : "removed"} tool: \${name}]\`;
}
        const passthrough = adapterBase === "polytoken" ? true : adapter.instancePassthrough !== undefined ? adapter.instancePassthrough : pipelineCtx.passthrough !== undefined ? pipelineCtx.passthrough : envBool("PASSTHROUGH");
        let requestTools = Array.isArray(body.tools) ? body.tools : [];
        const clientOmittedTools = !Object.hasOwn(body, "tools");
        const advisorModel = extractAdvisorModel(requestTools);
        if (advisorModel)
          requestTools = stripAdvisorTools(requestTools);
        let firstResultId;
`

const tool = (name, extra = {}) => ({ name, description: "t", input_schema: { type: "object", properties: {} }, ...extra })
const placeholder = tool("__pi_deferred_placeholder__", { defer_loading: true })
const system = (...content) => ({ role: "system", content })
const names = (tools) => tools.map((entry) => entry.name)

// Runs the patched function and request-tools lines for one request.
function requestToolsFor(source, body, passthrough = true) {
  const fn = source.slice(source.indexOf("function applyClientToolChanges("), source.indexOf("function createPassthroughMcpServer("))
  const lines = source.slice(source.indexOf("        let requestTools ="), source.indexOf("        let firstResultId;"))
  return new Function("body", "passthrough", "extractAdvisorModel", "stripAdvisorTools", `${fn}\n${lines}\nreturn requestTools`)(
    body, passthrough, () => undefined, (tools) => tools,
  )
}

function toolChangeTextFor(source, block) {
  const fn = source.slice(source.indexOf("function toolChangeText("), source.indexOf("        const passthrough ="))
  return new Function("block", "record4", `${fn}\nreturn toolChangeText(block)`)(
    block, (value) => value !== null && typeof value === "object" && !Array.isArray(value),
  )
}

function dist(t, files) {
  const dir = mkdtempSync(join(tmpdir(), "meridian-dist-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text)
  return dir
}

test("registers a tool the transcript defines by value", () => {
  const body = {
    tools: [tool("read"), placeholder],
    messages: [
      { role: "user", content: "hi" },
      system({ type: "tool_addition", tool: { type: "tool_definition", definition: tool("subagent") } }),
    ],
  }
  assert.deepEqual(names(requestToolsFor(patchSource(BUNDLE), body)), ["read", "__pi_deferred_placeholder__", "subagent"])
})

test("activates a deferred tool the transcript adds by reference", () => {
  const body = {
    tools: [tool("read"), placeholder, tool("grep", { defer_loading: true })],
    messages: [system({ type: "tool_addition", tool: { type: "tool_reference", name: "grep" } })],
  }
  const tools = requestToolsFor(patchSource(BUNDLE), body)
  assert.deepEqual(names(tools), ["read", "__pi_deferred_placeholder__", "grep"])
  assert.equal(tools[2].defer_loading, undefined)
  assert.equal(body.tools[2].defer_loading, true)
})

test("applies removals and redefinitions in transcript order", () => {
  const body = {
    tools: [tool("read"), tool("subagents_enable"), placeholder],
    messages: [
      system(
        { type: "tool_addition", tool: { type: "tool_definition", definition: tool("subagent") } },
        { type: "tool_removal", tool: { type: "tool_reference", name: "subagents_enable" } },
      ),
      system({ type: "tool_addition", tool: { type: "tool_definition", definition: { ...tool("subagent"), description: "v2" } } }),
    ],
  }
  const tools = requestToolsFor(patchSource(BUNDLE), body)
  assert.deepEqual(names(tools), ["read", "__pi_deferred_placeholder__", "subagent"])
  assert.equal(tools[2].description, "v2")
})

test("leaves requests without tool changes, and non-passthrough requests, alone", () => {
  const patched = patchSource(BUNDLE)
  const tools = [tool("read"), placeholder]
  assert.deepEqual(requestToolsFor(patched, { tools, messages: [{ role: "user", content: "hi" }] }), tools)
  const changed = { tools, messages: [system({ type: "tool_addition", tool: { type: "tool_definition", definition: tool("subagent") } })] }
  assert.equal(requestToolsFor(patched, changed, false), tools)
})

test("names a by-value addition in replay text", () => {
  const patched = patchSource(BUNDLE)
  assert.equal(
    toolChangeTextFor(patched, { type: "tool_addition", tool: { type: "tool_definition", definition: { name: "subagent" } } }),
    "[Client added tool: subagent]",
  )
  assert.equal(toolChangeTextFor(patched, { type: "tool_removal", tool: { name: "bash" } }), "[Client removed tool: bash]")
})

test("returns null when no anchor is present", () => {
  assert.equal(patchSource("const unrelated = 1;\n"), null)
})

test("refuses a source missing one anchor or holding one twice", () => {
  assert.throws(() => patchSource(BUNDLE.replace(/^.*const name = typeof block\.name.*\n/m, "")), /replay tool-change text anchor found 0 times/)
  assert.throws(() => patchSource(BUNDLE + BUNDLE), /2 times/)
})

test("refuses a source where passthrough isn't declared before the request tools", () => {
  const moved = BUNDLE.replace(/^.*const passthrough = .*\n/m, "")
  assert.throws(() => patchSource(moved), /passthrough is not declared/)
})

test("patches the one bundle that has the anchors and leaves the rest alone", (t) => {
  const other = "export const x = 1;\n"
  const dir = dist(t, { "cli-aaaa.js": other, "cli-bbbb.js": BUNDLE, "notes.txt": BUNDLE })
  assert.equal(patchDist(dir), join(dir, "cli-bbbb.js"))
  assert.equal(readFileSync(join(dir, "cli-aaaa.js"), "utf8"), other)
  assert.equal(readFileSync(join(dir, "cli-bbbb.js"), "utf8"), patchSource(BUNDLE))
  assert.equal(readFileSync(join(dir, "notes.txt"), "utf8"), BUNDLE)
})

test("fails when no bundle has the anchors", (t) => {
  const dir = dist(t, { "cli-aaaa.js": "export const x = 1;\n" })
  assert.throws(() => patchDist(dir), /anchors not found/)
})

test("fails when more than one bundle has the anchors", (t) => {
  const dir = dist(t, { "cli-aaaa.js": BUNDLE, "cli-bbbb.js": BUNDLE })
  assert.throws(() => patchDist(dir), /2 bundles/)
})

test("fails on an already-patched dist", (t) => {
  const dir = dist(t, { "cli-bbbb.js": patchSource(BUNDLE) })
  assert.throws(() => patchDist(dir), /already patched/)
})
