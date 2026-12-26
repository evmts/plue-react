/**
 * Approach B, the best improvement on today's stack: the same Rust engine and
 * the same frames, but a small pool of helpers that stay alive, so a request
 * costs a pipe round trip instead of a process.
 *
 * It keeps today's surface exactly. A helper still cannot hand a descriptor to
 * Node, so `open`, `stream` and `sink` stay refused, and a payload still crosses
 * the pipe as base64 inside JSON.
 */

import * as KernelFileSystem from "@smthrs/kernel/FileSystem"
import { NodeHost } from "@smthrs/platform-node"
import { Effect, FileSystem, Layer, type PlatformError, Semaphore } from "effect"
import { type ChildProcessByStdio, spawn } from "node:child_process"
import type { Readable, Writable } from "node:stream"

/** The published package's own framing, reached by path because it is private. */
const Protocol = await import(
  new URL("dist/esm/internal/AtomicFileSystemProtocol.js", import.meta.resolve("@smthrs/platform-node/package.json")).href
) as {
  readonly encode: (body: Buffer, limits: Limits) => Buffer
  readonly decode: (frame: Buffer, limits: Limits) => { readonly ok: boolean; readonly value?: unknown; readonly message?: string }
  readonly convert: (request: unknown, value: unknown, limits: Limits) => Effect.Effect<unknown, PlatformError.PlatformError>
  readonly failure: (request: unknown, cause: unknown, rejection?: unknown) => PlatformError.PlatformError
}
type Limits = typeof NodeHost.AtomicFileSystem.defaultLimits

interface Waiting {
  readonly resolve: (frame: Buffer) => void
  readonly reject: (cause: Error) => void
}

/** One helper process, answering one request at a time. */
class Helper {
  private readonly child: ChildProcessByStdio<Writable, Readable, null>
  private chunks: Array<Buffer> = []
  private received = 0
  private expected = -1
  private waiting: Waiting | undefined
  alive = true

  constructor(executable: string) {
    this.child = spawn(executable, [], { cwd: "/", env: {}, stdio: ["pipe", "pipe", "ignore"] })
    this.child.stdout.on("data", (chunk: Buffer) => this.receive(chunk))
    this.child.stdin.on("error", (cause) => this.lost(cause))
    this.child.on("error", (cause) => this.lost(cause))
    this.child.on("close", (code) => this.lost(new Error(`persistent helper exited ${code}`)))
  }

  private receive(chunk: Buffer): void {
    this.chunks.push(chunk)
    this.received += chunk.byteLength
    if (this.expected < 0) {
      const head = this.chunks.length === 1 ? chunk : Buffer.concat(this.chunks)
      const newline = head.indexOf(10)
      if (newline < 0) return
      this.expected = newline + 1 + Number(head.subarray(0, newline).toString("ascii").split(" ")[1])
    }
    if (this.received < this.expected) return
    const frame = this.chunks.length === 1 ? chunk : Buffer.concat(this.chunks)
    this.chunks = []
    this.received = 0
    this.expected = -1
    const waiting = this.waiting
    this.waiting = undefined
    waiting?.resolve(frame)
  }

  private lost(cause: Error): void {
    this.alive = false
    const waiting = this.waiting
    this.waiting = undefined
    waiting?.reject(cause)
  }

  ask(frame: Buffer): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      this.waiting = { resolve, reject }
      this.child.stdin.write(frame)
    })
  }

  stop(): void {
    this.alive = false
    this.child.kill("SIGKILL")
  }
}

/** `AtomicFileSystem.layer` over a pool of live helpers that end with the layer's scope. */
export const layer = (executable: string, concurrency = NodeHost.AtomicFileSystem.defaultConcurrency) =>
  Layer.effect(
    FileSystem.FileSystem,
    Effect.gen(function*() {
      const host = yield* FileSystem.FileSystem
      const atomic = (host as KernelFileSystem.AtomicHostFileSystem)[KernelFileSystem.AtomicFileSystemTypeId]
      const limits = NodeHost.AtomicFileSystem.defaultLimits
      const idle: Array<Helper> = []
      const every = new Set<Helper>()
      yield* Effect.addFinalizer(() => Effect.sync(() => every.forEach((helper) => helper.stop())))
      const permits = Semaphore.makeUnsafe(concurrency)
      const take = () => {
        for (;;) {
          const helper = idle.pop()
          if (helper === undefined) break
          if (helper.alive) return helper
          every.delete(helper)
        }
        const helper = new Helper(executable)
        every.add(helper)
        return helper
      }
      const execute = (request: KernelFileSystem.AtomicRequest) =>
        permits.withPermits(1)(Effect.suspend(() => {
          const wire = request.operation === "batch"
            ? { ...request, batchSize: limits.batchSize, batchEntry: limits.batchEntry }
            : request
          const helper = take()
          let answered = false
          return Effect.tryPromise({
            try: () => helper.ask(Protocol.encode(Buffer.from(JSON.stringify(wire)), limits)),
            catch: (cause) => Protocol.failure(request, cause)
          }).pipe(
            Effect.flatMap((frame) => {
              answered = true
              idle.push(helper)
              const envelope = Protocol.decode(frame, limits)
              return envelope.ok
                ? Protocol.convert(request, envelope.value, limits)
                : Effect.fail(Protocol.failure(request, new Error(envelope.message), envelope))
            }),
            // An abandoned request leaves an answer in the pipe, so that helper goes with it.
            Effect.ensuring(Effect.sync(() => answered ? undefined : helper.stop()))
          )
        }))
      return KernelFileSystem.withAtomicFileSystem({ ...host }, {
        ...atomic,
        execute: execute as KernelFileSystem.AtomicFileSystem["execute"]
      })
    })
  ).pipe(Layer.provide(NodeHost.AtomicFileSystem.layer))
