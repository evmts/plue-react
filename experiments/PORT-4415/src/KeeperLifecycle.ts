/**
 * A `ContainedSpawner.Lifecycle` over the native keeper.
 *
 * It plugs into the seam `@smthrs/kernel` already exposes, so the ledger record
 * before activation, the pipeline expansion and the retirement rule are the
 * kernel's own code. Only the process that owns the command changes: a small
 * static executable in place of a second language runtime.
 */
import type { Lifecycle } from "@smthrs/kernel/ContainedSpawner"
import { type Cause, Clock, Deferred, Duration, Effect, Exit, Queue, Redacted, Sink, Stream } from "effect"
import * as Channel from "effect/Channel"
import * as PlatformError from "effect/PlatformError"
import * as ChildProcess from "effect/process/ChildProcess"
import { ExitCode, makeHandle } from "effect/process/ChildProcessSpawner"
import { constants } from "node:os"
import { resolve } from "node:path"
import { getSystemErrorMap } from "node:util"

/** How long the keeper may take beyond the caller's grace to prove cleanup. */
const settleMs = 2_500
/** How long an activated keeper may take to report the command's start. */
const activationMs = 5_000
const frameLimit = 4 * 1024 * 1024

const status = { spawned: 1, spawnError: 2, exit: 3, clean: 4, fault: 5 } as const
const faults: Readonly<Record<number, string>> = {
  1: "the control channel carried an invalid frame",
  2: "the guard was killed; the keeper finished its cleanup",
  3: "descendants outlived the cleanup bound",
  4: "the keeper ran out of a resource"
}

const errorNames = new Map(
  [...getSystemErrorMap()].map(([number, [name, message]]) => [Math.abs(number), { name, message }] as const)
)
const signalNames = new Map(Object.entries(constants.signals).map(([name, number]) => [number, name]))

const tags: Readonly<Record<string, PlatformError.SystemErrorTag>> = {
  ENOENT: "NotFound",
  EACCES: "PermissionDenied",
  EISDIR: "BadResource",
  ENOTDIR: "BadResource",
  ELOOP: "BadResource",
  EBUSY: "Busy",
  startup_timeout: "TimedOut"
}

const failure = (
  method: string,
  command: string,
  description: string,
  code?: string
): PlatformError.PlatformError =>
  PlatformError.systemError({
    _tag: tags[code ?? ""] ?? "Unknown",
    module: "ChildProcess",
    method,
    pathOrDescriptor: command,
    description,
    cause: Object.assign(new Error(description), code === undefined ? {} : { code })
  })

/** The termination signal and deadline, refused rather than clamped when unusable. */
const policyOf = (
  command: string,
  options: ChildProcess.KillOptions,
  defaults: ChildProcess.KillOptions = {}
): Effect.Effect<{ readonly signal: number; readonly graceMs: number }, PlatformError.PlatformError> =>
  Effect.suspend(() => {
    const name = options.killSignal ?? defaults.killSignal ?? "SIGTERM"
    const signal = (constants.signals as Record<string, number>)[name]
    if (signal === undefined || name === "SIGSTOP") {
      return Effect.fail(failure("kill", command, `Unsupported process termination signal ${name}`))
    }
    const graceMs = Duration.toMillis(options.forceKillAfter ?? defaults.forceKillAfter ?? 2_000)
    if (!Number.isFinite(graceMs) || graceMs < 0 || graceMs > 2_147_483_647) {
      return Effect.fail(failure("kill", command, "Process cleanup grace must fit a finite nonnegative native timer"))
    }
    return Effect.succeed({ signal, graceMs: Math.ceil(graceMs) })
  })

const encoder = new TextEncoder()

const frame = (type: string, numbers: ReadonlyArray<number>, words: ReadonlyArray<string> = []): Uint8Array => {
  const text = encoder.encode(words.map((word) => `${word}\0`).join(""))
  const bytes = new Uint8Array(5 + numbers.length * 4 + text.byteLength)
  const view = new DataView(bytes.buffer)
  view.setUint32(0, bytes.byteLength - 4, true)
  bytes[4] = type.charCodeAt(0)
  numbers.forEach((value, index) => view.setUint32(5 + index * 4, value, true))
  bytes.set(text, 5 + numbers.length * 4)
  return bytes
}

const reveal = (value: string | Redacted.Redacted<string>): string =>
  Redacted.isRedacted(value) ? Redacted.value(value) : value

