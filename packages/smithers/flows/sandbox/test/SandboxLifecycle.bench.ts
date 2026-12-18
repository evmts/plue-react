/**
 * Create → exec → teardown latency of the two host-process sandbox providers,
 * over repeated cycles, with leak checks after every cycle.
 *
 * - `DirectorySandbox` (ephemeral): `acquire` makes the scratch directory,
 *   the session writes a file, runs a real `/bin/sh` command in the workdir
 *   that reads it back and reports `pwd`, and closing the scope ends the
 *   command and removes the directory.
 * - `CommandSandbox` with an empty prefix (this machine is the guest):
 *   `acquire` probes the machine and makes the session's private pidfile
 *   directory, the session runs the same command beside its heartbeat, and
 *   closing the scope removes the pidfile directory.
 *
 * Every cycle checks the command's output and exit code. After every cycle
 * the provider root holds nothing the cycle created, the session's pidfile
 * directory is gone, and no file descriptor is left open; across all cycles
 * the heap retained after a forced collection stays bounded. Latency is
 * reported as p50/p95/p99 of the whole cycle.
 *
 * Run: `pnpm exec vitest bench --run --coverage.enabled=false test/SandboxLifecycle.bench.ts`.
 */
import { Context, Effect, Exit, FileSystem, Layer, Scope, Stream } from "effect"
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { setFlagsFromString } from "node:v8"
import { runInNewContext } from "node:vm"
import { afterAll, describe, expect, test } from "vitest"
import * as CommandSandbox from "../src/CommandSandbox/index.ts"
import * as DirectorySandbox from "../src/DirectorySandbox/index.ts"
import { userPidDirectory } from "../src/internal/pidDirectory.ts"
import { sessionSlug } from "../src/internal/sessionSlug.ts"
import type { Provider } from "../src/Sandbox/Provider.ts"
import { platform } from "./helpers/containedPlatform.ts"

setFlagsFromString("--expose-gc")
const collect = runInNewContext("gc") as () => void
const mib = 1_024 * 1_024

const root = realpathSync(mkdtempSync(join(tmpdir(), "smthrs-sandbox-lifecycle-")))
const platformScope = Effect.runSync(Scope.make())
afterAll(async () => {
  await Effect.runPromise(Scope.close(platformScope, Exit.void))
  rmSync(root, { recursive: true, force: true })
  expect(existsSync(root)).toBe(false)
})

const services = await Effect.runPromise(Effect.map(
  Layer.buildWithScope(platform, platformScope),
  (context) => ({ fs: Context.get(context, FileSystem.FileSystem), spawner: Context.get(context, ChildProcessSpawner) })
))

/** Open descriptors in this process; a leaked pipe or file shows up here. */
const descriptorDirectory = process.platform === "linux" ? "/proc/self/fd" : "/dev/fd"
const openDescriptors = () => readdirSync(descriptorDirectory).length

const percentile = (samples: ReadonlyArray<number>, p: number): number => {
  const sorted = [...samples].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!
}

const decoder = new TextDecoder()

/**
 * One full cycle: acquire, write a file, run a command that reads it back and
 * prints the working directory, check the output, close.
 */
const cycle = (provider: Provider, key: string, token: string) =>
  Effect.scoped(Effect.gen(function*() {
    const session = yield* provider.acquire(key)
    yield* session.writeFile(`${session.workdir}/input.txt`, new TextEncoder().encode(token))
    const output = yield* Effect.scoped(Effect.gen(function*() {
      const process = yield* session.spawn("cat input.txt; printf '|%s' \"$(pwd -P)\"", {})
      const [stdout, code] = yield* Effect.all([
        Stream.mkString(Stream.decodeText(process.stdout)),
        process.exitCode
      ], { concurrency: "unbounded" })
      return { stdout, code }
    }))
    if (output.code !== 0) throw new Error(`command exited ${output.code}`)
    if (output.stdout !== `${token}|${realpathSync(session.workdir)}`) {
      throw new Error(`unexpected output ${JSON.stringify(output.stdout)}`)
    }
    const read = decoder.decode(yield* session.readFile(`${session.workdir}/input.txt`))
    if (read !== token) throw new Error("the file did not round-trip")
    return session.workdir
  }))

interface Lifecycle {
  readonly name: string
  readonly cycles: number
  readonly latencies: ReadonlyArray<number>
  readonly retainedGrowth: number
  readonly descriptorGrowth: number
}

