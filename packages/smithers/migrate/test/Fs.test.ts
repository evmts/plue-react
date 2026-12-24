/**
 * The atomic write every durable JSON file goes through: the old bytes or
 * the new ones, never half of each, and no temporary file left behind —
 * including when the write itself fails.
 *
 * @since 1.0.0-rc.0
 */
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Path from "effect/Path"
import * as PlatformError from "effect/PlatformError"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs"
import { tmpdir } from "node:os"
import { join, posix, win32 } from "node:path"
import * as Fs from "../src/internal/Fs.ts"
import { nodeLayer } from "./fixtures/helpers.ts"

const temporaries: Array<string> = []
const scratch = (): string => {
  const target = mkdtempSync(join(tmpdir(), "migrate-fs-"))
  temporaries.push(target)
  return target
}
process.on("exit", () => {
  for (const target of temporaries) rmSync(target, { recursive: true, force: true })
})

const write = (file: string, text: string) => Fs.writeAtomic(file, text).pipe(Effect.provide(nodeLayer))

describe("Fs.runStateChild", () => {
  it("preserves drive and network roots when appending a nested gateway file", () => {
    for (const root of ["C:\\", "C:\\state\\gateway", "\\\\server\\share\\gateway"]) {
      const nested = Fs.runStateChild(win32, root, "nested")
      const expected = win32.join(root, "nested", "state.json")
      expect(Fs.runStateChild(win32, nested, "state.json")).toBe(expected)
      expect(Fs.runStateChild(win32, root, "nested/state.json")).toBe(expected)
    }
  })

  it("keeps project keys portable and POSIX filenames intact", () => {
    expect(Fs.runStateChild(win32, ".smithers", "runs/1")).toBe(".smithers/runs/1")
    expect(Fs.runStateChild(posix, "/state/", "a\\b")).toBe("/state/a\\b")
  })
})

describe("Fs.writeAtomic", () => {
  it.effect("writes the file and leaves no temporary behind", () =>
    Effect.gen(function*() {
      const root = scratch()
      const file = join(root, "report.json")

      yield* write(file, "{\"one\":1}\n")

      expect(readFileSync(file, "utf8")).toBe("{\"one\":1}\n")
      expect(readdirSync(root)).toEqual(["report.json"])
    }))

  it.effect("replaces an existing file whole", () =>
    Effect.gen(function*() {
      const root = scratch()
      const file = join(root, "pending-unit.json")
      writeFileSync(file, "{\"old\":true}\n")

      yield* write(file, "{\"new\":true}\n")

      expect(readFileSync(file, "utf8")).toBe("{\"new\":true}\n")
      expect(readdirSync(root)).toEqual(["pending-unit.json"])
    }))

  it.effect("cleans its temporary up when the rename cannot land", () =>
    Effect.gen(function*() {
      const root = scratch()
      // A rename of a file over an existing directory fails, so the write
      // fails after the temporary file has landed — the one moment cleanup
      // matters.
      const file = join(root, "occupied")
      mkdirSync(file)

      const failure = yield* Effect.flip(write(file, "never\n"))

      expect(String(failure)).toContain("occupied")
      expect(readdirSync(root)).toEqual(["occupied"])
      expect(existsSync(file)).toBe(true)
    }))
})

describe("Fs.writeAtomic never opens a temporary name that already exists", () => {
  it.effect("leaves a planted link and a crashed run's leftover alone and renames only its own file", () =>
    Effect.gen(function*() {
      const root = scratch()
      const outside = join(scratch(), "user-file.txt")
      writeFileSync(outside, "ORIGINAL USER FILE\n")
      // Every name this process could pick next: links that lead outside the
      // report directory, and one regular file a crashed run left behind.
      const planted = Array.from({ length: 64 }, (_, n) => `.pending-unit.json.tmp-${process.pid}-${n}`)
      for (const name of planted.slice(1)) symlinkSync(outside, join(root, name))
      writeFileSync(join(root, planted[0]!), "LEFTOVER\n")
      const file = join(root, "pending-unit.json")

      yield* write(file, "CHECKPOINT JSON\n")

      expect(readFileSync(outside, "utf8")).toBe("ORIGINAL USER FILE\n")
      expect(readFileSync(join(root, planted[0]!), "utf8")).toBe("LEFTOVER\n")
      expect(lstatSync(file).isFile()).toBe(true)
      expect(lstatSync(file).mode & 0o777).toBe(0o600)
      expect(readFileSync(file, "utf8")).toBe("CHECKPOINT JSON\n")
      expect(readdirSync(root).sort()).toEqual(["pending-unit.json", ...planted].sort())
      for (const name of planted.slice(1)) expect(lstatSync(join(root, name)).isSymbolicLink()).toBe(true)
    }))

  it.effect("removes the file it created when writing into it fails", () =>
    Effect.gen(function*() {
      const root = scratch()
      const file = join(root, "pending-unit.json")
      const fs = yield* FileSystem.FileSystem
      const failure = PlatformError.systemError({ _tag: "Unknown", module: "FileSystem", method: "writeAll" })
      const io: FileSystem.FileSystem = {
        ...fs,
        open: (path, options) =>
          fs.open(path, options).pipe(
            Effect.map((handle) =>
              Object.assign(Object.create(Object.getPrototypeOf(handle)), handle, {
                writeAll: () => Effect.fail(failure)
              })
            )
          )
      }

      const error = yield* Effect.flip(
        Fs.writeAtomic(file, "never\n").pipe(Effect.provideService(FileSystem.FileSystem, io))
      )

      expect(error).toBe(failure)
      expect(readdirSync(root)).toEqual([])
    }).pipe(Effect.provide(nodeLayer)))
})

