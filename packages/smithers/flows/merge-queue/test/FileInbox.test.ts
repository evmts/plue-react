import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as ManagedRuntime from "effect/ManagedRuntime"
import * as PlatformError from "effect/PlatformError"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import type { Config } from "../src/index.ts"
import { Driver, empty, FileInbox, Inbox } from "../src/index.ts"
import { makeWorld } from "./support/World.ts"

const directory = mkdtempSync(join(tmpdir(), "merge-queue-inbox-"))
afterAll(() => rmSync(directory, { recursive: true, force: true }))

let files = 0
const fresh = (): string => join(directory, `inbox-${files++}.jsonl`)

const withInbox = <A, E>(path: string, effect: Effect.Effect<A, E, Inbox | FileSystem.FileSystem>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(Layer.provideMerge(FileInbox.layer({ path, poll: "5 millis" }), NodeFileSystem.layer))
    )
  )

const since = (path: string, cursor: number) => withInbox(path, Effect.flatMap(Inbox, (inbox) => inbox.since(cursor)))

describe("the inbox as a file", () => {
  it("is empty before anything was handed in", async () => {
    expect(await since(fresh(), 0)).toEqual([])
  })

  it("returns the letters after the cursor, in the order they were appended", async () => {
    const path = fresh()
    await withInbox(
      path,
      Effect.gen(function*() {
        yield* FileInbox.append(path, { _tag: "enqueue", id: 7, priority: 2 })
        yield* FileInbox.append(path, { _tag: "withdraw", id: 7 })
        yield* FileInbox.append(path, { _tag: "close" })
      })
    )
    expect(await since(path, 0)).toEqual([
      { _tag: "event", event: { _tag: "enqueue", id: 7, priority: 2 } },
      { _tag: "event", event: { _tag: "withdraw", id: 7 } },
      { _tag: "close" }
    ])
    expect(await since(path, 2)).toEqual([{ _tag: "close" }])
    expect(await since(path, 3)).toEqual([])
  })

  it("passes over a line that is not a letter and still counts it", async () => {
    const path = fresh()
    writeFileSync(
      path,
      "not json\n{\"_tag\":\"enqueue\",\"id\":-1,\"priority\":0}\n\n{\"_tag\":\"enqueue\",\"id\":1,\"priority\":0}\n"
    )
    expect(await since(path, 0)).toEqual([
      { _tag: "skip" },
      { _tag: "skip" },
      { _tag: "event", event: { _tag: "enqueue", id: 1, priority: 0 } }
    ])
    expect(FileInbox.letter("{}")).toBeUndefined()
  })

  it("an enqueue line that names a commit registers it before the queue takes the letter", async () => {
    const path = fresh()
    const seen: Array<string> = []
    const layer = Layer.provideMerge(
      FileInbox.layer({
        path,
        poll: "5 millis",
        register: (id, commit) => Effect.sync(() => void seen.push(`${id}=${commit}`))
      }),
      NodeFileSystem.layer
    )
    writeFileSync(
      path,
      "{\"_tag\":\"enqueue\",\"id\":4,\"priority\":1,\"commit\":\"abc\"}\n{\"_tag\":\"enqueue\",\"id\":5,\"priority\":0}\n"
    )
    const letters = await Effect.runPromise(
      Effect.flatMap(Inbox, (inbox) => inbox.since(0)).pipe(Effect.provide(layer))
    )
    expect(letters).toEqual([
      { _tag: "event", event: { _tag: "enqueue", id: 4, priority: 1 } },
      { _tag: "event", event: { _tag: "enqueue", id: 5, priority: 0 } }
    ])
    expect(seen).toEqual(["4=abc"])
  })

  it("hands a change id in once: a later enqueue line for the same id is passed over and registers nothing", async () => {
    const path = fresh()
    const seen: Array<string> = []
    const layer = Layer.provideMerge(
      FileInbox.layer({
        path,
        poll: "5 millis",
        register: (id, commit) => Effect.sync(() => void seen.push(`${id}=${commit}`))
      }),
      NodeFileSystem.layer
    )
    // One inbox for the whole case, as a host has: it remembers which line first enqueued each id.
    const host = ManagedRuntime.make(layer)
    const read = (cursor: number) => host.runPromise(Effect.flatMap(Inbox, (inbox) => inbox.since(cursor)))
    const enqueue = (id: number, commit: string): string => JSON.stringify({ _tag: "enqueue", id, priority: 0, commit })
    const one = { _tag: "event", event: { _tag: "enqueue", id: 1, priority: 0 } }
    const two = { _tag: "event", event: { _tag: "enqueue", id: 2, priority: 0 } }
    const skip = { _tag: "skip" }
    writeFileSync(path, [enqueue(1, "a"), enqueue(1, "b"), "{\"_tag\":\"withdraw\",\"id\":1}"].join("\n") + "\n")
    expect(await read(0)).toEqual([one, skip, { _tag: "event", event: { _tag: "withdraw", id: 1 } }])
    expect(seen).toEqual(["1=a"])
    // Later lines, read from a cursor past the first enqueue: the id is still taken, though the change ended.
    writeFileSync(path, [enqueue(1, "c"), enqueue(2, "d"), enqueue(2, "e")].join("\n") + "\n", { flag: "a" })
    expect(await read(3)).toEqual([skip, two, skip])
    expect(await read(4)).toEqual([two, skip])
    expect(seen).toEqual(["1=a", "2=d", "2=d"])
    // A host that starts over the same file (a fresh service) applies the rule from the whole file.
    expect(await since(path, 3)).toEqual([skip, two, skip])
    // A file that was replaced by a shorter one is read again from its start.
    writeFileSync(path, enqueue(2, "f") + "\n")
    expect(await read(0)).toEqual([two])
    expect(seen.at(-1)).toBe("2=f")
    await host.dispose()
  })

  it("wait returns once a line after the cursor exists", async () => {
    const path = fresh()
    let woke = false
    const waiting = withInbox(path, Effect.flatMap(Inbox, (inbox) => inbox.wait(0))).then(() => (woke = true))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(woke).toBe(false)
    writeFileSync(path, "{\"_tag\":\"close\"}\n")
    await waiting
    expect(woke).toBe(true)
  })

  it("wait keeps polling while the file cannot be read, and returns once it can be", async () => {
    // A file system whose first two reads fail and which then works: nothing here depends on how long a read takes.
    const path = fresh()
    writeFileSync(path, JSON.stringify({ _tag: "close" }) + "\n")
    let reads = 0
    const recovering = Layer.effect(
      FileSystem.FileSystem,
      Effect.map(FileSystem.FileSystem, (real) => ({
        ...real,
        readFileString: (file: string, encoding?: string) =>
          reads++ < 2
            ? Effect.fail(
              PlatformError.systemError({ _tag: "Unknown", module: "FileSystem", method: "readFileString" })
            )
            : real.readFileString(file, encoding)
      }))
    ).pipe(Layer.provide(NodeFileSystem.layer))
    await Effect.runPromise(
      Effect.flatMap(Inbox, (inbox) => inbox.wait(0)).pipe(
        Effect.provide(Layer.provideMerge(FileInbox.layer({ path, poll: "5 millis" }), recovering))
      )
    )
    expect(reads).toBeGreaterThan(2)
  })

  it("reports the file system failing as the inbox being unavailable", async () => {
    const exit = await Effect.runPromiseExit(
      FileInbox.lines(directory).pipe(Effect.provide(NodeFileSystem.layer))
    )
    expect(Exit.isFailure(exit) && String(exit.cause)).toContain("Unavailable")
    const appended = await Effect.runPromiseExit(
      FileInbox.append(join(directory, "missing", "inbox.jsonl"), { _tag: "close" }).pipe(
        Effect.provide(NodeFileSystem.layer)
      )
    )
    expect(Exit.isFailure(appended)).toBe(true)
  })

  it("drives the queue: changes appended to the file land", async () => {
    const config: Config = { required: [1], maxAttempts: 1, maxBatch: 4, maxRuns: 4, window: 3, defaultDuration: 1 }
    const world = makeWorld(config)
    const path = fresh()
    const layer = Layer.merge(
      world.layer,
      Layer.provideMerge(FileInbox.layer({ path, poll: "5 millis" }), NodeFileSystem.layer)
    )
    writeFileSync(
      path,
      "{\"_tag\":\"enqueue\",\"id\":1,\"priority\":0}\ngarbage\n{\"_tag\":\"enqueue\",\"id\":2,\"priority\":0}\n{\"_tag\":\"close\"}\n"
    )
    let position: Driver.Position = { state: empty, cursor: 0, closed: false, ended: [], settled: 0 }
    for (let rounds = 0; rounds < 50; rounds++) {
      const outcome = await Effect.runPromise(Driver.round(config, position).pipe(Effect.provide(layer)))
      position = outcome
      if (outcome.done) break
    }
    expect(position.cursor).toBe(4)
    expect(world.targets.at(-1)!.map((entry) => entry.id)).toEqual([1, 2])
    expect([position.settled, position.state.main]).toEqual([2, []])
  })
})