/** The start frame. Protected words are revealed here and travel only over the private channel. */
const startFrame = (
  command: ChildProcess.StandardCommand,
  policy: { readonly signal: number; readonly graceMs: number }
): Effect.Effect<Uint8Array, PlatformError.PlatformError> =>
  Effect.suspend(() => {
    const options = command.options
    const given = command.args.map(reveal)
    const shell = options.shell === true ? "/bin/sh" : options.shell
    const argv = shell ? [shell, "-c", [command.command, ...given].join(" ")] : [command.command, ...given]
    const declared = Object.entries(options.env ?? {})
    const environment: Record<string, string | undefined> = options.env === undefined || options.extendEnv === true
      ? { ...process.env }
      : Object.create(null)
    for (const [name, value] of declared) {
      environment[name] = value === undefined ? undefined : reveal(value as string | Redacted.Redacted<string>)
    }
    const env = Object.entries(environment).flatMap(([name, value]) => value === undefined ? [] : [`${name}=${value}`])
    const cwd = resolve(options.cwd ?? process.cwd())
    // The offending value may be protected, so only its position is named.
    const unusable = command.command.includes("\0")
      ? "The command"
      : given.some((word) => word.includes("\0"))
      ? `Argument ${given.findIndex((word) => word.includes("\0")) + 1}`
      : env.some((word) => word.includes("\0"))
      ? "An environment variable"
      : cwd.includes("\0")
      ? "The working directory"
      : undefined
    if (unusable !== undefined) {
      return Effect.fail(PlatformError.badArgument({
        module: "ChildProcess",
        method: "spawn",
        description: `${unusable} contains a NUL character`
      }))
    }
    const words = [cwd, argv[0]!, ...argv, ...env]
    const bytes = frame("S", [policy.signal, policy.graceMs, argv.length, env.length], words)
    return bytes.byteLength > frameLimit
      ? Effect.fail(failure("spawn", command.command, "Process configuration exceeds the private frame limit"))
      : Effect.succeed(bytes)
  })

/**
 * Prepares a native owner for each command.
 *
 * `keeper` is the absolute path of an executable the workspace cannot write.
 */
