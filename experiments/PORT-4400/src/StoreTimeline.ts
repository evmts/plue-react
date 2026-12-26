/**
 * The timeline as Effect layers over the real `@smthrs/database` services.
 *
 * `layer` runs a follower beside a `NodeDatabase` file for as long as its scope
 * is open. `layerWriter` replaces the composition's `DurableWriter` with one
 * that answers a write only once the archive holds its commit; leave it out and
 * writes keep today's latency, with the archive one poll behind.
 */
import { Context, Effect, Layer, Option } from "effect"
import * as SqlClient from "effect/sql/SqlClient"
import { type ChildProcess, spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import * as DurableWriter from "../../../packages/smithers/flows/database/src/DurableWriter.ts"

export interface Options {
  readonly filename: string
  /** Where the archive lives. Put it on another disk to survive losing this one. */
  readonly directory: string
  readonly pollMillis?: number | undefined
  /** How long an acknowledged write waits for the archive before it fails. */
  readonly syncTimeoutMillis?: number | undefined
}

export interface Service {
  readonly directory: string
  /** Waits until every commit made before the call is on the archive's disk; answers the newest one. */
  readonly sync: Effect.Effect<number, Error>
  /** The follower's process id, for operators and tests. */
  readonly pid: () => number | undefined
}

export class StoreTimeline extends Context.Service<StoreTimeline, Service>()("port-4400/StoreTimeline") {}

const cli = fileURLToPath(new URL("./cli.ts", import.meta.url))

interface Waiting {
  readonly resolve: (seq: number) => void
  readonly reject: (error: Error) => void
}

/** Keeps one follower process running, restarting it if it dies. */
class Host {
  readonly #waiting = new Map<number, Waiting>()
  readonly #options: Options
  #child: ChildProcess | undefined
  #next = 1
  #closing = false
  #buffer = ""
  #ready: (() => void) | undefined
  #lastError = ""

  constructor(options: Options) {
    this.#options = options
  }

  get pid(): number | undefined {
    return this.#child?.pid
  }

  start(): Promise<void> {
    const { directory, filename, pollMillis } = this.#options
    return new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ["--no-warnings", cli, "follow", filename, directory, String(pollMillis ?? 10)],
        { stdio: ["pipe", "pipe", "pipe"] }
      )
      this.#child = child
      this.#buffer = ""
      this.#ready = resolve
      child.stdin.on("error", () => {})
      child.stderr.on("data", (chunk: Buffer) => (this.#lastError = chunk.toString("utf8").trim()))
      child.stdout.on("data", (chunk: Buffer) => this.#read(chunk.toString("utf8")))
      child.on("error", reject)
      child.on("exit", (code) => {
        reject(new Error(`follower exited ${code}: ${this.#lastError}`))
        if (this.#closing) return
        // A restarted follower archives what the last one missed, so a wait
        // simply carries over to it.
        setTimeout(() => {
          if (!this.#closing) this.start().catch(() => {})
        }, 100)
      })
    })
  }

  sync(): { readonly id: number; readonly done: Promise<number> } {
    const id = this.#next++
    const done = new Promise<number>((resolve, reject) => {
      this.#waiting.set(id, { resolve, reject })
      this.#child?.stdin?.write(`sync ${id}\n`)
    })
    return { id, done }
  }

  forget(id: number): void {
    this.#waiting.delete(id)
  }

  stop(): Promise<void> {
    this.#closing = true
    const child = this.#child
    if (child === undefined || child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
    return new Promise((resolve) => {
      child.once("exit", () => resolve())
      child.stdin?.end()
    })
  }

  #read(text: string): void {
    const lines = (this.#buffer + text).split("\n")
    this.#buffer = lines.pop()!
    for (const line of lines) {
      const message = JSON.parse(line) as { ready?: number; synced?: ReadonlyArray<number>; seq?: number }
      if (message.ready !== undefined) {
        this.#ready?.()
        for (const id of this.#waiting.keys()) this.#child?.stdin?.write(`sync ${id}\n`)
      }
      for (const id of message.synced ?? []) {
        this.#waiting.get(id)?.resolve(message.seq!)
        this.#waiting.delete(id)
      }
    }
  }
}

/** Follows the store at `filename` while the scope is open. The file must exist. */
export const layer = (options: Options): Layer.Layer<StoreTimeline> =>
  Layer.effect(
    StoreTimeline,
    Effect.acquireRelease(
      Effect.promise(async () => {
        const host = new Host(options)
        await host.start()
        return host
      }),
      (host) => Effect.promise(() => host.stop())
    ).pipe(Effect.map((host): Service => ({
      directory: options.directory,
      pid: () => host.pid,
      sync: Effect.callback<number, Error>((resume) => {
        const { done, id } = host.sync()
        done.then((seq) => resume(Effect.succeed(seq)), (error: Error) => resume(Effect.fail(error)))
        return Effect.sync(() => host.forget(id))
      }).pipe(
        Effect.timeoutOrElse({
          duration: options.syncTimeoutMillis ?? 10_000,
          orElse: () => Effect.fail(new Error("the archive did not confirm the commit in time"))
        })
      )
    })))
  )

/**
 * A `DurableWriter` whose outermost writes succeed only once archived.
 *
 * A write the archive cannot confirm fails with `io`, the package's code for
 * "it may have reached the disk, so it is never replayed": the commit stands.
 */
export const layerWriter: Layer.Layer<
  DurableWriter.DurableWriter,
  never,
  DurableWriter.DurableWriter | SqlClient.SqlClient | StoreTimeline
> = Layer.effect(
  DurableWriter.DurableWriter,
  Effect.gen(function*() {
    const inner = yield* DurableWriter.DurableWriter
    const sql = yield* SqlClient.SqlClient
    const timeline = yield* StoreTimeline
    return DurableWriter.DurableWriter.of({
      write: (effect, options) =>
        Effect.gen(function*() {
          const nested = Option.isSome(yield* Effect.serviceOption(sql.transactionService))
          const value = yield* inner.write(effect, options)
          if (!nested && options?.readOnly !== true) {
            yield* Effect.mapError(
              timeline.sync,
              (cause) => new DurableWriter.DatabaseError({ code: "io", cause })
            )
          }
          return value
        })
    })
  })
)
