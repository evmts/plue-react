/** Run an owning package's existing suite on SQLite and a real PostgreSQL server. */
import { spawn, spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { realpathSync } from "node:fs"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir, userInfo } from "node:os"
import { isAbsolute, join, relative } from "node:path"

const children = new Set()
let interrupted
const interrupt = (signal) => {
  interrupted = signal
  console.error(`Storage matrix interrupted by ${signal}`)
  process.exitCode = signal === "SIGINT" ? 130 : 143
  for (const child of children) {
    try {
      if (process.platform === "win32") child.kill(signal)
      else process.kill(-child.pid, signal)
    } catch (error) { if (error.code !== "ESRCH") throw error }
  }
}
const onInterrupt = () => interrupt("SIGINT")
const onTerminate = () => interrupt("SIGTERM")
process.on("SIGINT", onInterrupt)
process.on("SIGTERM", onTerminate)
const run = (command, args, env = process.env) => new Promise((resolve, reject) => {
  if (interrupted) { reject(new Error(`Storage matrix interrupted by ${interrupted}`)); return }
  const child = spawn(command, args, { env, stdio: "inherit", detached: process.platform !== "win32" })
  children.add(child)
  child.on("error", (error) => { children.delete(child); reject(error) })
  child.on("exit", (code, signal) => {
    children.delete(child)
    code === 0 && !interrupted ? resolve() : reject(new Error(`${command} exited ${code ?? signal ?? interrupted}`))
  })
})
// Test output can fill the captured stdout tail before a timeout. Keep the active
// phase on stderr even if the runner is killed before Vitest writes its report.
// Only fixed phase labels and monotonic elapsed time belong here, never args or URLs.
const timings = []
const runPhase = async (phase, args, env) => {
  const start = performance.now()
  const elapsed = () => Math.round(performance.now() - start)
  console.error(`Storage matrix ${phase} started`)
  const progress = setInterval(() => console.error(`Storage matrix ${phase} running for ${elapsed()}ms`), 60_000)
  try {
    await run(process.execPath, args, env)
    console.error(`Storage matrix ${phase} passed after ${elapsed()}ms`)
  } catch (error) {
    console.error(`Storage matrix ${phase} ${interrupted ? "interrupted" : "failed"} after ${elapsed()}ms`)
    throw error
  } finally {
    clearInterval(progress)
    timings.push(`${phase} ${elapsed()}ms`)
  }
}
const port = () => new Promise((resolve, reject) => {
  const server = createServer()
  server.on("error", reject)
  server.listen(0, "127.0.0.1", () => {
    const value = server.address().port
    server.close((error) => error ? reject(error) : resolve(value))
  })
})
// The build log can omit everything between the first 200 and last 80 lines.
// Keep failed files with their backend, without printing assertion data or test titles.
const spans = []
const localFile = (root, name) => {
  if (typeof name !== "string" || !isAbsolute(name)) return
  if (process.platform === "win32" && !/^[a-z]:[\\/]/i.test(name)) return
  try {
    // Resolve aliases on both sides, including Windows short names and junctions.
    const path = relative(root, realpathSync.native(name)).replaceAll("\\", "/")
    if (!isAbsolute(path) && !path.split("/").includes("..") && /^[a-zA-Z0-9_./@ \[\]-]{1,160}$/.test(path)) return path
  } catch {
    // A removed fixture must not suppress the remaining files.
  }
}
const summarizeReport = async (backend, report) => {
  if (!report) return ""
  try {
    const { testResults } = JSON.parse(await readFile(report, "utf8"))
    const root = realpathSync.native(process.cwd())
    // Vitest's JSON interval spans the first to last test in a file. Parallel
    // files overlap, so rank them individually and never sum them as wall time.
    const slowest = []
    const measured = testResults.filter(({ startTime, endTime }) =>
      Number.isFinite(startTime) && Number.isFinite(endTime) && endTime > startTime && endTime - startTime < 86_400_000
    ).sort((a, b) => (b.endTime - b.startTime) - (a.endTime - a.startTime))
    for (const { name, startTime, endTime } of measured) {
      const path = localFile(root, name)
      if (!path) continue
      slowest.push(`${path} ${Math.round(endTime - startTime)}ms`)
      if (slowest.length === 5) break
    }
    if (slowest.length) spans.push(`Storage matrix test spans (${backend}) · ${slowest.join(", ")}`)
    const failed = testResults.filter((test) => test.status === "failed")
    if (!failed.length) return ""
    const files = []
    const cases = []
    for (const { name, assertionResults } of failed) {
      const path = localFile(root, name)
      if (!path) continue
      files.push(path)
      // The one-based position in Vitest's report distinguishes tests in the
      // same file without echoing their titles, assertion data or stack traces.
      if (Array.isArray(assertionResults)) {
        const index = assertionResults.findIndex((row) => row?.status === "failed")
        if (index >= 0) {
          const { duration, failureMessages } = assertionResults[index]
          const first = Array.isArray(failureMessages) ? failureMessages[0] : undefined
          const prefix = typeof first === "string" ? first.slice(0, 80) : ""
          const reason = /^AssertionError:/.test(prefix) ? "assertion"
            : /^(?:Error: )?(?:Test|Hook) timed out/.test(prefix) ? "timeout"
            : "failure"
          const timing = Number.isFinite(duration) && duration >= 0 && duration < 86_400_000 ? `, ${Math.round(duration)}ms` : ""
          cases.push(`file ${files.length} case ${index + 1} of ${assertionResults.length} (${reason}${timing})`)
        }
      }
      if (files.length === 5) break
    }
    if (!files.length) return ` — ${failed.length} failed file(s), paths omitted`
    const other = failed.length - files.length
    const details = cases.length ? " · " + cases.join(", ") : ""
    return " — " + files.join(", ") + (other ? ` (+${other} more)` : "") + details
  } catch {
    // A worker can exit before writing its report. Preserve the original failure.
    return ""
  }
}
let directory
let data
let reports
let scratch
const bin = process.env.PG_BIN ?? (process.platform === "darwin" ? "/opt/homebrew/opt/postgresql@18/bin" : "")
const pg = (name) => bin ? join(bin, name) : name
try {
  let url = process.env.SMITHERS_TEST_PG_URL
  if (!url) {
    directory = await mkdtemp(join(tmpdir(), "smithers-sql-matrix-"))
    data = join(directory, "data")
    const listeningPort = await port()
    // The TCP listener is reachable by every local user, so the superuser needs a password.
    const password = randomBytes(24).toString("hex")
    const pwfile = join(directory, "pwfile")
    await writeFile(pwfile, password, { mode: 0o600 })
    await run(pg("initdb"), ["-D", data, "-A", "scram-sha-256", `--pwfile=${pwfile}`, "--encoding=UTF8", "--locale=C"])
    await rm(pwfile)
    // This matrix connects over TCP; disable the privileged/default and path-limited Unix socket.
    const socket = process.platform === "win32" ? "" : " -k ''"
    await run(pg("pg_ctl"), ["-D", data, "-l", join(directory, "server.log"), "-o", `-h 127.0.0.1 -p ${listeningPort}${socket}`, "-w", "start"])
    url = `postgres://${encodeURIComponent(userInfo().username)}:${password}@127.0.0.1:${listeningPort}/postgres?sslmode=disable`
  }
  // Only an opted-in evidence attempt may abandon a failing matrix. The
  // runner invokes the complete matrix again to decide any such failure.
  const {
    SMITHERS_TEST_BAIL: stopOnFailure, SMITHERS_TEST_PG_URL: ignored, SMITHERS_POSTGRES_URL: ignoredUrl,
    DATABASE_URL: ignoredDatabase, ...inheritedEnvironment
  } = process.env
  const attempt = stopOnFailure === "1"
  scratch = await mkdtemp(join(tmpdir(), "ms-"))
  const environment = { ...inheritedEnvironment, TMPDIR: scratch, TEMP: scratch, TMP: scratch, NODE_COMPILE_CACHE: join(scratch, "node-compile-cache") }
  const coverageParts = ["lines", "functions", "branches", "statements"]
  const laneOverrides = new Set(["--coverage.reportsDirectory", "--coverage.reporter", ...coverageParts.map((part) => `--coverage.thresholds.${part}`)])
  const coverageOptions = []
  const laneOptions = []
  let publishedReports
  const options = process.argv.slice(2)
  for (let index = 0; index < options.length; index++) {
    const option = options[index]
    const key = option.split("=")[0]
    const group = [option]
    let value = option.split("=").slice(1).join("=")
    if (option.startsWith("--coverage.") && !option.includes("=") && options[index + 1] && !options[index + 1].startsWith("--")) {
      value = options[++index]
      group.push(value)
    }
    if (!laneOverrides.has(key)) laneOptions.push(...group)
    if (option.startsWith("--coverage.") && key !== "--coverage.reportsDirectory" && key !== "--coverage.enabled") coverageOptions.push(...group)
    if (key === "--coverage.reportsDirectory") publishedReports = value
  }
  if (attempt) laneOptions.push("--bail=1")
  // Within one invocation both processes test the same checkout. Reuse
  // eligible Vitest transforms, never worker state or results. Keep the
  // cache out of node_modules and honor explicit choices (including opt-out).
  if (!options.some((option) => /^--(?:no-)?(?:fsModuleCache|fs-module-cache)(?:Path|-path)?(?:=|$)/.test(option))) {
    laneOptions.push("--fsModuleCache", `--fsModuleCachePath=${join(scratch, "transforms")}`)
  }
  const args = [join(process.cwd(), "node_modules/vitest/vitest.mjs"), "run", ...laneOptions]
  const failures = []
  const coverage = !process.argv.includes("--coverage.enabled=false")
  if (coverage) reports = await mkdtemp(join(tmpdir(), "smithers-sql-reports-"))

  const summary = []
  for (const backend of ["sqlite", "postgres"]) {
    if (interrupted) break
    const report = coverage ? join(reports, backend + ".json") : undefined
    console.log(`\nStorage matrix: ${backend}\n`)
    try {
      await runPhase(backend, coverage ? [...args,
        // Only the merge publishes coverage. The two blobs still carry the
        // full coverage maps, without writing duplicate HTML trees to scratch.
        "--coverage.reporter=text-summary", "--reporter=json", `--outputFile.json=${report}`,
        "--reporter=default", "--reporter=blob", `--outputFile.blob=${join(reports, "blobs", backend + ".json")}`,
        `--coverage.reportsDirectory=${join(reports, "coverage-" + backend)}`,
        ...coverageParts.map((part) => `--coverage.thresholds.${part}=0`)
      ] : args, {
        ...environment,
        SMITHERS_BACKEND: "sqlite",
        ...(backend === "postgres" ? { SMITHERS_TEST_PG_URL: url } : {})
      })
    } catch (error) {
      failures.push(error)
      summary.push(`Storage matrix failed (${backend})${await summarizeReport(backend, report)}`)
      if (attempt) throw new AggregateError(failures, summary.join("\n"))
      continue
    }
    await summarizeReport(backend, report)
  }
  if (coverage && !interrupted) {
    try {
      await runPhase("merge", [args[0], `--merge-reports=${join(reports, "blobs")}`, ...coverageOptions, "--coverage.enabled=true",
        `--coverage.reportsDirectory=${publishedReports ?? join(reports, "merged")}`], environment)
    } catch (error) {
      failures.push(error)
      summary.push("Storage matrix failed (merge)")
    }
  }
  if (failures.length) throw new AggregateError(failures, summary.join("\n"))
} catch (error) {
  if (!interrupted) throw error
} finally {
  // pg_ctl can detach its server just before a signal interrupts startup.
  if (data) spawnSync(pg("pg_ctl"), ["-D", data, "-m", "immediate", "-w", "stop"], { stdio: "inherit" })
  const cleanup = await Promise.allSettled([directory, reports, scratch].filter(Boolean).map((path) => rm(path, { recursive: true, force: true })))
  process.off("SIGINT", onInterrupt)
  process.off("SIGTERM", onTerminate)
  const failures = cleanup.filter((result) => result.status === "rejected").map((result) => result.reason)
  // Keep one bounded summary after both the coverage table and server shutdown.
  for (const line of spans) console.error(line)
  if (timings.length) console.error(`Storage matrix timings · ${timings.join(", ")}`)
  if (failures.length) throw new AggregateError(failures, "Storage matrix cleanup failed")
}
