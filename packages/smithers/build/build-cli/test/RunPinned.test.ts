/**
 * Steps of a CI job whose records are pinned to the run that made them.
 *
 * The execution cases plan and run real targets on real machines. The tracer
 * is a script that counts its runs and writes down the two files the steps
 * read, so they also run on a host without strace.
 */
import { Smithers as S } from "@smthrs/targets"
import * as Effect from "effect/Effect"
import * as Fs from "node:fs/promises"
import * as Os from "node:os"
import * as Path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import * as ObservedReads from "../src/internal/ObservedReads.ts"
import { executeEffect, ExecutionServices, executionServicesLive } from "../src/internal/PackageRunner.ts"
import * as RunPinned from "../src/internal/RunPinned.ts"
import { plan } from "../src/PackageExec.ts"
import { PackageIndex } from "../src/PackageIndex.ts"

const temporary: Array<string> = []
afterEach(async () => {
  await Promise.all(temporary.splice(0).map((root) => Fs.rm(root, { recursive: true, force: true })))
})

const posixIt = it.skipIf(process.platform === "win32")

const run = (digit: number): string => `7810023349${digit}`

describe("pinned", () => {
  const record = (id: string | undefined, extra: Partial<ObservedReads.Record> = {}): ObservedReads.Record => ({
    reads: [],
    lists: [],
    variables: [["GITHUB_SHA", "sha"], [RunPinned.variable, ObservedReads.heldAs(id)]],
    ...extra
  })
  const now = { [RunPinned.variable]: run(9) }

  it("holds when the records are of two or more other runs", () => {
    expect(RunPinned.pinned([record(run(1)), record(run(2))], now)).toBe(true)
    expect(RunPinned.pinned([record(run(1)), record(run(1)), record(run(2))], now)).toBe(true)
  })

  it.each<readonly [string, ReadonlyArray<ObservedReads.Record>, ObservedReads.Variables["values"]]>([
    ["there is no record", [], now],
    ["there is one record", [record(run(1))], now],
    ["the records are of one run", [record(run(1)), record(run(1))], now],
    ["one record is of this run", [record(run(1)), record(run(2)), record(run(9))], now],
    ["one record holds no variable", [record(run(1)), record(run(2)), { reads: [], lists: [] }], now],
    ["one record was made with no id", [record(run(1)), record(run(2)), record(undefined)], now],
    ["one run left a program running", [record(run(1)), record(run(2), { running: true })], now],
    ["this run has no id", [record(run(1)), record(run(2))], {}],
    ["this run's id is empty", [record(run(1)), record(run(2))], { [RunPinned.variable]: "" }]
  ])("does not hold when %s", (_, records, values) => {
    expect(RunPinned.pinned(records, values)).toBe(false)
  })

  it("probes every eighth workflow run, reruns and unknown run numbers", () => {
    const values = { GITHUB_RUN_ATTEMPT: "1", GITHUB_RUN_NUMBER: "17" }
    expect(RunPinned.probe(values)).toBe(false)
    expect(RunPinned.probe({ ...values, GITHUB_RUN_ATTEMPT: "2" })).toBe(true)
    for (const number of ["", "0", "16", "-1", "foo", "1.5", undefined]) {
      expect(RunPinned.probe({ ...values, GITHUB_RUN_NUMBER: number })).toBe(true)
    }
  })
})

const fixture = async () => {
  // macOS limits the Unix socket for the machines lock to 103 bytes, including the temporary root.
  const scratch = process.platform === "darwin" ? "/tmp" : Os.tmpdir()
  const base = await Fs.realpath(await Fs.mkdtemp(Path.join(scratch, "smithers-run-pinned-")))
  temporary.push(base)
  const root = Path.join(base, "ws")
  await Fs.mkdir(root)
  const write = (name: string, text: string) => Fs.writeFile(Path.join(root, name), text)
  const traced = Path.join(base, "traced")
  const ran = Path.join(base, "ran")
  const count = async (file: string): Promise<number> =>
    (await Fs.readFile(file, "utf8").catch(() => "")).split("\n").filter((line) => line !== "").length

  /** Prints the run's id, so its record holds it, and fails in the run whose id ends in 8. */
  const printing = `echo ran >> '${ran}'\necho "run $GITHUB_RUN_ID"\ncase "$GITHUB_RUN_ID" in *8) exit 1;; esac\n`
  await write("input.txt", "one\n")
  await write("print.sh", printing)
  const tracer = Path.join(base, "tracer")
  await Fs.writeFile(
    tracer,
    [
      "#!/bin/sh",
      "while [ \"$1\" != \"-o\" ]; do shift; done",
      "out=\"$2\"",
      "while [ \"$1\" != \"--\" ]; do shift; done",
      "shift",
      `echo traced >> '${traced}'`,
      "echo '1 openat(AT_FDCWD, \"input.txt\", O_RDONLY) = 3' > \"$out\"",
      "echo '1 openat(AT_FDCWD, \"print.sh\", O_RDONLY) = 3' >> \"$out\"",
      "exec \"$@\"",
      ""
    ].join("\n"),
    { mode: 0o755 }
  )

  const step = (
    shell: string,
    options: { readonly machine?: string; readonly data?: ReadonlyArray<ReturnType<typeof S.Shell.Test>> } = {}
  ) =>
    S.Shell.Test({
      sandbox: "none",
      data: [...(options.data ?? [])],
      shell,
      observe: { env: [RunPinned.variable, "GITHUB_RUN_ATTEMPT", "GITHUB_RUN_NUMBER"], byValue: [RunPinned.variable] },
      ...(options.machine === undefined ? {} : { machine: options.machine })
    })
  const alone = step("/bin/sh print.sh", { machine: "alone" })
  const local = step("/bin/sh print.sh")
  const first = step("/bin/sh print.sh; true", { machine: "pair" })
  const second = step("/bin/sh print.sh; : second", { machine: "pair", data: [first] })
  const setup = step("/bin/sh print.sh; : setup", { machine: "mixed" })
  const reusable = step("/bin/cat input.txt", { machine: "mixed", data: [setup] })
  const index = PackageIndex.make({
    root,
    workspace: S.Workspace("run-pinned", {
      repository: "git+https://example.invalid/run-pinned.git",
      cache: S.Cache({ directory: ".flows" }),
      host: S.Host({ bins: ["sh"] })
    }),
    factory: undefined,
    packages: [{
      file: "PACKAGE.ts",
      packagePath: "",
      value: S.Package({ targets: { alone, local, first, second, setup, reusable } })
    }]
  })
  /** One CI run of a target and what it waits for: each result, and how many recorded and real runs there were. */
  const ci = async (name: string, id: string, number = "3") => {
    const before = { traced: await count(traced), ran: await count(ran) }
    const options = {
      index,
      cacheDirectory: ".flows",
      verb: "auto" as const,
      patterns: [`//:${name}`],
      environment: {
        PATH: "/usr/bin:/bin",
        SMTHRS_MACHINES: Path.join(base, "machines"),
        GITHUB_RUN_ID: id,
        GITHUB_RUN_NUMBER: number,
        GITHUB_RUN_ATTEMPT: "1"
      },
      log: () => {}
    }
    const summary = await Effect.runPromise(
      executeEffect(await plan(options), options).pipe(
        Effect.provideService(ExecutionServices, { ...executionServicesLive, observer: () => ({ tracer }) })
      )
    )
    const results = Object.fromEntries(summary.results.map((result) => [result.label.slice(3), result]))
    return {
      results,
      statuses: Object.fromEntries(Object.entries(results).map(([label, result]) => [label, result.status])),
      traced: await count(traced) - before.traced,
      ran: await count(ran) - before.ran
    }
  }
  return { write, ci }
}

