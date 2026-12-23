import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit } from "effect"
import { ProviderError } from "../src/RemoteChildProcessSpawner/ProviderError.ts"
import * as Sandbox from "../src/Sandbox/index.ts"

describe("Sandbox.job retained lifecycle", () => {
  it("refuses scoped ephemeral providers before acquisition", () => {
    let acquired = false
    expect(() =>
      Sandbox.job({
        acquire: () => {
          acquired = true
          return Effect.die("unexpected")
        }
      }, { command: "true" })
    ).toThrow(/retained/)
    expect(acquired).toBe(false)
  })
})

import * as CommandLine from "@smthrs/kernel/CommandLine"
import { Fiber, FileSystem, Layer, Stream } from "effect"
import * as KeyValueStore from "effect/persistence/KeyValueStore"
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import { execFileSync, spawnSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  watch,
  writeFileSync
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll } from "vitest"
import * as DirectorySandbox from "../src/DirectorySandbox/index.ts"
import { legacySessionSlug, sessionSlug } from "../src/internal/sessionSlug.ts"
import { platform } from "./helpers/containedPlatform.ts"
import { makeWorkSeed } from "./helpers/workSeed.ts"

const roots: string[] = []
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})
// Faults reach the shipped launcher through the transport's environment: the
// launcher script itself always runs unchanged.
// - replayLaunch puts a setsid first on PATH that performs the real syscall but
//   delivers the detached launch twice, as a faulty transport can.
// - withoutSetsid gives the launcher a PATH holding every host command but
//   setsid, as on macOS.
// - delayLaunch starts the detached launch late, as a loaded host can: a
//   sleep first on PATH counts the launcher's polls, and a setsid first on
//   PATH waits for 210 of them before it performs the real syscall and runs
//   the launch once. It gives up, as the worker would, when the job
//   directory is gone or another process holds the worker fence.
// - ownerExitRace holds a losing start's read of `owner` until the winner's
//   worker has published its pid and the winner has exited, and starts that
//   worker only once the read has begun: the order in which a loser that
//   asked "settled?" before "owner alive?" saw a dead owner of a live job.
const fixture = (
  mode: {
    readonly replayLaunch?: true | "idempotentMkdir"
    readonly withoutSetsid?: boolean
    readonly delayLaunch?: boolean
    readonly idempotentJobMkdir?: boolean
    readonly ownerExitRace?: boolean
  } = {}
) =>
  Effect.gen(function*() {
    const root = mkdtempSync(join(tmpdir(), "sandbox-job-test-"))
    roots.push(root)
    const fs = yield* FileSystem.FileSystem
    const spawner = yield* ChildProcessSpawner
    const provider = DirectorySandbox.make({ fs, spawner, root: join(root, "machines"), persistence: "sticky" })
    const seed = makeWorkSeed()
    const key = `test-${roots.length}#g1`
    yield* Effect.scoped(Effect.gen(function*() {
      const session = yield* provider.acquire(key)
      yield* session.writeFile(join(session.workdir, "seed.bundle"), seed.bundle)
      const child = yield* session.spawn("git clone -q seed.bundle checkout", {})
      const code = yield* child.exitCode
      expect(code).toBe(0)
    }))
    const session = yield* Effect.scoped(provider.acquire(key))
    const checkout = join(session.workdir, "checkout")
    const bin = join(root, "bin")
    mkdirSync(bin)
    const replayed = join(root, "replayed")
    let path: string | undefined
    if (mode.replayLaunch) {
      if (mode.replayLaunch === "idempotentMkdir") {
        // Make both worker mkdir calls report success, even for an existing directory.
        const mkdir = execFileSync("/bin/sh", ["-c", "command -v mkdir"], { encoding: "utf8" }).trim()
        writeFileSync(
          join(bin, "mkdir"),
          `#!/bin/sh\ncase "$1" in */worker) set -- -p "$@" ;; esac\nexec ${CommandLine.quote(mkdir)} "$@"\n`
        )
        chmodSync(join(bin, "mkdir"), 0o755)
      }
      // Both children are real sessions; wait for both before reading output.
      writeFileSync(
        join(bin, "setsid"),
        `#!/usr/bin/env python3
import os,sys
os.setsid()
children=[]
for _ in range(2):
    child=os.fork()
    if child == 0:
        os.setsid()
        os.execvp(sys.argv[1],sys.argv[1:])
    children.append(child)
for child in children:
    os.waitpid(child, 0)
open(${JSON.stringify(replayed)}, "w").write("done")
`
      )
      chmodSync(join(bin, "setsid"), 0o755)
      path = `${bin}:${process.env.PATH}`
    }
    if (mode.delayLaunch === true) {
      const polls = join(root, "polls")
      const sleep = execFileSync("/bin/sh", ["-c", "command -v sleep"], { encoding: "utf8" }).trim()
      writeFileSync(
        join(bin, "sleep"),
        `#!/bin/sh\nprintf . >>${CommandLine.quote(polls)}\nexec ${CommandLine.quote(sleep)} "$@"\n`
      )
      writeFileSync(
        join(bin, "setsid"),
        `#!/usr/bin/env python3
import os,sys,time
polls, directory = ${JSON.stringify(polls)}, ${JSON.stringify(join(root, "jobs", sessionSlug(key)))}
fence = os.path.join(directory, "worker")
while (not os.path.exists(polls) or os.path.getsize(polls) < 210) and os.path.isdir(directory) and not os.path.isdir(fence):
    time.sleep(0.005)
if not os.path.isdir(directory) or os.path.isdir(fence):
    sys.exit(0)
os.setsid()
os.execvp(sys.argv[1],sys.argv[1:])
`
      )
      chmodSync(join(bin, "sleep"), 0o755)
      chmodSync(join(bin, "setsid"), 0o755)
      path = `${bin}:${process.env.PATH}`
    }
    if (mode.idempotentJobMkdir) {
      // Some providers report success for a directory that already exists.
      const mkdir = execFileSync("/bin/sh", ["-c", "command -v mkdir"], { encoding: "utf8" }).trim()
      writeFileSync(
        join(bin, "mkdir"),
        `#!/bin/sh\ncase "$1" in */jobs/*) set -- -p "$@" ;; esac\nexec ${CommandLine.quote(mkdir)} "$@"\n`
      )
      chmodSync(join(bin, "mkdir"), 0o755)
      path = `${bin}:${process.env.PATH}`
    }
    if (mode.ownerExitRace === true) {
      const reading = join(root, "owner-read")
      const cat = execFileSync("/bin/sh", ["-c", "command -v cat"], { encoding: "utf8" }).trim()
      writeFileSync(
        join(bin, "cat"),
        `#!/bin/sh\ncase "$1" in */owner) : > ${CommandLine.quote(reading)}; d=\${1%/owner}; ` +
          `while [ ! -f "$d/pid" ] || kill -0 "$(${
            CommandLine.quote(cat)
          } "$1")" 2>/dev/null; do sleep 0.01; done ;; esac\n` +
          `exec ${CommandLine.quote(cat)} "$@"\n`
      )
      writeFileSync(
        join(bin, "setsid"),
        `#!/usr/bin/env python3
import os,sys,time
reading, directory = ${JSON.stringify(reading)}, ${JSON.stringify(join(root, "jobs", sessionSlug(key)))}
while not os.path.exists(reading) and os.path.isdir(directory):
    time.sleep(0.005)
if not os.path.isdir(directory):
    sys.exit(0)
os.setsid()
os.execvp(sys.argv[1],sys.argv[1:])
`
      )
      chmodSync(join(bin, "cat"), 0o755)
      chmodSync(join(bin, "setsid"), 0o755)
      path = `${bin}:${process.env.PATH}`
    }
    if (mode.withoutSetsid === true) {
      const linked = new Set(["setsid"])
      for (const directory of (process.env.PATH ?? "").split(":")) {
        if (!directory || !existsSync(directory)) continue
        for (const name of readdirSync(directory)) {
          if (!linked.has(name)) symlinkSync(join(directory, name), join(bin, name))
          linked.add(name)
        }
      }
      path = bin
    }
    const command =
      `printf worker >>starts; printf changed > new.txt; printf stdout; printf stderr >&2; sleep 0.2; exit 7`
    const options = {
      command,
      files: { [join(checkout, "binary.dat")]: new Uint8Array([0, 255, 0, 1]) },
      capture: { checkout },
      jobDirectory: join(root, "jobs")
    }
    const wrapped = path === undefined ? provider : {
      ...provider,
      acquire: (id: string) =>
        provider.acquire(id).pipe(
          Effect.map((s) => ({
            ...s,
            spawn: (command: string, options: Parameters<typeof s.spawn>[1]) =>
              s.spawn(command, { ...options, env: { ...options.env, PATH: path } })
          }))
        )
    }
    return {
      root,
      provider: wrapped,
      key,
      options,
      checkout,
      replayed,
      directory: join(root, "jobs", sessionSlug(key))
    }
  })
