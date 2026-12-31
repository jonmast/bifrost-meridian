// Patch Meridian's bundled server so subagent and compaction requests run
// the Claude Code CLI with a 5m prompt cache TTL; main threads keep the CLI's
// default (1h on a subscription). See ADR 0003.
//
//   node patch-subagent-cache-ttl.mjs <dist-dir>
//
// Meridian builds the SDK subprocess env per request from `cacheTtlEnv` (merged
// into `envOverrides` with the model pin), and starts a fresh CLI process per
// request, so the TTL can't leak between subagent and main-thread requests.
// The anchor is an exact line of Meridian's bundled (unminified) output: if a
// Meridian bump moves or renames it, the image build fails rather than
// shipping unpatched.
import { readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

// Meridian 1.101.0 forces a 5m cache for auxiliary (title/summary) requests,
// and for any request with `x-meridian-cache-ttl: 5m` (`cacheTtl.env`). Both
// are kept as is; subagents and compactions get 5m without the header.
// Compaction is `x-meridian-source: fork-compaction`, which keeps the
// conversation's model tier, so it isn't an isSubagentRequest.
const ANCHOR = 'const cacheTtlEnv = requestMeta.auxiliaryRequest ? { FORCE_PROMPT_CACHING_5M: "1" } : cacheTtl.env;'
const PATCHED =
  'const cacheTtlEnv = requestMeta.auxiliaryRequest ? { FORCE_PROMPT_CACHING_5M: "1" } : isSubagentRequest || requestSource === "fork-compaction" ? { CLAUDE_CODE_PROMPT_CACHE_TTL: "5m" } : cacheTtl.env;'
// The patched line reads these, so each must be declared once before it.
const DECLS = ["const isSubagentRequest = ", 'const requestSource = c.req.header("x-meridian-source")']

function count(source, needle) {
  return source.split(needle).length - 1
}

// Returns the patched source, or null if it doesn't contain the anchor.
export function patchSource(source) {
  const n = count(source, ANCHOR)
  if (n === 0) return null
  if (n > 1) throw new Error(`anchor found ${n} times in one bundle, want 1`)
  const at = source.indexOf(ANCHOR)
  for (const decl of DECLS) {
    if (count(source.slice(0, at), decl) !== 1) throw new Error(`${decl} is not declared once before the anchor`)
  }
  return source.slice(0, at) + PATCHED + source.slice(at + ANCHOR.length)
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
  if (hits.length === 0) throw new Error(`anchor not found in ${dir}/*.js: ${ANCHOR}`)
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
