/** How a replay stops a command: a real process that ignores the signal to stop is killed. */
import * as NodeServices from "@effect/platform-node/NodeServices"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as PlatformError from "effect/PlatformError"
import { ChildProcessSpawner, make as makeSpawner } from "effect/process/ChildProcessSpawner"
import * as Stream from "effect/Stream"
import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { reasonOf } from "../../src/replay/Failures.ts"
import { cleanCopy, cloneCopy, exec, originHeadOf, originOf, planOutput, runStep } from "../../src/replay/Process.vibe"
import { makePlace } from "./place.ts"

const made: Array<string> = []
afterAll(() => made.forEach((path) => rmSync(path, { recursive: true, force: true })))

const directory = (): string => {
  const path = mkdtempSync(join(tmpdir(), "replay-process-"))
  made.push(path)
  return path
}

/** A shell that writes its process id, ignores the signal to stop, and becomes a long `sleep`. */
const stubborn = (file: string): ReadonlyArray<string> => ["-c", `trap "" TERM; echo $$ > ${file}; exec sleep 120`]

const environment = { PATH: process.env["PATH"] }

const onNode = <A, E>(work: Effect.Effect<A, E, never>): Promise<A> => Effect.runPromise(work)

/** `runStep` of a process whose wait for its exit fails with `cause`. */
const waitFailing = (cause: string) =>
  Effect.gen(function*() {
    const real = yield* ChildProcessSpawner
    const failed = PlatformError.systemError({ _tag: "Unknown", module: "test", method: "exitCode", cause })
    const waiter = makeSpawner((cmd) =>
      Effect.map(real.spawn(cmd), (child) => ({ ...child, exitCode: Effect.fail(failed) }))
    )
    return yield* Effect.provideService(
      // Node, which every machine that runs this has: `/bin/true` is `/usr/bin/true` on macOS.
      runStep(process.execPath, ["-e", ""], tmpdir(), {}, "10 seconds"),
      ChildProcessSpawner,
      waiter
    )
  }).pipe(Effect.provide(NodeServices.layer))

it.each(
  [
    ["receipt of signal: 'SIGTERM' while waiting", 143],
    ["Process interrupted due to receipt of signal: 'SIGKILL'", 137],
    // A signal this machine has no number for is still a signal.
    ["receipt of signal: 'SIGNONE'", 128]
  ] as const
)("maps the process wait diagnostic %s to its exit status", async (cause, expected) => {
  expect((await onNode(waitFailing(cause))).exitCode).toBe(expected)
})

// R1-Fable-D3-056: every failure of the wait read as a signal with no number, so a step whose exit could not be read
// was recorded as exit 128.
it.each(["exit information unavailable", "write EPIPE", ""])(
  "fails, with no exit code made up, when the wait fails for %j and no signal ended the process",
  async (cause) => {
    const failed = await onNode(Effect.flip(waitFailing(cause)))
    expect(failed).toBeInstanceOf(PlatformError.PlatformError)
    expect((failed as PlatformError.PlatformError).reason).toMatchObject({ method: "exitCode", cause })
  }
)