// Pauses the first launcher right after it wins the job directory, before it
// records the key, by inserting a wait into that one script.
const gate = (provider: Sandbox.Provider, root: string) => {
  const ready = join(root, "ready"), release = join(root, "release")
  let first = true
  return {
    ready,
    release,
    provider: {
      ...provider,
      acquire: (id: string) =>
        provider.acquire(id).pipe(
          Effect.map((session) => ({
            ...session,
            spawn: (command: string, options: Parameters<typeof session.spawn>[1]) => {
              if (first && command.includes("prepare()")) {
                first = false
                command = command.replace(
                  "\nprintf %s ",
                  `\ntouch ${CommandLine.quote(ready)}; while ! test -f ${
                    CommandLine.quote(release)
                  }; do sleep 0.02; done\nprintf %s `
                )
              }
              return session.spawn(command, options)
            }
          }))
        )
    } satisfies Sandbox.Provider
  }
}
const waitFor = (path: string) =>
  Effect.gen(function*() {
    for (let i = 0; i < 200 && !existsSync(path); i++) yield* Effect.sleep("10 millis")
    expect(existsSync(path)).toBe(true)
  })
const withPlatform = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provide(platform), Effect.provide(KeyValueStore.layerMemory))
const exited = (job: ReturnType<typeof Sandbox.job>, handle: Sandbox.JobHandle, key: string) =>
  Effect.gen(function*() {
    for (let i = 0; i < 30; i++) {
      const status = yield* job.status(handle, key)
      if (status._tag === "Exited") return status
      yield* Effect.sleep("20 millis")
    }
    return yield* Effect.die(
      `job never exited: ${readFileSync(join(handle.directory, "err"), "utf8")}; pid=${
        existsSync(join(handle.directory, "pid")) ? readFileSync(join(handle.directory, "pid"), "utf8") : "missing"
      }`
    )
  })

