/** Reading the machine's processes: the formats, and the real tables of this machine. */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as PlatformError from "effect/PlatformError"
import * as ChildProcess from "effect/process/ChildProcess"
import { ChildProcessSpawner, make as makeSpawner } from "effect/process/ChildProcessSpawner"
import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { tableFor } from "../src/ProcessProgress.ts"

const denied = (method: string) => PlatformError.systemError({ _tag: "PermissionDenied", module: "test", method })

const onNode = <A, E, R>(work: Effect.Effect<A, E, R>): Promise<A> =>
  Effect.runPromise(Effect.provide(work, NodeServices.layer) as Effect.Effect<A, E>)

describe.each(["linux", "darwin"])("the table read the way %s reads it", (host) => {
  it.skipIf(host === "linux" && process.platform !== "linux")(
    "finds a running process under its parent, and stops it",
    async () => {
      const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" })
      const ended = new Promise((resolve) => child.once("exit", resolve))
      try {
        const table = tableFor(host)
        const entries = await onNode(table.read)
        if (process.platform === "win32") {
          // No Unix process table means no authority to kill the child.
          expect(entries?.find((entry) => entry.pid === child.pid)).toBeUndefined()
          await onNode(table.stop([child.pid as number], process.pid))
          expect(child.exitCode).toBeNull()
          expect(child.signalCode).toBeNull()
          return
        }
        expect(entries?.find((entry) => entry.pid === child.pid)?.parent).toBe(process.pid)
        await onNode(table.stop([child.pid as number], process.pid))
        await ended
        expect(child.signalCode).toBe("SIGKILL")
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill()
        await ended
      }
    }
  )

  it("skips the root and a missing process at the final ancestry check", async () => {
    const commands: Array<string> = []
    const recorder = Layer.succeed(
      ChildProcessSpawner,
      makeSpawner((command) => {
        if (command._tag === "StandardCommand") commands.push(command.command)
        return Effect.fail(denied("spawn"))
      })
    )
    await onNode(tableFor(host).stop([process.pid, 2_147_483_647], process.pid).pipe(Effect.provide(recorder)))
    expect(commands).toEqual(host === "linux" ? [] : ["ps"])
  })

  it("does nothing when asked to stop nothing", async () => {
    await onNode(tableFor(host).stop([], process.pid))
  })
})

it("refuses to signal a real child when procfs can no longer confirm the sampled ancestry", async () => {
  const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"] })
  const ended = new Promise((resolve) => child.once("exit", resolve))
  try {
    const root = process.pid
    const middle = 2_147_483_646
    const leaf = child.pid!
    const rows = [
      { pid: root, parent: 0, started: 1 },
      { pid: middle, parent: root, started: 2 },
      { pid: leaf, parent: middle, started: 3 }
    ]
    const table = tableFor("linux")
    // An inconsistent procfs snapshot: the sampled lineage is stale before the final check.
    const live = new Map(rows.map((row) => [row.pid, { ...row }]))
    const fs = FileSystem.layerNoop({
      readDirectory: () => Effect.succeed(rows.map((row) => String(row.pid))),
      readFileString: (path: string) => {
        const row = live.get(Number(path.split("/")[2]))
        return Effect.succeed(
          row === undefined ? "" : `${row.pid} (test) S ${row.parent} ${Array(17).fill("0").join(" ")} ${row.started}`
        )
      }
    })
    const sampled = await onNode(table.read.pipe(Effect.provide(fs)))
    expect(sampled).toHaveLength(3)
    for (const kind of ["gone", "reused root", "gone leaf", "reused leaf", "moved", "cycle", "outside", "unsampled"]) {
      for (const row of rows) live.set(row.pid, { ...row })
      if (kind === "gone") live.delete(middle)
      if (kind === "gone leaf") live.delete(leaf)
      if (kind === "reused root") live.get(root)!.started++
      if (kind === "reused leaf") live.get(leaf)!.started++
      if (kind === "moved") {
        live.get(leaf)!.parent = root
        // The shell can still enumerate this PID after its old ancestry ceased to be valid.
        if (process.platform === "darwin" || listsChildren) {
          const current = await onNode(table.under!(leaf).pipe(Effect.provide(fs)))
          expect(current?.find((entry) => entry.pid === leaf)?.parent).toBe(root)
        }
      }
      if (kind === "cycle") live.get(middle)!.parent = middle
      if (kind === "outside") live.get(middle)!.parent = 0
      const observed = kind === "unsampled" ? sampled?.filter((entry) => entry.pid !== middle) : sampled
      await onNode(table.stop([leaf], root, observed).pipe(Effect.provide(fs)))
      expect(process.kill(leaf, 0), kind).toBe(true)
    }
    // A PID can briefly survive a fatal signal. Require the worker to exit normally on EOF too.
    child.stdin.end()
    expect(await ended).toBe(0)
  } finally {
    child.kill()
    await ended
  }
})

it("leaves a live child alone when its sampled start time differs", async () => {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" })
  const ended = new Promise((resolve) => child.once("exit", resolve))
  try {
    const pid = child.pid!
    await onNode(tableFor("linux").stop([pid], process.pid, [{ pid, parent: process.pid, cpuMs: 0, started: -1 }]))
    expect(process.kill(pid, 0)).toBe(true)
  } finally {
    child.kill()
    await ended
  }
})

