import { constants, lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, writeFileSync } from "node:fs"
import { open } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { digest, type Message, parseEvent } from "./transcript.ts"

type Sink = { folder: string } | { url: string; token: string }
export type Options = { project: string; state: string; sink?: Sink }
export type Counts = { files: number; eligible: number; withheld: number; invalid: number; delivered: number }

function directory(path: string, create: boolean) {
  if (!isAbsolute(path) || /eliza/i.test(path)) throw Error("Invalid directory")
  if (create) mkdirSync(path, { recursive: true, mode: 0o700 })
  const stat = lstatSync(path)
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (create && (stat.mode & 0o077))) {
    throw Error("Use an owned directory, private for output and state")
  }
  return realpathSync(path)
}

export function prepare(options: Options) {
  const project = directory(resolveAbsolute(options.project), false)
  const root = realpathSync(join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "projects"))
  if (dirname(project) !== root || /eliza/i.test(project)) throw Error("Select one Claude project")
  const sink = options.sink
  if (!sink) return { project }
  let target: string
  if ("folder" in sink) {
    target = directory(sink.folder, true)
  } else {
    const url = new URL(sink.url)
    if (
      !sink.token || url.username || url.password || url.search || url.hash ||
      (url.protocol !== "https:" && !(url.protocol === "http:" && url.hostname === "127.0.0.1"))
    ) {
      throw Error("Use an HTTPS endpoint and a sync credential")
    }
    target = url.href
  }
  const state = directory(options.state, true)
  return { project, state: directory(join(state, digest(JSON.stringify([project, target]))), true), sink }
}

function resolveAbsolute(path: string) {
  if (!isAbsolute(path)) throw Error("Use an absolute path")
  return resolve(path)
}

async function deliver(sink: Sink, batch: Array<Message>) {
  if ("folder" in sink) {
    for (const message of batch) {
      const file = join(sink.folder, message.id + ".json")
      const tmp = file + "." + crypto.randomUUID()
      writeFileSync(tmp, JSON.stringify(message), { mode: 0o600, flag: "wx" })
      renameSync(tmp, file)
    }
    return
  }
  const response = await fetch(sink.url, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(30000),
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + sink.token },
    body: JSON.stringify({ messages: batch })
  })
  if (response.status !== 200 || (await response.json())?.ok !== true) throw Error("No acknowledgement")
}

/** Persist only sanitized pending text. Acknowledged IDs checkpoint the append-only source. */
export async function sync({ project, state, sink }: ReturnType<typeof prepare>) {
  const counts: Counts = { files: 0, eligible: 0, withheld: 0, invalid: 0, delivered: 0 }
  const db = state ? new DatabaseSync(join(state, "messages.sqlite")) : undefined
  try {
    db?.exec(
      "PRAGMA secure_delete=ON; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, payload TEXT)"
    )
    const save = db?.prepare("INSERT OR IGNORE INTO messages VALUES (?, ?)")
    for (const name of readdirSync(project).sort()) {
      if (!/^[\da-f-]{36}\.jsonl$/i.test(name)) continue
      const path = join(project, name)
      if (!lstatSync(path).isFile()) continue
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
      try {
        const stat = await file.stat()
        if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.()) continue
        counts.files++
        if (!stat.size) continue
        let tail = ""
        for await (const chunk of file.createReadStream({ autoClose: false, end: stat.size - 1, encoding: "utf8" })) {
          const lines = (tail + chunk).split("\n")
          tail = lines.pop()!
          db?.exec("BEGIN IMMEDIATE")
          for (const line of lines) {
            const result = parseEvent(line, basename(name, ".jsonl"))
            if (typeof result === "string") counts[result]++
            else {for (const message of result) {
                counts.eligible++
                save?.run(message.id, JSON.stringify(message))
              }}
          }
          db?.exec("COMMIT")
        }
        // Leave the writer's partial final line for the next scan.
      } finally {
        await file.close()
      }
    }
    if (db && sink) {
      const pending = db.prepare("SELECT payload FROM messages WHERE payload IS NOT NULL ORDER BY rowid LIMIT 20")
      const checkpoint = db.prepare("UPDATE messages SET payload = NULL WHERE id = ?")
      for (;;) {
        const batch: Array<Message> = []
        let bytes = 16
        for (const { payload } of pending.all()) {
          if (typeof payload !== "string") throw Error("Malformed outbox")
          bytes += Buffer.byteLength(payload) + 1
          if (bytes > 256 * 1024) break
          batch.push(JSON.parse(payload))
        }
        if (!batch.length) break
        await deliver(sink, batch)
        db.exec("BEGIN IMMEDIATE")
        for (const message of batch) checkpoint.run(message.id)
        db.exec("COMMIT")
        counts.delivered += batch.length
      }
    }
    return counts
  } finally {
    db?.close()
  }
}
