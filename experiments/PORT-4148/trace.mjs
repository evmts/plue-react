// What did the child processes of a test really open? Optional, Linux with strace. Without it, a test whose children
// could see the checkout runs after every change.
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative, resolve } from "node:path"

/** Files under root opened by processes that a Vitest worker started. The compilers Vitest starts do not count. */
export function childReads(log, root) {
  const parent = new Map()
  const role = new Map() // pid -> "worker" or "child"; a process with neither belongs to Vitest itself
  const cwd = new Map()
  const up = (map, pid, fallback) => { for (let p = pid; p !== undefined; p = parent.get(p)) if (map.has(p)) return map.get(p); return fallback }
  const reads = new Set()
  const started = new Map()
  const lines = []
  // Collect parents first: a child can run its program before strace prints that it was born.
  for (const raw of log.split("\n")) {
    const at = raw.indexOf(" ")
    const pid = raw.slice(0, at)
    let line = raw.slice(at).trim()
    // Another thread can interrupt a call, which strace then prints in two halves.
    if (line.endsWith("<unfinished ...>")) { started.set(pid, line.slice(0, -16)); continue }
    const rest = /^<\.\.\. \w+ resumed>(.*)$/.exec(line)
    if (rest) line = (started.get(pid) ?? "") + rest[1]
    const born = /^(?:clone3?|v?fork)\(.*= (\d+)$/.exec(line)
    if (born) parent.set(born[1], pid)
    else lines.push([pid, line])
  }
  for (const [pid, line] of lines) {
    if (/^execve\(.*= 0$/.test(line)) {
      if (/vitest\/dist\/workers/.test(line)) role.set(pid, "worker")
      else if (up(role, pid)) role.set(pid, "child")
      continue
    }
    const moved = /^chdir\("(.*)"\)\s+= 0$/.exec(line)
    if (moved) { cwd.set(pid, resolve(up(cwd, pid, root), moved[1])); continue }
    const opened = /^open(?:at)?\((?:AT_FDCWD|\d+)?(?:, )?"((?:[^"\\]|\\.)*)".*= (\d+)$/.exec(line)
    if (!opened || up(role, pid) !== "child") continue
    const path = relative(root, resolve(up(cwd, pid, root), opened[1]))
    if (path && !path.startsWith("..") && !path.startsWith("node_modules")) reads.add(path)
  }
  return [...reads]
}

export function trace(root, test) {
  const out = join(mkdtempSync(join(tmpdir(), "behavior-trace-")), "log")
  const run = spawnSync("strace", ["-f", "-qq", "-s", "4096", "-e", "trace=clone,clone3,fork,vfork,execve,chdir,open,openat", "-o", out,
    process.execPath, join(root, "node_modules/vitest/vitest.mjs"), "run", test], { cwd: root, encoding: "utf8", env: { ...process.env, RECORD: "" } })
  if (run.error || run.status !== 0) return
  return childReads(readFileSync(out, "utf8"), root)
}

/** Replace "could read anything" with what was opened. A test that fails under the tracer keeps the broad answer. */
export function narrow(root, files) {
  const result = {}
  for (const [test, f] of Object.entries(files)) {
    if (!f.spawned) continue
    const reads = trace(root, test)
    result[test] = reads
    if (reads) { f.spawned = false; f.reads = [...new Set([...f.reads, ...reads])] }
  }
  return result
}
