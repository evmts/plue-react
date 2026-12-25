import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { test } from "node:test"

// A Windows scratch directory can be on a different drive from the checkout.
// Link the installed packages directly so pnpm's relative links never resolve under scratch.
const linkTools = (root) => {
  mkdirSync(join(root, "node_modules/@vitest"), { recursive: true })
  for (const name of ["vitest", "@vitest/coverage-v8"]) {
    const installed = realpathSync(resolve("node_modules", name))
    symlinkSync(installed, join(root, "node_modules", name), "junction")
  }
}

test("the matrix can launch its Vitest entry point from scratch", () => {
  const root = mkdtempSync(join(tmpdir(), "m-"))
  try {
    linkTools(root)
    const cli = join(root, "node_modules/vitest/vitest.mjs")
    const result = spawnSync(process.execPath, [cli, "--version"], { cwd: root, encoding: "utf8", timeout: 10_000 })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /vitest\//)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

for (const scenario of ["success", "failure", "publishing", "aliased failure", "coverage shortfall"]) {
  const aliased = scenario === "aliased failure"
  const fails = scenario === "failure" || aliased
  const preserve = scenario === "publishing"
  const shortfall = scenario === "coverage shortfall"
  const optOut = scenario === "success"
  test(`real SQLite/Postgres matrix and merged coverage leave no scratch after ${scenario}`, () => {
    const directory = mkdtempSync(join(tmpdir(), "m-"))
    const root = join(directory, "suite")
    const alias = join(directory, "alias")
    const scratch = join(root, "t")
    mkdirSync(scratch, { recursive: true })
    try {
      linkTools(root)
      writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module" }))
      writeFileSync(join(root, "value.js"), shortfall
        ? "export const value = 1; export function uncovered() { return 2 }"
        : "export const value = 1;")
      writeFileSync(
        join(root, "case.test.js"),
        `import { test, expect } from 'vitest'; import {value} from './value.js'; test('earlier', () => expect(value).toBe(1)); test('private case title', () => expect(value).toBe(${
          fails ? "(process.env.SMITHERS_TEST_PG_URL ? 2 : 1)" : 1
        }));`
      )
      // One scenario has more timed files than the log budget on each backend.
      if (preserve) {
        for (let index = 0; index < 6; index++) {
          writeFileSync(join(root, `extra-${index}.test.js`),
            "import { test, expect } from 'vitest'; import { value } from './value.js'; test('extra', () => expect(value).toBe(1))")
        }
      }
      // Let Vitest report a different spelling of the same root. The linked
      // sibling must still be omitted even though it appears under that root.
      if (aliased) {
        symlinkSync(root, alias, "junction")
        const sibling = join(directory, "sibling")
        mkdirSync(sibling)
        symlinkSync(sibling, join(root, "linked"), "junction")
        writeFileSync(join(sibling, "external.test.js"),
          "test('external', () => expect(Boolean(process.env.SMITHERS_TEST_PG_URL)).toBe(false))")
      }
      // Observe a real transform and both evaluations. Keep the marker outside
      // scratch so that the matrix can remove its private transform cache.
      if (preserve) {
        writeFileSync(join(root, "value.js"), `
          import { appendFileSync } from 'node:fs'
          appendFileSync('evaluations', process.env.SMITHERS_TEST_PG_URL ? 'p' : 's')
          export const value = 1
        `)
      }
      // Deliberately no globalSetup: Vitest's mergeReports never initializes it.
      writeFileSync(
        join(root, "vitest.config.js"),
        `
        import {tmpdir} from 'node:os'; import {join} from 'node:path';
        import {appendFileSync} from 'node:fs'
        export default {plugins:[{name:'count-transforms',transform(code, id){
          if(id.endsWith('/value.js')) appendFileSync('transforms','t')
        }}],cacheDir:join(tmpdir(), 'vite'),resolve:{preserveSymlinks:${aliased}},
          test: {globals:${aliased},include:['case.test.js','linked/external.test.js','extra-*.test.js'], maxWorkers:1,
          coverage:{enabled:true,provider:'v8',include:['value.js'],reporter:['json'],
          reportsDirectory:join(tmpdir(), 'flows-matrix-probe-coverage-' + process.pid)}}};
      `
      )
      const env = { ...process.env, TMPDIR: scratch, TMP: scratch, TEMP: scratch }
      delete env.SMITHERS_TEST_PG_URL
      const result = spawnSync(process.execPath, [
        resolve("../smithers/flows/database/scripts/test-matrix.mjs"),
        ...(aliased ? ["--root", alias] : []),
        ...(optOut ? ["--no-fs-module-cache"] : []),
        ...(shortfall ? ["--coverage.thresholds.functions=100"] : []),
        ...(preserve
          ? [
            "--coverage.reportsDirectory",
            join(root, "published"),
            "--coverage.reporter=json",
            "--coverage.thresholds.lines=100"
          ]
          : [])
      ], {
        cwd: root,
        env,
        encoding: "utf8",
        timeout: 30_000
      })
      assert.equal(result.status === 0, !fails && !shortfall, `${result.stdout}\n${result.stderr}`)
      assert.match(result.stdout, /Storage matrix: sqlite/)
      assert.match(result.stdout, /Storage matrix: postgres/)
      // The CLI retains a separate stderr tail even when test output fills stdout.
      assert.match(result.stderr, /Storage matrix sqlite passed after \d+ms/)
      assert.match(result.stderr, fails ? /Storage matrix postgres failed after \d+ms/ : /Storage matrix postgres passed after \d+ms/)
      assert.match(result.stderr, /Storage matrix timings · sqlite \d+ms, postgres \d+ms, merge \d+ms/)
      assert.match(result.stderr, /Storage matrix merge (passed|failed) after \d+ms/)
      if (shortfall) {
        assert.match(result.stderr, /Storage matrix failed \(merge\)/)
        assert.match(result.stdout + result.stderr, /coverage for functions .*threshold/i)
      }
      if (optOut) assert.equal(readFileSync(join(root, "transforms"), "utf8"), "tt")
      // Keep the costliest files even when Vitest's normal output is truncated.
      const spans = result.stderr.trim().split("\n").slice(-80).filter((line) => line.startsWith("Storage matrix test spans "))
      assert.equal(spans.length, 2)
      for (const [index, backend] of ["sqlite", "postgres"].entries()) {
        const prefix = `Storage matrix test spans (${backend}) · `
        assert.ok(spans[index].startsWith(prefix))
        const entries = spans[index].slice(prefix.length).split(", ")
        assert.equal(entries.length, preserve ? 5 : 1)
        const times = entries.map((entry) => {
          assert.match(entry, /^(?:case|extra-[0-5])\.test\.js \d+ms$/)
          return Number.parseInt(entry.split(" ")[1], 10)
        })
        assert.deepEqual(times, [...times].sort((a, b) => b - a))
      }
      assert.doesNotMatch(spans.join("\n"), /private case title|external\.test\.js|expected 1/)
      assert.equal(result.stderr.split("Storage matrix timings · ").length, 2)
      assert.doesNotMatch(result.stderr, /postgres:\/\//)
      if (preserve) {
        const report = JSON.parse(readFileSync(join(root, "published", "coverage-final.json"), "utf8"))
        const files = Object.values(report)
        assert.equal(files.length, 1)
        assert.match(files[0].path, /value[.]js$/)
        assert.ok(Object.values(files[0].s).some((count) => count === 14), "merge all seven files on each backend")
        assert.equal(readFileSync(join(root, "evaluations"), "utf8"), "sssssssppppppp")
        assert.equal(readFileSync(join(root, "transforms"), "utf8"), "t")
        assert.equal(existsSync(join(root, "node_modules/.vitest-cache")), false)
      }
      if (fails) {
        assert.match(result.stdout + result.stderr, /expected 1 to be 2/)
        // The build transcript retains the last 80 lines after truncation.
        const tail = result.stderr.trim().split("\n").slice(-80).join("\n")
        assert.match(tail, /Storage matrix failed \(postgres\) — case\.test\.js/)
        if (aliased) assert.match(tail, /Storage matrix failed \(postgres\) — case\.test\.js \(\+1 more\)/)
        assert.match(tail, /Storage matrix failed .*case\.test\.js.*file 1 case 2 of 2 \(assertion, \d+ms\)/)
        assert.doesNotMatch(tail, /Storage matrix failed .*private case title|Storage matrix failed .*expected 1/)
        assert.doesNotMatch(tail, /Storage matrix failed .*external\.test\.js/)
        assert.doesNotMatch(tail, /Storage matrix failed \(sqlite\)/)
      }
      assert.deepEqual(readdirSync(scratch), [], "the real merge must write inside the matrix's cleanup scope")
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  test(`real PostgreSQL matrix reclaims scratch on ${signal}`, { skip: process.platform === "win32" }, async () => {
    const root = mkdtempSync(join(tmpdir(), "m-"))
    let child
    let postgres
    try {
      linkTools(root)
      writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module" }))
      writeFileSync(
        join(root, "vitest.config.js"),
        "import {tmpdir} from 'node:os'; import {join} from 'node:path'; export default {cacheDir:join(tmpdir(), 'vite'),test:{include:['case.test.js'],testTimeout:60000,coverage:{enabled:false}}}"
      )
      // Vitest buffers console output until a test finishes; this deliberately
      // pending worker must signal through its actual pipe before cancellation.
      writeFileSync(
        join(root, "case.test.js"),
        "import {test} from 'vitest'; test('running worker', async()=>{process.stdout.write('MATRIX_WORKER_READY\\n');await new Promise(()=>{})})"
      )
      const env = { ...process.env, TMPDIR: root, TMP: root, TEMP: root }
      delete env.SMITHERS_TEST_PG_URL
      child = spawn(process.execPath, [
        resolve("../smithers/flows/database/scripts/test-matrix.mjs"),
        "--coverage.enabled=false"
      ], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] })
      let output = ""
      let sent = false
      child.stdout.on("data", (chunk) => {
        output += chunk
        if (!sent && output.includes("MATRIX_WORKER_READY")) {
          sent = true
          const directory = readdirSync(root).find((name) => name.startsWith("smithers-sql-matrix-"))
          postgres = Number(readFileSync(join(root, directory, "data", "postmaster.pid"), "utf8").split("\n")[0])
          child.kill(signal)
        }
      })
      child.stderr.on("data", (chunk) => {
        output += chunk
      })
      const status = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`matrix ${signal} probe timed out waiting for ${sent ? "child exit" : "worker readiness"}\n${output}`))
        }, 30_000)
        child.on("error", (error) => {
          clearTimeout(timer)
          reject(error)
        })
        child.on("exit", (code) => {
          clearTimeout(timer)
          resolve(code)
        })
      })
      assert.equal(sent, true, output)
      assert.equal(status, signal === "SIGINT" ? 130 : 143, output)
      assert.match(output, /Storage matrix interrupted by/)
      assert.match(output, /Storage matrix sqlite started/)
      assert.match(output, /Storage matrix sqlite interrupted after \d+ms/)
      assert.doesNotMatch(output, /Storage matrix (postgres|merge) started/)
      assert.throws(() => process.kill(postgres, 0), { code: "ESRCH" })
      assert.deepEqual(readdirSync(root).sort(), ["case.test.js", "node_modules", "package.json", "vitest.config.js"])
    } finally {
      if (child?.exitCode === null && child?.signalCode === null) {
        // Capture this test's descendants before the parent dies and they are reparented.
        const rows = spawnSync("ps", ["-eo", "pid=,ppid="], { encoding: "utf8" }).stdout.trim().split("\n").map((row) =>
          row.trim().split(/\s+/).map(Number)
        )
        const owned = new Set([child.pid])
        let changed = true
        while (changed) {
          changed = false
          for (const [pid, parent] of rows) {
            if (owned.has(parent) && !owned.has(pid)) {
              owned.add(pid)
              changed = true
            }
          }
        }
        const exited = new Promise((resolve) => child.once("exit", resolve))
        for (const pid of [...owned].reverse()) {
          try {
            process.kill(-pid, "SIGKILL")
          } catch (error) {
            if (error.code !== "ESRCH") throw error
          }
          try {
            process.kill(pid, "SIGKILL")
          } catch (error) {
            if (error.code !== "ESRCH") throw error
          }
        }
        await exited
      }
      // The postmaster is daemonized, so stop it by its private data directory too.
      for (const name of readdirSync(root).filter((name) => name.startsWith("smithers-sql-matrix-"))) {
        const bin = process.env.PG_BIN ?? (process.platform === "darwin" ? "/opt/homebrew/opt/postgresql@18/bin" : "")
        const result = spawnSync(bin ? join(bin, "pg_ctl") : "pg_ctl", [
          "-D",
          join(root, name, "data"),
          "-m",
          "immediate",
          "-w",
          "stop"
        ], { encoding: "utf8" })
        // A server that never started has no postmaster.pid.
        assert.ok(result.status === 0 || !existsSync(join(root, name, "data", "postmaster.pid")), result.stderr)
      }
      rmSync(root, { recursive: true, force: true })
    }
  })
}