describe("retained directory process conformance", () => {
  const replay = (replayLaunch: true | "idempotentMkdir") =>
    withPlatform(Effect.gen(function*() {
      const f = yield* fixture({ replayLaunch })
      const job = Sandbox.job(f.provider, f.options)
      const handle = yield* job.start(undefined, f.key)
      yield* Effect.callback<void>((resume) => {
        const ready = () => {
          if (existsSync(f.replayed)) resume(Effect.void)
        }
        const watcher = watch(f.root, ready)
        watcher.once("error", (error) => resume(Effect.die(error)))
        ready()
        return Effect.sync(() => watcher.close())
      })
      const end = yield* exited(job, handle, f.key)
      expect(readFileSync(join(f.checkout, "starts"), "utf8")).toBe("worker")
      const launches = readFileSync(join(handle.directory, "launches"), "utf8").trim().split("\n")
      expect(launches).toHaveLength(2)
      expect(new Set(launches).size).toBe(2)
      for (const pid of launches) expect(pid).toMatch(/^\d+$/)
      const owner = readFileSync(join(handle.directory, "worker", "owner"), "utf8").trim()
      expect(launches).toContain(owner)
      expect(readFileSync(join(handle.directory, "pid"), "utf8").trim()).toBe(owner)
      expect(readFileSync(join(handle.directory, "launch.err"), "utf8")).toBe("")
      expect(yield* job.collect(handle, f.key, end)).toMatchObject({
        stdout: "stdout",
        stderr: "stderr",
        exitCode: 7,
        work: { _tag: "Changed" }
      })
    }))
  it.live("a redelivered detached launch runs once and preserves its output", () => replay(true))
  it.live("a redelivered detached launch runs once even if both mkdir calls report success", () =>
    replay("idempotentMkdir"))
  it.live("a detached launch that starts after 210 of the launcher's polls still starts once", () =>
    withPlatform(Effect.gen(function*() {
      const f = yield* fixture({ delayLaunch: true })
      const job = Sandbox.job(f.provider, f.options)
      const handle = yield* job.start(undefined, f.key)
      expect(yield* exited(job, handle, f.key)).toEqual({ _tag: "Exited", exitCode: 7 })
      expect(readFileSync(join(f.checkout, "starts"), "utf8")).toBe("worker")
      expect(readFileSync(join(handle.directory, "launches"), "utf8").trim().split("\n")).toHaveLength(1)
      expect(readFileSync(join(handle.directory, "launch.err"), "utf8")).toBe("")
    })))
  it.live("a cancel tombstone ends a start whose launch has not begun, and nothing runs", () =>
    withPlatform(Effect.gen(function*() {
      const f = yield* fixture({ delayLaunch: true })
      const job = Sandbox.job(f.provider, f.options)
      const starting = yield* Effect.forkChild(Effect.exit(job.start(undefined, f.key)))
      const polls = join(f.root, "polls")
      for (let i = 0; i < 2000 && !(existsSync(polls) && readFileSync(polls).length >= 20); i++) {
        yield* Effect.sleep("5 millis")
      }
      writeFileSync(join(f.directory, "cancelled"), "")
      expect(Exit.isFailure(yield* Fiber.join(starting))).toBe(true)
      expect(readFileSync(polls).length).toBeLessThan(210)
      expect(existsSync(join(f.directory, "worker"))).toBe(true)
      expect(existsSync(join(f.directory, "pid"))).toBe(false)
      expect(existsSync(join(f.checkout, "starts"))).toBe(false)
    })))
  it.live("a concurrent start that finds the owner gone after its worker launched returns the handle", () =>
    withPlatform(Effect.gen(function*() {
      const f = yield* fixture({ ownerExitRace: true })
      const job = Sandbox.job(f.provider, f.options)
      const handles = yield* Effect.all([job.start(undefined, f.key), job.start(undefined, f.key)], {
        concurrency: "unbounded"
      })
      expect(handles[0]).toEqual(handles[1])
      expect(existsSync(join(f.root, "owner-read"))).toBe(true)
      expect(yield* exited(job, handles[0]!, f.key)).toEqual({ _tag: "Exited", exitCode: 7 })
      expect(readFileSync(join(f.checkout, "starts"), "utf8")).toBe("worker")
      expect(readFileSync(join(handles[0]!.directory, "launches"), "utf8").trim().split("\n")).toHaveLength(1)
    })))
  it.live("concurrent starts launch once, survive their scopes, and replay collected work after destruction", () =>
    withPlatform(Effect.gen(function*() {
      const f = yield* fixture()
      const job = Sandbox.job(f.provider, f.options)
      const handles = yield* Effect.all([job.start(undefined, f.key), job.start(undefined, f.key)], {
        concurrency: "unbounded"
      })
      expect(handles[0]).toEqual(handles[1])
      const handle = handles[0]!
      const end = yield* exited(job, handle, f.key)
      expect(end.exitCode).toBe(7)
      expect(readFileSync(join(f.checkout, "starts"), "utf8")).toBe("worker")
      expect(new Uint8Array(readFileSync(join(f.checkout, "binary.dat")))).toEqual(new Uint8Array([0, 255, 0, 1]))
      const durableDir = join(f.root, "receipts")
      const result = yield* job.collect(handle, f.key, end).pipe(
        Effect.provide(KeyValueStore.layerFileSystem(durableDir))
      )
      expect(result).toMatchObject({ stdout: "stdout", stderr: "stderr", exitCode: 7, work: { _tag: "Changed" } })
      expect(result.work._tag === "Changed" && result.work.patch).toContain("new.txt")
      expect(existsSync(handle.workdir)).toBe(false)
      const recovered = Sandbox.job(f.provider, f.options)
      // Reconstruct the filesystem store after the machine has gone.
      expect(
        yield* recovered.collect(handle, f.key, end).pipe(Effect.provide(KeyValueStore.layerFileSystem(durableDir)))
      ).toEqual(result)
      expect(yield* recovered.status(handle, f.key)).toEqual({ _tag: "Lost" })
    })))
  it.live("cancel tombstones and ends the detached group; repeated cancellation is safe", () =>
    withPlatform(Effect.gen(function*() {
      const f = yield* fixture()
      const job = Sandbox.job(f.provider, {
        ...f.options,
        command: "sleep 30 & echo $! > nested.pid; echo started > started; wait"
      })
      const handle = yield* job.start(undefined, f.key)
      for (let i = 0; i < 100 && !existsSync(join(handle.directory, "pid")); i++) yield* Effect.sleep("10 millis")
      yield* Effect.sleep("2500 millis")
      expect(yield* job.status(handle, f.key)).toEqual({ _tag: "Running" })
      const pid = Number(readFileSync(join(handle.directory, "pid"), "utf8"))
      for (let i = 0; i < 100 && !existsSync(join(f.checkout, "nested.pid")); i++) yield* Effect.sleep("10 millis")
      const nested = Number(readFileSync(join(f.checkout, "nested.pid"), "utf8"))
      yield* job.cancel(handle, f.key)
      expect(existsSync(join(handle.directory, "cancelled"))).toBe(true)
      expect(() => process.kill(pid, 0)).toThrow()
      expect(() => process.kill(nested, 0)).toThrow()
      yield* job.cancel(handle, f.key)
      expect(yield* job.status(handle, f.key)).toEqual({ _tag: "Lost" })
    })))
  it.live("a repeated successful job mkdir cannot replace a live launcher", () =>
    withPlatform(Effect.gen(function*() {
      const f = yield* fixture({ idempotentJobMkdir: true })
      const { ready, release, provider } = gate(f.provider, f.root)
      const job = Sandbox.job(provider, f.options)
      const starting = yield* Effect.forkChild(job.start(undefined, f.key))
      yield* waitFor(ready)
      const owner = join(f.directory, "owner")
      const first = readFileSync(owner, "utf8")
      const handle = yield* job.start(undefined, f.key).pipe(
        Effect.ensuring(Effect.sync(() => writeFileSync(release, "")))
      )
      expect(readFileSync(owner, "utf8")).toBe(first)
      expect(yield* Fiber.join(starting)).toEqual(handle)
      expect(yield* exited(job, handle, f.key)).toMatchObject({ exitCode: 7 })
      expect(readFileSync(join(f.checkout, "starts"), "utf8")).toBe("worker")
      // A completed job still owns its directory even without the launcher pid.
      rmSync(owner)
      expect(yield* job.start(undefined, f.key)).toEqual(handle)
      expect(existsSync(owner)).toBe(false)
      expect(readFileSync(join(f.directory, "launches"), "utf8").trim().split("\n")).toHaveLength(1)
    })))
  it.live("a cancelled mkdir winner cannot launch work after a concurrent start observes it", () =>
    withPlatform(Effect.gen(function*() {
      const f = yield* fixture()
      const worked = join(f.root, "worked")
      const { ready, release, provider: gated } = gate(f.provider, f.root)
      const job = Sandbox.job(gated, { ...f.options, command: `touch ${CommandLine.quote(worked)}` })
      const starting = yield* Effect.forkChild(Effect.exit(job.start(undefined, f.key)))
      yield* waitFor(ready)
      const handle = yield* job.start(undefined, f.key)
      expect(yield* job.status(handle, f.key)).toEqual({ _tag: "Lost" })
      yield* job.cancel(handle, f.key)
      writeFileSync(release, "")
      const delayed = yield* Fiber.join(starting)
      expect(Exit.isFailure(delayed)).toBe(true)
      expect(existsSync(worked)).toBe(false)
    })))
  it.live("a start that fails before launching leaves nothing behind, so a retry with the key launches", () =>
    withPlatform(Effect.gen(function*() {
      const f = yield* fixture()
      const job = Sandbox.job(f.provider, { ...f.options, capture: { ...f.options.capture, base: "retry-base" } })
      const failed = yield* typedFailure(job.start(undefined, f.key))
      expect(failed).toMatchObject({ code: "spawn_error" })
      expect(existsSync(f.directory)).toBe(false)
      execFileSync("git", ["tag", "retry-base"], { cwd: f.checkout })
      const handle = yield* job.start(undefined, f.key)
      expect(yield* exited(job, handle, f.key)).toEqual({ _tag: "Exited", exitCode: 7 })
      expect(readFileSync(join(f.checkout, "starts"), "utf8")).toBe("worker")
    })))
  it.live("waits for a live legacy owner to publish its key and recovers a dead owner's missing key", () =>
    withPlatform(Effect.gen(function*() {
      const f = yield* fixture()
      const job = Sandbox.job(f.provider, f.options)
      const directory = join(f.options.jobDirectory, legacySessionSlug(f.key))
      mkdirSync(directory, { recursive: true })
      writeFileSync(join(directory, "owner"), String(process.pid))
      const waiting = yield* Effect.forkChild(Effect.flip(job.start(undefined, f.key)))
      yield* Effect.sleep("100 millis")
      expect(waiting.pollUnsafe()).toBeUndefined()
      writeFileSync(join(directory, "key"), "another key")
      expect(yield* Fiber.join(waiting)).toMatchObject({ code: "unknown" })
      rmSync(join(directory, "key"))
      const dead = spawnSync("sh", ["-c", "echo $$"], { encoding: "utf8" }).stdout.trim()
      writeFileSync(join(directory, "owner"), dead)
      const handle = yield* job.start(undefined, f.key)
      expect(handle.directory).toBe(directory)
      expect(yield* exited(job, handle, f.key)).toMatchObject({ exitCode: 7 })
      expect(readFileSync(join(f.checkout, "starts"), "utf8")).toBe("worker")
    })))

  it.live("a start takes over a directory whose launcher died before launching", () =>
    withPlatform(Effect.gen(function*() {
      const f = yield* fixture()
      const { ready, provider: gated } = gate(f.provider, f.root)
      const job = Sandbox.job(gated, f.options)
      const starting = yield* Effect.forkChild(Effect.exit(job.start(undefined, f.key)))
      yield* waitFor(ready)
      process.kill(Number(readFileSync(join(f.directory, "owner"), "utf8")), "SIGKILL")
      expect(Exit.isFailure(yield* Fiber.join(starting))).toBe(true)
      const handle = yield* job.start(undefined, f.key)
      expect(yield* exited(job, handle, f.key)).toEqual({ _tag: "Exited", exitCode: 7 })
      expect(readFileSync(join(f.checkout, "starts"), "utf8")).toBe("worker")
      expect(readFileSync(join(f.directory, "launches"), "utf8").trim().split("\n")).toHaveLength(1)
    })))
  it.live("without setsid the shipped launcher uses job control, or refuses and leaves nothing behind", () =>
    withPlatform(Effect.gen(function*() {
      const f = yield* fixture({ withoutSetsid: true })
      const job = Sandbox.job(f.provider, f.options)
      // Whether this host's /bin/sh gives a background job a process group of
      // its own without a terminal: bash, macOS's /bin/sh, does; dash does not.
      const jobControl =
        spawnSync("/bin/sh", ["-c", "(set -m 2>/dev/null; /bin/sh -c 'kill -0 -$$ && echo yes' & wait)"], {
          encoding: "utf8"
        }).stdout.trim() === "yes"
      if (jobControl) {
        const handle = yield* job.start(undefined, f.key)
        expect(yield* exited(job, handle, f.key)).toEqual({ _tag: "Exited", exitCode: 7 })
        expect(yield* job.collect(handle, f.key, { _tag: "Exited", exitCode: 7 })).toMatchObject({ stdout: "stdout" })
      } else {
        const failed = yield* typedFailure(job.start(undefined, f.key))
        expect(String(failed)).toContain("the worker leads no process group")
        expect(existsSync(f.directory)).toBe(false)
        expect(existsSync(join(f.checkout, "starts"))).toBe(false)
      }
    })))
  it.live("does not mistake a transport failure for Lost", () =>
    withPlatform(Effect.gen(function*() {
      const f = yield* fixture()
      const failing = {
        ...f.provider,
        attach: () => Effect.fail(new ProviderError({ code: "unavailable", message: "connection reset" }))
      }
      const job = Sandbox.job(failing, f.options)
      const handle = yield* job.start(undefined, f.key)
      const status = yield* Effect.exit(job.status(handle, f.key))
      expect(Exit.isFailure(status)).toBe(true)
      if (Exit.isFailure(status)) expect(String(status.cause)).toContain("connection reset")
      yield* f.provider.destroy!(handle)
    })))
})

