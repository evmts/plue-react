import { NodeChildProcessSpawner, NodeFileSystem } from "@effect/platform-node"
import { afterAll, describe, expect, it } from "@effect/vitest"
import { Deferred, Effect, Fiber, Layer, Logger, Path, Stream } from "effect"
import * as ChildProcess from "effect/process/ChildProcess"
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as CloudflareSandbox from "../src/CloudflareSandbox/index.ts"
import { legacySessionSlug, sessionSlug } from "../src/internal/sessionSlug.ts"
import type { RemoteProcess } from "../src/RemoteChildProcessSpawner/Provider.ts"
import { ProviderError } from "../src/RemoteChildProcessSpawner/ProviderError.ts"
import * as Sandbox from "../src/Sandbox/index.ts"
import type { Session } from "../src/Sandbox/Session.ts"
import * as SandboxConformance from "../src/SandboxConformance/index.ts"
import { untouchable } from "./helpers/untouchable.ts"
import { stalledFinalizer } from "./stalledFinalizer.ts"

interface SandboxOptions {
  readonly enableDefaultSession?: boolean | undefined
  readonly keepAlive?: boolean | undefined
  readonly sleepAfter?: string | number | undefined
}

interface CommandOptions {
  readonly signal?: AbortSignal | undefined
  readonly cwd?: string | undefined
  readonly env?: Record<string, string | undefined> | undefined
}

interface CommandResult {
  readonly success: boolean
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

type ProcessExitMode = "wait" | "handle" | "none"

class CloudflareError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

interface Binding {
  readonly active: Map<string, FakeSandbox>
  readonly instances: Array<FakeSandbox>
  readonly resolutions: Array<{ readonly id: string; readonly options: SandboxOptions | undefined }>
  resolveFailure?: unknown
  processExitMode: ProcessExitMode
  nextInstance: number
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

const base64Of = (content: Uint8Array): string => {
  let binary = ""
  for (const byte of content) binary += String.fromCharCode(byte)
  return btoa(binary)
}

const bytesOfBase64 = (content: string): Uint8Array =>
  Uint8Array.from(atob(content), (character) => character.charCodeAt(0))

// -----------------------------------------------------------------------------
// The Cloudflare Sandbox SDK as a fake: real shells and real files behind the
// Durable Object surface.
// -----------------------------------------------------------------------------

// The fake emulates only what the vendor adds on top of a container: the
// binding resolution, the base64 file framing, the FILE_NOT_FOUND error shape,
// and the two execution surfaces. Underneath, every command is a REAL `sh -c`
// with the requested cwd and environment, and every file operation lands on a
// real file under the test's root. Guest-fixed absolute paths outside that
// root live under the instance's own directory, the way the AWS fake keeps
// guest pids under the test root.
const root = realpathSync(mkdtempSync(join(tmpdir(), "smthrs-cf-sandbox-")))
afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

const platform = Layer.provideMerge(
  NodeChildProcessSpawner.layer,
  Layer.merge(NodeFileSystem.layer, Path.layer)
)
const local = Effect.runSync(
  Effect.gen(function*() {
    return yield* ChildProcessSpawner
  }).pipe(Effect.provide(platform))
)

const runSh = (
  command: string,
  cwd: string,
  env: Record<string, string | undefined> | undefined,
  signal?: AbortSignal
): Promise<CommandResult> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function*() {
        const child = yield* local.spawn(
          ChildProcess.make("sh", ["-c", command], { cwd, env: env ?? {}, extendEnv: true })
        )
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [
            Stream.mkString(Stream.decodeText(child.stdout)),
            Stream.mkString(Stream.decodeText(child.stderr)),
            child.exitCode
          ],
          { concurrency: "unbounded" }
        )
        return { success: exitCode === 0, exitCode, stdout, stderr }
      })
    ),
    signal === undefined ? undefined : { signal }
  )

class FakeSandbox {
  readonly binding: Binding
  readonly id: string
  readonly processExitMode: ProcessExitMode
  /** The real directory backing guest-fixed paths outside the test root. */
  readonly root: string
  readonly events: Array<string> = []
  readonly readFailures = new Map<string, unknown>()
  readonly readContents = new Map<string, string>()
  failMkdir: unknown | undefined
  failWrite: unknown | undefined
  failExec: unknown | undefined
  failStart: unknown | undefined
  failDestroy: unknown | undefined
  execExitOverride: number | undefined
  destroyed = false

  constructor(binding: Binding, id: string, processExitMode: ProcessExitMode) {
    this.binding = binding
    this.id = id
    this.processExitMode = processExitMode
    this.root = join(root, "instances", `${id}-${binding.nextInstance++}`)
    mkdirSync(this.root, { recursive: true })
  }

  private assertLive(): void {
    if (this.destroyed) throw new CloudflareError("SESSION_DESTROYED", "sandbox destroyed")
  }

  hostPath(path: string): string {
    return path === root || path.startsWith(`${root}/`) ? path : join(this.root, path)
  }

  // File APIs translate guest paths into this machine's real tree. The shell transport must translate the
  // guest's reserved temporary staging paths too, so commands and file APIs see the same staged input.
  private hostCommand(command: string): string {
    return command.replaceAll(/(?:\/var)?\/tmp\/\.smthrs-stdin/g, (path) => this.hostPath(path))
  }

  async mkdir(path: string, options?: { readonly recursive?: boolean | undefined }): Promise<{ path: string }> {
    this.assertLive()
    this.events.push(`mkdir:${path}:${String(options?.recursive)}`)
    if (this.failMkdir !== undefined) {
      const cause = this.failMkdir
      this.failMkdir = undefined
      throw cause
    }
    mkdirSync(this.hostPath(path), { recursive: options?.recursive === true })
    return { path }
  }

