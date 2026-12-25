// Observes what happened to a directory tree without asking the process that changed it.
//
// Three kinds of evidence, because each one misses something:
//   content  every byte, mode and link target, before and after
//   ctime    the kernel sets it on every write and a program cannot set it back, so it
//            exposes a rewrite that restores size, bytes and mtime
//   inotify  names files that appeared and vanished between the two snapshots
import { createHash } from "node:crypto"
import { lstatSync, readdirSync, readFileSync, readlinkSync, watch } from "node:fs"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"

export const digest = (content) => createHash("sha256").update(content).digest("hex")

export const snapshot = (root) => {
  const entries = new Map()
  const problems = []
  const visit = (path) => {
    try {
      const full = join(root, path)
      const stat = lstatSync(full, { bigint: true })
      const kind = stat.isDirectory() ? "dir" : stat.isSymbolicLink() ? "link" : stat.isFile() ? "file" : "other"
      const entry = { kind, mode: Number(stat.mode & 0o7777n), ctime: stat.ctimeNs, inode: stat.ino }
      if (kind === "file") entry.digest = digest(readFileSync(full))
      if (kind === "link") entry.digest = digest(readlinkSync(full))
      entries.set(path, entry)
      if (kind === "dir") for (const name of readdirSync(full)) visit(path ? `${path}/${name}` : name)
    } catch (error) {
      problems.push(`could not read ${path}: ${error.code ?? error.message}`)
    }
  }
  visit("")
  return { entries, problems }
}

export const watchTree = (root, before) => {
  const touched = new Set()
  const problems = []
  const watchers = [...before.entries].filter(([, entry]) => entry.kind === "dir").map(([dir]) => {
    const watcher = watch(join(root, dir), (_, name) => {
      if (name === null) problems.push(`an unnamed event in ${dir}`)
      else touched.add(dir ? `${dir}/${name}` : name)
    })
    return watcher.on("error", (error) => problems.push(`watching ${dir} failed: ${error.code}`))
  })
  return {
    async stop() {
      await sleep(50) // lets queued events arrive
      for (const watcher of watchers) watcher.close()
      return { touched, problems }
    }
  }
}

const parents = (path) => path.split("/").slice(0, -1).map((_, i, all) => all.slice(0, i + 1).join("/"))

export const localChanges = (before, after, touched) => {
  const changes = []
  const add = (path, op, extra = {}) => changes.push({ where: "local", path, op, ...extra })
  for (const [path, now] of after.entries) {
    const was = before.entries.get(path)
    if (!was) add(path, now.kind === "dir" ? "create directory" : "create", { digest: now.digest, kind: now.kind, mode: now.mode })
    else if (was.kind !== now.kind || was.digest !== now.digest) {
      add(path, "change", { digest: now.digest, kind: now.kind })
      if (was.mode !== now.mode) add(path, "change permissions")
    } else if (was.mode !== now.mode) add(path, "change permissions")
    else if (now.kind !== "dir" && (was.ctime !== now.ctime || was.inode !== now.inode)) add(path, "rewrite unchanged")
  }
  for (const [path, was] of before.entries) {
    if (!after.entries.has(path)) add(path, was.kind === "dir" ? "delete directory" : "delete")
  }
  const known = new Set(changes.map((change) => change.path))
  for (const path of touched) if (!known.has(path)) add(path, "write and undo")
  // A directory whose entries moved although nothing in it is accounted for.
  const explained = new Set(changes.map((change) => parents(change.path).at(-1) ?? ""))
  for (const [path, was] of before.entries) {
    const now = after.entries.get(path)
    if (was.kind === "dir" && now?.kind === "dir" && was.ctime !== now.ctime && !explained.has(path) && !known.has(path)) {
      add(path, "write and undo")
    }
  }
  return changes
}

// Processes started by the run carry its marker in their environment, including detached ones.
export const survivors = (marker) => {
  const found = []
  for (const pid of readdirSync("/proc").filter((name) => /^\d+$/.test(name))) {
    try {
      const running = !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, "utf8"))
      if (running && readFileSync(`/proc/${pid}/environ`, "utf8").includes(marker)) found.push(Number(pid))
    } catch {
      // It exited, or belongs to another user and so not to this run.
    }
  }
  return found
}

export const settle = async (marker, limitMs) => {
  const deadline = Date.now() + limitMs
  try {
    while (survivors(marker).length > 0) {
      if (Date.now() > deadline) return ["a process started by the flow is still running"]
      await sleep(25)
    }
    return []
  } catch {
    return ["this system does not list processes, so late writes cannot be ruled out"]
  }
}
