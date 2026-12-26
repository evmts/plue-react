import { expect, it } from "bun:test"
import { closeSync, constants, lstatSync, mkdtempSync, openSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout } from "node:timers/promises"
import * as Changes from "../src/changes.ts"

it("refuses a FIFO without waiting for a writer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tui-fifo-"))
  const file = join(dir, "pipe")
  const deadline = new AbortController()
  try {
    expect(Bun.spawnSync(["mkfifo", file]).exitCode).toBe(0)
    expect(lstatSync(file).isFIFO()).toBe(true)
    const result = await Promise.race([
      Changes.read(file),
      setTimeout(200, "blocked", { signal: deadline.signal })
    ])
    // Only a timed-out reader needs rescuing. Opening both ends releases it
    // without leaving a shell blocked on a write when no reader exists.
    if (result === "blocked") closeSync(openSync(file, constants.O_RDWR | constants.O_NONBLOCK))
    expect(result).toBeUndefined()
  } finally {
    deadline.abort()
    rmSync(dir, { recursive: true, force: true })
  }
})