// Unit transport fixtures isolate author validation and error propagation. Real
// process, filesystem, group, and crash behavior is exercised above and by the
// guarded microVM suite; these failures cannot be injected into a real network
// deterministically without changing its transport implementation.
const scriptFixture = () => {
  const state = {
    status: "Running",
    code: 0,
    key: "job#g1",
    missingKey: false,
    readFailure: false,
    destroys: 0,
    destroyFailure: false,
    acquires: 0,
    attachFailure: undefined as ProviderError | undefined,
    reads: new Map<string, string>(),
    commands: [] as string[]
  }
  const session: import("../src/Sandbox/Session.ts").Session = {
    id: state.key,
    remoteId: "machine",
    workdir: "/checkout",
    spawn: (command) => {
      state.commands.push(command)
      const stdout = command.startsWith("if test -f") ? state.status : ""
      return Effect.succeed({
        stdout: Stream.make(new TextEncoder().encode(stdout)),
        stderr: Stream.make(new TextEncoder().encode("remote error")),
        exitCode: Effect.succeed(command.startsWith("test -d ") ? 1 : state.code)
      })
    },
    writeFile: () => Effect.void,
    readFile: (path) => {
      if (state.readFailure) return Effect.fail(new ProviderError({ code: "unavailable", message: "read failed" }))
      if (path.endsWith("/key")) {
        return state.missingKey
          ? Effect.fail(new ProviderError({ code: "not_found", message: "initializing" }))
          : Effect.succeed(new TextEncoder().encode(state.key))
      }
      const suffix = path.split("/").at(-1)!
      const value = state.reads.get(suffix) ??
        ({ out: "out", err: "err", exit: "0", base: "abc" } as Record<string, string>)[suffix]
      return value === undefined
        ? Effect.fail(new ProviderError({ code: "not_found", message: "missing" }))
        : Effect.succeed(new TextEncoder().encode(value))
    }
  }
  const provider: Sandbox.Provider = {
    retained: true,
    acquire: () => {
      state.acquires++
      return Effect.succeed(session)
    },
    attach: () => state.attachFailure ? Effect.fail(state.attachFailure) : Effect.succeed(session),
    destroy: () => {
      state.destroys++
      return state.destroyFailure
        ? Effect.fail(new ProviderError({ code: "unavailable", message: "destroy failed" }))
        : Effect.void
    }
  }
  const job = Sandbox.job(provider, {
    command: () => "true",
    files: () => ({ "brief.txt": new Uint8Array([1, 2, 3]) })
  })
  return { state, provider, job }
}
const typedFailure = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.flip(effect)