  async writeFile(
    path: string,
    content: string,
    options?: { readonly encoding?: string | undefined }
  ): Promise<{ path: string; success: true }> {
    this.assertLive()
    this.events.push(`write:${path}:${String(options?.encoding)}`)
    if (this.failWrite !== undefined) {
      const cause = this.failWrite
      this.failWrite = undefined
      throw cause
    }
    writeFileSync(
      this.hostPath(path),
      options?.encoding === "base64" ? bytesOfBase64(content) : encoder.encode(content)
    )
    return { path, success: true }
  }

  async readFile(
    path: string,
    options?: { readonly encoding?: string | undefined }
  ): Promise<{ content: string; path: string; success: true }> {
    this.assertLive()
    this.events.push(`read:${path}:${String(options?.encoding)}`)
    if (this.readFailures.has(path)) throw this.readFailures.get(path)
    if (this.readContents.has(path)) {
      return { path, success: true, content: this.readContents.get(path)! }
    }
    let bytes: Uint8Array
    try {
      bytes = new Uint8Array(readFileSync(this.hostPath(path)))
    } catch (cause) {
      if (Reflect.get(Object(cause), "code") === "ENOENT") {
        throw new CloudflareError("FILE_NOT_FOUND", `missing ${path}`)
      }
      throw cause
    }
    return {
      path,
      success: true,
      content: options?.encoding === "base64" ? base64Of(bytes) : decoder.decode(bytes)
    }
  }

  async exec(command: string, options?: CommandOptions): Promise<CommandResult> {
    this.assertLive()
    this.events.push(`exec:${command}`)
    if (this.failExec !== undefined) {
      const cause = this.failExec
      this.failExec = undefined
      throw cause
    }
    const result = await runSh(
      this.hostCommand(command),
      this.hostPath(options?.cwd ?? "/"),
      options?.env,
      options?.signal
    )
    if (this.execExitOverride !== undefined) {
      const exitCode = this.execExitOverride
      this.execExitOverride = undefined
      return { ...result, exitCode, success: exitCode === 0 }
    }
    return result
  }

  async startProcess(command: string, options?: CommandOptions) {
    this.assertLive()
    // The hosted Durable Object RPC cannot clone a local AbortSignal.
    if (options?.signal !== undefined) {
      throw new DOMException("AbortSignal serialization is not enabled.", "DataCloneError")
    }
    this.events.push(`start:${command}`)
    if (this.failStart !== undefined) {
      const cause = this.failStart
      this.failStart = undefined
      throw cause
    }
    const controller = new AbortController()
    const running = runSh(
      this.hostCommand(command),
      this.hostPath(options?.cwd ?? "/"),
      options?.env,
      controller.signal
    )
    // A killed SDK process rejects its outstanding wait.
    void running.catch(() => undefined)
    const mode = this.processExitMode
    const events = this.events
    const process: {
      exitCode?: number | undefined
      waitForExit(timeout?: number): Promise<{ readonly exitCode?: number | undefined }>
      getLogs(): Promise<{ readonly stdout: string; readonly stderr: string }>
      kill(): Promise<void>
    } = {
      kill: async () => {
        events.push(`kill:${command}`)
        controller.abort()
        await running.catch(() => undefined)
      },
      waitForExit: async () => {
        const result = await running
        events.push(`wait:${command}`)
        if (mode === "handle") process.exitCode = result.exitCode
        return mode === "wait" ? { exitCode: result.exitCode } : {}
      },
      getLogs: async () => {
        const result = await running
        events.push(`logs:${command}`)
        return { stdout: result.stdout, stderr: result.stderr }
      }
    }
    return process
  }

  async destroy(): Promise<void> {
    this.events.push("destroy")
    if (this.failDestroy !== undefined) throw this.failDestroy
    this.destroyed = true
    if (this.binding.active.get(this.id) === this) this.binding.active.delete(this.id)
  }
}

const binding = (processExitMode: ProcessExitMode = "wait"): Binding => ({
  active: new Map(),
  instances: [],
  resolutions: [],
  processExitMode,
  nextInstance: 0
})

const sdk = {
  execSupportsCancellation: true,
  getSandbox(workerBinding: Binding, id: string, options?: SandboxOptions): FakeSandbox {
    workerBinding.resolutions.push({ id, options })
    if (workerBinding.resolveFailure !== undefined) throw workerBinding.resolveFailure
    const existing = workerBinding.active.get(id)
    if (existing !== undefined) return existing
    const sandbox = new FakeSandbox(workerBinding, id, workerBinding.processExitMode)
    workerBinding.active.set(id, sandbox)
    workerBinding.instances.push(sandbox)
    return sandbox
  }
} as const satisfies CloudflareSandbox.Sdk<Binding>

const acquired = <A, E>(
  provider: ReturnType<typeof CloudflareSandbox.make<Binding>>,
  body: (session: Session) => Effect.Effect<A, E>
): Effect.Effect<A, E | ProviderError> => Effect.scoped(Effect.flatMap(provider.acquire("session/key"), body))

const output = (
  process: RemoteProcess
): Effect.Effect<{ stdout: string; stderr: string; code: number }, ProviderError> =>
  Effect.all({
    stdout: Stream.mkString(Stream.decodeText(process.stdout)),
    stderr: Stream.mkString(Stream.decodeText(process.stderr)),
    code: process.exitCode
  })

const sizes = (bindingOf: (name: string) => Binding) =>
  [
    { name: "standard-2", cpus: 1, memoryMib: 6144, binding: bindingOf("standard-2") },
    { name: "standard-4", cpus: 4, memoryMib: 12288, binding: bindingOf("standard-4") },
    { name: "standard-1", cpus: 0.5, memoryMib: 4096, binding: bindingOf("standard-1") },
    { name: "standard-3", cpus: 2, memoryMib: 8192, binding: bindingOf("standard-3") }
  ] as const