describe("planner output", () => {
  const plan = (script: string, limit: Duration.Input = "30 seconds") =>
    Effect.provide(
      planOutput(process.execPath, ["-e", script], tmpdir(), {}, limit),
      NodeServices.layer
    )

  it.each([0, 3])("retains only the last %s characters of a long process stream", async (limit) => {
    const out = await onNode(
      exec(process.execPath, ["-e", "process.stdout.write('0123456789')"], tmpdir(), {}, limit)
        .pipe(Effect.provide(NodeServices.layer))
    )
    expect(out.text).toBe(limit === 0 ? "" : "789")
  })

  it("reads only complete stdout from a successful planner", async () => {
    expect(await onNode(plan("console.error('note'); console.log('{}')"))).toBe("{}\n")
    const failed = await onNode(Effect.flip(plan("console.log('{}'); process.exitCode = 2")))
    expect(failed.message).toBe("smthrs ci --plan exited 2")
  })

  it.each(
    [
      [126, "Check execute permissions and keep the launcher and its dependencies inside the replay checkout."],
      [127, "Check that the launcher and its interpreter are installed and on the replay PATH."]
    ] as const
  )("gives a private, actionable hint for planner exit %s", async (code, hint) => {
    const failed = await onNode(Effect.flip(plan(
      `console.error('private stderr'); console.log('private stdout'); process.exitCode = ${code}`
    )))
    expect(failed.message).toBe(`smthrs ci --plan exited ${code}. ${hint}`)
  })

  it("applies the stall limit to a planner and to an output stream that stays open after exit", async () => {
    const idle = {
      read: Effect.succeed(undefined),
      under: (pid: number) => Effect.succeed([{ pid, parent: 0, cpuMs: 0 }]),
      stop: () => Effect.void
    }
    const stalled = planOutput(process.execPath, ["-e", "setInterval(() => {}, 1000)"], tmpdir(), {}, "20 seconds", {
      minutes: 0.005,
      table: idle
    })
    expect((await onNode(Effect.flip(stalled).pipe(Effect.provide(NodeServices.layer)))).message).toContain(
      "made no progress"
    )
    const eof = planOutput(process.execPath, ["-e", ""], tmpdir(), {}, "20 seconds", { minutes: 0.005, table: idle })
    const held = Effect.gen(function*() {
      const real = yield* ChildProcessSpawner
      const open = makeSpawner((cmd) =>
        Effect.map(real.spawn(cmd), (child) => ({ ...child, stdout: Stream.concat(child.stdout, Stream.never) }))
      )
      return yield* Effect.flip(Effect.provideService(eof, ChildProcessSpawner, open))
    })
    expect((await onNode(held.pipe(Effect.provide(NodeServices.layer)))).message).toContain(
      "planner output did not close"
    )
  })

  it("bounds a long plan and a planner that never finishes", async () => {
    const large = await onNode(Effect.flip(plan("process.stdout.write('x'.repeat(17 * 1024 * 1024))")))
    expect(large.message).toContain("size limit")
    const late = await onNode(Effect.flip(plan("setInterval(() => {}, 5000)", "50 millis")))
    expect(late.message).toContain("past the limit")
  })
})

const isRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** Whether the process at the id in `file` has ended, given a moment to be reaped. */
const ended = async (file: string): Promise<boolean> => {
  expect(existsSync(file)).toBe(true)
  const pid = Number(readFileSync(file, "utf8").trim())
  for (let tries = 0; tries < 50 && isRunning(pid); tries++) await new Promise((done) => setTimeout(done, 100))
  return !isRunning(pid)
}

describe("a command that ignores the signal to stop", { timeout: 120_000 }, () => {
  it("is killed when it runs past a step's time limit", async () => {
    const cwd = directory()
    const file = join(cwd, "pid")
    const run = await onNode(
      runStep("sh", stubborn(file), cwd, environment, "2 seconds").pipe(Effect.provide(NodeServices.layer)) as never
    ) as { readonly timedOut: boolean; readonly exitCode: number }
    expect(run).toMatchObject({ timedOut: true, exitCode: 124 })
    expect(await ended(file)).toBe(true)
  })

  it("is killed when the replay stops waiting for it", async () => {
    const cwd = directory()
    const file = join(cwd, "pid")
    const outcome = await onNode(
      exec("sh", stubborn(file), cwd, environment, 4000, undefined, true).pipe(
        Effect.timeoutOption("2 seconds"),
        Effect.provide(NodeServices.layer)
      ) as never
    ) as Option.Option<unknown>
    expect(Option.isNone(outcome)).toBe(true)
    expect(await ended(file)).toBe(true)
  })
})

describe("a command a signal ended", { timeout: 120_000 }, () => {
  const step = (script: string) =>
    onNode(
      runStep("bash", ["-c", script], directory(), environment, "30 seconds").pipe(
        Effect.provide(NodeServices.layer)
      ) as never
    ) as Promise<Record<string, unknown>>

  it("has the exit code a shell gives for the signal, and what it printed, with no word of its command", async () => {
    expect(await step("echo out; echo 'the widget failed' >&2; kill -KILL $$")).toEqual({
      timedOut: false,
      stalled: false,
      exitCode: 137,
      stderr: "the widget failed\n",
      stdout: "out\n"
    })
    expect(await step("kill -TERM $$")).toMatchObject({ exitCode: 143, stderr: "", stdout: "" })
  })
})

describe("what a failed step printed", { timeout: 120_000 }, () => {
  it("holds the error above a long stack trace, as is-plain-obj's `npm test` printed it on a job's machine", async () => {
    const steps = JSON.parse(readFileSync(new URL("../fixtures/failed-steps.json", import.meta.url), "utf8")) as {
      readonly isPlainObj: { readonly stderr: string; readonly stdout: string }
    }
    const cwd = directory()
    writeFileSync(join(cwd, "stderr"), steps.isPlainObj.stderr)
    writeFileSync(join(cwd, "stdout"), steps.isPlainObj.stdout)
    const run = await onNode(
      runStep("sh", ["-c", "cat stdout; cat stderr >&2; exit 1"], cwd, environment, "30 seconds").pipe(
        Effect.provide(NodeServices.layer)
      ) as never
    ) as { readonly exitCode: number; readonly stderr: string; readonly stdout: string }
    expect(run).toMatchObject({ exitCode: 1, stderr: steps.isPlainObj.stderr, stdout: steps.isPlainObj.stdout })
    expect(reasonOf(run)).toBe("TypeError: util.isDate is not a function")
  })
})