describe.skipIf(process.platform !== "linux")("the table of Linux where no program reads it in one go", () => {
  const noPrograms = Layer.succeed(ChildProcessSpawner, makeSpawner(() => Effect.fail(denied("spawn"))))
  /** Every program started prints nothing and passes. */
  const silent = Layer.effect(
    ChildProcessSpawner,
    Effect.gen(function*() {
      const real = yield* ChildProcessSpawner
      return makeSpawner(() => real.spawn(ChildProcess.make("true", [])))
    })
  )

  it.each([["cannot be started", noPrograms], ["prints nothing", silent]])(
    "is read file by file when the program %s",
    async (_what, programs) => {
      const child = spawn("sleep", ["60"], { stdio: "ignore" })
      const entries = await onNode(tableFor("linux").read.pipe(Effect.provide(programs)))
      child.kill("SIGKILL")
      expect(entries?.find((entry) => entry.pid === child.pid)?.parent).toBe(process.pid)
    }
  )
})

/** Whether this machine's kernel lists the processes each thread started. */
const listsChildren = existsSync(`/proc/${process.pid}/task/${process.pid}/children`)

describe("the processes under one process", () => {
  it.skipIf(process.platform === "win32")("distinguishes a vanished root from an unreadable process tree", async () => {
    const under = tableFor("linux").under!
    expect(await onNode(under(2_147_483_647))).toEqual([])
  })

  it.skipIf(!listsChildren)(
    "are read by walking down from it, and no other process of the machine with them",
    async () => {
      // A shell that starts a process and waits for it: two processes, one under the other.
      const child = spawn("sh", ["-c", "sleep 60 & wait"], { stdio: "ignore" })
      const under = tableFor("linux").under as NonNullable<ReturnType<typeof tableFor>["under"]>
      let entries = await onNode(under(child.pid as number))
      // The shell may be read before it has started its process.
      for (let tries = 0; tries < 50 && entries?.length !== 2; tries += 1) {
        await new Promise((resolve) => setTimeout(resolve, 100))
        entries = await onNode(under(child.pid as number))
      }
      expect(entries?.map((entry) => entry.parent)).toEqual([process.pid, child.pid])
      expect(entries?.[0]?.pid).toBe(child.pid)
      const started = entries?.[1]?.pid as number
      const ended = new Promise((resolve) => child.once("exit", resolve))
      // Revalidate the complete chain from this test through the shell to its sleeping child.
      const table = tableFor("linux")
      const observed = await onNode(table.read)
      expect(observed?.some((entry) => entry.pid === process.pid)).toBe(true)
      await onNode(table.stop([started], process.pid, observed))
      await ended
      // A process that is gone has nothing under it, and that is an answer.
      expect(await onNode(under(child.pid as number))).toEqual([])
    }
  )

  it("cannot be read alone where no shell can be started, and no system but Linux has a reader for them", async () => {
    const noPrograms = Layer.succeed(ChildProcessSpawner, makeSpawner(() => Effect.fail(denied("spawn"))))
    const under = tableFor("linux").under as NonNullable<ReturnType<typeof tableFor>["under"]>
    expect(await onNode(under(process.pid).pipe(Effect.provide(noPrograms)))).toBeUndefined()
    expect(tableFor("darwin").under).toBeUndefined()
  })
})

describe("a table that cannot be read", () => {
  const noPrograms = Layer.succeed(ChildProcessSpawner, makeSpawner(() => Effect.fail(denied("spawn"))))

  it("is no table on Linux when /proc cannot be listed, by a program or file by file", async () => {
    const noProc = FileSystem.layerNoop({ readDirectory: () => Effect.fail(denied("readDirectory")) })
    const unreadable = Layer.merge(noProc, noPrograms)
    expect(await onNode(tableFor("linux").read.pipe(Effect.provide(unreadable)))).toBeUndefined()
  })

  it("leaves out a process that ends while it is read", async () => {
    const vanishing = FileSystem.layerNoop({
      readDirectory: () => Effect.succeed(["1", "self"]),
      readFileString: () => Effect.fail(denied("readFileString"))
    })
    const byFile = Layer.merge(vanishing, noPrograms)
    expect(await onNode(tableFor("linux").read.pipe(Effect.provide(byFile)))).toEqual([])
  })

  it("is no table when ps fails", async () => {
    const failing = Layer.effect(
      ChildProcessSpawner,
      Effect.gen(function*() {
        const real = yield* ChildProcessSpawner
        return makeSpawner(() => real.spawn(ChildProcess.make("sh", ["-c", "exit 1"])))
      })
    )
    expect(await onNode(tableFor("darwin").read.pipe(Effect.provide(failing)))).toBeUndefined()
  })

  it("is no table when ps cannot be started", async () => {
    const noPrograms = Layer.succeed(ChildProcessSpawner, makeSpawner(() => Effect.fail(denied("spawn"))))
    expect(await onNode(tableFor("darwin").read.pipe(Effect.provide(noPrograms)))).toBeUndefined()
  })
})