describe("retained job validation and failures", () => {
  it.each(["relative", "/a/../b", "/a\0b", "/tmp/.smthrs-sbx", "/tmp/.smthrs-sbx/jobs"])(
    "refuses unsafe root %s",
    (root) => {
      const f = scriptFixture()
      expect(() => Sandbox.job(f.provider, { command: "true", jobDirectory: root })).toThrow(/jobDirectory/)
      expect(f.state.acquires).toBe(0)
    }
  )
  it.effect("rejects bad keys and reserved files before acquiring", () =>
    Effect.gen(function*() {
      const f = scriptFixture()
      expect(yield* typedFailure(f.job.start(undefined, " "))).toMatchObject({
        code: "spawn_error",
        message: "sandbox-job: key must not be empty"
      })
      for (const path of ["", "../escape", "/var/lib/smthrs-jobs/metadata", "nul\0file"]) {
        const job = Sandbox.job(f.provider, { command: "true", files: { [path]: new Uint8Array() } })
        expect(yield* typedFailure(job.start(undefined, f.state.key))).toMatchObject({
          code: "spawn_error",
          message: "sandbox-job: file paths cannot escape the checkout or overwrite job metadata"
        })
      }
      expect(f.state.acquires).toBe(0)
    }))
  it.effect("refuses captured metadata and launcher failures", () =>
    Effect.gen(function*() {
      const f = scriptFixture()
      const overlap = Sandbox.job(f.provider, { command: "true", jobDirectory: "/checkout/jobs" })
      expect(yield* typedFailure(overlap.start(undefined, f.state.key))).toMatchObject({
        code: "spawn_error",
        message: "sandbox-job: job directory must be outside the captured checkout"
      })
      f.state.code = 125
      expect(yield* typedFailure(f.job.start(undefined, f.state.key))).toMatchObject({
        code: "spawn_error",
        message: "sandbox-job: launcher failed (125): remote error"
      })
    }))
  it.effect("duplicate initialization with no key file still returns a handle", () =>
    Effect.gen(function*() {
      const f = scriptFixture()
      f.state.missingKey = true
      const handle = yield* f.job.start(undefined, f.state.key)
      expect(handle.id).toBe(f.state.key)
    }))
  it.effect("preserves read errors and refuses another directory owner", () =>
    Effect.gen(function*() {
      const f = scriptFixture()
      f.state.readFailure = true
      expect(yield* typedFailure(f.job.start(undefined, f.state.key))).toMatchObject({
        code: "unavailable",
        message: "read failed"
      })
      f.state.readFailure = false
      expect(yield* typedFailure(f.job.start(undefined, "other#g1"))).toMatchObject({
        code: "unknown",
        message: "sandbox-job: job directory belongs to another key"
      })
    }))
  it.effect("status reports all outcomes and distinguishes corrupt records from command failures", () =>
    Effect.gen(function*() {
      const f = scriptFixture()
      const handle = yield* f.job.start(undefined, f.state.key)
      for (
        const [status, result] of [["Running", { _tag: "Running" }], ["Lost", { _tag: "Lost" }], ["Exited 17", {
          _tag: "Exited",
          exitCode: 17
        }]] as const
      ) {
        f.state.status = status
        expect(yield* f.job.status(handle, f.state.key)).toEqual(result)
      }
      f.state.status = "Exited invalid"
      expect(yield* typedFailure(f.job.status(handle, f.state.key))).toMatchObject({
        code: "unknown",
        message: "sandbox-job: invalid job status"
      })
      f.state.status = "Running"
      f.state.code = 9
      expect(yield* typedFailure(f.job.status(handle, f.state.key))).toMatchObject({
        code: "unavailable",
        message: "sandbox-job: status failed: remote error"
      })
    }))
  for (const operation of ["status", "cancel", "collect"] as const) {
    for (const mismatch of ["key", "id", "directory"] as const) {
      it.effect(`${operation} refuses a mismatched ${mismatch} before accessing the job`, () =>
        Effect.gen(function*() {
          const f = scriptFixture()
          const handle = yield* f.job.start(undefined, f.state.key)
          const key = mismatch === "key" ? "other#g1" : f.state.key
          const foreign = mismatch === "id"
            ? { ...handle, id: "other#g1" }
            : mismatch === "directory"
            ? { ...handle, directory: `/var/lib/smthrs-jobs/${sessionSlug("other#g1")}` }
            : handle
          const commandsBefore = f.state.commands.length
          const result: Effect.Effect<unknown, ProviderError | Sandbox.CaptureError, KeyValueStore.KeyValueStore> =
            operation === "collect"
              ? f.job.collect(foreign, key, { _tag: "Exited", exitCode: 0 })
              : f.job[operation](foreign, key)
          expect(yield* typedFailure(result)).toMatchObject({
            code: "unknown",
            message: "sandbox-job: job key or directory differs from handle"
          })
          expect(f.state.commands).toHaveLength(commandsBefore)
          expect(f.state.destroys).toBe(0)
        }).pipe(Effect.provide(KeyValueStore.layerMemory)))
    }
  }
  it.effect("collect persists before failing destroy and replays without reading a missing machine", () =>
    Effect.gen(function*() {
      const f = scriptFixture()
      const handle = yield* f.job.start(undefined, f.state.key)
      f.state.destroyFailure = true
      expect(yield* typedFailure(f.job.collect(handle, f.state.key, { _tag: "Exited", exitCode: 0 }))).toMatchObject({
        code: "unavailable",
        message: "destroy failed"
      })
      f.state.destroyFailure = false
      f.state.attachFailure = new ProviderError({ code: "not_found", message: "machine gone" })
      expect(yield* f.job.collect(handle, f.state.key, { _tag: "Exited", exitCode: 0 })).toMatchObject({
        stdout: "out",
        stderr: "err",
        exitCode: 0
      })
      expect(f.state.destroys).toBe(2)
    }).pipe(Effect.provide(KeyValueStore.layerMemory)))
  it.effect("collect refuses corrupt exits and receipts", () =>
    Effect.gen(function*() {
      const f = scriptFixture()
      const handle = yield* f.job.start(undefined, f.state.key)
      f.state.reads.set("exit", "wrong")
      expect(yield* typedFailure(f.job.collect(handle, f.state.key, { _tag: "Exited", exitCode: 0 }))).toMatchObject({
        code: "unknown",
        message: "sandbox-job: invalid exit record"
      })
      const store = yield* KeyValueStore.KeyValueStore
      yield* store.set(`@smthrs/sandbox/job/collected/${encodeURIComponent(f.state.key)}`, "bad json")
      expect(yield* typedFailure(f.job.collect(handle, f.state.key, { _tag: "Exited", exitCode: 0 }))).toMatchObject({
        code: "unknown",
        message: "sandbox-job: invalid collected receipt"
      })
      expect(f.state.destroys).toBe(0)
    }).pipe(Effect.provide(KeyValueStore.layerMemory)))
  it.effect("receipt read and write failures preserve the machine", () =>
    Effect.gen(function*() {
      const f = scriptFixture()
      const handle = yield* f.job.start(undefined, f.state.key)
      const store = yield* KeyValueStore.KeyValueStore
      const error = new KeyValueStore.KeyValueStoreError({ method: "get", message: "store down" })
      const noRead = { ...store, get: () => Effect.fail(error) }
      expect(
        yield* typedFailure(
          f.job.collect(handle, f.state.key, { _tag: "Exited", exitCode: 0 }).pipe(
            Effect.provideService(KeyValueStore.KeyValueStore, noRead)
          )
        )
      ).toMatchObject({ code: "unavailable" })
      const noWrite = { ...store, set: () => Effect.fail(error) }
      expect(
        yield* typedFailure(
          f.job.collect(handle, f.state.key, { _tag: "Exited", exitCode: 0 }).pipe(
            Effect.provideService(KeyValueStore.KeyValueStore, noWrite)
          )
        )
      ).toMatchObject({ code: "unavailable" })
      expect(f.state.destroys).toBe(0)
    }).pipe(Effect.provide(KeyValueStore.layerMemory)))
  it.effect("cancel refuses transport and shell failures without destroying unconfirmed work", () =>
    Effect.gen(function*() {
      const f = scriptFixture()
      const handle = yield* f.job.start(undefined, f.state.key)
      f.state.attachFailure = new ProviderError({ code: "unavailable", message: "uncertain" })
      expect(yield* typedFailure(f.job.cancel(handle, f.state.key))).toMatchObject({
        code: "unavailable",
        message: "uncertain"
      })
      expect(f.state.destroys).toBe(0)
      f.state.attachFailure = undefined
      f.state.code = 125
      expect(yield* typedFailure(f.job.cancel(handle, f.state.key))).toMatchObject({
        code: "unavailable",
        message: "sandbox-job: cancel failed: remote error"
      })
      expect(f.state.destroys).toBe(0)
      f.state.attachFailure = new ProviderError({ code: "not_found", message: "gone" })
      yield* f.job.cancel(handle, f.state.key)
      expect(f.state.destroys).toBe(1)
    }))
})

describe("retained directory identity", () => {
  it.live("refuses a foreign machine handle without removing the owned directory", () =>
    withPlatform(Effect.gen(function*() {
      const f = yield* fixture()
      const session = yield* Effect.scoped(f.provider.acquire(f.key))
      const wrong = { id: session.id, remoteId: "/foreign" }
      expect(yield* typedFailure(Effect.scoped(f.provider.attach!(wrong)))).toMatchObject({ code: "spawn_error" })
      expect(yield* typedFailure(f.provider.destroy!(wrong))).toMatchObject({ code: "spawn_error" })
      expect(existsSync(session.workdir)).toBe(true)
      yield* f.provider.destroy!(session)
    })))
})
