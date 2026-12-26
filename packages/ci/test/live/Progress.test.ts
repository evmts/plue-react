import * as NodeServices from "@effect/platform-node/NodeServices"
import * as Effect from "effect/Effect"
import { mkdirSync, existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { fingerprint } from "../../src/live/Platform.ts"
import { capture } from "../../src/live/Progress.vibe"
import { monitor } from "./Boundary.vibe"

it(
  "reports the first failed target before a dependent observer releases the process, without forwarding raw output",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "progress-"))
    try {
      const script = `
      const fs = require('node:fs')
      process.stdout.write('noise'.repeat(10000) + '\\n')
      process.stderr.write('//pkg:test  fai')
      setTimeout(() => process.stderr.write('led  0.2s  private failure body\\n//:later  failed  2ms\\n'), 50)
      const until = Date.now() + 5000
      setInterval(() => {
        if (fs.existsSync('seen')) process.exit(1)
        if (Date.now() > until) process.exit(3)
      }, 10)
    `
      const labels: Array<string> = []
      const code = await monitor(process.execPath, ["-e", script], root, {}, (label) => {
        labels.push(label)
        writeFileSync(join(root, "seen"), "")
      })
      expect(code).toBe(1)
      expect(labels).toEqual(["//pkg:test"])
      expect(existsSync(join(root, "seen"))).toBe(true)
      await expect(monitor(process.execPath, ["-e", "process.exit(3)"], root, {}, () => {})).rejects.toThrow(/stopped/)
      await expect(monitor(join(root, "missing"), [], root, {}, () => {})).rejects.toThrow()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
  15000
)

it("reports the final failed target even if the child exits without a newline", async () => {
  const labels: Array<string> = []
  const code = await monitor(
    process.execPath,
    ["-e", "process.stderr.write('//:final  failed  2ms'); process.exitCode = 1"],
    process.cwd(),
    {},
    (label) => labels.push(label)
  )
  expect(code).toBe(1)
  expect(labels).toEqual(["//:final"])
})

it("detects edits even when the Git status and byte length stay identical", async () => {
  const root = mkdtempSync(join(tmpdir(), "live-"))
  try {
    const name = process.platform === "win32" ? "two words" : "two words\nname"
    const status = " M " + name + "\0 D deleted\0?? new\0"
    writeFileSync(join(root, name), "one")
    writeFileSync(join(root, "new"), "a")
    mkdirSync(join(root, "submodule"))
    for (const content of ["one", "two"]) {
      writeFileSync(join(root, "submodule", "input"), content)
      await expect(fingerprint(root, " M submodule\0")).rejects.toThrow(/submodule/)
    }
    const first = await fingerprint(root, status)
    expect(await fingerprint(root, status)).toBe(first)
    writeFileSync(join(root, name), "two")
    expect(await fingerprint(root, status)).not.toBe(first)
    writeFileSync(join(root, name), "one")
    writeFileSync(join(root, "new"), "b")
    expect(await fingerprint(root, status)).not.toBe(first)
    if (process.platform !== "win32") {
      symlinkSync("missing", join(root, "deleted"))
      expect(await fingerprint(root, status)).not.toBe(first)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it("reports only passed risk once per label, never a pass verdict, and stops on the first red", async () => {
  const scores = [0.1, 0.2, 0.02, 0.44, 0.16, 0.08].map((probability, i) => ({ target: "//:t" + i, probability }))
  const events: Array<string | number> = []
  const script = [
    "//:unknown  ran  4ms",
    "//:t0  ran  1ms",
    "//:t0  ran  1ms",
    "//:t1  hit  0ms",
    "//:t2  ran  2ms",
    "//:t3  skipped  0ms",
    "//:t3  ran  1.5s",
    "//:t4  ran  0ms",
    "//:t5  failed  5ms",
    "//:t5  ran  5ms"
  ].join("\n")
  const run = () =>
    monitor(
      process.execPath,
      ["-e", "console.log(" + JSON.stringify(script) + ")"],
      process.cwd(),
      {},
      (label) => events.push(label),
      scores,
      (n) => events.push(n)
    )
  await run()
  expect(events).toEqual([25, 75, 90, "//:t5"])
  events.length = 0
  for (const s of scores) s.probability = 0
  await run()
  expect(events).toEqual(["//:t5"])
})

it("stops a planner that exceeds the bounded output budget", async () => {
  const read = capture(
    process.execPath,
    ["-e", "process.stdout.write(Buffer.alloc(64 * 1024 * 1024 + 1, 97))"],
    process.cwd(),
    {}
  )
  await expect(Effect.runPromise(Effect.provide(read, NodeServices.layer))).rejects.toThrow(/64 MiB/)
}, 30000)
