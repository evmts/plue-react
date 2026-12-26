/**
 * The stat cache of one workspace: a file per workspace, appended to as files change. It is only a cache. Losing it
 * costs one full read of the checkout, so it is never flushed, and any line that does not parse is skipped.
 */
import * as fs from "node:fs"
import { writeAtomic } from "./ObjectStore.ts"
import type { Seen } from "./WorkingCopy.ts"

const encode = (path: string, seen: Seen | undefined): string =>
  `${
    JSON.stringify(
      seen === undefined
        ? [path]
        : [path, seen.mode, seen.oid, seen.size, seen.mtime, seen.ctime, seen.ino, seen.hashedAt]
    )
  }\n`

export class SeenFiles {
  files: ReadonlyMap<string, Seen> = new Map()
  /** The tree `files` add up to, when the cache was written whole. */
  tree: string | undefined
  private readonly path: string
  private lines = 0
  private stamp = ""

  constructor(path: string) {
    this.path = path
  }

  private current(): string {
    try {
      const stats = fs.statSync(this.path)
      return `${stats.ino}:${stats.size}:${stats.mtimeMs}`
    } catch {
      return ""
    }
  }

  /** Reads the cache unless this process wrote it last. */
  load(): void {
    const stamp = this.current()
    if (stamp === this.stamp) return
    const files = new Map<string, Seen>()
    this.tree = undefined
    this.lines = 0
    if (stamp !== "") {
      for (const line of fs.readFileSync(this.path, "utf8").split("\n")) {
        if (line === "") continue
        this.lines++
        this.tree = undefined
        try {
          const [path, mode, oid, size, mtime, ctime, ino, hashedAt] = JSON.parse(line)
          if (path === null) this.tree = mode
          else if (mode === undefined) files.delete(path)
          else files.set(path, { mode, oid, size, mtime, ctime, ino, hashedAt })
        } catch {
          // A torn line: its file is read again.
        }
      }
    }
    this.files = files
    this.stamp = stamp
  }

  save(files: ReadonlyMap<string, Seen>, tree: string): void {
    const changed: Array<string> = []
    for (const [path, seen] of files) if (this.files.get(path) !== seen) changed.push(encode(path, seen))
    for (const path of this.files.keys()) if (!files.has(path)) changed.push(encode(path, undefined))
    if (changed.length === 0 && tree === this.tree) return
    const end = `${JSON.stringify([null, tree])}\n`
    if (this.stamp === "" || this.lines + changed.length > 2 * files.size + 1000) {
      const all = [...files].map(([path, seen]) => encode(path, seen))
      writeAtomic(this.path, all.join("") + end, false)
      this.lines = all.length
    } else {
      fs.appendFileSync(this.path, changed.join("") + end)
      this.lines += changed.length
    }
    this.lines++
    this.files = files
    this.tree = tree
    this.stamp = this.current()
  }
}
