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
