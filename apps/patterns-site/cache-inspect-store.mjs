// Read-only lookups in the two local caches Smithers keeps. Only the times and
// identities of entries leave this file, never a stored result.
import { createHash } from "node:crypto"
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { pathToFileURL } from "node:url"

const entryLimit = 16 * 1024 * 1024
const totalLimit = 256 * 1024 * 1024

export class Refused extends Error {
  constructor(reason) { super(reason); this.reason = reason }
}

// The final path component may not be a link. Links above it are the caller's own.
function plain(path) {
  const full = resolve(path)
  return join(realpathSync(dirname(full)), basename(full))
}

const same = (a, b) => a.dev === b.dev && a.ino === b.ino

// Returns undefined when the file does not exist and throws Refused otherwise.
export function readPlain(path, limit, { single = false } = {}) {
  let seen, handle
  try { seen = lstatSync(path) } catch (error) {
    if (error.code === "ENOENT") return undefined
    throw new Refused("unread")
  }
  if (!seen.isFile() || single && seen.nlink !== 1) throw new Refused("link")
  if (seen.size > limit) throw new Refused("size")
  try {
    handle = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    const opened = fstatSync(handle)
    if (!opened.isFile() || !same(opened, seen)) throw new Refused("link")
    const buffer = Buffer.allocUnsafe(seen.size + 1)
    let size = 0, read
    while (size < buffer.length && (read = readSync(handle, buffer, size, buffer.length - size, size)) > 0) size += read
    // It grew or shrank while being read, so what was read is not one version.
    if (size !== seen.size) throw new Refused("unread")
    return buffer.toString("utf8", 0, size)
  } catch (error) {
    throw error instanceof Refused ? error : new Refused("unread")
  } finally {
    if (handle !== undefined) closeSync(handle)
  }
}

// ---- `.flows/cache/<first two characters>/<key>.json`

// The same file name the build cache derives from a key.
const fileName = key => /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(key) ? key
  : createHash("sha256").update(Buffer.from(key, "utf16le")).digest("hex")

function storedTime(entry, { key, label, target }) {
  const at = typeof entry?.storedAt === "string" ? Date.parse(entry.storedAt) : NaN
  if (entry?.key !== key || entry.exitOk !== true || !("output" in entry) ||
    !Number.isFinite(at) || at < 0 || new Date(at).toISOString() !== entry.storedAt) throw new Refused("invalid")
  if (entry.label !== label || target && entry.target !== target) throw new Refused("mismatch")
  return at
}

// `targets` is [{ label, target?, key }].
export function inspectBuildCache(directory, targets) {
  let root
  try {
    root = plain(directory)
    if (!lstatSync(root).isDirectory()) throw new Error()
  } catch { throw new Error("--cache must name a build cache directory, such as .flows/cache.") }
  let total = 0
  const entries = targets.map(target => {
    const own = { owner: target.label, key: target.key }, name = fileName(target.key)
    const shard = join(root, name.slice(0, 2))
    try {
      let folder
      try { folder = lstatSync(shard) } catch (error) {
        if (error.code === "ENOENT") return { ...own, state: "absent" }
        throw new Refused("unread")
      }
      if (!folder.isDirectory()) throw new Refused("link")
      if (total >= totalLimit) return { ...own, state: "unknown" }
      const raw = readPlain(join(shard, name + ".json"), entryLimit, { single: true })
      if (raw === undefined) return { ...own, state: "absent" }
      total += raw.length
      let entry
      try { entry = JSON.parse(raw) } catch { throw new Refused("invalid") }
      return { ...own, state: "present", storedAt: storedTime(entry, target) }
    } catch (error) {
      if (!(error instanceof Refused)) throw error
      return { ...own, state: "refused", reason: error.reason }
    }
  })
  return settle(entries, entry => entry.state === "present")
}

// ---- `flows_step_cache` (what a lookup serves now) and
// `flows_step_cache_recorded` (what each recording event stored)

function openReadOnly(path) {
  const file = plain(path)
  const size = suffix => {
    let stat
    try { stat = lstatSync(file + suffix) } catch (error) {
      if (error.code === "ENOENT") return undefined
      throw error
    }
    if (!stat.isFile()) throw new Error("--db must name a plain SQLite file, not a link.")
    return stat.size
  }
  if (size("") === undefined) throw new Error("--db names a file that does not exist.")
  const wal = size("-wal"), shared = size("-shm")
  // A reader would create a missing -shm file, and this tool writes nothing.
  if (wal && shared === undefined) throw new Error("This database has a -wal file but no -shm file. Copy all three files together.")
  const url = pathToFileURL(file)
  // With no pending log the file is complete, so it is read without any side file.
  if (!wal) url.searchParams.set("immutable", "1")
  return new DatabaseSync(url, { readOnly: true })
}

// `steps` is [{ runId, key, origin?: { runId, sequence } }].
export function inspectStepCache(path, steps) {
  let database
  try {
    database = openReadOnly(path)
    database.exec("PRAGMA trusted_schema = OFF; BEGIN")
    const tables = database.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name IN ('flows_step_cache', 'flows_step_cache_recorded')").all()
    if (tables.length !== 2) throw new Error("This database has no Smithers step cache.")
    const heads = database.prepare(`SELECT recorded_run_id AS runId, recorded_event_seq AS sequence, created_at_ms AS storedAt
      FROM flows_step_cache WHERE key_digest = ? AND length(recorded_run_id) <= 1000`)
    const ledger = database.prepare(`SELECT created_at_ms AS storedAt FROM flows_step_cache_recorded
      WHERE key_digest = ? AND recorded_run_id = ? AND recorded_event_seq = ?`)
    const entries = steps.map(({ runId, key, origin }) => {
      const head = heads.get(key), stored = origin && ledger.get(key, origin.runId, origin.sequence)
      return { owner: runId, key, state: head ? "present" : "absent", ...(head ? { head: { ...head } } : {}),
        ...(origin ? { origin: { ...origin, ...(stored ? { storedAt: stored.storedAt } : {}) } } : {}) }
    })
    return settle(entries, entry => entry.origin?.storedAt !== undefined ||
      entry.head && entry.origin && entry.head.runId === entry.origin.runId && entry.head.sequence === entry.origin.sequence)
  } catch (error) {
    if (error.code !== "ERR_SQLITE_ERROR") throw error
    throw new Error("This SQLite database could not be read.")
  } finally {
    database?.close()
  }
}

// Absence means something only in a cache shown to be the run's own. Until one
// entry matches, this may be another repository's cache.
function settle(entries, matches) {
  const matched = entries.some(matches)
  return { matched, entries: matched ? entries : entries.map(entry =>
    entry.state === "absent" ? { owner: entry.owner, key: entry.key, state: "unknown" } : entry) }
}