describe("a step of a CI job whose records are all of other runs", () => {
  posixIt("traces the real command but stops storing repeated misses after two runs", async () => {
    const { ci } = await fixture()
    for (const id of [run(1), run(2)]) {
      expect(await ci("alone", id)).toMatchObject({ statuses: { alone: "ran" }, traced: 1, ran: 1 })
    }
    for (const id of [run(3), run(4), run(4)]) {
      const plain = await ci("alone", id)
      expect(plain).toMatchObject({ statuses: { alone: "ran" }, traced: 1, ran: 1 })
      expect(plain.results["alone"]).toMatchObject({
        notStored: RunPinned.reason,
        notReused: "the variable GITHUB_RUN_ID has another value"
      })
    }
    // The records of the first two runs still answer those runs.
    expect(await ci("alone", run(1))).toMatchObject({ statuses: { alone: "hit" }, traced: 0, ran: 0 })
  })

  posixIt("runs changed code and rediscovers reuse on the next probe", async () => {
    const { ci, write } = await fixture()
    for (const id of [run(1), run(2)]) await ci("alone", id)
    await write("print.sh", "exit 2\n")
    expect(await ci("alone", run(3))).toMatchObject({ statuses: { alone: "failed" }, traced: 1 })
    await write("print.sh", "echo fixed\n")
    expect((await ci("alone", run(4))).results["alone"]?.notStored).toBe(RunPinned.reason)
    expect(await ci("alone", run(5), "8")).toMatchObject({ statuses: { alone: "ran" }, traced: 1 })
    expect(await ci("alone", run(6), "9")).toMatchObject({ statuses: { alone: "hit" }, traced: 0 })
  })

  posixIt("fails when its command fails in this run", async () => {
    const { ci } = await fixture()
    for (const id of [run(1), run(2)]) await ci("alone", id)
    expect(await ci("alone", run(8))).toMatchObject({ statuses: { alone: "failed" }, traced: 1, ran: 2 })
    expect(await ci("alone", run(9))).toMatchObject({ statuses: { alone: "ran" }, traced: 1, ran: 1 })
  })

  posixIt("covers a job whose later steps are pinned too", async () => {
    const { ci } = await fixture()
    const statuses = { first: "ran", second: "ran" }
    for (const id of [run(1), run(2)]) {
      expect(await ci("second", id)).toMatchObject({ statuses, traced: 2, ran: 2 })
    }
    const repeated = await ci("second", run(3))
    expect(repeated).toMatchObject({ statuses, traced: 2, ran: 2 })
    expect(repeated.results["first"]?.notStored).toBe(RunPinned.reason)
    expect(repeated.results["second"]?.notStored).toBe(RunPinned.reason)
  })

  posixIt("stays recorded before a step whose record answers other runs", async () => {
    const { ci } = await fixture()
    expect(await ci("reusable", run(1))).toMatchObject({ statuses: { setup: "ran", reusable: "ran" }, traced: 2 })
    for (const id of [run(2), run(3), run(4)]) {
      const mixed = await ci("reusable", id)
      expect(mixed.results["setup"]?.notStored).toBeUndefined()
      expect(mixed).toMatchObject({ statuses: { setup: "ran", reusable: "hit" }, traced: 1, ran: 1 })
    }
  })

  posixIt("stays recorded outside a CI job's machine", async () => {
    const { ci } = await fixture()
    for (const id of [run(1), run(2), run(3)]) {
      const local = await ci("local", id)
      expect(local.results["local"]?.notStored).toBeUndefined()
      expect(local).toMatchObject({ statuses: { local: "ran" }, traced: 1, ran: 1 })
    }
  })
})