describe("a line that is still being written", () => {
  const enqueue = (id: number): string => JSON.stringify({ _tag: "enqueue", id, priority: 0 })
  const taken = (id: number) => ({ _tag: "event", event: { _tag: "enqueue", id, priority: 0 } })
  const add = (path: string, text: string | Uint8Array): void => writeFileSync(path, text, { flag: "a" })

  it("is neither taken nor counted until it is whole", async () => {
    const path = fresh()
    const line = enqueue(1)
    add(path, line.slice(0, 12))
    expect(await since(path, 0)).toEqual([])
    add(path, line.slice(12) + "\n")
    expect(await since(path, 0)).toEqual([taken(1)])
  })

  it("does not end a wait", async () => {
    const path = fresh()
    const line = enqueue(1)
    let woke = false
    add(path, line.slice(0, 12))
    const waiting = withInbox(path, Effect.flatMap(Inbox, (inbox) => inbox.wait(0))).then(() => (woke = true))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(woke).toBe(false)
    add(path, line.slice(12) + "\n")
    await waiting
    expect(woke).toBe(true)
  })

  it("is taken without its line break once it is a letter, and is counted once when the break comes", async () => {
    const path = fresh()
    add(path, enqueue(1))
    expect(await since(path, 0)).toEqual([taken(1)])
    add(path, "\n" + enqueue(2) + "\n")
    expect(await since(path, 1)).toEqual([taken(2)])
  })

  it.each([
    ["was cut short", enqueue(1).slice(0, 12), { _tag: "skip" }],
    ["has no line break", enqueue(1), taken(1)]
  ])("never joins the letter appended after it, when it %s", async (_, left, first) => {
    const path = fresh()
    add(path, left)
    await withInbox(path, FileInbox.append(path, { _tag: "enqueue", id: 2, priority: 0 }))
    await withInbox(path, FileInbox.append(path, { _tag: "close" }))
    expect(await since(path, 0)).toEqual([first, taken(2), { _tag: "close" }])
  })

  it("read at any byte and again when the file is whole, gives the letters of one read of the whole file", async () => {
    // Every kind of line: letters, a line that is not one, a blank line, an id handed in twice, a CRLF line end,
    // text that is not ASCII, and a last line with no line break.
    const bytes = Buffer.from(
      [
        enqueue(1),
        "not json",
        "",
        enqueue(1),
        enqueue(2) + "\r",
        JSON.stringify({ _tag: "enqueue", id: 3, priority: 0, commit: "é" }),
        "{\"_tag\":\"withdraw\",\"id\":2}",
        "{\"_tag\":\"close\"}"
      ].join("\n")
    )
    const whole = [
      taken(1),
      { _tag: "skip" },
      { _tag: "skip" },
      taken(2),
      taken(3),
      { _tag: "event", event: { _tag: "withdraw", id: 2 } },
      { _tag: "close" }
    ]
    for (let cut = 0; cut <= bytes.length; cut++) {
      const path = fresh()
      // One inbox for both reads, as a host has.
      const host = ManagedRuntime.make(
        Layer.provideMerge(FileInbox.layer({ path, poll: "5 millis" }), NodeFileSystem.layer)
      )
      const read = (cursor: number) => host.runPromise(Effect.flatMap(Inbox, (inbox) => inbox.since(cursor)))
      add(path, bytes.subarray(0, cut))
      const before = await read(0)
      add(path, bytes.subarray(cut))
      expect([...before, ...await read(before.length)], `cut at byte ${cut}`).toEqual(whole)
      await host.dispose()
    }
  })

  it("lands its change, though a round read the file while the line was half written", async () => {
    const config: Config = { required: [1], maxAttempts: 1, maxBatch: 4, maxRuns: 4, window: 3, defaultDuration: 1 }
    const world = makeWorld(config)
    const path = fresh()
    const layer = Layer.merge(
      world.layer,
      Layer.provideMerge(FileInbox.layer({ path, poll: "5 millis" }), NodeFileSystem.layer)
    )
    const round = (position: Driver.Position) =>
      Effect.runPromise(Driver.round(config, position).pipe(Effect.provide(layer)))
    add(path, enqueue(1) + "\n" + enqueue(2).slice(0, 12))
    let position: Driver.Position = await round({ state: empty, cursor: 0, closed: false, ended: [], settled: 0 })
    add(path, enqueue(2).slice(12) + "\n")
    await Effect.runPromise(FileInbox.append(path, { _tag: "close" }).pipe(Effect.provide(NodeFileSystem.layer)))
    for (let rounds = 0; rounds < 50; rounds++) {
      const outcome = await round(position)
      position = outcome
      if (outcome.done) break
    }
    expect(world.targets.at(-1)!.map((entry) => entry.id)).toEqual([1, 2])
    expect(position.cursor).toBe(3)
  })
})
