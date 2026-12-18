/**
 * Regression suite for closing unevidenced cached greens on observed targets:
 *
 * 1. Host without a recorder (macOS / Linux without strace or smthrs-observe):
 *    terminal observed targets run unstored every time, never read/write
 *    `node.keyPreview`, and catch mutations to undeclared inputs.
 * 2. Cooldown after a failed recorded attempt (24h window):
 *    a matching sealed record still answers. Misses run unstored until
 *    tracing resumes, without falling back to declared-input caching.
 * 3. Pre-existing legacy / unsealed / mismatched-recorder / untagged cache entries:
 *    refused at `cacheLookup` and `RecordStore` boundaries (local, peer, remote)
 *    even when already present on disk under `node.keyPreview` or `observed.key`.
 * 4. `heldBack` and `tryVerifiedHit` / cobuild paths:
 *    an observed target on a host without a recorder is never treated as proven,
 *    and cobuild / `tryVerifiedHit` never produces an unverified hit for it.
 */
import { Smithers as S } from "@smthrs/targets"
import * as Effect from "effect/Effect"
import * as Fs from "node:fs/promises"
import * as Os from "node:os"
import * as Path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { openCache } from "../src/Cache.ts"
import type * as Executor from "../src/Executor.ts"
import * as CacheEvidence from "../src/internal/CacheEvidence.ts"
import * as Cobuild from "../src/internal/Cobuild.ts"
import * as ObservedReads from "../src/internal/ObservedReads.ts"
import { executeEffect, ExecutionServices, executionServicesLive } from "../src/internal/PackageRunner.ts"
import * as RecordStore from "../src/internal/RecordStore.ts"
import { plan } from "../src/PackageExec.ts"
import { PackageIndex } from "../src/PackageIndex.ts"
import * as Planner from "../src/Planner.ts"

const temporary: Array<string> = []
afterEach(async () => {
  await Promise.all(temporary.splice(0).map((root) => Fs.rm(root, { recursive: true, force: true })))
})

const posixIt = it.skipIf(process.platform === "win32")

interface TestFixture {
  readonly base: string
  readonly root: string
  readonly write: (name: string, text: string, mode?: number) => Promise<void>
  readonly nodeOf: (
    name: string
  ) => Promise<NonNullable<Awaited<ReturnType<typeof plan>>["nodes"] extends ReadonlyMap<string, infer V> ? V : never>>
  readonly run: (
    names: ReadonlyArray<string>,
    services: ExecutionServices,
    extraEnv?: Readonly<Record<string, string>>
  ) => Promise<{
    readonly statuses: Record<string, string>
    readonly summary: Executor.Summary
    readonly logs: ReadonlyArray<string>
  }>
  readonly makeTracer: (body: string) => Promise<string>
}