export const make = (keeper: string): Lifecycle => (command, spawn) =>
  Effect.gen(function*() {
    const name = command.command
    const initial = yield* policyOf(name, command.options)
    const configuration = yield* startFrame(command, initial)
    const grouped = command.options.detached ?? true
    const userFds = Object.keys(command.options.additionalFds ?? {})
      .map(ChildProcess.parseFdName)
      .filter((fd): fd is number => fd !== undefined)
    const requestFd = Math.max(2, ...userFds) + 1
    const statusFd = requestFd + 1

    const requests = yield* Queue.unbounded<Uint8Array, Cause.Done>()
    const started = yield* Deferred.make<number, PlatformError.PlatformError>()
    const exited = yield* Deferred.make<ExitCode, PlatformError.PlatformError>()
    const lost = yield* Deferred.make<never, PlatformError.PlatformError>()
    const ended = yield* Deferred.make<void>()
    const state = { activated: false, running: false, clean: false, stopping: false, settled: false, fault: "" }

    const raw = yield* spawn(ChildProcess.make(keeper, [
      "run",
      String(requestFd),
      String(statusFd),
      grouped ? "group" : "direct",
      ...userFds.map(String)
    ], {
      ...command.options,
      cwd: "/",
      env: {},
      extendEnv: false,
      shell: false,
      detached: grouped,
      killSignal: "SIGTERM",
      forceKillAfter: initial.graceMs + settleMs,
      additionalFds: {
        ...command.options.additionalFds,
        [`fd${requestFd}`]: { type: "input", stream: Stream.fromQueue(requests) },
        [`fd${statusFd}`]: { type: "output" }
      }
    }))

    const receive = (type: number, a: number, b: number): void => {
      switch (type) {
        case status.spawned:
          state.running = true
          Deferred.doneUnsafe(started, Exit.succeed(a))
          return
        case status.spawnError: {
          const known = errorNames.get(a)
          const what = b === 2 ? "chdir" : b === 1 ? "fork" : "spawn"
          const error = failure("spawn", name, `${known?.name ?? `errno ${a}`}: ${known?.message ?? "unknown"}, ${what}`, known?.name)
          Deferred.doneUnsafe(started, Exit.fail(error))
          Deferred.doneUnsafe(exited, Exit.fail(error))
          return
        }
        case status.exit:
          state.running = false
          Deferred.doneUnsafe(
            exited,
            b === 0
              ? Exit.succeed(ExitCode(a))
              : Exit.fail(failure(
                "exitCode",
                name,
                `Process interrupted due to receipt of signal: '${signalNames.get(b) ?? b}'`
              ))
          )
          return
        case status.clean:
          state.clean = true
          return
        default:
          state.fault = faults[a] ?? `keeper fault ${a}`
          return
      }
    }
    let pending = new Uint8Array(0)
    yield* raw.getOutputFd(statusFd).pipe(
      Stream.runForEach((chunk) =>
        Effect.sync(() => {
          const bytes = new Uint8Array(pending.byteLength + chunk.byteLength)
          bytes.set(pending)
          bytes.set(chunk, pending.byteLength)
          const view = new DataView(bytes.buffer)
          let at = 0
          for (; at + 12 <= bytes.byteLength; at += 12) {
            receive(view.getInt32(at, true), view.getInt32(at + 4, true), view.getInt32(at + 8, true))
          }
          pending = bytes.slice(at)
        })
      ),
      Effect.exit,
      Effect.andThen(Effect.sync(() => {
        const error = failure("exitCode", name, state.fault || "The keeper closed before reporting its outcome")
        if (state.running) Deferred.doneUnsafe(lost, Exit.fail(error))
        state.running = false
        Deferred.doneUnsafe(started, Exit.fail(error))
        Deferred.doneUnsafe(exited, Exit.fail(error))
        Deferred.doneUnsafe(ended, Exit.void)
      })),
      Effect.forkScoped
    )

    const nativeClock = Clock.Clock.defaultValue()
    const finish = (graceMs: number) =>
      Effect.gen(function*() {
        const done = yield* Effect.exit(raw.exitCode).pipe(
          Effect.andThen(Deferred.await(ended)),
          Effect.timeoutOption(graceMs + settleMs),
          Effect.provideService(Clock.Clock, nativeClock)
        )
        state.settled = done._tag === "Some" && state.clean
        if (!state.settled) {
          return yield* Effect.fail(failure(
            "kill",
            name,
            `Process cleanup could not be verified; its ledger record is retained (${state.fault || "no cleanup receipt"})`
          ))
        }
      })
    let graceMs = initial.graceMs
    const kill = (options: ChildProcess.KillOptions = {}) =>
      Effect.gen(function*() {
        const requested = yield* policyOf(name, options, command.options)
        if (state.settled) return
        if (!state.stopping) {
          state.stopping = true
          graceMs = requested.graceMs
          if (state.activated) yield* Queue.offer(requests, frame("K", [requested.signal, requested.graceMs]))
          // Nothing was started, so end of input is the whole instruction.
          else yield* Queue.end(requests)
        }
        yield* finish(graceMs)
      }).pipe(Effect.uninterruptible)
    // The keeper stays unsettled, and its ledger record stays, when this fails.
    yield* Effect.addFinalizer(() => kill().pipe(Effect.orDie))

    const activate = yield* Effect.cached(Effect.gen(function*() {
      state.activated = true
      yield* Queue.offer(requests, configuration)
      yield* Deferred.await(started).pipe(
        Effect.timeoutOrElse({
          duration: activationMs,
          orElse: () =>
            Effect.fail(failure("spawn", name, "The keeper did not confirm the start in time", "startup_timeout"))
        }),
        Effect.provideService(Clock.Clock, nativeClock)
      )
    }))

    const output = <A>(stream: Stream.Stream<A, PlatformError.PlatformError>) =>
      stream.pipe(Stream.interruptWhen(Deferred.await(lost)))
    const input = <A>(sink: Sink.Sink<A, Uint8Array, never, PlatformError.PlatformError>) =>
      Sink.fromChannel(Sink.toChannel(sink).pipe(Channel.interruptWhen(Deferred.await(lost))))
    return {
      handle: makeHandle({
        ...raw,
        exitCode: Deferred.await(exited),
        isRunning: Effect.sync(() => state.running),
        stdin: input(raw.stdin),
        getInputFd: (fd) => fd === requestFd ? Sink.drain : input(raw.getInputFd(fd)),
        stdout: output(raw.stdout),
        stderr: output(raw.stderr),
        all: output(raw.all),
        getOutputFd: (fd) => fd === statusFd ? Stream.empty : output(raw.getOutputFd(fd)),
        kill
      }),
      activate,
      settled: Effect.sync(() => state.settled)
    }
  })
