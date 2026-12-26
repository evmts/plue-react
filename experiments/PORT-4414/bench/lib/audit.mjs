/**
 * Reads the engine's database straight out of a closed browser profile with
 * Node's own SQLite, so what the browser stored is checked by none of the code
 * that stored it. wa-sqlite's pool keeps each file behind a 4096-byte header
 * that starts with the file's name.
 */
import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { scratch } from "./serve.mjs"

const filesUnder = (directory) =>
  readdirSync(directory, { recursive: true }).map((name) => join(directory, name)).filter((path) => statSync(path).isFile())

/** Copies `/engine.db` and its log out of `profile` and opens the copy. */
export const openEngine = async (profile) => {
  const { DatabaseSync } = await import("node:sqlite")
  const out = mkdtempSync(join(scratch, "audit-"))
  for (const path of filesUnder(join(profile, "Default", "File System"))) {
    const bytes = readFileSync(path)
    const name = bytes.subarray(0, 512).toString("latin1").split("\0")[0]
    if (name === "/engine.db" || name === "/engine.db-wal") writeFileSync(join(out, name), bytes.subarray(4096))
  }
  return new DatabaseSync(join(out, "engine.db"))
}

/** The current tree in the copy: every file's text by path. */
export const treeOf = (db) => {
  const head = db.prepare("SELECT coalesce(max(seq), 0) AS seq FROM workspace_commits").get().seq
  const chunks = db.prepare("SELECT id, bytes FROM workspace_chunks WHERE id BETWEEN ? AND ? ORDER BY id")
  const files = {}
  const live = db.prepare("SELECT * FROM workspace_nodes WHERE kind = 'file' AND born <= ? AND died > ?")
  for (const node of live.all(head, head)) {
    const first = node.blob * 16384
    const bytes = Buffer.concat(node.blob === 0 ? [] : chunks.all(first, first + 16383).map((row) => row.bytes))
    if (bytes.length !== node.size) throw new Error(`${node.parent}/${node.name} holds ${bytes.length} of ${node.size} bytes`)
    files[`${node.parent === "/" ? "" : node.parent}/${node.name}`] = bytes.toString("utf8")
  }
  return files
}
