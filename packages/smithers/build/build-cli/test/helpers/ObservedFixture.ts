/**
 * A shell test that asks to be observed, end to end.
 *
 * Every case plans and executes real targets through the PACKAGE.ts surface.
 * The check is a real shell command: it reads a file, lists a directory and
 * reads what it finds there, and looks for a file that may be missing. The
 * tracer is the host's own `strace`, so the cases that need it run on Linux
 * hosts that have it. A host without a tracer, and a tracer that fails, are
 * supplied through the execution services.
 */
import { Smithers as S } from "@smthrs/targets"
import * as ExecSandbox from "@smthrs/targets/ExecSandbox"
import * as Effect from "effect/Effect"
import * as Fs from "node:fs/promises"
import * as Os from "node:os"
import * as Path from "node:path"
import { afterEach, it } from "vitest"
import type * as Executor from "../../src/Executor.ts"
import * as ObservedReads from "../../src/internal/ObservedReads.ts"
import { executeEffect, ExecutionServices, executionServicesLive } from "../../src/internal/PackageRunner.ts"
import { plan } from "../../src/PackageExec.ts"
import { PackageIndex } from "../../src/PackageIndex.ts"

export const temporary: Array<string> = []
afterEach(async () => {
  await Promise.all(temporary.splice(0).map((root) => Fs.rm(root, { recursive: true, force: true })))
})

/** The host's tracer, when it has one that can trace a process here. */
export const host = ObservedReads.observer(ExecSandbox.host())
export const tracedIt = it.skipIf("reason" in host)

export const posixIt = it.skipIf(process.platform === "win32")

export const withPath = async <A>(path: string, body: () => Promise<A>): Promise<A> => {
  const previous = process.env["PATH"]
  process.env["PATH"] = path
  try {
    return await body()
  } finally {
    process.env["PATH"] = previous
  }
}

/**
 * The check: fails when `input.txt` holds `fail`, reads every file in
 * `tests`, and reads `optional.cfg` when there is one.
 */
const check = [
  "case \"$(/bin/cat input.txt)\" in *fail*) exit 1 ;; esac",
  "for file in tests/*; do /bin/cat \"$file\" > /dev/null || exit 1; done",
  "if [ -f optional.cfg ]; then /bin/cat optional.cfg > /dev/null; fi"
].join("\n")

interface FixtureOptions {
  readonly check?: string
  /** Paths the check declares as files of the workspace apart from: none unless given. */
  readonly exclude?: ReadonlyArray<string>
  readonly observe?: boolean | { readonly ignore?: ReadonlyArray<string>; readonly quiet?: ReadonlyArray<string> }
}

export const fixture = async (settings: FixtureOptions = {}) => {
  const base = await Fs.realpath(await Fs.mkdtemp(Path.join(Os.tmpdir(), "smithers-observed-run-")))
  temporary.push(base)
  const root = Path.join(base, "ws")
  const write = async (name: string, text: string, mode = 0o644): Promise<void> => {
    const file = Path.isAbsolute(name) ? name : Path.join(root, name)
    await Fs.mkdir(Path.dirname(file), { recursive: true })
    await Fs.writeFile(file, text, { mode })
    await Fs.chmod(file, mode)
  }
  await write("input.txt", "pass\n")
  await write("tests/a.test", "a\n")
  await write("docs/readme.md", "nothing reads this\n")
  await write("volatile.txt", "1\n")
  const declared = {
    sandbox: "none" as const,
    data: [settings.exclude === undefined ? S.glob("**") : S.glob("**", { exclude: settings.exclude })]
  }
  // A step that always runs before the test, as an install does.
  const setup = S.Shell.Build({
    shell: "mkdir -p .flows/ci && : > .flows/ci/setup",
    outFiles: ["//.flows/ci/setup"],
    cache: false,
    sandbox: "none",
    data: []
  })
  const index = PackageIndex.make({
    root,
    workspace: S.Workspace("observed", {
      repository: "git+https://example.invalid/observed.git",
      cache: S.Cache({ directory: ".flows" }),
      host: S.Host({ bins: ["sh"] })
    }),
    factory: undefined,
    packages: [{
      file: "PACKAGE.ts",
      packagePath: "",
      value: S.Package({
        targets: {
          check: S.Shell.Test({ ...declared, shell: settings.check ?? check, observe: settings.observe ?? true }),
          setup,
          second: S.Shell.Test({
            sandbox: "none",
            data: [S.glob("**"), setup],
            shell: "/bin/cat input.txt > /dev/null",
            observe: true
          }),
          plain: S.Shell.Test({ ...declared, shell: "/bin/cat input.txt > /dev/null", observe: false })
        }
      })
    }]
  })
  const environment = {
    PATH: [...("tracer" in host ? [Path.dirname(host.tracer)] : []), "/usr/bin", "/bin"].join(Path.delimiter)
  }
  const label = (name: string): string => `//:${name}`
  const logs: Array<string> = []
  const options = (names: ReadonlyArray<string>) => ({
    index,
    cacheDirectory: ".flows",
    verb: "auto" as const,
    patterns: names.map(label),
    environment,
    log: (line: string) => {
      logs.push(line)
    }
  })
  const node = async (name: string) => (await plan(options([name]))).nodes.get(label(name))!
  /** Plans and executes the named targets; answers each one's status by name. */
  const run = async (
    names: ReadonlyArray<string> = ["check"],
    services: ExecutionServices = executionServicesLive
  ): Promise<Record<string, string>> => {
    const summary = await withPath(environment.PATH, async () =>
      Effect.runPromise(
        executeEffect(await plan(options(names)), options(names)).pipe(
          Effect.provideService(ExecutionServices, services)
        )
      ))
    reasons.splice(0, reasons.length, ...summary.results.map((result) => result.notReused))
    summaries.push(summary)
    return Object.fromEntries(summary.results.map((result) => [result.label.split(":")[1]!, result.status]))
  }
  /** Why each target of the last run was not reused, in the run's order. */
  const reasons: Array<string | undefined> = []
  /** Every run's summary, in order. */
  const summaries: Array<Executor.Summary> = []
  /** A program that stands where the tracer does and runs `body` with the command in `"$@"` and the trace file in `$out`. */
  const tracer = async (body: string): Promise<ExecutionServices> => {
    const file = Path.join(base, "tools", "tracer")
    await write(
      file,
      "#!/bin/sh\nwhile [ \"$1\" != \"-o\" ]; do shift; done\nout=\"$2\"\n" +
        `while [ "$1" != "--" ]; do shift; done\nshift\n${body}\n`,
      0o755
    )
    return { ...executionServicesLive, observer: () => ({ tracer: file }) }
  }
  const attempts = async (): Promise<
    ReadonlyArray<{
      readonly label: string
      readonly output: ReadonlyArray<string>
      readonly build?: string
      readonly recorder?: string
    }>
  > => {
    const directory = Path.join(root, ".flows", "evidence")
    const names = await Fs.readdir(directory).catch(() => [])
    return Promise.all(names.map(async (name) => JSON.parse(await Fs.readFile(Path.join(directory, name), "utf8"))))
  }
  /** What a run's traces left behind: nothing, once the run is over. */
  const traceFiles = async (): Promise<ReadonlyArray<string>> =>
    (await Fs.readdir(Path.join(root, ".flows", "tmp")).catch(() => [])).filter((name) => name.startsWith("reads-"))
  return { base, root, write, run, node, logs, reasons, summaries, tracer, attempts, traceFiles }
}
