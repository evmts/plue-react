/**
 * The same command on the published host and on this one.
 *
 * Every case has a fixed expected value, so a mistake both hosts share cannot
 * pass, and the two observations must also be equal to each other.
 */
import { describe, expect, test } from "bun:test"
import { type Duration, Effect, Exit, Redacted, Stream } from "effect"
import * as ChildProcess from "effect/process/ChildProcess"
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import { createHash } from "node:crypto"
import { mkdirSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fresh, type HostName, hosts, onHost } from "./support.ts"

const sh = (script: string, options: ChildProcess.CommandOptions = {}, ...args: ReadonlyArray<string>) =>
  ChildProcess.make("/bin/sh", ["-c", script, "sh", ...args], options)

const text = (stream: Stream.Stream<Uint8Array, unknown>) => stream.pipe(Stream.decodeText(), Stream.mkString)

/** What a caller can see of one command. */
const observe = (command: ChildProcess.Command, input?: Uint8Array) =>
  Effect.gen(function*() {
    const child = yield* (yield* ChildProcessSpawner).spawn(command)
    if (input !== undefined) {
      yield* Stream.fromIterable([input]).pipe(Stream.run(child.stdin), Effect.ignore, Effect.forkScoped)
    }
    const [out, err, code] = yield* Effect.all([text(child.stdout), text(child.stderr), Effect.exit(child.exitCode)], {
      concurrency: "unbounded"
    })
    return { out, err, code: Exit.isSuccess(code) ? Number(code.value) : problem(code) }
  })

const problem = (exit: Exit.Exit<unknown, unknown>) => {
  if (Exit.isSuccess(exit)) return "succeeded"
  const reason = exit.cause.reasons[0]
  const error = reason?._tag === "Fail" ? reason.error as any : undefined
  if (error === undefined) return "defect"
  const signal = /signal: '(\w+)'/.exec(error.message)?.[1]
  return `${error.reason?._tag}${signal === undefined ? "" : ` ${signal}`}`
}

const attempt = (command: ChildProcess.Command) =>
  Effect.exit(Effect.flatMap(ChildProcessSpawner, (spawner) => spawner.spawn(command))).pipe(Effect.map(problem))

const same = (
  name: string,
  body: () => Effect.Effect<unknown, unknown, any>,
  expected: unknown,
  /** Only where the hosts differ on purpose; each use says why. */
  published: unknown = expected
) =>
  test(name, async () => {
    const seen = {} as Record<HostName, unknown>
    for (const host of Object.keys(hosts) as Array<HostName>) seen[host] = await onHost(host, body)
    expect(seen.native).toEqual(expected)
    expect(seen.today).toEqual(published)
  }, 60_000)

const said = (out: string, code: number | string = 0) => ({ out, err: "", code })
const directory = realpathSync(fresh("behaviour"))
const digest = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex")

describe("a command behaves as it does on the published host", () => {
  same("output, errors and exit code", () => observe(sh("printf out; printf err >&2; exit 7")), {
    out: "out",
    err: "err",
    code: 7
  })
  same("ten megabytes arrive complete and in order", () =>
    observe(sh("i=0; head -c 10485760 /dev/zero | tr '\\0' 'x'; printf end")).pipe(
      Effect.map((seen) => ({ size: seen.out.length, digest: digest(seen.out), code: seen.code }))
    ), { size: 10485763, digest: digest(`${"x".repeat(10485760)}end`), code: 0 })
  same("four megabytes of input round-trip", () => {
    const bytes = new Uint8Array(4 * 1024 * 1024).map((_, index) => 97 + index % 23)
    return observe(ChildProcess.make("/bin/cat", []), bytes).pipe(
      Effect.map((seen) => ({ digest: digest(seen.out), code: seen.code }))
    )
  }, { digest: digest(new Uint8Array(4 * 1024 * 1024).map((_, index) => 97 + index % 23)), code: 0 })
  same("a command that ignores its input still ends", () => observe(sh("exec true"), new Uint8Array(300_000)), said(""))
  same("death by signal is reported as that signal", () => observe(sh("kill -KILL $$")), said("", "Unknown SIGKILL"))
  same("arguments are passed as they are", () =>
    observe(sh("for a in \"$@\"; do printf '[%s]' \"$a\"; done", {}, "", "a b", "line\nbreak", "ünï✓", "$HOME", "'\"")), said("[][a b][line\nbreak][ünï✓][$HOME]['\"]"))
  same("a hundred-kilobyte argument", () => observe(sh("printf %s \"$1\" | wc -c | tr -d ' '", {}, "y".repeat(100_000))), said("100000\n"))
  same("only the declared environment", () =>
    observe(ChildProcess.make("/usr/bin/env", [], { env: { ONLY: "this", GONE: undefined } })), said("ONLY=this\n"))
  same("an extended environment keeps the parent's and applies removals", () =>
    observe(sh("printf '%s|%s|%s' \"${PATH:+path}\" \"$ADDED\" \"${HOME-unset}\"", {
      env: { ADDED: "yes", HOME: undefined },
      extendEnv: true
    })), said("path|yes|unset"))
  same("protected values reach the command", () =>
    observe(ChildProcess.make("/bin/sh", ["-c", "printf '%s %s' \"$1\" \"$TOKEN\"", "sh", Redacted.make("one")], {
      env: { TOKEN: Redacted.make("two") }
    } as ChildProcess.CommandOptions)), said("one two"))
  same("the working directory", () => observe(sh("pwd", { cwd: directory })), said(`${directory}\n`))
  same("the shell option", () => observe(ChildProcess.make("printf '%s' $((6 * 7))", [], { shell: true })), said("42"))
  same("the shell option joins its arguments", () =>
    observe(ChildProcess.make("echo", ["x;", "echo", "$((1+1))"], { shell: true })), said("x\n2\n"))
  same("a pipeline", () =>
    observe(ChildProcess.pipeTo(sh("printf 'b\\na\\n'"), ChildProcess.make("/usr/bin/sort", []))), said("a\nb\n"))
  same("extra descriptors in both directions", () =>
    Effect.gen(function*() {
      const child = yield* (yield* ChildProcessSpawner).spawn(sh("cat <&4 >&3", {
        additionalFds: { fd3: { type: "output" }, fd4: { type: "input", stream: Stream.make(new TextEncoder().encode("through")) } }
      }))
      return [yield* text(child.getOutputFd(3)), Number(yield* child.exitCode)]
    }), ["through", 0])
  same("no other descriptor leaks into the command", () => observe(sh("ls /proc/$$/fd; :")), said("0\n1\n2\n"))
  same("no signal is blocked or ignored", () =>
    observe(sh("exec grep -E 'SigBlk|SigIgn' /proc/self/status")).pipe(
      Effect.map((seen) => seen.out.replaceAll(/\s+/g, " ").trim())
    ), "SigBlk: 0000000000000000 SigIgn: 0000000000000000")
})

