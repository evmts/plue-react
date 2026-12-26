/** The native owner leaves nothing running, and its records say so. */
import { describe, expect, test } from "bun:test"
import { Effect, Exit, Redacted } from "effect"
import * as ChildProcess from "effect/process/ChildProcess"
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { scenarios } from "./scenarios.ts"
import { alive, childrenOf, fresh, onHost, pidIn, until } from "./support.ts"

describe("nothing outlives a command that", () => {
  for (const [name, run] of Object.entries(scenarios)) {
    test(name, async () => {
      expect((await run("native")).survivors).toEqual([])
    }, 60_000)
  }
})

test("a survivor would be counted", async () => {
  // Negative control: the same script with no owner at all leaves its daemon behind.
  const directory = fresh("control")
  const child = Bun.spawn(["/bin/sh", "-c", `setsid sh -c 'echo $$ > "$1/daemon.pid"; exec sleep 60' sh "$1" &`, "sh", directory])
  await child.exited
  const daemon = await pidIn(join(directory, "daemon.pid"))
  await Bun.sleep(300)
  expect(alive(daemon)).toBe(true)
  process.kill(daemon, "SIGKILL")
  await until(() => !alive(daemon))
}, 30_000)

test("the ledger holds the owner while it runs and nothing afterwards", async () => {
  const seen = await onHost("native", (ledger) =>
    Effect.gen(function*() {
      const during = yield* Effect.gen(function*() {
        const child = yield* (yield* ChildProcessSpawner).spawn(ChildProcess.make("/bin/sleep", ["60"]))
        return { pid: Number(child.pid), records: yield* ledger.live }
      }).pipe(Effect.scoped)
      return { ...during, after: yield* ledger.live }
    }))
  expect(seen.records).toEqual([expect.objectContaining({ pid: seen.pid, pgid: seen.pid })])
  expect(seen.after).toEqual([])
}, 30_000)

test("a command that opts out of group cleanup keeps its background children", async () => {
  const directory = fresh("detached-false")
  const code = await onHost("native", () =>
    Effect.gen(function*() {
      const child = yield* (yield* ChildProcessSpawner).spawn(ChildProcess.make("/bin/sh", [
        "-c",
        `sh -c 'echo $$ > "$1/kept.pid"; exec sleep 60' sh "$1" >/dev/null 2>&1 & while [ ! -s "$1/kept.pid" ]; do sleep 0.01; done`,
        "sh",
        directory
      ], { detached: false }))
      return Number(yield* child.exitCode)
    }))
  const kept = await pidIn(join(directory, "kept.pid"))
  expect(code).toBe(0)
  expect(alive(kept)).toBe(true)
  process.kill(kept, "SIGKILL")
}, 30_000)

test("arguments and environment never appear on the owner's command line", async () => {
  const visible = await onHost("native", () =>
    Effect.gen(function*() {
      const child = yield* (yield* ChildProcessSpawner).spawn(
        ChildProcess.make("/bin/sh", ["-c", "sleep 60; :", "sh", Redacted.make("argument-secret")], {
          env: { TOKEN: Redacted.make("environment-secret") }
        } as ChildProcess.CommandOptions)
      )
      const owner = Number(child.pid)
      const helper = yield* Effect.promise(() => until(() => childrenOf(owner)[0]))
      return [owner, helper].map((pid) =>
        readFileSync(`/proc/${pid}/cmdline`, "utf8") + readFileSync(`/proc/${pid}/environ`, "utf8")
      ).join("\n")
    }))
  expect(visible).toContain("keeper")
  expect(visible).not.toContain("secret")
}, 30_000)

test("stopping twice, and stopping after the end, both succeed", async () => {
  const outcome = await onHost("native", () =>
    Effect.gen(function*() {
      const spawner = yield* ChildProcessSpawner
      const running = yield* spawner.spawn(ChildProcess.make("/bin/sleep", ["60"]))
      const both = yield* Effect.all([Effect.exit(running.kill()), Effect.exit(running.kill())], { concurrency: 2 })
      const ended = yield* spawner.spawn(ChildProcess.make("/bin/true", []))
      yield* ended.exitCode
      return [...both, yield* Effect.exit(ended.kill())].map(Exit.isSuccess)
    }))
  expect(outcome).toEqual([true, true, true])
}, 30_000)
