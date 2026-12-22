/** What a planner a test starts on its own is given: the warmed compiled code, and nothing else of the worker's. */
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { plannerEnvironment } from "./fixture.ts"

/** Prints where Node and VibeLang keep this process's compiled code, its home, and what it must not see. */
const probe = `process.stdout.write(JSON.stringify({
  node: require("node:module").getCompileCacheDir() ?? null,
  vibelang: process.env.VIBELANG_CACHE_DIR ?? null,
  home: process.env.HOME ?? null,
  secret: process.env.SMITHERS_CI_TEST_SECRET ?? null
}))`

const seen = (env: NodeJS.ProcessEnv): unknown => {
  const child = spawnSync(process.execPath, ["-e", probe], { encoding: "utf8", env })
  expect(child.status, child.stderr).toBe(0)
  return JSON.parse(child.stdout)
}

describe("the environment of a planner a test starts", () => {
  let cache = ""
  beforeEach(() => {
    cache = mkdtempSync(join(tmpdir(), "planner-environment-"))
    vi.stubEnv("NODE_COMPILE_CACHE", join(cache, "node"))
    vi.stubEnv("VIBELANG_CACHE_DIR", join(cache, "vibelang"))
    // What a Vitest worker holds under V8 coverage: a child that inherited it would compile everything again.
    vi.stubEnv("NODE_DISABLE_COMPILE_CACHE", "1")
    vi.stubEnv("SMITHERS_CI_TEST_SECRET", "not for a planner")
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    rmSync(cache, { recursive: true, force: true })
  })

  it("reuses the warmed compiled code and inherits nothing else", () => {
    expect(seen(plannerEnvironment({ HOME: cache }))).toEqual({
      node: expect.stringContaining(join(cache, "node")),
      vibelang: join(cache, "vibelang"),
      home: cache,
      secret: null
    })
  })

  it("names no cache where the suite was given none", () => {
    vi.stubEnv("NODE_COMPILE_CACHE", undefined)
    vi.stubEnv("VIBELANG_CACHE_DIR", undefined)
    expect(seen(plannerEnvironment({ HOME: cache }))).toEqual({ node: null, vibelang: null, home: cache, secret: null })
  })
})