/** Runs git in `cwd` and answers what it printed, trimmed. */
const gitIn = (cwd: string, ...args: ReadonlyArray<string>): string =>
  execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t"
    }
  }).trim()

describe("a copy of the repository a replay makes", { timeout: 120_000 }, () => {
  /** An upstream whose default branch is `develop`, and the person's clone of it, checked out on a branch of theirs. */
  const repositories = () => {
    const base = directory()
    const upstream = join(base, "upstream")
    gitIn(base, "init", "--quiet", "--initial-branch=develop", upstream)
    writeFileSync(join(upstream, "a.txt"), "a\n")
    gitIn(upstream, "add", "a.txt")
    gitIn(upstream, "commit", "--quiet", "-m", "first")
    const person = join(base, "person")
    gitIn(base, "clone", "--quiet", upstream, person)
    gitIn(person, "checkout", "--quiet", "-b", "my-feature")
    // The replay's own clone of the person's repository, as it makes one: its HEAD is the person's branch.
    const source = join(base, "source")
    gitIn(base, "clone", "--quiet", "--no-checkout", person, source)
    return { base, person, source }
  }

  const copied = async (
    head: { readonly exitCode: number; readonly text: string },
    { base, person, source }: ReturnType<typeof repositories> = repositories()
  ) => {
    const copy = join(base, "copy")
    const origin = await onNode(originOf(person).pipe(Effect.provide(NodeServices.layer)) as never)
    await onNode(
      cloneCopy(base, source, copy, origin as never, head as never).pipe(Effect.provide(NodeServices.layer)) as never
    )
    return { copy, person }
  }

  // Read.vibe takes the default branch from `origin/HEAD`, and then a condition such as `github.ref ==
  // 'refs/heads/develop'` or a `pull_request: branches: [develop]` filter is judged for that branch.
  it("names the repository's default branch, not the branch the person has checked out", async () => {
    const repos = repositories()
    const { person } = repos
    const head = await onNode(originHeadOf(person).pipe(Effect.provide(NodeServices.layer)) as never) as {
      readonly exitCode: number
      readonly text: string
    }
    expect(head.exitCode).toBe(0)
    expect(head.text.trim()).toBe("refs/remotes/origin/develop")
    const { copy } = await copied(head, repos)
    expect(gitIn(copy, "symbolic-ref", "--short", "refs/remotes/origin/HEAD")).toBe("origin/develop")
    expect(gitIn(copy, "remote", "get-url", "origin")).toBe(gitIn(person, "remote", "get-url", "origin"))
  })

  it("keeps the copy's own when the repository names no default branch", async () => {
    const { copy } = await copied({ exitCode: 1, text: "" })
    expect(gitIn(copy, "symbolic-ref", "--short", "refs/remotes/origin/HEAD")).toBe("origin/my-feature")
  })
})

describe("cleanCopy", () => {
  it("removes every untracked and ignored file of a copy but what it is told to keep", async () => {
    const copy = directory()
    const run = (...args: ReadonlyArray<string>) => execFileSync("git", ["-C", copy, ...args], { stdio: "ignore" })
    run("init", "--quiet", "--initial-branch=main")
    writeFileSync(join(copy, ".gitignore"), "ignored.txt\nkept/\n")
    writeFileSync(join(copy, "tracked.txt"), "tracked\n")
    run("add", "-A")
    run("-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "-m", "one")
    writeFileSync(join(copy, "untracked.txt"), "left by a step\n")
    writeFileSync(join(copy, "ignored.txt"), "built\n")
    execFileSync("mkdir", ["-p", join(copy, "kept")])
    writeFileSync(join(copy, "kept", "cache"), "kept\n")
    await onNode(cleanCopy(copy, ["kept"], makePlace()).pipe(Effect.provide(NodeServices.layer)))
    expect(existsSync(join(copy, "tracked.txt"))).toBe(true)
    expect(existsSync(join(copy, "untracked.txt"))).toBe(false)
    expect(existsSync(join(copy, "ignored.txt"))).toBe(false)
    expect(readFileSync(join(copy, "kept", "cache"), "utf8")).toBe("kept\n")
  })
})
