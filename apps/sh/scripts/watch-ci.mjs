// Run the project's installed CLI in one trusted workspace. The browser cannot
// choose commands, see the workspace or read build logs.
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdtempSync, readFileSync, lstatSync, unlinkSync, rmdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"
import { maxProgressBytes, progress } from "../src/protocol/CiProgress.ts"
import { serve } from "./serve-ci.mjs"

const [directory, ...args] = process.argv.slice(2)
if (!directory || args.some(arg => !arg.startsWith("//"))) throw new Error("Usage: node scripts/watch-ci.mjs <workspace> [//target ...]")
const workspace = resolve(directory)
const command = process.env.SMITHERS_CLI || join(workspace, "node_modules/.bin/smthrs")
const root = mkdtempSync(join(tmpdir(), "smithers-view-"))
const journal = join(root, "events")
const run = { id: randomUUID(), title: basename(workspace), status: "running", durationMs: 0 }
const started = Date.now()
const server = serve(() => {
  let results = []
  try {
    const stat = lstatSync(journal)
    if (stat.isFile() && stat.size <= maxProgressBytes) results = progress(readFileSync(journal, "utf8")) ?? []
  } catch { /* No plan yet. */ }
  const durationMs = run.status === "running" ? Date.now() - started : run.durationMs
  return { ...run, durationMs, results }
})
const child = spawn(command, ["ci", ...(args.length ? args : ["//..."])], {
  cwd: workspace, stdio: "inherit", env: { ...process.env, SMITHERS_CI_RUN_FILE: journal },
})
child.on("error", error => console.error(error.message))
child.on("close", code => {
  run.status = code === 0 ? "passed" : code === 1 ? "failed" : "interrupted"
  run.durationMs = Date.now() - started
  console.error("Viewer stays open. Press Ctrl+C to close.")
})
const stop = () => {
  if (run.status === "running") child.kill("SIGINT")
  server.close()
  server.closeAllConnections()
  process.exitCode = child.exitCode ?? 130
}
process.once("SIGINT", stop)
process.once("SIGTERM", stop)
process.once("exit", () => {
  try { unlinkSync(journal) } catch {}
  try { rmdirSync(root) } catch {}
})
