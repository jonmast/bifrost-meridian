// Patch Meridian's bundled server so OpenCode subagent requests run the
// Claude Code CLI with a 5m prompt cache TTL; main threads keep the CLI's
// default (1h on a subscription). See ADR 0003.
//
//   node patch-subagent-cache-ttl.mjs <dist-dir>
//
// Meridian builds the SDK subprocess env per request from `envOverrides`, and
// starts a fresh CLI process per request, so the TTL can't leak between
// subagent and main-thread requests. The anchor is an exact line of Meridian's
// bundled (unminified) output: if a Meridian bump moves or renames it, the
// image build fails rather than shipping unpatched.
import { readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

// v1.80.0 and earlier: const envOverrides = explicitModelPin(requestedModel);
// v1.83.1+: const envOverrides = requestMeta.auxiliaryRequest ? { ...explicitModelPin(requestedModel), FORCE_PROMPT_CACHING_5M: "1" } : explicitModelPin(requestedModel);
const ANCHOR_OLD = "const envOverrides = explicitModelPin(requestedModel);"
const PATCHED_OLD =
  'const envOverrides = isSubagentRequest ? { ...explicitModelPin(requestedModel), CLAUDE_CODE_PROMPT_CACHE_TTL: "5m" } : explicitModelPin(requestedModel);'
const SUBAGENT_DECL_OLD = "const isSubagentRequest = "

const ANCHOR_NEW = 'const envOverrides = requestMeta.auxiliaryRequest ? { ...explicitModelPin(requestedModel), FORCE_PROMPT_CACHING_5M: "1" } : explicitModelPin(requestedModel);'
const PATCHED_NEW =
  'const envOverrides = requestMeta.auxiliaryRequest ? { ...explicitModelPin(requestedModel), FORCE_PROMPT_CACHING_5M: "1", CLAUDE_CODE_PROMPT_CACHE_TTL: "5m" } : explicitModelPin(requestedModel);'

let ANCHOR, PATCHED, SUBAGENT_DECL

function count(source, needle) {
  return source.split(needle).length - 1
}

// Returns the patched source, or null if it doesn't contain either anchor.
export function patchSource(source) {
  // Try new anchor first (v1.83.1+)
  let n = count(source, ANCHOR_NEW)
  if (n === 1) {
    ANCHOR = ANCHOR_NEW
    PATCHED = PATCHED_NEW
    const at = source.indexOf(ANCHOR_NEW)
    return source.slice(0, at) + PATCHED_NEW + source.slice(at + ANCHOR_NEW.length)
  }
  if (n > 1) throw new Error(`new anchor found ${n} times in one bundle, want 1`)

  // Try old anchor (v1.80.0 and earlier)
  n = count(source, ANCHOR_OLD)
  if (n === 1) {
    ANCHOR = ANCHOR_OLD
    PATCHED = PATCHED_OLD
    SUBAGENT_DECL = SUBAGENT_DECL_OLD
    const at = source.indexOf(ANCHOR_OLD)
    if (count(source.slice(0, at), SUBAGENT_DECL_OLD) !== 1) {
      throw new Error("isSubagentRequest is not declared once before the anchor")
    }
    return source.slice(0, at) + PATCHED_OLD + source.slice(at + ANCHOR_OLD.length)
  }
  if (n > 1) throw new Error(`old anchor found ${n} times in one bundle, want 1`)

  // No anchor found
  return null
}

// Patches the one .js bundle in dir that has the anchor; returns its path.
export function patchDist(dir) {
  const hits = []
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".js")) continue
    const path = join(dir, name)
    const patched = patchSource(readFileSync(path, "utf8"))
    if (patched !== null) hits.push({ path, patched })
  }
  if (hits.length === 0) throw new Error(`anchor not found in ${dir}/*.js (tried v1.80.0 and v1.83.1+ formats)`)
  if (hits.length > 1) throw new Error(`anchor found in ${hits.length} bundles, want 1: ${hits.map((h) => h.path).join(", ")}`)
  writeFileSync(hits[0].path, hits[0].patched)
  return hits[0].path
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const dir = process.argv[2]
  if (!dir) {
    console.error("usage: node patch-subagent-cache-ttl.mjs <dist-dir>")
    process.exit(2)
  }
  console.log(`patched ${patchDist(dir)}`)
}