describe("a command that cannot start fails the same way", () => {
  const plain = join(directory, "plain.txt")
  writeFileSync(plain, "not a program")
  mkdirSync(join(directory, "folder"))
  same("a missing program", () => attempt(ChildProcess.make("/no/such/program", [])), "NotFound")
  same("a missing program on PATH", () => attempt(ChildProcess.make("no-such-program", [])), "NotFound")
  same("a file without execute permission", () => attempt(ChildProcess.make(plain, [])), "PermissionDenied")
  same("a directory", () => attempt(ChildProcess.make(join(directory, "folder"), [])), "PermissionDenied")
  same("a missing working directory", () => attempt(sh("true", { cwd: join(directory, "absent") })), "NotFound")
  same("a NUL in an argument", () => attempt(ChildProcess.make("/bin/echo", ["a\0b"])), "BadArgument")
  same("a NUL in the environment", () => attempt(ChildProcess.make("/bin/echo", [], { env: { A: "x\0y" } })), "BadArgument")
})

describe("stopping a command", () => {
  const stopped = (script: string, options: { killSignal?: NodeJS.Signals; forceKillAfter?: Duration.Input }) => () =>
    Effect.gen(function*() {
      const child = yield* (yield* ChildProcessSpawner).spawn(sh(script))
      const seen: Array<string> = []
      yield* child.stdout.pipe(Stream.decodeText(), Stream.runForEach((chunk) => Effect.sync(() => seen.push(chunk))), Effect.forkScoped)
      while (!seen.join("").includes("ready")) yield* Effect.sleep(5)
      const before = Date.now()
      yield* child.kill(options)
      const tookMs = Date.now() - before
      const code = yield* Effect.exit(child.exitCode)
      yield* Effect.sleep(20)
      return {
        out: seen.join("").replace("ready\n", ""),
        code: Exit.isSuccess(code) ? Number(code.value) : problem(code),
        waited: tookMs >= 400,
        running: yield* child.isRunning
      }
    })
  same("the requested signal is delivered", stopped("trap 'printf int; exit 3' INT; echo ready; while :; do sleep 0.02; done", { killSignal: "SIGINT", forceKillAfter: 5_000 }), {
    out: "int",
    code: 3,
    waited: false,
    running: false
  })
  same("a command that ignores it is killed after the grace", stopped("trap '' TERM; echo ready; while :; do sleep 0.02; done", { forceKillAfter: 400 }), {
    out: "",
    code: "Unknown SIGKILL",
    waited: true,
    running: false
  }, {
    // The published supervisor dies with the command, so it cannot name the signal.
    out: "",
    code: "Unknown",
    waited: true,
    running: false
  })
  same("an unusable grace is refused", () =>
    Effect.gen(function*() {
      const child = yield* (yield* ChildProcessSpawner).spawn(sh("sleep 30"))
      return problem(yield* Effect.exit(child.kill({ forceKillAfter: Number.POSITIVE_INFINITY })))
    }), "Unknown")
})
