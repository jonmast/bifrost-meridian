// Patch Meridian's bundled server so passthrough registers tools a client adds
// mid-conversation with Anthropic's tool-change blocks.
//
//   node patch-client-tool-changes.mjs <dist-dir>
//
// Pi 1.5 with native tool changes keeps `tools` fixed after the first turn and
// defines each later tool by value in a `tool_addition` system block. Meridian
// 1.93.0 registers only `tools`, so the model never gets the new tool. The
// patch applies the transcript's additions and removals to the request's tools
// before Meridian uses them. It is the fix proposed upstream, carried here to
// validate it in production first; drop it once a Meridian release has it.
//
// The anchors are exact lines of Meridian's bundled (unminified) output: if a
// Meridian bump moves or renames one, the image build fails rather than
// shipping unpatched.
import { readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const APPLY_CHANGES = `function applyClientToolChanges(tools, messages) {
  if (!Array.isArray(messages))
    return [...tools];
  const declared = new Map(tools.map((tool) => [tool.name, tool]));
  const current = new Map(declared);
  let changed = false;
  for (const message of messages) {
    if (!message || typeof message !== "object" || message.role !== "system" || !Array.isArray(message.content))
      continue;
    for (const block of message.content) {
      if (!block || typeof block !== "object")
        continue;
      const { type, tool } = block;
      if (type !== "tool_addition" && type !== "tool_removal" || !tool || typeof tool !== "object")
        continue;
      if (type === "tool_removal") {
        if (typeof tool.name === "string")
          changed = current.delete(tool.name) || changed;
        continue;
      }
      if (tool.type === "tool_definition" && tool.definition && typeof tool.definition === "object" && typeof tool.definition.name === "string") {
        const { defer_loading: _omitted, ...eager } = tool.definition;
        current.set(eager.name, eager);
        changed = true;
      } else if (tool.type === "tool_reference" && typeof tool.name === "string") {
        const found = declared.get(tool.name);
        if (!found)
          continue;
        const { defer_loading: _omitted, ...eager } = found;
        current.set(tool.name, eager);
        changed = true;
      }
    }
  }
  return changed ? [...current.values()] : [...tools];
}
`

const EDITS = [
  {
    name: "applyClientToolChanges definition",
    anchor: "function createPassthroughMcpServer(tools, coreToolNames, serverName = PASSTHROUGH_MCP_NAME, pinnedAutoDefer) {",
    patched: (anchor) => APPLY_CHANGES + anchor,
  },
  {
    name: "request tools",
    anchor: "        if (advisorModel)\n          requestTools = stripAdvisorTools(requestTools);\n",
    patched: (anchor) => anchor + "        if (passthrough)\n          requestTools = applyClientToolChanges(requestTools, body.messages);\n",
  },
  {
    // Replay text otherwise names a by-value addition "unknown".
    name: "replay tool-change text",
    anchor: '  const name = typeof block.name === "string" ? block.name : typeof tool?.name === "string" ? tool.name : "unknown";',
    patched: () =>
      '  const name = typeof block.name === "string" ? block.name : typeof tool?.name === "string" ? tool.name : typeof tool?.definition?.name === "string" ? tool.definition.name : "unknown";',
  },
]
// The request-tools edit reads it, so it must be declared earlier in the bundle.
const PASSTHROUGH_DECL = "const passthrough = adapterBase === "

function count(source, needle) {
  return source.split(needle).length - 1
}

// Returns the patched source, or null if it contains none of the anchors.
export function patchSource(source) {
  const counts = EDITS.map((edit) => count(source, edit.anchor))
  if (counts.every((n) => n === 0)) return null
  // Two anchors survive the patch, so a second run would apply it twice.
  if (source.includes("function applyClientToolChanges(")) throw new Error("bundle is already patched")
  EDITS.forEach((edit, i) => {
    if (counts[i] !== 1) throw new Error(`${edit.name} anchor found ${counts[i]} times in one bundle, want 1`)
  })
  const at = source.indexOf(EDITS[1].anchor)
  if (count(source.slice(0, at), PASSTHROUGH_DECL) !== 1) {
    throw new Error("passthrough is not declared once before the request tools anchor")
  }
  let patched = source
  for (const edit of EDITS) {
    const i = patched.indexOf(edit.anchor)
    patched = patched.slice(0, i) + edit.patched(edit.anchor) + patched.slice(i + edit.anchor.length)
  }
  return patched
}

// Patches the one .js bundle in dir that has the anchors; returns its path.
export function patchDist(dir) {
  const hits = []
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".js")) continue
    const path = join(dir, name)
    const patched = patchSource(readFileSync(path, "utf8"))
    if (patched !== null) hits.push({ path, patched })
  }
  if (hits.length === 0) throw new Error(`anchors not found in ${dir}/*.js`)
  if (hits.length > 1) throw new Error(`anchors found in ${hits.length} bundles, want 1: ${hits.map((h) => h.path).join(", ")}`)
  writeFileSync(hits[0].path, hits[0].patched)
  return hits[0].path
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const dir = process.argv[2]
  if (!dir) {
    console.error("usage: node patch-client-tool-changes.mjs <dist-dir>")
    process.exit(2)
  }
  console.log(`patched ${patchDist(dir)}`)
}
