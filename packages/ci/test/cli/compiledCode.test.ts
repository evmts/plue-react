import { spawnSync } from "node:child_process"
import { mkdirSync, readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { remove, reusingCompiledCode, spawn, spawnWith, start, temporary } from "./repo.ts"

/** Prints the directory Node keeps this process's compiled code in, or null when it keeps none. */
const probe = "process.stdout.write(JSON.stringify(require('node:module').getCompileCacheDir() ?? null))"

describe("compiled code of the programs the tests start", () => {
  let cache = ""
  beforeEach(() => {
    cache = temporary("compiled-code")
    // What a Vitest worker holds under V8 coverage, whether or not this run collects any.
    vi.stubEnv("NODE_COMPILE_CACHE", cache)
    vi.stubEnv("NODE_DISABLE_COMPILE_CACHE", "1")
    vi.stubEnv("NODE_V8_COVERAGE", undefined)
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    remove(cache)
  })

  it("is kept in the suite's cache by every helper that starts one", async () => {
    const outcomes = [
      await spawn("-e", [probe], cache),
      await spawn("-e", [probe], cache, { ...process.env }),
      await spawnWith("-e", [probe], cache, {}),
      await start("-e", [probe], cache).done
    ]
    for (const outcome of outcomes) {
      expect(outcome.code, outcome.stderr).toBe(0)
      expect(JSON.parse(outcome.stdout)).toEqual(expect.stringContaining(cache))
    }
    // The worker itself still keeps none: its own coverage needs every function compiled.
    expect(process.env["NODE_DISABLE_COMPILE_CACHE"]).toBe("1")
  })

  it("is kept in a cache of the case's own, as the workflow `apply` writes carries it between runs", () => {
    const own = join(cache, "state", "node-compile-cache")
    const started = (env: NodeJS.ProcessEnv) => {
      const ran = spawnSync(process.execPath, ["-e", probe], { cwd: cache, encoding: "utf8", env })
      expect(ran.status, ran.stderr).toBe(0)
      return JSON.parse(ran.stdout)
    }
    const given = { ...process.env, NODE_COMPILE_CACHE: own }
    // Naming a cache is not enough: what the worker holds turns it off.
    expect(started(given)).toBeNull()
    expect(started(reusingCompiledCode(given))).toEqual(expect.stringContaining(own))
  })

  it("is measured by a script that starts one program with and without it, and leaves no cache behind", () => {
    const temp = join(cache, "tmp")
    mkdirSync(temp)
    const entry = join(cache, "entry.mjs")
    writeFileSync(entry, "console.log(process.argv[2])\nprocess.exitCode = 3\n")
    const script = fileURLToPath(new URL("./compiledCode.measure.mjs", import.meta.url))
    const measure = (...args: ReadonlyArray<string>) =>
      spawnSync(process.execPath, [script, ...args], {
        cwd: cache,
        encoding: "utf8",
        env: { ...process.env, TMPDIR: temp }
      })
    const ran = measure("2", entry, "word")
    expect(ran.status, ran.stderr).toBe(0)
    const measured = JSON.parse(ran.stdout)
    expect(measured).toMatchObject({ rounds: 2, status: 3 })
    expect(measured.disabled.ms).toHaveLength(2)
    expect(measured.reused.ms).toHaveLength(2)
    expect(readdirSync(temp)).toEqual([])
    expect(measure("0", entry).status).toBe(2)
  })

  it("is not kept for a case that asks for none", async () => {
    const off = { NODE_DISABLE_COMPILE_CACHE: "1" }
    const measured = { NODE_V8_COVERAGE: cache }
    for (
      const outcome of [
        await spawnWith("-e", [probe], cache, off),
        await start("-e", [probe], cache, off).done,
        await spawnWith("-e", [probe], cache, measured),
        await start("-e", [probe], cache, measured).done
      ]
    ) {
      expect(outcome.code, outcome.stderr).toBe(0)
      expect(JSON.parse(outcome.stdout)).toBeNull()
    }
  })

  it("changes nothing else, and nothing for a child with no cache or with its coverage collected", () => {
    const given = { HOME: "/home", NODE_COMPILE_CACHE: "/cache", NODE_DISABLE_COMPILE_CACHE: "1" }
    expect(reusingCompiledCode(given)).toEqual({ HOME: "/home", NODE_COMPILE_CACHE: "/cache" })
    expect(given.NODE_DISABLE_COMPILE_CACHE).toBe("1")
    const measured = { ...given, NODE_V8_COVERAGE: "/coverage" }
    expect(reusingCompiledCode(measured)).toBe(measured)
    const uncached = { HOME: "/home", NODE_DISABLE_COMPILE_CACHE: "1" }
    expect(reusingCompiledCode(uncached)).toBe(uncached)
  })
})