const makeFixture = async (
  extra: Parameters<typeof S.Package>[0]["targets"] = {}
): Promise<TestFixture> => {
  // macOS limits the Unix socket for the machines lock to 103 bytes, including the temporary root.
  const scratch = process.platform === "darwin" ? "/tmp" : Os.tmpdir()
  const base = await Fs.realpath(await Fs.mkdtemp(Path.join(scratch, "smithers-observed-unstored-")))
  temporary.push(base)
  const root = Path.join(base, "ws")
  const write = async (name: string, text: string, mode = 0o644): Promise<void> => {
    const file = Path.isAbsolute(name) ? name : Path.join(root, name)
    await Fs.mkdir(Path.dirname(file), { recursive: true })
    await Fs.writeFile(file, text, { mode })
    await Fs.chmod(file, mode)
  }
  await write("undeclared.txt", "pass\n")
  await write("declared.txt", "static\n")

  // Terminal observed target declaring NO inputs (`data: []`) while reading `undeclared.txt`.
  // Under the old fallback bug, `node.keyPreview` constrained nothing it read.
  const producer = S.Shell.Test({
    sandbox: "none",
    data: [],
    shell: "echo built > produced.txt && /bin/cat undeclared.txt | /usr/bin/grep -q pass",
    observe: true
  })
  const terminal = S.Shell.Test({
    sandbox: "none",
    data: [],
    shell: "/bin/cat undeclared.txt | /usr/bin/grep -q pass",
    observe: true
  })
  const consumer = S.Shell.Test({
    sandbox: "none",
    data: [producer],
    shell: "/bin/cat produced.txt > /dev/null && /bin/cat undeclared.txt | /usr/bin/grep -q pass",
    observe: true
  })

  const report = S.Shell.Test({
    sandbox: "none",
    data: [],
    shell: "umask 077; /bin/cat undeclared.txt > report.txt",
    observe: true,
    outFiles: ["report.txt"]
  })
  const verify = S.Shell.Test({
    sandbox: "none",
    data: [report],
    shell: "/usr/bin/grep -q pass report.txt"
  })
  const audit = S.Shell.Test({
    sandbox: "none",
    data: [verify],
    shell: "test -s report.txt",
    observe: true
  })
  const suite = S.Shell.Test({
    sandbox: "none",
    data: [],
    shell: "mkdir -p results/empty && /bin/cat undeclared.txt > results/report.txt",
    observe: true,
    outDirs: ["results"]
  })

  const index = PackageIndex.make({
    root,
    workspace: S.Workspace("observed-unstored", {
      repository: "git+https://example.invalid/observed-unstored.git",
      cache: S.Cache({ directory: ".flows" }),
      host: S.Host({ bins: ["sh"] })
    }),
    factory: undefined,
    packages: [{
      file: "PACKAGE.ts",
      packagePath: "",
      value: S.Package({
        targets: {
          terminal,
          report,
          verify,
          audit,
          suite,
          producer,
          consumer,
          ...extra
        }
      })
    }]
  })

  const makeOptions = (
    names: ReadonlyArray<string>,
    logs: Array<string>,
    extraEnv: Readonly<Record<string, string>> = {}
  ) => ({
    index,
    cacheDirectory: ".flows",
    verb: "auto" as const,
    patterns: names.map((name) => `//:${name}`),
    environment: { PATH: "/usr/bin:/bin", ...extraEnv },
    log: (line: string) => {
      logs.push(line)
    }
  })

  const nodeOf = async (name: string) => {
    const planned = await plan(makeOptions([name], []))
    return planned.nodes.get(`//:${name}`)!
  }

  const run: TestFixture["run"] = async (names, services, extraEnv) => {
    const logs: Array<string> = []
    const opts = makeOptions(names, logs, extraEnv)
    const planned = await plan(opts)
    const summary = await Effect.runPromise(
      executeEffect(planned, opts).pipe(Effect.provideService(ExecutionServices, services))
    )
    const statuses = Object.fromEntries(summary.results.map((r) => [r.label.split(":")[1]!, r.status]))
    return { statuses, summary, logs }
  }

  const makeTracer = async (body: string): Promise<string> => {
    const file = Path.join(base, "tools", `tracer-${Math.random().toString(16).slice(2)}`)
    await write(
      file,
      "#!/bin/sh\nwhile [ \"$1\" != \"-o\" ]; do shift; done\nout=\"$2\"\n" +
        `while [ "$1" != "--" ]; do shift; done\nshift\n${body}\n`,
      0o755
    )
    return file
  }

  return { base, root, write, nodeOf, run, makeTracer }
}

