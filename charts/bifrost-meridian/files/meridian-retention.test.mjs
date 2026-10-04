// node --test charts/bifrost-meridian/files/
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, existsSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { releaseOwnStaleLock, sweep } from "./meridian-retention.mjs"

const DAY = 24 * 60 * 60 * 1000
const now = Date.UTC(2026, 8, 27)
const META = "\u0000meridian-session-store"

function home(t) {
  const dir = mkdtempSync(join(tmpdir(), "meridian-retention-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function file(path, ageDays) {
  mkdirSync(join(path, ".."), { recursive: true })
  writeFileSync(path, "x")
  const t = (now - ageDays * DAY) / 1000
  utimesSync(path, t, t)
  return path
}

const quiet = () => {}

test("deletes transcripts older than 30 days and keeps newer ones", (t) => {
  const h = home(t)
  const oldDefault = file(join(h, ".claude/projects/-app/old.jsonl"), 31)
  const newDefault = file(join(h, ".claude/projects/-app/new.jsonl"), 29)
  const oldProfile = file(join(h, ".config/meridian/profiles/claude/projects/-app/sub/old.jsonl"), 45)
  const newProfile = file(join(h, ".config/meridian/profiles/claude/projects/-app/new.jsonl"), 1)
  const settings = file(join(h, ".config/meridian/profiles/claude/settings.json"), 90)

  const { files } = sweep({ home: h, now, log: quiet })

  assert.equal(files, 2)
  assert.ok(!existsSync(oldDefault))
  assert.ok(!existsSync(oldProfile))
  assert.ok(!existsSync(join(h, ".config/meridian/profiles/claude/projects/-app/sub")), "emptied dir removed")
  assert.ok(existsSync(newDefault))
  assert.ok(existsSync(newProfile))
  assert.ok(existsSync(settings), "non-transcript state is kept")
})

test("deletes session-map entries last used more than 30 days ago", (t) => {
  const h = home(t)
  const store = join(h, ".cache/meridian/sessions.json")
  mkdirSync(join(store, ".."), { recursive: true })
  const entry = (ageDays) => ({ claudeSessionId: "s", createdAt: now - 60 * DAY, lastUsedAt: now - ageDays * DAY, messageCount: 1 })
  writeFileSync(store, JSON.stringify({
    [META]: {
      version: 3,
      slots: {},
      priorityAssignments: {},
      priorityAttempts: {},
      priorityRollbackMappings: { r: { mappingKey: "pinned", mappingGeneration: "g" } },
    },
    stale: entry(31),
    fresh: entry(29),
    pinned: entry(90),
  }))

  const { entries } = sweep({ home: h, now, log: quiet })

  assert.equal(entries, 1)
  const doc = JSON.parse(readFileSync(store, "utf8"))
  assert.deepEqual(Object.keys(doc).sort(), [META, "fresh", "pinned"].sort())
  assert.equal(Object.values(doc[META].slots).reduce((a, b) => a + b, 0), 1, "deleted key's slot advanced")
  assert.ok(!existsSync(`${store}.lock`), "lock released")
})

test("leaves the session map alone while Meridian holds its lock", (t) => {
  const h = home(t)
  const store = join(h, ".cache/meridian/sessions.json")
  mkdirSync(join(store, ".."), { recursive: true })
  const before = JSON.stringify({ stale: { claudeSessionId: "s", createdAt: 0, lastUsedAt: 0, messageCount: 1 } })
  writeFileSync(store, before)
  writeFileSync(`${store}.lock`, JSON.stringify({ pid: 1, hostname: "meridian", token: "t" }))

  const { entries } = sweep({ home: h, now, log: quiet })

  assert.equal(entries, null)
  assert.equal(readFileSync(store, "utf8"), before)
  assert.ok(existsSync(`${store}.lock`), "Meridian's lock untouched")
})

test("releases only its own leftover lock at startup", (t) => {
  const h = home(t)
  const dir = join(h, "cache")
  mkdirSync(dir)
  const lock = join(dir, "sessions.json.lock")
  writeFileSync(lock, JSON.stringify({ pid: 1, hostname: "meridian", token: "t" }))
  releaseOwnStaleLock(dir)
  assert.ok(existsSync(lock))
  writeFileSync(lock, JSON.stringify({ owner: "bifrost-meridian-retention-sweep" }))
  releaseOwnStaleLock(dir)
  assert.ok(!existsSync(lock))
})

test("sweeps when run through a symlink, as from a ConfigMap mount", (t) => {
  const h = home(t)
  const script = join(h, "meridian-retention.mjs")
  symlinkSync(fileURLToPath(new URL("./meridian-retention.mjs", import.meta.url)), script)

  // --preserve-symlinks-main is the k8s-conf workaround; it must keep working.
  for (const flags of [[], ["--preserve-symlinks-main"]]) {
    const out = execFileSync(process.execPath, [...flags, script], { env: { ...process.env, HOME: h }, encoding: "utf8" })
    assert.match(out, /\[retention\] removed/, `node ${flags.join(" ")}`)
  }
})