describe("Fs.writeAtomic is durable before it succeeds", () => {
  /** A filesystem that records every open, write, sync and rename, and can fail one sync. */
  const traced = (
    fs: FileSystem.FileSystem,
    trace: Array<string>,
    failing?: "file" | "directory" | "open",
    failure = PlatformError.systemError({ _tag: "Unknown", module: "FileSystem", method: "sync" })
  ) => {
    const io: FileSystem.FileSystem = {
      ...fs,
      open: (path, options) => {
        if (failing === "open" && options?.flag === "r") return Effect.fail(failure)
        return fs.open(path, options).pipe(
          Effect.map((handle) => {
            const kind = options?.flag === "r" ? "directory" : "file"
            trace.push(`open ${kind}`)
            const sync = Effect.suspend(() => {
              trace.push(`sync ${kind}`)
              return failing === kind ? Effect.fail(failure) : handle.sync
            })
            const writeAll = (bytes: Uint8Array) =>
              Effect.tap(handle.writeAll(bytes), () => Effect.sync(() => trace.push("write file")))
            return Object.create(handle, { sync: { value: sync }, writeAll: { value: writeAll } }) as FileSystem.File
          })
        )
      },
      rename: (from, to) => Effect.tap(fs.rename(from, to), () => Effect.sync(() => trace.push("rename")))
    }
    return { io, failure }
  }

  it.each(
    [
      ["\\", "directory", true],
      ["/", "directory", false],
      ["\\", "file", false],
      ["\\", "open", false]
    ] as const
  )("handles %s sync permission denial at %s", async (sep, operation, allowed) => {
    await Effect.runPromise(
      Effect.gen(function*() {
        const root = scratch()
        const file = join(root, "pending-unit.json")
        const path = yield* Path.Path
        const denied = PlatformError.systemError({
          _tag: "PermissionDenied",
          module: "FileSystem",
          method: operation === "open" ? "open" : "sync"
        })
        const trace: Array<string> = []
        const { io } = traced(yield* FileSystem.FileSystem, trace, operation, denied)
        const writeRecord = Fs.writeAtomic(file, "RECORD\n").pipe(
          Effect.provideService(FileSystem.FileSystem, io),
          Effect.provideService(Path.Path, Path.Path.of({ ...path, sep }))
        )
        if (allowed) yield* writeRecord
        else expect(yield* Effect.flip(writeRecord)).toBe(denied)
        if (operation === "file") expect(readdirSync(root)).toEqual([])
        else expect(readFileSync(file, "utf8")).toBe("RECORD\n")
        if (operation === "directory") expect(trace.at(-1)).toBe("sync directory")
      }).pipe(Effect.provide(nodeLayer))
    )
  })

  it.effect("syncs the temporary file before the rename and the directory after it", () =>
    Effect.gen(function*() {
      const root = scratch()
      const file = join(root, "pending-unit.json")
      const trace: Array<string> = []
      const { io } = traced(yield* FileSystem.FileSystem, trace)

      yield* Fs.writeAtomic(file, "RECORD\n").pipe(Effect.provideService(FileSystem.FileSystem, io))

      expect(trace).toEqual(["open file", "write file", "sync file", "rename", "open directory", "sync directory"])
      expect(readFileSync(file, "utf8")).toBe("RECORD\n")
    }).pipe(Effect.provide(nodeLayer)))

  it.effect("fails, and never renames, when the temporary file cannot be synced", () =>
    Effect.gen(function*() {
      const root = scratch()
      const file = join(root, "pending-unit.json")
      writeFileSync(file, "OLD\n")
      const trace: Array<string> = []
      const { io, failure } = traced(yield* FileSystem.FileSystem, trace, "file")

      const error = yield* Effect.flip(
        Fs.writeAtomic(file, "NEW\n").pipe(Effect.provideService(FileSystem.FileSystem, io))
      )

      expect(error).toBe(failure)
      expect(trace).not.toContain("rename")
      expect(readFileSync(file, "utf8")).toBe("OLD\n")
      expect(readdirSync(root)).toEqual(["pending-unit.json"])
    }).pipe(Effect.provide(nodeLayer)))

  it.effect("fails when the directory holding the renamed file cannot be synced", () =>
    Effect.gen(function*() {
      const root = scratch()
      const file = join(root, "pending-unit.json")
      const trace: Array<string> = []
      const { io, failure } = traced(yield* FileSystem.FileSystem, trace, "directory")

      const error = yield* Effect.flip(
        Fs.writeAtomic(file, "RECORD\n").pipe(Effect.provideService(FileSystem.FileSystem, io))
      )

      expect(error).toBe(failure)
      expect(trace.at(-1)).toBe("sync directory")
    }).pipe(Effect.provide(nodeLayer)))
})

