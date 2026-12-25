import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"

/** Where test stores go. They are left behind for inspection. */
export const root = process.env.TIMELINE_TMP ?? join(tmpdir(), "port-4400")
export const fresh = (name: string): string => {
  mkdirSync(root, { recursive: true })
  return mkdtempSync(join(root, `${name}-`))
}

export const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
}

/** A digest of everything SQL can see: the schema and every row of every table. */
export const digest = (db: DatabaseSync): string => {
  const hash = createHash("sha256")
  const schema = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name").all() as Array<
    { type: string; name: string }
  >
  hash.update(JSON.stringify(schema))
  for (const { name, type } of schema) {
    if (type !== "table") continue
    for (const row of db.prepare(`SELECT rowid AS _rowid, * FROM "${name}" ORDER BY rowid`).iterate()) {
      hash.update(JSON.stringify(row, (_, value) => value instanceof Uint8Array ? Buffer.from(value).toString("hex") : value))
    }
  }
  return hash.digest("hex")
}

export const integrity = (db: DatabaseSync): string =>
  (db.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check

export const wal = (path: string): DatabaseSync => {
  const db = new DatabaseSync(path)
  db.exec("PRAGMA journal_mode = WAL")
  return db
}

export const script = (name: string) => fileURLToPath(new URL(name, import.meta.url))

/** Runs a TypeScript file in its own Node process and resolves with its exit. */
export const run = (file: string, args: ReadonlyArray<string>) => {
  const child = spawn(process.execPath, ["--no-warnings", file, ...args], { stdio: ["pipe", "pipe", "inherit"] })
  let output = ""
  child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")))
  const exit = new Promise<{ readonly code: number | null; readonly output: string }>((resolve) =>
    child.on("exit", (code) => resolve({ code, output }))
  )
  return { child, exit, output: () => output }
}
