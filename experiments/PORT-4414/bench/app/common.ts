/** What every arm's engine worker shares: the real `BrowserRuntime.run`, the task's flow and the crash points. */
import { BrowserChildProcessSpawner, BrowserRuntime } from "@smthrs/platform-browser"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Path from "effect/Path"
import type { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import type { SqlClient } from "effect/sql/SqlClient"
import { Bash } from "just-bash"
import { bashFileSystem } from "../../src/bash.ts"
import type { Result, Volume } from "../../src/Volume.ts"
import { edit } from "./edits.ts"
import { registration, Task } from "./flows.ts"
import { project } from "./project.ts"

const parameters = new URLSearchParams(self.location.search)
/** Each trial has its own engine, files and channel, so trials can share one browser profile. */
export const engineName = `port-4414-${parameters.get("trial")}`
const phases = new BroadcastChannel(`${engineName}-phase`)

/**
 * `?hold=done:3` stops step 3 for good once it reports `done`, so a harness can
 * kill the browser exactly there. `?pause=mid` makes every step wait half a
 * second at `mid`, so a person can edit meanwhile.
 */
const hold = parameters.get("hold")
const pause = parameters.get("pause")
export const phase = (point: string, index: number): Effect.Effect<void> =>
  Effect.suspend(() => {
    phases.postMessage({ point, index })
    return hold === `${point}:${index}` ? Effect.never : pause === point ? Effect.sleep(500) : Effect.void
  })

/** A shell over exactly the file system the step was given. */
export const shellOver = (fs: FileSystem.FileSystem): Layer.Layer<ChildProcessSpawner> =>
  BrowserChildProcessSpawner.layer(
    new Bash({ fs: bashFileSystem(fs), cwd: "/", defenseInDepth: { enabled: true, excludeViolationTypes: ["proxy"] } })
  ).pipe(Layer.provide(Layer.merge(Path.layer, Layer.succeed(FileSystem.FileSystem, fs))))

/** Edit `index` over `fs`. */
export const editOver = (fs: FileSystem.FileSystem, index: number): Effect.Effect<string, string> =>
  edit(index, (point) => phase(point, index)).pipe(
    Effect.provide(shellOver(fs)),
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.catchCause((cause) => Effect.fail(String(Cause.squash(cause))))
  )

/** Writes the project once, before any step. */
export const seed = (fs: FileSystem.FileSystem) =>
  Effect.gen(function*() {
    const steps = Number(parameters.get("steps") ?? 0)
    if (steps === 0 || (yield* fs.exists("/repo"))) return
    for (const [path, content] of project(steps)) {
      yield* fs.makeDirectory(path.slice(0, path.lastIndexOf("/")), { recursive: true })
      yield* fs.writeFileString(path, content)
    }
  })

/**
 * What the benchmarks ask a worker to do outside a flow: write one file, or
 * fill the project with many. `bulk` is the arm's own way to make a change.
 */
export const answerBenchmarks = (bulk: (change: (volume: Volume) => Result<void>) => Result<void>) => {
  const channel = new BroadcastChannel(`${engineName}-bench`)
  channel.onmessage = async ({ data }) => {
    if (data.files === undefined) return
    const from = performance.now()
    await Effect.runPromise(bulk((volume) =>
      Effect.gen(function*() {
        const made = new Set<string>()
        for (const [path, content] of data.files as ReadonlyArray<readonly [string, string]>) {
          const parent = path.slice(0, path.lastIndexOf("/"))
          if (!made.has(parent)) yield* volume.makeDirectory(parent, true)
          made.add(parent)
          yield* volume.write(path, new TextEncoder().encode(content), "w")
        }
      })
    ))
    channel.postMessage({ done: data.id, ms: performance.now() - from })
  }
}

/** Runs the published engine worker; `services` is what this arm adds to it. */
export const start = <Service, E, R, E2>(
  edits: Effect.Effect<(index: number) => Effect.Effect<string, string, any>, E, any>,
  services: Layer.Layer<Service, E2, R> = Layer.empty as never
): void => {
  const announced = Effect.tap(edits, () => Effect.sync(() => phases.postMessage({ point: "ready", index: -1 })))
  BrowserRuntime.run({
    name: engineName,
    sqlite: {
      module: () => import("@journeyapps/wa-sqlite/dist/wa-sqlite.mjs"),
      wasm: () => fetch("/wa-sqlite.wasm").then((response) => response.arrayBuffer())
    },
    flows: [Task],
    registerFlows: Layer.unwrap(Effect.map(announced, registration)).pipe(Layer.provideMerge(services)) as Layer.Layer<
      Service,
      E | E2,
      BrowserRuntime.Host | SqlClient
    >
  })
}
