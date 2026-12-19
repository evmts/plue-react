/** Scoped ownership of transient SFS probes and workspace daemons.
 * @since 1.0.0
 */

import { Effect, Exit, Scope, Stream } from "effect"
import * as ScopedProcess from "../ScopedProcess.ts"
import { WorkspaceHostError } from "./WorkspaceHostError.ts"

const read = (stream: ScopedProcess.Handle["stdout"], write: (chunk: Buffer) => void) =>
  Stream.runForEach(stream, (chunk) => Effect.sync(() => write(Buffer.from(chunk))))

/** Drain both pipes while waiting for the native command. Never return partial output.
 * @category commands
 * @since 1.0.0
 */
export const execute = (command: string, args: ReadonlyArray<string>, timeout: number) =>
  Effect.runPromise(Effect.scoped(
    Effect.gen(function*() {
      const child = yield* ScopedProcess.spawn({ command, args, env: process.env, forceKillAfter: 2000 })
      const chunks: Array<Buffer> = []
      let bytes = 0
      let stderr = Buffer.alloc(0)
      const [code] = yield* Effect.all([
        child.exitCode,
        read(child.stdout, (chunk) => {
          bytes += chunk.length
          if (bytes > 1024 * 1024) throw new WorkspaceHostError("SfsTransport", "SFS output limit exceeded")
          chunks.push(chunk)
        }),
        read(child.stderr, (chunk) => {
          stderr = Buffer.concat([stderr, chunk]).subarray(-4096)
        })
      ], { concurrency: "unbounded" })
      if (code !== 0) {
        return yield* Effect.fail(
          new WorkspaceHostError("SfsTransport", `${command} exited with code ${code}: ${stderr.toString().trim()}`)
        )
      }
      return { stdout: Buffer.concat(chunks).toString("utf8") }
    }).pipe(Effect.timeout(timeout))
  ))

// Consumers compile this module with ES2022, before Promise.withResolvers.
const pending = <A>() => {
  let resolve!: (value: A) => void
  let reject!: (cause: unknown) => void
  const promise = new Promise<A>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}

interface Ready {
  readonly ctlPort: number
  readonly nfsPort?: number | undefined
}

/** The workspace owns this scope from launch through mount teardown, including
 * every failure between activation and receipt of the ready record. A caller
 * supplying a fresh scope transfers its ownership, including all finalizers,
 * to the daemon. Never pass a shared scope.
 * @category commands
 * @since 1.0.0
 */
export const launch = (
  command: string,
  args: ReadonlyArray<string>,
  scope: Scope.Closeable = Scope.makeUnsafe()
) => {
  const graceMs = 5000
  let activated = false
  const ready = pending<Ready>()
  let stderr = Buffer.alloc(0)
  let line = Buffer.alloc(0)
  let settled = false
  const fail = (cause: unknown) => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    ready.reject(cause)
  }
  const timer = setTimeout(
    () => fail(new WorkspaceHostError("SfsDaemon", `sfsd ready timeout: ${stderr.toString()}`)),
    15_000
  )
  const receive = (chunk: Buffer) => {
    if (settled) return
    const newline = chunk.indexOf(10)
    const part = newline < 0 ? chunk : chunk.subarray(0, newline)
    if (line.length + part.length > 65536) {
      fail(new WorkspaceHostError("SfsDaemon", "oversized sfsd ready payload"))
      return
    }
    line = Buffer.concat([line, part])
    if (newline < 0) return
    try {
      const parsed = JSON.parse(line.toString()) as Partial<Ready> & { readonly ready?: boolean }
      if (parsed?.ready !== true || typeof parsed.ctlPort !== "number") {
        fail(new WorkspaceHostError("SfsDaemon", `unexpected sfsd ready payload: ${line.toString().slice(0, 512)}`))
        return
      }
      settled = true
      clearTimeout(timer)
      ready.resolve({ ctlPort: parsed.ctlPort, nfsPort: parsed.nfsPort })
    } catch (cause) {
      fail(cause)
    }
  }
  const drain = new AbortController()
  const running = Effect.runPromise(
    Effect.gen(function*() {
      const child = yield* ScopedProcess.spawn({ command, args, env: process.env, forceKillAfter: graceMs })
      activated = true
      const [status] = yield* Effect.all([
        ScopedProcess.status(child),
        read(child.stdout, receive),
        read(child.stderr, (chunk) => {
          stderr = Buffer.concat([stderr, chunk]).subarray(-4096)
        })
      ], { concurrency: "unbounded" })
      return status
    }).pipe(Scope.provide(scope)),
    { signal: drain.signal }
  ).then((status) => {
    fail(
      new WorkspaceHostError(
        "SfsDaemon",
        `sfsd exited early with ${status.signal ?? "code " + status.code}: ${stderr.toString()}`
      )
    )
    return status.signal !== "SIGKILL"
  }, (cause: unknown) => {
    fail(cause)
    return !activated
  })
  return {
    ready: ready.promise,
    stop: async () => {
      // Preserve state if termination needs escalation or a pipe stays
      // open. Never interrupt the supervisor's own finalizers.
      const start = performance.now()
      const limit = pending<boolean>()
      const timer = setTimeout(() => {
        drain.abort()
        limit.resolve(false)
      }, graceMs + 2000)
      try {
        const closed = Effect.runPromise(Scope.close(scope, Exit.void)).then(() => running)
        return await Promise.race([closed, limit.promise]) && performance.now() - start < graceMs
      } catch {
        drain.abort()
        return false
      } finally {
        clearTimeout(timer)
      }
    }
  }
}