test("a discarded matrix stops on failure and the deciding run keeps every case, backend and coverage merge", () => {
  const root = mkdtempSync(join(tmpdir(), "m-"))
  const scratch = join(root, "tmp")
  mkdirSync(scratch)
  try {
    linkTools(root)
    writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module" }))
    writeFileSync(join(root, "value.js"), "export const value = 1;")
    writeFileSync(join(root, "vitest.config.js"), `
      import {tmpdir} from 'node:os'
      import {join} from 'node:path'
      export default {cacheDir:join(tmpdir(), 'vite'),test:{
        include:['case.test.js'], coverage:{enabled:true,provider:'v8',include:['value.js'],reporter:['json']}
      }}
    `)
    writeFileSync(join(root, "case.test.js"), `
      import {test,expect} from 'vitest'
      import {appendFileSync} from 'node:fs'
      import {value} from './value.js'
      const backend = process.env.SMITHERS_TEST_PG_URL ? 'postgres' : 'sqlite'
      for (const n of [1,2]) test('case '+n, () => {
        appendFileSync('seen', backend + n + ' ')
        expect(process.env.SMITHERS_TEST_BAIL).toBeUndefined()
        expect(value).toBe(process.env.FAIL_BACKEND === backend && n === 1 ? 2 : 1)
      })
    `)
    const run = (bail, fail, expected) => {
      writeFileSync(join(root, "seen"), "")
      const env = {
        ...process.env, TMPDIR: scratch, TEMP: scratch, TMP: scratch,
        SMITHERS_TEST_BAIL: bail, FAIL_BACKEND: fail
      }
      delete env.SMITHERS_TEST_PG_URL
      const result = spawnSync(process.execPath, [resolve("../smithers/flows/database/scripts/test-matrix.mjs")], {
        cwd: root,
        env,
        encoding: "utf8", timeout: 30_000
      })
      const output = result.stdout + result.stderr
      assert.equal(result.status, fail ? 1 : 0, output)
      assert.equal(readFileSync(join(root, "seen"), "utf8").trim(), expected, output)
      assert.equal(output.includes("Storage matrix merge started"), !fail || bail === "0", output)
      if (fail) assert.ok(output.includes("Storage matrix failed (" + fail + ")"), output)
      assert.deepEqual(readdirSync(scratch), [])
    }
    run("1", "sqlite", "sqlite1")
    run("0", "sqlite", "sqlite1 sqlite2 postgres1 postgres2")
    run("1", "postgres", "sqlite1 sqlite2 postgres1")
    run("1", "", "sqlite1 sqlite2 postgres1 postgres2")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
