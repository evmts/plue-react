/**
 * The agent's edits, written once against Effect's own service tags. Every arm
 * runs exactly this code and differs only in the layer that provides the tags.
 *
 * None of these edits is safe to repeat, which is how real edits behave: an
 * append adds a second line, a bump counts twice, and a move or a
 * search-and-replace fails because its source is gone.
 */
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as ChildProcess from "effect/process/ChildProcess"
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import * as Stream from "effect/Stream"

/** Called at `start`, `mid` (between two mutations) and `done` (after the last one). */
export type At = (point: "start" | "mid" | "done") => Effect.Effect<void>

const shell = (line: string) =>
  Effect.gen(function*() {
    const spawner = yield* ChildProcessSpawner
    const child = yield* spawner.spawn(ChildProcess.make(line, [], { shell: true, cwd: "/repo" }))
    const code = yield* child.exitCode
    if (code === 0) return
    const stderr = yield* Stream.mkString(Stream.decodeText(child.stderr))
    return yield* Effect.fail(new Error(`exit ${code}: ${line}: ${stderr}`))
  }).pipe(Effect.scoped)

const replaceOnce = (path: string, from: string, to: string) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const before = yield* fs.readFileString(path)
    if (before.split(from).length !== 2) return yield* Effect.fail(new Error(`"${from}" is not in ${path} exactly once`))
    yield* fs.writeFileString(path, before.replace(from, to))
  })

/** Edit number `i` of the task. */
export const edit = (i: number, at: At) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    yield* at("start")
    switch (i % 5) {
      case 0: {
        yield* fs.writeFileString("/repo/CHANGELOG.md", `- change ${i}\n`, { flag: "a" })
        yield* at("mid")
        yield* replaceOnce("/repo/src/todo.ts", `TODO(${i})`, `DONE(${i})`)
        break
      }
      case 1: {
        for (let p = 0; p < 4; p++) {
          const path = `/repo/packages/p${p}/package.json`
          const manifest = JSON.parse(yield* fs.readFileString(path)) as { name: string; version: number }
          yield* fs.writeFileString(path, `${JSON.stringify({ ...manifest, version: manifest.version + 1 })}\n`)
          if (p === 1) yield* at("mid")
        }
        break
      }
      case 2: {
        yield* fs.makeDirectory("/repo/src/lib", { recursive: true })
        yield* fs.rename(`/repo/src/mod${i}.ts`, `/repo/src/lib/mod${i}.ts`)
        yield* at("mid")
        yield* replaceOnce("/repo/src/index.ts", `"./mod${i}.ts"`, `"./lib/mod${i}.ts"`)
        break
      }
      case 3: {
        yield* shell(`cat LICENSE_HEADER src/a${i}.ts > src/a.tmp && mv src/a.tmp src/a${i}.ts`)
        yield* at("mid")
        yield* shell(`printf 'licensed a${i}\\n' >> CHANGELOG.md`)
        break
      }
      default: {
        yield* replaceOnce("/repo/src/todo.ts", `TODO(${i})`, `DONE(${i})`)
        yield* at("mid")
        yield* fs.remove(`/repo/src/mod${i}.ts`)
      }
    }
    yield* at("done")
    return `edit ${i}`
  })