describe("CloudflareSandbox", () => {
  it.effect("fits long repository keys in a Cloudflare id without losing the key digest", () =>
    Effect.gen(function*() {
      const workerBinding = binding()
      const provider = CloudflareSandbox.make({
        sdk,
        instances: sizes(() => workerBinding),
        limits: { cpus: 4 },
        workdir: join(root, "repository-ws"),
        retained: true
      })
      const first = "evmts/evm-client-benchmarks"
      const second = first + "-docs"
      const session = yield* Effect.scoped(provider.acquire(first))
      const other = yield* Effect.scoped(provider.acquire(second))
      expect(session.remoteId.length).toBeLessThanOrEqual(63)
      expect(session.remoteId).toMatch(/^standard-4-.*-[0-9a-f]{32}$/)
      expect(session.remoteId).not.toBe(other.remoteId)
      const attached = yield* Effect.scoped(provider.attach!(session))
      expect(attached.remoteId).toBe(session.remoteId)
      yield* provider.destroy!(session)
      yield* provider.destroy!(other)
    }))

  it.effect("adopts legacy retained machines through a noncreating lookup", () =>
    Effect.gen(function*() {
      const workerBinding = binding()
      const key = "session/key"
      const legacyId = legacySessionSlug(key)
      const machine = sdk.getSandbox(workerBinding, legacyId)
      const provider = CloudflareSandbox.make({
        sdk: { ...sdk, findSandbox: async (target, id) => target.active.get(id) },
        binding: workerBinding,
        workdir: join(root, "legacy-ws"),
        retained: true
      })
      const session = yield* Effect.scoped(provider.acquire(key))
      expect(session.remoteId).toBe(legacyId)
      expect(workerBinding.instances).toEqual([machine])
      const fresh = yield* Effect.scoped(provider.acquire("fresh"))
      expect(fresh.remoteId).toBe(sessionSlug("fresh"))
      expect(workerBinding.instances).toHaveLength(2)
    }))

  it.effect("reuses a legacy admission after its start receipt is lost and refuses a foreign full key", () =>
    Effect.gen(function*() {
      const workerBinding = binding()
      const key = "session/key"
      const workdir = join(root, "legacy-job-ws")
      const provider = CloudflareSandbox.make({ sdk, binding: workerBinding, workdir, retained: true })
      const jobDirectory = join(root, "legacy-jobs")
      const directory = join(jobDirectory, legacySessionSlug(key))
      mkdirSync(directory, { recursive: true })
      writeFileSync(join(directory, "key"), key)
      writeFileSync(join(directory, "exit"), "0\n")
      writeFileSync(join(directory, "out"), "original result")
      const job = Sandbox.job(provider, { command: "touch duplicate-worker", jobDirectory })
      const handle = yield* job.start(undefined, key)
      expect(handle.directory).toBe(directory)
      expect(yield* job.status(handle, key)).toEqual({ _tag: "Exited", exitCode: 0 })
      expect(readFileSync(join(directory, "out"), "utf8")).toBe("original result")
      expect(existsSync(join(workdir, "duplicate-worker"))).toBe(false)
      expect(existsSync(join(jobDirectory, sessionSlug(key)))).toBe(false)
      writeFileSync(join(directory, "key"), "another full key")
      expect(yield* Effect.flip(job.start(undefined, key))).toMatchObject({ code: "unknown" })
      expect(readFileSync(join(directory, "key"), "utf8")).toBe("another full key")
      rmSync(join(directory, "key"))
      expect(yield* Effect.flip(job.start(undefined, key))).toMatchObject({ code: "not_found" })
      expect(existsSync(join(workdir, "duplicate-worker"))).toBe(false)
    }))

  for (const execution of ["exec", "process", undefined] as const) {
    it.effect(`interrupts retained ${execution} work, prevents pending writes, and reuses its sandbox`, () =>
      Effect.gen(function*() {
        const workerBinding = binding()
        const workdir = join(root, `cancel-${execution}`)
        const provider = CloudflareSandbox.make({ sdk, binding: workerBinding, workdir, retained: true, execution })
        const session = yield* Effect.scoped(provider.acquire("session/key"))
        const fiber = yield* Effect.forkChild(Effect.scoped(session.spawn("touch ready; sleep 1; touch forbidden", {})))
        yield* Effect.promise(async () => {
          const deadline = Date.now() + 5000
          while (!existsSync(join(workdir, "ready"))) {
            if (Date.now() >= deadline) throw new Error("command did not become ready")
            await new Promise((resolve) => setTimeout(resolve, 5))
          }
        })
        yield* Fiber.interrupt(fiber)
        yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 1100)))
        expect(existsSync(join(workdir, "forbidden"))).toBe(false)
        const result = yield* Effect.scoped(Effect.flatMap(session.spawn("printf reused", {}), output))
        expect(result.stdout).toBe("reused")
        expect(workerBinding.instances).toHaveLength(1)
        expect(workerBinding.instances[0]!.destroyed).toBe(false)
        if (execution === "process") {
          expect(workerBinding.instances[0]!.events.some((event) => event.startsWith("kill:"))).toBe(true)
        }
      }))
  }

  it.effect("kills a process whose acquisition completes after interruption", () =>
    Effect.gen(function*() {
      const ready = yield* Deferred.make<void>()
      let publish!: (value: Awaited<ReturnType<FakeSandbox["startProcess"]>>) => void
      let killed = false
      const workerBinding = binding()
      const delayedSdk = {
        getSandbox(target: Binding, id: string, settings?: SandboxOptions) {
          const machine = sdk.getSandbox(target, id, settings)
          return {
            ...machine,
            mkdir: machine.mkdir.bind(machine),
            readFile: machine.readFile.bind(machine),
            writeFile: machine.writeFile.bind(machine),
            exec: machine.exec.bind(machine),
            destroy: machine.destroy.bind(machine),
            startProcess: async () => {
              Deferred.doneUnsafe(ready, Effect.void)
              return await new Promise<Awaited<ReturnType<FakeSandbox["startProcess"]>>>((resolve) => {
                publish = resolve
              })
            }
          }
        }
      }
      const provider = CloudflareSandbox.make({
        sdk: delayedSdk,
        binding: workerBinding,
        workdir: root,
        retained: true,
        execution: "process"
      })
      const session = yield* Effect.scoped(provider.acquire("key"))
      const fiber = yield* Effect.forkChild(Effect.scoped(session.spawn("true", {})))
      yield* Deferred.await(ready)
      yield* Fiber.interrupt(fiber)
      publish({
        kill: async () => {
          killed = true
        },
        waitForExit: async () => ({}),
        getLogs: async () => ({ stdout: "", stderr: "" })
      })
      yield* Effect.yieldNow
      expect(killed).toBe(true)
    }))

  it.effect("cancels a default vendor command while preserving its session and sibling", () =>
    Effect.gen(function*() {
      const workerBinding = binding()
      const workdir = join(root, "default-cancellation")
      // The stock vendor SDK does not stop a running exec on signal abort.
      const vendorSdk = { getSandbox: sdk.getSandbox }
      const provider = CloudflareSandbox.make({ sdk: vendorSdk, binding: workerBinding, workdir })
      yield* acquired(provider, (session) =>
        Effect.gen(function*() {
          const sibling = yield* Effect.forkChild(
            Effect.scoped(Effect.flatMap(session.spawn("sleep 0.2; printf sibling", {}), output))
          )
          const interrupted = yield* Effect.forkChild(
            Effect.scoped(session.spawn("touch ready; sleep 1; touch forbidden", {}))
          )
          yield* Effect.promise(async () => {
            const deadline = Date.now() + 5000
            while (!existsSync(join(workdir, "ready"))) {
              if (Date.now() >= deadline) throw new Error("command did not become ready")
              await new Promise((resolve) => setTimeout(resolve, 5))
            }
          })
          yield* Fiber.interrupt(interrupted)
          expect((yield* Fiber.join(sibling)).stdout).toBe("sibling")
          expect(workerBinding.instances[0]!.destroyed).toBe(false)
          expect(workerBinding.instances[0]!.events.some((event) => event.startsWith("exec:"))).toBe(false)
          expect((yield* Effect.scoped(Effect.flatMap(session.spawn("printf reused", {}), output))).stdout).toBe(
            "reused"
          )
        }))
    }))

  it("requires exactly one of binding and instances, before touching its dependencies", () => {
    const deps = untouchable<never>()
    const instances = [{ name: "standard-1", cpus: 0.5, memoryMib: 4096, binding: deps.value }]
    expect(() => CloudflareSandbox.make({ sdk: deps.value }))
      .toThrow(new TypeError("cloudflare-sandbox: pass exactly one of `binding` and `instances`"))
    expect(() => CloudflareSandbox.make({ sdk: deps.value, binding: deps.value, instances }))
      .toThrow(new TypeError("cloudflare-sandbox: pass exactly one of `binding` and `instances`"))
    expect(() => CloudflareSandbox.make({ sdk: deps.value, instances })).not.toThrow()
    expect(deps.touched).toEqual([])
  })

  it("refuses malformed instance declarations", () => {
    const deps = untouchable<never>()
    const instance = { name: "standard-1", cpus: 0.5, memoryMib: 4096, binding: deps.value }
    for (
      const [instances, message] of [
        [[], "instances must declare at least one instance type"],
        [[instance, { ...instance, cpus: 1 }], "instances declare standard-1 twice"],
        [[{ ...instance, name: "" }], "instance names must match [A-Za-z0-9._-]+: \"\""],
        [[{ ...instance, name: "standard 1" }], "instance names must match [A-Za-z0-9._-]+: \"standard 1\""],
        [[{ ...instance, cpus: 0 }], "instance standard-1 cpus must be a positive number: 0"],
        [
          [{ ...instance, cpus: Number.POSITIVE_INFINITY }],
          "instance standard-1 cpus must be a positive number: Infinity"
        ],
        [[{ ...instance, memoryMib: 4096.5 }], "instance standard-1 memoryMib must be a positive integer: 4096.5"],
        [[{ ...instance, memoryMib: -1 }], "instance standard-1 memoryMib must be a positive integer: -1"]
      ] as const
    ) {
      expect(() => CloudflareSandbox.selectInstance(instances)).toThrow(
        new TypeError(`cloudflare-sandbox: ${message}`)
      )
      expect(() => CloudflareSandbox.make({ sdk: deps.value, instances })).toThrow(
        new TypeError(`cloudflare-sandbox: ${message}`)
      )
    }
    expect(deps.touched).toEqual([])
  })

  it("selects the first declared instance without a size, else the smallest that holds it", () => {
    const declared = sizes(() => binding())
    const select = (limits?: CloudflareSandbox.CloudflareSandboxOptions<Binding>["limits"]) =>
      CloudflareSandbox.selectInstance(declared, limits).name
    expect(select()).toBe("standard-2")
    expect(select({})).toBe("standard-2")
    expect(select({ cpus: 0.25 })).toBe("standard-1")
    expect(select({ memoryMib: 4097 })).toBe("standard-2")
    expect(select({ cpus: 1 })).toBe("standard-2")
    expect(select({ cpus: 1.5 })).toBe("standard-3")
    expect(select({ cpus: 2, memoryMib: 8192 })).toBe("standard-3")
    expect(select({ cpus: 2, memoryMib: 8193 })).toBe("standard-4")
    expect(select({ cpus: 4, memoryMib: 12288 })).toBe("standard-4")
    // Equal CPU counts order by memory, whatever the declaration order.
    const equalCpus = [
      { name: "large", cpus: 1, memoryMib: 2048, binding: binding() },
      { name: "small", cpus: 1, memoryMib: 1024, binding: binding() }
    ]
    expect(CloudflareSandbox.selectInstance(equalCpus, { cpus: 1 }).name).toBe("small")
    expect(CloudflareSandbox.selectInstance(equalCpus, { memoryMib: 1025 }).name).toBe("large")
  })

  it("refuses a size no declared instance holds, a lifetime, and malformed limits", () => {
    const deps = untouchable<never>()
    const instances = [
      { name: "standard-1", cpus: 0.5, memoryMib: 4096, binding: deps.value },
      { name: "standard-4", cpus: 4, memoryMib: 12288, binding: deps.value }
    ]
    for (
      const [limits, message] of [
        [
          { cpus: 8 },
          "no declared instance has at least 8 cpus; declared: standard-1 (0.5 cpus, 4096 MiB), standard-4 (4 cpus, 12288 MiB)"
        ],
        [
          { cpus: 1, memoryMib: 16384 },
          "no declared instance has at least 1 cpus and 16384 MiB; declared: standard-1 (0.5 cpus, 4096 MiB), standard-4 (4 cpus, 12288 MiB)"
        ],
        [
          { memoryMib: 16384 },
          "no declared instance has at least 16384 MiB; declared: standard-1 (0.5 cpus, 4096 MiB), standard-4 (4 cpus, 12288 MiB)"
        ],
        [
          { cpus: 1, timeoutSecs: 60 },
          "cannot enforce limits.timeoutSecs; `sleepAfter` is an idle timeout, not a lifetime"
        ],
        [{ memoryMib: 1.5 }, "limits.memoryMib must be a positive integer: 1.5"]
      ] as const
    ) {
      expect(() => CloudflareSandbox.make({ sdk: deps.value, instances, limits })).toThrow(
        new TypeError(`cloudflare-sandbox: ${message}`)
      )
    }
    expect(deps.touched).toEqual([])
  })

  it.effect("acquires on the selected instance's binding and names the instance in the remote id", () =>
    Effect.gen(function*() {
      const bindings = new Map<string, Binding>()
      const instances = sizes((name) => {
        const created = binding()
        bindings.set(name, created)
        return created
      })
      const provider = CloudflareSandbox.make({
        sdk,
        instances,
        limits: { cpus: 2, memoryMib: 8193 },
        workdir: join(root, "instances-ws")
      })
      const remoteId = yield* acquired(provider, (session) =>
        Effect.gen(function*() {
          const result = yield* Effect.scoped(Effect.flatMap(session.spawn("printf sized", {}), output))
          expect(result).toEqual({ stdout: "sized", stderr: "", code: 0 })
          return session.remoteId
        }))
      expect(remoteId).toMatch(/^standard-4-session-key-[0-9a-f]{32}$/)
      const selected = bindings.get("standard-4")!
      expect(selected.resolutions.map(({ id }) => id)).toEqual([remoteId])
      expect(selected.instances[0]!.destroyed).toBe(true)
      for (const name of ["standard-1", "standard-2", "standard-3"]) {
        expect(bindings.get(name)!.resolutions).toEqual([])
      }
      expect(provider.retained).toBeUndefined()
      expect(provider.attach).toBeUndefined()
      expect(provider.destroy).toBeUndefined()
    }))

  for (const declared of ["binding", "instances"] as const) {
    it.effect(`retains the ${declared} sandbox, attaches without provisioning, and destroys it idempotently`, () =>
      Effect.gen(function*() {
        const workerBinding = binding()
        const workdir = join(root, `retained-${declared}-ws`)
        const provider = CloudflareSandbox.make({
          sdk,
          ...declared === "binding"
            ? { binding: workerBinding }
            : { instances: [{ name: "standard-1", cpus: 0.5, memoryMib: 4096, binding: workerBinding }] },
          workdir,
          keepAlive: true,
          retained: true
        })
        expect(provider.retained).toBe(true)
        const identity = yield* acquired(
          provider,
          (session) =>
            Effect.as(session.writeFile(`${workdir}/kept.txt`, encoder.encode("kept")), {
              id: session.id,
              remoteId: session.remoteId
            })
        )
        expect(identity.remoteId).toMatch(
          declared === "binding" ? /^session-key-[0-9a-f]{32}$/ : /^standard-1-session-key-[0-9a-f]{32}$/
        )
        const machine = workerBinding.instances[0]!
        expect(machine.destroyed).toBe(false)
        expect(machine.events).not.toContain("destroy")

        const before = machine.events.length
        const attached = yield* Effect.scoped(
          Effect.flatMap(provider.attach!(identity), (session) =>
            Effect.gen(function*() {
              expect(session).toMatchObject({ id: "session/key", remoteId: identity.remoteId, workdir })
              const result = yield* Effect.scoped(Effect.flatMap(session.spawn("cat kept.txt", {}), output))
              yield* session.ping!
              return result
            }))
        )
        expect(attached).toEqual({ stdout: "kept", stderr: "", code: 0 })
        expect(workerBinding.instances).toHaveLength(1)
        expect(machine.events.slice(before).some((event) => event.startsWith("mkdir:"))).toBe(false)
        expect(machine.destroyed).toBe(false)
        expect(workerBinding.resolutions.map(({ id, options }) => ({ id, options }))).toEqual([
          { id: identity.remoteId, options: { enableDefaultSession: false, keepAlive: true } },
          { id: identity.remoteId, options: { enableDefaultSession: false, keepAlive: true } }
        ])

        yield* provider.destroy!(identity)
        expect(machine.destroyed).toBe(true)
        yield* provider.destroy!(identity)
        expect(workerBinding.resolutions.map(({ id }) => id)).toEqual(Array(4).fill(identity.remoteId))
      }))
  }

  it.effect("refuses a retained identity this provider did not derive, and maps vendor failures", () =>
    Effect.gen(function*() {
      const workerBinding = binding()
      const provider = CloudflareSandbox.make({
        sdk,
        instances: [{ name: "standard-1", cpus: 0.5, memoryMib: 4096, binding: workerBinding }],
        workdir: join(root, "retained-failure-ws"),
        retained: true
      })
      // The same key acquired through another instance type lives in another
      // Durable Object namespace; attaching here would boot an empty machine.
      const foreign = { id: "session/key", remoteId: "standard-4-session-key-0000000000000000" }
      const attachRefusal = yield* Effect.flip(Effect.scoped(provider.attach!(foreign)))
      expect(attachRefusal).toMatchObject({ code: "spawn_error" })
      expect(attachRefusal.message).toBe(
        "cloudflare sandbox: standard-4-session-key-0000000000000000 is not this provider's sandbox for session/key"
      )
      const destroyRefusal = yield* Effect.flip(provider.destroy!(foreign))
      expect(destroyRefusal).toMatchObject({ code: "spawn_error", message: attachRefusal.message })
      expect(workerBinding.resolutions).toEqual([])

      const identity = yield* acquired(
        provider,
        (session) => Effect.succeed({ id: session.id, remoteId: session.remoteId })
      )
      workerBinding.instances[0]!.failDestroy = new Error("destroy failed")
      expect(yield* Effect.flip(provider.destroy!(identity))).toMatchObject({ code: "unavailable" })

      workerBinding.resolveFailure = new Error("binding unavailable")
      expect(yield* Effect.flip(Effect.scoped(provider.attach!(identity)))).toMatchObject({ code: "unavailable" })
      expect(yield* Effect.flip(provider.destroy!(identity))).toMatchObject({ code: "unavailable" })
    }))

  it.effect("leaves a retained sandbox whose preparation failed for explicit destruction", () =>
    Effect.gen(function*() {
      const workerBinding = binding()
      const failingSdk = {
        getSandbox(target: Binding, id: string, options?: SandboxOptions) {
          const sandbox = sdk.getSandbox(target, id, options)
          sandbox.failMkdir = new Error("mkdir failed")
          return sandbox
        }
      } satisfies CloudflareSandbox.Sdk<Binding>
      const provider = CloudflareSandbox.make({
        sdk: failingSdk,
        binding: workerBinding,
        workdir: join(root, "retained-setup-ws"),
        retained: true
      })
      expect(yield* Effect.flip(Effect.scoped(provider.acquire("key")))).toMatchObject({ code: "unavailable" })
      expect(workerBinding.instances[0]!.events).not.toContain("destroy")
    }))

  it("refuses every resource limit at construction, before touching its dependencies", () => {
    const deps = untouchable<never>()
    for (
      const [field, limits] of [
        ["cpus", { cpus: 1 }],
        ["memoryMib", { memoryMib: 512 }],
        ["timeoutSecs", { timeoutSecs: 60 }]
      ] as const
    ) {
      expect(() => CloudflareSandbox.make({ sdk: deps.value, binding: deps.value, limits }))
        .toThrow(`cloudflare-sandbox: cannot enforce limits.${field}`)
    }
    expect(() => CloudflareSandbox.make({ sdk: deps.value, binding: deps.value, limits: {} })).not.toThrow()
    expect(deps.touched).toEqual([])
  })

  it("refuses every network restriction and accepts \"open\" at construction, before touching its dependencies", () => {
    const deps = untouchable<never>()
    for (const network of ["none", { allow: ["example.com"] }] as const) {
      expect(() => CloudflareSandbox.make({ sdk: deps.value, binding: deps.value, network }))
        .toThrow("cloudflare-sandbox: cannot enforce a network policy; omit `network`")
    }
    expect(() => CloudflareSandbox.make({ sdk: deps.value, binding: deps.value, network: "open" })).not.toThrow()
    expect(deps.touched).toEqual([])
  })

  for (const operation of ["remove", "release"] as const) {
    it.effect(`bounds stalled ${operation} on the platform timer`, () =>
      stalledFinalizer((stall) => {
        const workerBinding = binding()
        return acquired(CloudflareSandbox.make({ sdk, binding: workerBinding, workdir: root }), (session) =>
          Effect.gen(function*() {
            const machine = workerBinding.instances[0]!
            if (operation === "release") {
              machine.destroy = () =>
                Effect.runPromise(stall)
            } else {
              const exec = machine.exec.bind(machine)
              machine.exec = async (command, options) => {
                if (command.startsWith("rm -f ")) await Effect.runPromise(stall)
                return exec(command, options)
              }
            }
            yield* Effect.scoped(Effect.flatMap(
              session.spawn(
                "true",
                operation === "remove"
                  ? { stdin: encoder.encode("input") } :
                  {}
              ),
              output
            ))
          }))
      }, operation === "remove" ? ".smthrs-stdin/" : "cloudflare sandbox"))
  }

  it.effect("reports failed staged stdin removal without claiming the file was removed", () =>
    Effect.gen(function*() {
      const workerBinding = binding()
      const warnings: Array<unknown> = []
      yield* acquired(CloudflareSandbox.make({ sdk, binding: workerBinding, workdir: root }), (session) =>
        Effect.gen(function*() {
          const machine = workerBinding.instances[0]!
          const exec = machine.exec.bind(machine)
          machine.exec = (command, options) =>
            command.startsWith("rm -f ")
              ? Promise.resolve({ success: false, exitCode: 1, stdout: "", stderr: "" })
              : exec(command, options)
          yield* Effect.scoped(
            Effect.flatMap(session.spawn("true", { stdin: encoder.encode("private input") }), output)
          )
          const staged = machine.events.find((event) =>
            event.startsWith("write:")
          )!.slice(6, -7)
          expect(existsSync(machine.hostPath(staged))).toBe(true)
          expect(warnings).toHaveLength(1)
        })).pipe(Effect.provide(Logger.layer([Logger.make((entry) => {
          if (entry.logLevel === "Warn") warnings.push(entry)
        })])))
    }))

  for (const execution of ["exec", "process"] as const) {
    it.effect(`deletes guest inherited environment in ${execution} mode`, () =>
      Effect.gen(function*() {
        const workerBinding = binding()
        const provider = CloudflareSandbox.make({ sdk, binding: workerBinding, execution, workdir: root })
        yield* acquired(provider, (session) =>
          Effect.gen(function*() {
            const run = (command: string, env = {}) =>
              Effect.scoped(Effect.flatMap(session.spawn(command, { env }), output))
            expect((yield* run(`printf '%s' "\${HOME+present}"`)).stdout).toBe("present")
            const result = yield* run(`printf '%s:%s' "\${HOME+present}" "$KEEP"`, {
              KEEP: "a 'quoted' $value",
              HOME: undefined,
              PATH: undefined
            })
            expect(result).toEqual({ stdout: ":a 'quoted' $value", stderr: "", code: 0 })
            expect(workerBinding.instances[0]!.events.some((event) => event.includes("-u HOME"))).toBe(true)
            expect((yield* run(`printf '%s' "\${HOME+present}"`)).stdout).toBe("present")
          }))
      }), 60_000)
  }

  it.effect("conforms in exec mode and forwards only named resolver options", () =>
    Effect.gen(function*() {
      const workerBinding = binding()
      const workdir = join(root, "conformance-exec-ws")
      const provider = CloudflareSandbox.make({
        sdk,
        binding: workerBinding,
        workdir,
        keepAlive: true,
        sleepAfter: "3m"
      })
      const violations = yield* SandboxConformance.check(provider, { provides: { ping: true } })
      expect(violations).toEqual([])
      expect(workerBinding.resolutions.length).toBeGreaterThan(1)
      expect(workerBinding.resolutions.every(({ options }) =>
        options?.enableDefaultSession === false && options.keepAlive === true && options.sleepAfter === "3m"
      )).toBe(true)
      expect(workerBinding.instances.every((instance) =>
        instance.destroyed
      )).toBe(true)
      expect(workerBinding.instances.some((instance) =>
        instance.events.includes(`write:${workdir}/conformance-bytes.bin:base64`) &&
        instance.events.includes(`read:${workdir}/conformance-bytes.bin:base64`)
      )).toBe(true)
      // Standard input was staged in the session-private directory under an
      // unguessable name, and every staged file was removed again when the
      // spawn's scope closed.
      const staged = workerBinding.instances.flatMap((instance) =>
        instance.events.flatMap((event) => {
          const match = /^write:(.*\/\.smthrs-stdin\/[0-9a-f]{32}\/[0-9a-f]{32}):base64$/.exec(event)
          return match === null ? [] : [match[1]!]
        })
      )
      expect(staged.length).toBeGreaterThan(0)
      expect(new Set(staged).size).toBe(staged.length)
      const removals = workerBinding.instances.flatMap((instance) =>
        instance.events
      )
      expect(staged.every((path) => removals.includes(`exec:rm -f ${path}`))).toBe(true)
    }), 30_000)

  it.effect("conforms in process mode only after waiting and fetching logs", () =>
    Effect.gen(function*() {
      const workerBinding = binding()
      const provider = CloudflareSandbox.make({
        sdk,
        binding: workerBinding,
        workdir: join(root, "conformance-process-ws"),
        execution: "process"
      })
      const violations = yield* SandboxConformance.check(provider, { provides: { ping: true } })
      expect(violations).toEqual([])
      const processEvents = workerBinding.instances.flatMap((instance) => instance.events).filter((event) =>
        /^(?:start|wait|logs):/.test(event)
      )
      expect(processEvents.length).toBeGreaterThan(0)
      for (let index = 0; index < processEvents.length; index += 3) {
        expect(processEvents.slice(index, index + 3).map((event) => event.slice(0, event.indexOf(":")))).toEqual([
          "start",
          "wait",
          "logs"
        ])
      }
    }), 30_000)

  it.effect("delivers stdin through the temporary redirect and roots a relative cwd", () =>
    Effect.gen(function*() {
      const workerBinding = binding()
      const workdir = join(root, "stdin-ws")
      const provider = CloudflareSandbox.make({ sdk, binding: workerBinding, workdir })
      const bytes = new Uint8Array([0, 1, 2, 255, 254, 10, 13, 0, 7])
      yield* acquired(provider, (session) =>
        Effect.gen(function*() {
          const copied = yield* Effect.scoped(
            Effect.flatMap(session.spawn("cat > stdin-copy.bin", { stdin: bytes }), output)
          )
          expect(copied.code).toBe(0)
          expect(Array.from(yield* session.readFile(`${workdir}/stdin-copy.bin`))).toEqual(Array.from(bytes))
          const staged = workerBinding.instances.flatMap((instance) => instance.events)
            .find((event) => /^write:.*\/\.smthrs-stdin\//.test(event))!
            .slice("write:".length, -":base64".length)
          expect(staged.startsWith(workdir + "/")).toBe(false)
          expect(existsSync(workerBinding.instances[0]!.hostPath(staged))).toBe(false)
          yield* Effect.scoped(Effect.asVoid(session.spawn("mkdir -p sub", {})))
          const rooted = yield* Effect.scoped(Effect.flatMap(session.spawn("pwd", { cwd: "./sub/" }), output))
          expect(rooted).toEqual({ stdout: `${workdir}/sub\n`, stderr: "", code: 0 })
        }))
    }))

  it.effect("keeps the vendor shell alive to publish explicit exits and errexit failures", () =>
    Effect.gen(function*() {
      const workerBinding = binding()
      const provider = CloudflareSandbox.make({ sdk, binding: workerBinding, workdir: root, execution: "process" })
      yield* acquired(provider, (session) =>
        Effect.gen(function*() {
          const machine = workerBinding.instances[0]!
          const start = machine.startProcess.bind(machine)
          // The vendor shell appends its completion protocol after the command.
          machine.startProcess = (command, options) =>
            start(`${command}\nstatus=$?; printf finished >&2; exit "$status"`, options)
          for (const [command, code] of [["printf ok; exit 7", 7], ["set -e; printf ok; false", 1]] as const) {
            const result = yield* Effect.scoped(Effect.flatMap(session.spawn(command, {}), output))
            expect(result).toEqual({ stdout: "ok", stderr: "finished", code })
          }
        }))
    }))

  it.effect("reports process exits faithfully and filters command options", () =>
    Effect.gen(function*() {
      const handleBinding = binding("handle")
      const workdir = join(root, "process-handle-ws")
      const handleProvider = CloudflareSandbox.make({
        sdk,
        binding: handleBinding,
        workdir,
        execution: "process"
      })
      const handleResult = yield* acquired(handleProvider, (session) =>
        Effect.scoped(Effect.flatMap(
          session.spawn(`printf 'out %s' "${"$"}{KEEP:-}${"$"}{DROP:-}"; printf 'err' >&2; exit 4`, {
            env: { KEEP: "yes", DROP: undefined }
          }),
          output
        )))
      expect(handleResult).toEqual({ stdout: "out yes", stderr: "err", code: 4 })

      // An SDK that reports no exit status anywhere is a provider failure,
      // never an invented exit code.
      const noneBinding = binding("none")
      const noneProvider = CloudflareSandbox.make({
        sdk,
        binding: noneBinding,
        workdir: join(root, "process-none-ws"),
        execution: "process"
      })
      const missing = yield* Effect.flip(acquired(noneProvider, (session) =>
        Effect.scoped(Effect.flatMap(session.spawn("printf private-cloudflare-marker", {}), (process) =>
          process.exitCode))))
      expect(missing).toMatchObject({ code: "spawn_error" })
      expect(missing.message).toContain("no exit status")
      expect(JSON.stringify(missing)).not.toContain("private-cloudflare-marker")
      expect(missing.cause).toBeUndefined()
      expect(noneBinding.resolutions[0]?.options).toEqual({ enableDefaultSession: false })
    }))

  it.effect("maps vendor failures and releases half-prepared sandboxes", () =>
    Effect.gen(function*() {
      const resolveBinding = binding()
      resolveBinding.resolveFailure = new Error("binding unavailable")
      const resolveProvider = CloudflareSandbox.make({ sdk, binding: resolveBinding })
      const resolveFailure = yield* Effect.flip(Effect.scoped(resolveProvider.acquire("key")))
      expect(resolveFailure).toMatchObject({ code: "unavailable" })

      const setupBinding = binding()
      const setupSdk = {
        getSandbox(workerBinding: Binding, id: string, options?: SandboxOptions) {
          const sandbox = sdk.getSandbox(workerBinding, id, options)
          sandbox.failMkdir = new Error("mkdir failed")
          return sandbox
        }
      } satisfies CloudflareSandbox.Sdk<Binding>
      const setupProvider = CloudflareSandbox.make({
        sdk: setupSdk,
        binding: setupBinding,
        workdir: join(root, "setup-ws")
      })
      const setupFailure = yield* Effect.flip(Effect.scoped(setupProvider.acquire("key")))
      expect(setupFailure).toMatchObject({ code: "unavailable" })
      expect(setupBinding.instances[0]?.events).toContain("destroy")

      const workerBinding = binding()
      const provider = CloudflareSandbox.make({ sdk, binding: workerBinding, workdir: join(root, "destroy-ws") })
      yield* Effect.scoped(
        Effect.flatMap(provider.acquire("key"), (session) =>
          Effect.sync(() => {
            workerBinding.instances.at(-1)!.failDestroy = new Error("destroy failed")
            expect(session.remoteId).toMatch(/^[A-Za-z0-9._-]+-[0-9a-f]{32}$/)
          }))
      )
    }))

  it.effect("preserves detailed file and process failure codes", () =>
    Effect.gen(function*() {
      const workerBinding = binding()
      const workdir = join(root, "failure-ws")
      const provider = CloudflareSandbox.make({ sdk, binding: workerBinding, workdir })
      yield* Effect.scoped(
        Effect.flatMap(provider.acquire("edge"), (session) =>
          Effect.gen(function*() {
            const live = workerBinding.instances.at(-1)!
            // A path with no separator and a path directly under the root both
            // take the bare write, like every other provider: the root always
            // exists, so neither creates a parent. Both are real files under
            // the instance's own directory.
            const before = live.events.length
            yield* session.writeFile("leaf", new Uint8Array())
            yield* session.writeFile("/leaf", new Uint8Array([0, 255]))
            expect(live.events.slice(before).filter((event) => event.startsWith("mkdir:"))).toEqual([])
            expect(Array.from(yield* session.readFile("/leaf"))).toEqual([0, 255])

            live.readContents.set("/invalid", "not base64 %")
            expect(yield* Effect.flip(session.readFile("/invalid"))).toMatchObject({ code: "unknown" })

            live.readFailures.set("/without-code", new Error("read failed"))
            live.readFailures.set("/null", null)
            live.readFailures.set("/string", "read failed")
            for (const path of ["/without-code", "/null", "/string"]) {
              expect(yield* Effect.flip(session.readFile(path))).toMatchObject({ code: "unknown" })
            }

            live.failMkdir = new Error("parent failed")
            expect(yield* Effect.flip(session.writeFile("/new/leaf", new Uint8Array()))).toMatchObject({
              code: "unknown"
            })
            live.failWrite = new Error("write failed")
            expect(yield* Effect.flip(session.writeFile("/leaf", new Uint8Array()))).toMatchObject({
              code: "unknown"
            })

            live.failExec = new Error("exec failed")
            expect(yield* Effect.flip(Effect.scoped(session.spawn("pwd", {})))).toMatchObject({
              code: "spawn_error"
            })
            live.execExitOverride = 8
            expect(yield* Effect.flip(session.ping!)).toMatchObject({ code: "unavailable" })
            live.failExec = new Error("ping rejected")
            expect(yield* Effect.flip(session.ping!)).toMatchObject({ code: "unavailable" })
          }))
      )

      const processBinding = binding()
      const processProvider = CloudflareSandbox.make({
        sdk,
        binding: processBinding,
        workdir: join(root, "failure-process-ws"),
        execution: "process"
      })
      yield* Effect.scoped(
        Effect.flatMap(processProvider.acquire("edge"), (session) => {
          processBinding.instances.at(-1)!.failStart = new Error("start failed")
          return Effect.asVoid(Effect.flip(Effect.scoped(session.spawn("pwd", {}))))
        })
      )
    }))
})