describe("closing unevidenced cached greens on observed targets", () => {
  posixIt(
    "never caches a terminal observed target when no recorder is available (macOS / Linux no-recorder)",
    async () => {
      const fx = await makeFixture()
      const noRecorder: ExecutionServices = {
        ...executionServicesLive,
        observer: () => ({ reason: "reads cannot be observed on darwin" })
      }
      const targetNode = await fx.nodeOf("terminal")
      expect(targetNode.observed).toBeDefined()

      // First run executes unstored and writes nothing to the cache.
      const first = await fx.run(["terminal"], noRecorder)
      expect(first.statuses).toEqual({ terminal: "ran" })
      expect(first.summary.recorder).toEqual({ name: "none", why: "reads cannot be observed on darwin" })
      expect(first.summary.notStored).toEqual([
        { reason: "this host cannot record what it reads: reads cannot be observed on darwin", count: 1 }
      ])

      // Verify neither keyPreview nor observed.key was written to the cache.
      const store = await openCache({ workspaceRoot: fx.root, cacheDirectory: ".flows" })
      try {
        expect(await store.get(targetNode.keyPreview)).toBeNull()
        expect(await store.get(targetNode.observed!.key)).toBeNull()
      } finally {
        await store.close()
      }

      // Second run with nothing changed STILL runs (no false green from declared-input key).
      const second = await fx.run(["terminal"], noRecorder)
      expect(second.statuses).toEqual({ terminal: "ran" })

      // Mutating the undeclared input causes an immediate real failure instead of a false hit.
      await fx.write("undeclared.txt", "fail\n")
      const third = await fx.run(["terminal"], noRecorder)
      expect(third.statuses).toEqual({ terminal: "failed" })
    }
  )

  posixIt(
    "never falls back to declared-input caching during 24h failed-attempt cooldown on terminal targets",
    async () => {
      const fx = await makeFixture()
      const targetNode = await fx.nodeOf("terminal")
      const failingTracer = await fx.makeTracer("exit 1")
      const services: ExecutionServices = {
        ...executionServicesLive,
        observer: () => ({ tracer: failingTracer })
      }

      // First run: traced attempt fails -> plain run passes -> remembers 24h failed attempt, does not store.
      const first = await fx.run(["terminal"], services)
      expect(first.statuses).toEqual({ terminal: "ran" })

      // Second run (inside 24h cooldown): must run unstored, NEVER write keyPreview, NEVER hit.
      const second = await fx.run(["terminal"], services)
      expect(second.statuses).toEqual({ terminal: "ran" })
      expect(second.summary.results[0]?.notStored).toMatch(
        /^its recorded run failed and its plain run passed; it runs unrecorded until /
      )

      // Third run (still inside 24h cooldown): still runs, never hits!
      const third = await fx.run(["terminal"], services)
      expect(third.statuses).toEqual({ terminal: "ran" })

      const store = await openCache({ workspaceRoot: fx.root, cacheDirectory: ".flows" })
      try {
        expect(await store.get(targetNode.keyPreview)).toBeNull()
        expect(await store.get(targetNode.observed!.key)).toBeNull()
      } finally {
        await store.close()
      }

      // Mutating the undeclared file causes failure instead of a stale cached hit.
      await fx.write("undeclared.txt", "fail\n")
      const fourth = await fx.run(["terminal"], services)
      expect(fourth.statuses).toEqual({ terminal: "failed" })
    }
  )

  const host = executionServicesLive.observer(executionServicesLive.sandboxHost())
  posixIt.each([
    ["report", "report.txt", "report.txt"],
    ["suite", "results", "results/report.txt"]
  ])("preserves declared outputs on repeated observed %s runs", async (name, output, file) => {
    const fx = await makeFixture()
    const run = () => fx.run([name], executionServicesLive)
    const check = async () => {
      const path = Path.join(fx.root, file)
      expect(await Fs.readFile(path, "utf8")).toBe("pass\n")
      if (name === "report") expect((await Fs.stat(path)).mode & 0o777).toBe(0o600)
      else expect(await Fs.readdir(Path.join(fx.root, "results", "empty"))).toEqual([])
    }
    expect((await run()).statuses).toEqual({ [name]: "ran" })
    await check()
    const repeated = await run()
    await check()
    expect(repeated.statuses).toEqual({ [name]: "ran" })
    await Fs.rm(Path.join(fx.root, output), { recursive: true })
    expect((await run()).statuses).toEqual({ [name]: "ran" })
    await check()
  })

  posixIt("rechecks a plain consumer when the observed report changes", async () => {
    const fx = await makeFixture()
    const run = () => fx.run(["verify"], executionServicesLive)
    expect((await run()).statuses).toEqual({ report: "ran", verify: "ran" })
    await fx.write("undeclared.txt", "fail\n")
    expect((await run()).statuses).toEqual({ report: "ran", verify: "failed" })
  })

  posixIt("keeps indirect consumers of observed outputs out of the cache", async () => {
    const fx = await makeFixture()
    const run = () => fx.run(["audit"], executionServicesLive)
    const fresh = { report: "ran", verify: "ran", audit: "ran" }
    expect((await run()).statuses).toEqual(fresh)
    expect((await run()).statuses).toEqual(fresh)
  })

  posixIt("keeps a terminal step's files when its record answers after another step ran", async () => {
    // A plain step cannot be answered together with the observed step. The second run finds the hit on the machine.
    const prepare = S.Shell.Test({ sandbox: "none", machine: "ci", shell: "true" })
    const upload = S.Shell.Test({
      sandbox: "none",
      machine: "ci",
      data: [prepare],
      shell: "echo covered > coverage.txt",
      observe: true
    })
    const fx = await makeFixture({ prepare, upload })
    const tracer = await fx.makeTracer(
      `echo '1 openat(AT_FDCWD, "coverage.txt", O_WRONLY|O_CREAT|O_TRUNC, 0666) = 3' > "$out"\nexec "$@"`
    )
    const kept = Path.join(fx.base, "kept")
    const run = () =>
      fx.run(["upload"], { ...executionServicesLive, observer: () => ({ tracer }) }, {
        SMTHRS_MACHINES: Path.join(fx.base, "machines"),
        SMTHRS_KEEP_MACHINES: JSON.stringify({ ci: kept })
      })
    expect((await run()).statuses).toEqual({ prepare: "ran", upload: "ran" })
    const coverage = Path.join(kept, "coverage.txt")
    expect(await Fs.readFile(coverage, "utf8")).toBe("covered\n")
    const archives = await Fs.readdir(Path.join(fx.root, ".flows", "kept"))
    expect(archives.filter((name) => name.endsWith(".tar"))).toHaveLength(1)
    await Fs.writeFile(coverage, "stale\n")
    expect((await run()).statuses).toEqual({ prepare: "ran", upload: "hit" })
    expect(await Fs.readFile(coverage, "utf8")).toBe("covered\n")
    await expect(Fs.stat(Path.join(fx.root, "coverage.txt"))).rejects.toMatchObject({ code: "ENOENT" })
  })

  posixIt("keeps declared outputs private to their machine", async () => {
    const job = S.Shell.Test({
      sandbox: "none",
      machine: "ci",
      shell: "umask 077; /bin/cat undeclared.txt > private.txt",
      observe: true,
      outFiles: ["private.txt"]
    })
    const fx = await makeFixture({ job })
    const kept = Path.join(fx.base, "kept")
    for (const value of ["one", "two"]) {
      await fx.write("undeclared.txt", value)
      const result = await fx.run(["job"], executionServicesLive, {
        SMTHRS_MACHINES: Path.join(fx.base, "machines"),
        SMTHRS_KEEP_MACHINES: JSON.stringify({ ci: kept })
      })
      expect(result.statuses, JSON.stringify(result.summary.results)).toEqual({ job: "ran" })
      expect(await Fs.readFile(Path.join(kept, "private.txt"), "utf8")).toBe(value)
      await expect(Fs.stat(Path.join(fx.root, "private.txt"))).rejects.toMatchObject({ code: "ENOENT" })
    }
  })

  posixIt("refuses a declared output that would be discarded with the observed overlay", async () => {
    const base = S.Filegroup({ srcs: [S.file("//declared.txt")] })
    const overlay = S.Overlay({ base, replace: { "declared.txt": S.file("//undeclared.txt") } })
    const copy = S.Shell.Test({
      sandbox: "none",
      data: [overlay],
      shell: "/bin/cat declared.txt > copy.txt",
      observe: true,
      outFiles: ["copy.txt"]
    })
    const fx = await makeFixture({ base, overlay, copy })
    const result = await fx.run(["copy"], executionServicesLive)
    expect(result.statuses["copy"]).toBe("failed")
    expect(result.summary.results.find((row) => row.label === "//:copy")?.error).toContain("without S.Overlay")
    expect(await Fs.readFile(Path.join(fx.root, "declared.txt"), "utf8")).toBe("static\n")
  })

  it.skipIf("reason" in host)("reuses matching records during cooldown and retries tracing on expiry", async () => {
    const fx = await makeFixture()
    const node = await fx.nodeOf("terminal")
    const run = () => fx.run(["terminal"], executionServicesLive)
    const writer = {
      build: await Planner.implementationFingerprint(),
      recorder: "supervisor" in host && host.supervisor ? ObservedReads.recorder() : "strace"
    }
    const remember = (at: number) =>
      CacheEvidence.rememberFailedAttempt(
        fx.root,
        ".flows",
        node.observed!.key,
        writer,
        { label: node.label, denied: [], output: ["failed"] },
        at
      )

    // A previous traced pass can still answer after a later recording failed.
    expect((await run()).statuses).toEqual({ terminal: "ran" })
    await remember(Date.now())
    expect((await run()).statuses).toEqual({ terminal: "hit" })

    await fx.write("undeclared.txt", "changed but still pass\n")
    const miss = await run()
    expect(miss.statuses).toEqual({ terminal: "ran" })
    expect(miss.summary.results[0]?.notStored).toContain("runs unrecorded until")
    expect((await run()).statuses).toEqual({ terminal: "ran" })

    await remember(Date.now() - CacheEvidence.attemptMemoryMs)
    const retried = await run()
    expect(retried.statuses).toEqual({ terminal: "ran" })
    expect(retried.summary.results[0]?.notStored).toBeUndefined()
    expect((await run()).statuses).toEqual({ terminal: "hit" })
  })

  posixIt(
    "refuses pre-existing legacy keyPreview cache entries (no recorder, cooldown, and active recorder)",
    async () => {
      const fx = await makeFixture()
      const targetNode = await fx.nodeOf("terminal")

      // Seed a legacy plain Shell.Test entry under `node.keyPreview` as older builds wrote.
      const store = await openCache({ workspaceRoot: fx.root, cacheDirectory: ".flows" })
      try {
        await store.put(targetNode.keyPreview, {
          key: targetNode.keyPreview,
          target: targetNode.rule,
          label: targetNode.label,
          exitOk: true,
          output: { kind: "shell-test", stdout: "", stderr: "" },
          storedAt: new Date().toISOString()
        })
      } finally {
        await store.close()
      }

      // Mutate undeclared file so if the legacy entry were accepted we'd get a false green hit!
      await fx.write("undeclared.txt", "fail\n")

      // 1. Without a recorder: must refuse legacy entry and run (failing on real mutation).
      const noRecorder: ExecutionServices = {
        ...executionServicesLive,
        observer: () => ({ reason: "strace is not installed" })
      }
      const r1 = await fx.run(["terminal"], noRecorder)
      expect(r1.statuses).toEqual({ terminal: "failed" })

      // 2. During 24h cooldown with an active recorder: must refuse legacy entry and run (failing).
      const okTracer = await fx.makeTracer(
        "\"$@\" || exit $?\nprintf '1 access(\"/nonexistent\", F_OK) = -1 ENOENT (No such file or directory)\\n' > \"$out\""
      )
      await CacheEvidence.rememberFailedAttempt(
        fx.root,
        ".flows",
        targetNode.observed!.key,
        { build: await Planner.implementationFingerprint(), recorder: "strace" },
        { label: targetNode.label, denied: [], output: ["failed"] }
      )
      const r2 = await fx.run(["terminal"], { ...executionServicesLive, observer: () => ({ tracer: okTracer }) })
      expect(r2.statuses).toEqual({ terminal: "failed" })
    }
  )

  posixIt("refuses legacy unsealed or mismatched-recorder entries under observed.key", async () => {
    const fx = await makeFixture()
    const targetNode = await fx.nodeOf("terminal")
    const cas = RecordStore.contentStore(fx.root, ".flows")
    const record: ObservedReads.Record = {
      id: "legacy-id",
      reads: [[Path.join(fx.root, "undeclared.txt"), "-"]],
      lists: []
    }
    const stored = ObservedReads.store(record, [])!
    // Unsealed legacy entry (no `recorder` / `sealed: true` proof).
    const unsealedEntry = await RecordStore.save(cas, stored)
    expect(RecordStore.isSealed(unsealedEntry)).toBe(false)
    expect(RecordStore.references(unsealedEntry, { requireSealed: true })).toEqual([])

    const store = await openCache({ workspaceRoot: fx.root, cacheDirectory: ".flows" })
    try {
      await store.put(targetNode.observed!.key, {
        key: targetNode.observed!.key,
        target: targetNode.rule,
        label: targetNode.label,
        exitOk: true,
        output: unsealedEntry,
        storedAt: new Date().toISOString()
      })
    } finally {
      await store.close()
    }

    // Tracer that emits a single missing probe so the run stores a valid sealed record.
    const validTracer = await fx.makeTracer(
      "\"$@\" || exit $?\nprintf '1 access(\"/nonexistent-sealed-probe\", F_OK) = -1 ENOENT (No such file or directory)\\n' > \"$out\""
    )
    const tracedServices: ExecutionServices = {
      ...executionServicesLive,
      observer: () => ({ tracer: validTracer })
    }

    // Legacy unsealed entry MUST be refused -> target runs and writes a sealed entry.
    const first = await fx.run(["terminal"], tracedServices)
    expect(first.statuses).toEqual({ terminal: "ran" })

    // Verify stored entry now carries `{ recorder: "strace", sealed: true }`.
    const storeCheck = await openCache({ workspaceRoot: fx.root, cacheDirectory: ".flows" })
    let savedEntry: unknown
    try {
      savedEntry = (await storeCheck.get(targetNode.observed!.key))?.output
    } finally {
      await storeCheck.close()
    }
    expect(RecordStore.isSealed(savedEntry, "strace")).toBe(true)

    // Subsequent run hits the sealed entry.
    const second = await fx.run(["terminal"], tracedServices)
    expect(second.statuses).toEqual({ terminal: "hit" })

    // Overwrite entry with a mismatched recorder proof -> MUST be refused!
    const wrongRecorderEntry = await RecordStore.save(cas, stored, {
      recorder: "smthrs-observe:0000000000000000000000000000000000000000000000000000000000000000",
      sealed: true
    })
    const storeTamper = await openCache({ workspaceRoot: fx.root, cacheDirectory: ".flows" })
    try {
      await storeTamper.put(targetNode.observed!.key, {
        key: targetNode.observed!.key,
        target: targetNode.rule,
        label: targetNode.label,
        exitOk: true,
        output: wrongRecorderEntry,
        storedAt: new Date().toISOString()
      })
    } finally {
      await storeTamper.close()
    }
    const third = await fx.run(["terminal"], tracedServices)
    expect(third.statuses).toEqual({ terminal: "ran" })
  })

  posixIt("keeps observed chains unstored and ineligible for cobuild when no recorder exists", async () => {
    const fx = await makeFixture()
    const producerNode = await fx.nodeOf("producer")
    expect(Cobuild.isEligibleNode(producerNode, {
      readCache: true,
      heldBack: false,
      remotelyPublishable: true
    })).toBe(false)

    // Even with SMITHERS_COBUILD_CONTEXT enabled and a seeded legacy entry, neither producer nor consumer hits.
    const store = await openCache({ workspaceRoot: fx.root, cacheDirectory: ".flows" })
    try {
      for (const name of ["producer", "consumer"] as const) {
        const node = await fx.nodeOf(name)
        await store.put(node.keyPreview, {
          key: node.keyPreview,
          target: node.rule,
          label: node.label,
          exitOk: true,
          output: { kind: "shell-test", stdout: "", stderr: "" },
          storedAt: new Date().toISOString()
        })
      }
    } finally {
      await store.close()
    }

    const noRecorder: ExecutionServices = {
      ...executionServicesLive,
      observer: () => ({ reason: "strace cannot trace a process on this host" })
    }
    const first = await fx.run(["consumer"], noRecorder, { SMITHERS_COBUILD_CONTEXT: "ctx-test" })
    expect(first.statuses).toEqual({ producer: "ran", consumer: "ran" })
    const second = await fx.run(["consumer"], noRecorder, { SMITHERS_COBUILD_CONTEXT: "ctx-test" })
    expect(second.statuses).toEqual({ producer: "ran", consumer: "ran" })
  })

  posixIt("refuses untagged legacy cache entries for CacheEvidence rules", async () => {
    const base = await Fs.realpath(await Fs.mkdtemp(Path.join(Os.tmpdir(), "smithers-evidence-untagged-")))
    temporary.push(base)
    const root = Path.join(base, "ws")
    await Fs.mkdir(Path.join(root, "pkg"), { recursive: true })
    await Fs.mkdir(Path.join(root, "node_modules"), { recursive: true })
    await Fs.writeFile(Path.join(root, "package.json"), "{\"name\":\"ws\"}\n")
    await Fs.writeFile(Path.join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n")
    await Fs.writeFile(Path.join(root, "pkg", "source.ts"), "export const x = 1\n")
    await Fs.writeFile(Path.join(root, "pkg", "case.test.mjs"), "process.exit(1)\n")
    await Fs.writeFile(Path.join(root, "pkg", "package.json"), "{\"name\":\"pkg\"}\n")

    const index = PackageIndex.make({
      root,
      workspace: S.Workspace("evidence-untagged", {
        repository: "git+https://example.invalid/evidence-untagged.git",
        cache: S.Cache({ directory: ".flows" }),
        runtime: S.Runtime.Node({ version: ">=20.0.0" }),
        packageManager: S.PackageManager.Pnpm({
          manifest: S.file("//package.json"),
          lockfile: S.file("//pnpm-lock.yaml"),
          version: "10.0.0"
        }),
        nodeModules: S.Npm.NodeModules({ packageJson: S.file("//package.json") }),
        host: S.Host({ bins: ["sh"] }),
        sandboxes: S.Sandboxes({ default: S.Sandbox.None() })
      }),
      factory: undefined,
      packages: [{
        file: "pkg/PACKAGE.ts",
        packagePath: "pkg",
        value: S.Package({
          targets: {
            node: S.NodeTest({
              runner: S.testRunner([S.file("case.test.mjs")]),
              srcs: [S.file("source.ts")],
              cwd: "pkg"
            })
          }
        })
      }]
    })

    const opts = {
      index,
      cacheDirectory: ".flows",
      verb: "auto" as const,
      patterns: ["//pkg:node"],
      environment: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
      log: () => {}
    }
    const planned = await plan(opts)
    const nodeTarget = planned.nodes.get("//pkg:node")!
    expect(nodeTarget.evidence).toBeDefined()

    // Seed a legacy bare entry without CacheEvidence.record wrapper.
    const store = await openCache({ workspaceRoot: root, cacheDirectory: ".flows" })
    try {
      await store.put(nodeTarget.keyPreview, {
        key: nodeTarget.keyPreview,
        target: nodeTarget.rule,
        label: nodeTarget.label,
        exitOk: true,
        output: { result: { exitCode: 0 } },
        storedAt: new Date().toISOString()
      })
    } finally {
      await store.close()
    }

    const summary = await Effect.runPromise(
      executeEffect(planned, opts).pipe(Effect.provideService(ExecutionServices, executionServicesLive))
    )
    // Legacy untagged entry MUST be refused -> test runs and fails instead of returning false green!
    expect(summary.results[0]?.status).toBe("failed")
  })
})