describe("Fs.isStaleTemporary", () => {
  it("recognizes a leftover of a crashed atomic write and nothing else", () => {
    expect(Fs.isStaleTemporary(".report.json.tmp-1234-0")).toBe(true)
    expect(Fs.isStaleTemporary(".pending-unit.json.tmp-1-12")).toBe(true)
    expect(Fs.isStaleTemporary("report.json")).toBe(false)
    expect(Fs.isStaleTemporary("apply.lock")).toBe(false)
    expect(Fs.isStaleTemporary("units")).toBe(false)
  })
})

describe("Fs.walkReport and Fs.walkAll never follow a symbolic link", () => {
  const walked = (root: string) => Fs.walkReport(root).pipe(Effect.provide(nodeLayer))

  it.effect("reports a link that leads outside the project and reads nothing behind it", () =>
    Effect.gen(function*() {
      const root = scratch()
      const outside = scratch()
      writeFileSync(join(outside, "secret.ts"), "outside\n")
      writeFileSync(join(root, "own.ts"), "inside\n")
      symlinkSync(outside, join(root, "external"))
      symlinkSync(join(outside, "secret.ts"), join(root, "secret.ts"))

      const result = yield* walked(root)

      expect(result.files).toEqual(["own.ts"])
      expect(result.skipped.map((skip) => [skip.path, skip.reason])).toEqual([
        ["external", "symlink"],
        ["secret.ts", "symlink"]
      ])
    }))

  it.effect("leaves out a link that stays inside the project, and terminates over a cycle", () =>
    Effect.gen(function*() {
      const root = scratch()
      mkdirSync(join(root, "docs"))
      writeFileSync(join(root, "docs", "page.md"), "page\n")
      symlinkSync(".", join(root, "docs", "latest"))
      symlinkSync("page.md", join(root, "docs", "alias.md"))
      symlinkSync(join(root, "missing"), join(root, "dangling"))

      const result = yield* walked(root)

      expect(result.files).toEqual(["docs/page.md"])
      expect(result.skipped).toEqual([])
    }))

  it.effect("walkAll includes files beyond the source scan depth limit", () =>
    Effect.gen(function*() {
      const root = scratch()
      const expected: Array<string> = []
      for (const depth of [12, 13, 32]) {
        const directory = Array.from({ length: depth }, () => "nested").join("/")
        mkdirSync(join(root, directory), { recursive: true })
        writeFileSync(join(root, directory, "state.log"), "state\n")
        expected.push(`${directory}/state.log`)
      }
      const deep = Array.from({ length: 13 }, () => "nested").join("/")
      symlinkSync(root, join(root, deep, "cycle"))
      expected.push(`${deep}/cycle`)

      expect(yield* Fs.walkAll(root).pipe(Effect.provide(nodeLayer))).toEqual(expected.sort())
    }))

  it.effect("walkAll lists a link as an entry of its own and never descends it", () =>
    Effect.gen(function*() {
      const root = scratch()
      const outside = scratch()
      writeFileSync(join(outside, "secret.db"), "outside\n")
      writeFileSync(join(root, "own.db"), "inside\n")
      symlinkSync(outside, join(root, "external"))

      expect(yield* Fs.walkAll(root).pipe(Effect.provide(nodeLayer))).toEqual(["external", "own.db"])
    }))
})