const report = (result: Lifecycle) => {
  console.log(
    `\n${result.name}: ${result.cycles} create → exec → teardown cycles\n` +
      `  p50=${percentile(result.latencies, 50).toFixed(2)}ms p95=${percentile(result.latencies, 95).toFixed(2)}ms ` +
      `p99=${percentile(result.latencies, 99).toFixed(2)}ms max=${Math.max(...result.latencies).toFixed(2)}ms\n` +
      `  retained heap growth after GC: ${(result.retainedGrowth / mib).toFixed(2)} MiB; ` +
      `open descriptor growth: ${result.descriptorGrowth}`
  )
}

describe("@smthrs/sandbox lifecycle latency", () => {
  test("DirectorySandbox create → exec → teardown", async ({ bench }) => {
    const providerRoot = join(root, "directory")
    const provider = DirectorySandbox.make({ fs: services.fs, spawner: services.spawner, root: providerRoot })
    // Warm the spawner and the module graph before the baseline.
    await Effect.runPromise(cycle(provider, "warm", "warm"))
    collect()
    const heapBaseline = process.memoryUsage().heapUsed
    const descriptorBaseline = openDescriptors()

    const latencies: Array<number> = []
    let index = 0
    await bench("DirectorySandbox cycle", async () => {
      const key = `directory-${index++}`
      const start = performance.now()
      const workdir = await Effect.runPromise(cycle(provider, key, `token-${key}`))
      latencies.push(performance.now() - start)
      // Teardown removed the scratch directory and nothing else is left behind.
      if (existsSync(workdir)) throw new Error(`${workdir} survived its scope`)
      const left = readdirSync(providerRoot)
      if (left.length !== 0) throw new Error(`the provider root still holds ${left.join(", ")}`)
    }).run({ iterations: 40, warmupIterations: 2, time: 0, warmupTime: 0 })

    collect()
    const result: Lifecycle = {
      name: "DirectorySandbox (ephemeral)",
      cycles: latencies.length,
      latencies,
      retainedGrowth: process.memoryUsage().heapUsed - heapBaseline,
      descriptorGrowth: openDescriptors() - descriptorBaseline
    }
    report(result)
    expect(result.cycles).toBeGreaterThanOrEqual(40)
    expect(readdirSync(providerRoot)).toEqual([])
    expect(result.descriptorGrowth).toBeLessThanOrEqual(0)
    expect(result.retainedGrowth).toBeLessThan(8 * mib)
    // A host process per cycle: well under a second at the median even on a loaded host.
    expect(percentile(latencies, 50)).toBeLessThan(1_000)
  })

  test("CommandSandbox (local prefix) create → exec → teardown", async ({ bench }) => {
    const workdir = join(root, "command")
    const provider = CommandSandbox.make({
      spawner: services.spawner,
      prefix: [],
      workdir,
      // Longer than any cycle, so the heartbeat never decides an outcome here.
      heartbeat: "60 seconds"
    })
    const uid = String(process.getuid!())
    const pidRoot = userPidDirectory(uid)
    const key = (name: string) => `${basename(root)}-${name}`
    await Effect.runPromise(cycle(provider, key("warm"), "warm"))
    collect()
    const heapBaseline = process.memoryUsage().heapUsed
    const descriptorBaseline = openDescriptors()

    const latencies: Array<number> = []
    let index = 0
    await bench("CommandSandbox cycle", async () => {
      const sessionKey = key(`command-${index++}`)
      const start = performance.now()
      await Effect.runPromise(cycle(provider, sessionKey, `token-${sessionKey}`))
      latencies.push(performance.now() - start)
      // The session's private pidfile directory went with its scope.
      const pids = join(pidRoot, sessionSlug(sessionKey))
      if (existsSync(pids)) throw new Error(`${pids} survived its scope`)
    }).run({ iterations: 25, warmupIterations: 2, time: 0, warmupTime: 0 })

    collect()
    const result: Lifecycle = {
      name: "CommandSandbox (prefix [], this machine)",
      cycles: latencies.length,
      latencies,
      retainedGrowth: process.memoryUsage().heapUsed - heapBaseline,
      descriptorGrowth: openDescriptors() - descriptorBaseline
    }
    report(result)
    expect(result.cycles).toBeGreaterThanOrEqual(25)
    // No session of this run, the warm-up included, left a pidfile directory behind.
    const sessions = [key("warm"), ...Array.from({ length: index }, (_, n) => key(`command-${n}`))]
    expect(sessions.filter((session) => existsSync(join(pidRoot, sessionSlug(session))))).toEqual([])
    expect(result.descriptorGrowth).toBeLessThanOrEqual(0)
    expect(result.retainedGrowth).toBeLessThan(8 * mib)
    expect(percentile(latencies, 50)).toBeLessThan(2_000)
  })
})
