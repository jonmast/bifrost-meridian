// Meridian retention sweep: runs as a sidecar in the Meridian pod (the volume
// is RWO, so a CronJob can't mount it). Deletes SDK transcript files and
// session-map entries not touched for MERIDIAN_RETENTION_DAYS (default 30).
//
//   node meridian-retention.mjs          sweep once
//   node meridian-retention.mjs --loop   sweep now, then every MERIDIAN_RETENTION_INTERVAL_HOURS (default 24)
//
// The session map is Meridian's sessions.json. It is rewritten under
// Meridian's own lock file (an atomic no-replace hard link). Our lock token
// is not a canonical Meridian owner, so Meridian never retires it as stale;
// if Meridian holds the lock, the map is left for the next sweep.
import { createHash, randomUUID } from "node:crypto"
import {
  closeSync, fsyncSync, linkSync, openSync, readFileSync, readdirSync,
  realpathSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const DAY_MS = 24 * 60 * 60 * 1000
const STORE_META_KEY = "\u0000meridian-session-store"
const LOCK_OWNER = "bifrost-meridian-retention-sweep"

export function sweep({ home, sessionDir, now = Date.now(), days = 30, log = console.log }) {
  if (!(days > 0)) throw new Error(`retention days must be positive, got ${days}`)
  const cutoff = now - days * DAY_MS
  let files = 0
  for (const root of transcriptRoots(home)) files += pruneTree(root, cutoff, true)
  const entries = pruneSessionMap(join(sessionDir ?? join(home, ".cache", "meridian"), "sessions.json"), cutoff)
  log(`[retention] removed ${files} transcript file(s) and ${entries ?? "no (store busy)"} session-map entr(y/ies) older than ${days}d`)
  return { files, entries }
}

// SDK transcripts: the default config dir, plus each profile's isolated one.
function transcriptRoots(home) {
  const roots = [join(home, ".claude", "projects")]
  const profiles = join(home, ".config", "meridian", "profiles")
  for (const name of safeReaddir(profiles)) roots.push(join(profiles, name, "projects"))
  return roots
}

function safeReaddir(dir) {
  try {
    return readdirSync(dir)
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return []
    throw error
  }
}

// Deletes regular files older than cutoff under dir, then any directories
// left empty (never the root itself). Returns the number of files removed.
function pruneTree(dir, cutoff, isRoot = false) {
  let removed = 0
  for (const entry of readdirWithTypes(dir)) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      removed += pruneTree(path, cutoff)
    } else if (entry.isFile() && statSync(path).mtimeMs < cutoff) {
      unlinkSync(path)
      removed++
    }
  }
  if (!isRoot && readdirWithTypes(dir).length === 0) {
    try { rmdirSync(dir) } catch (error) { if (error.code !== "ENOENT" && error.code !== "ENOTEMPTY") throw error }
  }
  return removed
}

function readdirWithTypes(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true })
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return []
    throw error
  }
}

// Returns the number of entries removed, or null if the store was locked.
function pruneSessionMap(path, cutoff) {
  try {
    statSync(path)
  } catch (error) {
    if (error.code === "ENOENT") return 0
    throw error
  }
  const lock = `${path}.lock`
  if (!acquireLock(lock)) return null
  try {
    const doc = JSON.parse(readFileSync(path, "utf8"))
    const meta = doc[STORE_META_KEY]
    const pinned = new Set()
    for (const group of [meta?.priorityAssignments, meta?.priorityRollbackMappings]) {
      for (const ref of Object.values(group ?? {})) pinned.add(ref?.mappingKey)
    }
    let removed = 0
    for (const [key, session] of Object.entries(doc)) {
      if (key === STORE_META_KEY || pinned.has(key)) continue
      const lastUsed = session?.lastUsedAt ?? session?.createdAt
      if (typeof lastUsed !== "number" || lastUsed >= cutoff) continue
      delete doc[key]
      // Fence the deleted key's absence generation, as Meridian 1.77.1's
      // evictSharedSession does (src/proxy/sessionStore.ts advanceKeySlot).
      if (meta?.slots) {
        const slot = createHash("sha256").update(key).digest("hex").slice(0, 4)
        meta.slots[slot] = (meta.slots[slot] ?? 0) + 1
      }
      removed++
    }
    if (removed > 0) writeAtomic(path, JSON.stringify(doc))
    return removed
  } finally {
    unlinkSync(lock)
  }
}

function acquireLock(lock) {
  const staging = `${lock}.candidate-${process.pid}-${randomUUID()}`
  writeFileSync(staging, JSON.stringify({ owner: LOCK_OWNER }), { mode: 0o600 })
  try {
    linkSync(staging, lock)
    return true
  } catch (error) {
    if (error.code === "EEXIST") return false
    throw error
  } finally {
    unlinkSync(staging)
  }
}

// A lock we left behind (e.g. killed mid-sweep) would block Meridian forever.
// Only one sweep runs per pod, so at startup any lock of ours is stale.
export function releaseOwnStaleLock(sessionDir) {
  const lock = join(sessionDir, "sessions.json.lock")
  try {
    if (JSON.parse(readFileSync(lock, "utf8"))?.owner === LOCK_OWNER) unlinkSync(lock)
  } catch {
    // Absent, or not ours.
  }
}

function writeAtomic(path, contents) {
  const tmp = `${path}.tmp-${process.pid}-${randomUUID()}`
  const fd = openSync(tmp, "wx", 0o600)
  try {
    try {
      writeFileSync(fd, contents, "utf8")
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(tmp, path)
  } catch (error) {
    try { unlinkSync(tmp) } catch {}
    throw error
  }
}

// A bad value must not become NaN: a NaN cutoff would delete every session-map entry.
function positive(name, fallback) {
  const value = Number(process.env[name] || fallback)
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive number, got ${process.env[name]}`)
  return value
}

function main() {
  const home = process.env.HOME
  if (!home) throw new Error("HOME is not set")
  const sessionDir = process.env.MERIDIAN_SESSION_DIR || join(home, ".cache", "meridian")
  const days = positive("MERIDIAN_RETENTION_DAYS", 30)
  const intervalMs = positive("MERIDIAN_RETENTION_INTERVAL_HOURS", 24) * 60 * 60 * 1000
  releaseOwnStaleLock(sessionDir)
  const run = () => {
    try {
      sweep({ home, sessionDir, days })
    } catch (error) {
      console.error(`[retention] sweep failed: ${error.message}`)
    }
  }
  run()
  if (process.argv.includes("--loop")) setInterval(run, intervalMs)
}

// A ConfigMap mounts the script as a symlink. Node gives import.meta.url the
// real path (unless --preserve-symlinks-main) but leaves argv[1] as the
// symlink, so compare real paths.
if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) main()
