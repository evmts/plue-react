// The outcome of every test file: "passed", "failed" or "hung". A file that
// never ends is a failure of that file and is never left out.
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync, readFileSync, readdirSync, readlinkSync, realpathSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join, sep } from "node:path"
import { fileURLToPath } from "node:url"

const reporter = fileURLToPath(new URL("./finished.mjs", import.meta.url))
const groups = new Set()
const stop = pid => { try { process.kill(-pid, "SIGKILL") } catch { /* the group is gone */ } }
export const stopAll = () => { for (const pid of groups) stop(pid) }

// Processes that still work inside a directory. Linux only.
export function strays(root) {
  const real = realpathSync(root)
  if (!existsSync("/proc/self/cwd")) return []
  return readdirSync("/proc").filter(p => /^\d+$/.test(p) && Number(p) !== process.pid).filter(p => {
    try { const cwd = readlinkSync("/proc/" + p + "/cwd"); return cwd === real || cwd.startsWith(real + sep) } catch { return false }
  }).map(Number)
}

async function settled(root) {
  for (let i = 0; strays(root).length; i++) {
    if (i === 100) throw Error("Processes are still running in " + root + ": " + strays(root))
    await new Promise(r => setTimeout(r, 100))
  }
}

// One Vitest process in a group of its own. The whole group is stopped at the
// end, whatever the outcome.
async function launch({ root, vitest, config, name, files, output, limit }) {
  const args = [join(vitest, "vitest.mjs"), "run", "--config", config, "--reporter=" + reporter, ...(name ? ["-t", name] : []), ...files]
  const child = spawn(process.execPath, args, { cwd: root, detached: true, stdio: "ignore", env: { ...process.env, FINISHED: output } })
  groups.add(child.pid)
  let late = false
  const timer = setTimeout(() => { late = true; stop(child.pid) }, limit)
  await new Promise((done, fail) => child.once("exit", done).once("error", fail))
  clearTimeout(timer)
  stop(child.pid)
  groups.delete(child.pid)
  const rows = existsSync(output) ? readFileSync(output, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l)) : []
  const known = new Map(rows.filter(r => r.file).map(r => [r.file.slice(root.length + 1), r.ok ? "passed" : "failed"]))
  const broken = rows.find(r => r.ended)?.broken ?? []
  for (const file of broken) if (file) known.set(file.slice(root.length + 1), "failed")
  return { known, late, unnamed: broken.includes(null), ms: Object.fromEntries(rows.filter(r => r.file).map(r => [r.file.slice(root.length + 1), r.ms])) }
}

// Run all files together. Then run alone each file that did not end, so that
// a hang is blamed on the files that hang and not on those behind them.
// `done` holds outcomes of an earlier, interrupted call. `more` says whether
// there is time for another file.
export async function runTests({ root, from, tests, config = "vitest.config.mjs", name, output, limit = 120000, alone = 90000, together = 3, done = {}, more = () => true }) {
  root = realpathSync(root)
  const vitest = dirname(createRequire(join(root, from, "package.json")).resolve("vitest/package.json"))
  const base = { root, vitest, config, name }
  let ms
  const fresh = () => output + "." + randomUUID()
  await settled(root)
  if (!Object.keys(done).length) {
    const all = await launch({ ...base, files: tests, output: fresh(), limit })
    await settled(root)
    ms = all.ms
    // An error that names no file could belong to any of them.
    if (!all.unnamed) for (const t of tests) if (all.known.has(t)) done[t] = all.known.get(t)
  }
  const left = tests.filter(t => !done[t])
  while (left.length && more()) {
    const batch = left.splice(0, together)
    await Promise.all(batch.map(async file => {
      const r = await launch({ ...base, files: [file], output: fresh(), limit: alone })
      done[file] = r.late ? "hung" : r.unnamed ? "failed" : r.known.get(file) ?? "failed"
    }))
    await settled(root)
  }
  return { done, ms, complete: tests.every(t => done[t]) }
}
