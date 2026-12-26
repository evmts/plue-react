// Exercise producer and consumer steps together, including restoration in a fresh checkout.
import { Smithers as S } from "@smthrs/targets"
import * as Effect from "effect/Effect"
import { spawnSync } from "node:child_process"
import * as NodeFs from "node:fs"
import * as Fs from "node:fs/promises"
import * as Net from "node:net"
import * as Os from "node:os"
import * as Path from "node:path"
import * as Zlib from "node:zlib"
import { describe, expect } from "vitest"
import type * as Executor from "../src/Executor.ts"
import * as CacheEvidence from "../src/internal/CacheEvidence.ts"
import * as ObservedManifest from "../src/internal/ObservedManifest.ts"
import * as ObservedReads from "../src/internal/ObservedReads.ts"
import { executeEffect, ExecutionServices, executionServicesLive } from "../src/internal/PackageRunner.ts"
import { plan } from "../src/PackageExec.ts"
import { PackageIndex } from "../src/PackageIndex.ts"
import { fixture, host as observer, posixIt, temporary, tracedIt, withPath } from "./helpers/ObservedFixture.ts"

const host = observer

/**
 * A job as a CI runs it: four steps, each after the one before, in one
 * checkout. `install` and `build` leave files the later steps read; `lint`
 * and `test` leave none. Every step notes that it ran in the build's own
 * cache directory, which no record holds.
 */
const job = async (
  settings: { readonly shared?: boolean; readonly install?: string | ((outside: string) => string) } = {}
) => {
  const base = await Fs.realpath(await Fs.mkdtemp(Path.join(Os.tmpdir(), "smithers-observed-job-")))
  // A directory that is neither in the workspace nor temporary, as a home directory is.
  const outside = await Fs.realpath(await Fs.mkdtemp("/var/tmp/smithers-observed-outside-"))
  temporary.push(base, outside)
  const root = Path.join(base, "ws")
  const write = async (name: string, text: string, mode = 0o644): Promise<void> => {
    const file = Path.isAbsolute(name) ? name : Path.join(root, name)
    await Fs.mkdir(Path.dirname(file), { recursive: true })
    await Fs.writeFile(file, text, { mode })
    await Fs.chmod(file, mode)
  }
  await write("lock.txt", "locked 1\n")
  await write("registry.cfg", "registry 1\n")
  await write("src/a.txt", "source 1\n")
  await write("tests/t.txt", "test 1\n")
  await write("lint.cfg", "lint 1\n")
  await write("docs/readme.md", "nothing reads this\n")
  await write(".flows/runs.log", "")
  const files = settings.shared === true ? S.Filegroup({ srcs: [S.glob("**")] }) : S.glob("**")
  const step = (name: string, shell: string, after: ReadonlyArray<unknown>, observe = true) =>
    S.Shell.Test({
      sandbox: "none",
      shell: `echo ${name} >> .flows/runs.log\n${shell}`,
      observe,
      data: [files, ...after] as never
    })
  const installing =
    "/bin/cat registry.cfg > /dev/null\npython3 -c 'import os\ntry: os.mkdir(\"deps\")\nexcept FileExistsError: pass'\n/bin/cat lock.txt > deps/installed.txt"
  const install = step(
    "install",
    typeof settings.install === "function" ? settings.install(outside) : settings.install ?? installing,
    []
  )
  const build = step("build", "/bin/cat deps/installed.txt src/a.txt > deps/built.txt", [install])
  const lint = step("lint", "/bin/cat lint.cfg src/a.txt > /dev/null", [build])
  const test = step(
    "test",
    "case \"$(/bin/cat tests/t.txt)\" in *fail*) exit 1 ;; esac\n/bin/cat deps/built.txt > /dev/null",
    [lint]
  )
  // A target keyed by its declared files, which waits for the build as the test does.
  const after = step("after", "/bin/cat deps/built.txt > /dev/null", [build], false)
  const index = PackageIndex.make({
    root,
    workspace: S.Workspace("observed-job", {
      repository: "git+https://example.invalid/observed-job.git",
      cache: S.Cache({ directory: ".flows" }),
      host: S.Host({ bins: ["sh"] })
    }),
    factory: undefined,
    packages: [{
      file: "PACKAGE.ts",
      packagePath: "",
      value: S.Package({
        targets: {
          ...(settings.shared === true ? { files: files as never } : {}),
          install,
          build,
          lint,
          test,
          after
        }
      })
    }]
  })
  const environment = {
    PATH: [
      Path.join(base, "tools"),
      ...("tracer" in host ? [Path.dirname(host.tracer)] : []),
      "/usr/bin",
      "/bin"
    ].join(Path.delimiter)
  }
  const logs: Array<string> = []
  const options = (names: ReadonlyArray<string>) => ({
    index,
    cacheDirectory: ".flows",
    verb: "auto" as const,
    patterns: names.map((name) => `//:${name}`),
    environment,
    log: (line: string) => {
      logs.push(line)
    }
  })
  const reasons: Record<string, string | undefined> = {}
  const unstored: Record<string, string | undefined> = {}
  /** What each step of the last run spent its time on, where the run timed any part. */
  const spent: Record<string, Executor.Parts | undefined> = {}
  /** Plans and executes the named targets; answers each step's status by name. */
  const run = async (
    names: ReadonlyArray<string> = ["test"],
    services: ExecutionServices = executionServicesLive
  ): Promise<Record<string, string>> => {
    const summary = await withPath(environment.PATH, async () =>
      Effect.runPromise(
        executeEffect(await plan(options(names)), options(names)).pipe(
          Effect.provideService(ExecutionServices, services)
        )
      ))
    for (const name of Object.keys(reasons)) delete reasons[name]
    for (const name of Object.keys(unstored)) delete unstored[name]
    for (const name of Object.keys(spent)) delete spent[name]
    const steps = summary.results.filter((result) => result.target === "Shell.Test")
    for (const result of steps) {
      const name = result.label.split(":")[1]!
      if (result.parts !== undefined) spent[name] = result.parts
      if (result.notReused !== undefined) reasons[name] = result.notReused
      if (result.notStored !== undefined) unstored[name] = result.notStored
    }
    return Object.fromEntries(steps.map((result) => [result.label.split(":")[1]!, result.status]))
  }
  /** The steps that ran since the last call, in the order they ran. */
  const ran = async (): Promise<ReadonlyArray<string>> => {
    const log = Path.join(root, ".flows", "runs.log")
    const names = (await Fs.readFile(log, "utf8")).split("\n").filter((name) => name !== "")
    await Fs.writeFile(log, "")
    return names
  }
  /** What a fresh checkout is: nothing a step wrote is there. */
  const checkout = (): Promise<void> => Fs.rm(Path.join(root, "deps"), { recursive: true, force: true })
  const exists = (name: string): boolean => NodeFs.existsSync(Path.join(root, name))
  const read = (name: string): string => NodeFs.readFileSync(Path.join(root, name), "utf8")
  /** The archives kept beside the cache, by name. */
  const kept = async (): Promise<ReadonlyArray<string>> =>
    (await Fs.readdir(Path.join(root, ".flows", "kept")).catch(() => [])).filter((name) => name.endsWith(".tar")).sort()
  return {
    base,
    outside,
    root,
    write,
    run,
    ran,
    checkout,
    exists,
    read,
    kept,
    logs,
    reasons,
    spent,
    unstored,
    environment
  }
}

const all = (status: string) => ({ install: status, build: status, lint: status, test: status })

/**
 * Two steps and a file both the checkout and the first step hold: `write`
 * copies a setting from outside the workspace over `answer.txt`, and `check`
 * passes while `answer.txt` holds `one`.
 */
const rewriting = async () => {
  const base = await Fs.realpath(await Fs.mkdtemp(Path.join(Os.tmpdir(), "smithers-observed-rewrite-")))
  const outside = await Fs.realpath(await Fs.mkdtemp("/var/tmp/smithers-observed-setting-"))
  temporary.push(base, outside)
  const root = Path.join(base, "ws")
  await Fs.mkdir(root, { recursive: true })
  const setting = Path.join(outside, "setting.txt")
  const answer = Path.join(root, "answer.txt")
  await Fs.writeFile(setting, "one\n")
  await Fs.writeFile(answer, "one\n")
  const write = S.Shell.Test({
    sandbox: "none",
    shell: `/bin/cat ${setting} > answer.txt`,
    observe: true,
    data: [S.glob("**")]
  })
  const check = S.Shell.Test({
    sandbox: "none",
    shell: "/bin/grep -q one answer.txt",
    observe: true,
    data: [S.glob("**"), write]
  })
  const index = PackageIndex.make({
    root,
    workspace: S.Workspace("observed-rewrite", {
      repository: "git+https://example.invalid/observed-rewrite.git",
      cache: S.Cache({ directory: ".flows" }),
      host: S.Host({ bins: ["sh"] })
    }),
    factory: undefined,
    packages: [{ file: "PACKAGE.ts", packagePath: "", value: S.Package({ targets: { write, check } }) }]
  })
  const environment = {
    PATH: [...("tracer" in host ? [Path.dirname(host.tracer)] : []), "/usr/bin", "/bin"].join(Path.delimiter)
  }
  const reasons: Record<string, string | undefined> = {}
  const options = {
    index,
    cacheDirectory: ".flows",
    verb: "auto" as const,
    patterns: ["//:check"],
    environment,
    log: () => undefined
  }
  const run = async (): Promise<Record<string, string>> => {
    const summary = await withPath(environment.PATH, async () =>
      Effect.runPromise(
        executeEffect(await plan(options), options).pipe(
          Effect.provideService(ExecutionServices, executionServicesLive)
        )
      ))
    for (const name of Object.keys(reasons)) delete reasons[name]
    for (const result of summary.results) {
      if (result.notReused !== undefined) reasons[result.label.split(":")[1]!] = result.notReused
    }
    return Object.fromEntries(summary.results.map((result) => [result.label.split(":")[1]!, result.status]))
  }
  return { answer, reasons, run, setting }
}

describe("a job of observed steps", () => {
  tracedIt("runs no step in a fresh checkout while every step would read what it read", async () => {
    const { checkout, exists, ran, run, write } = await job()
    expect(await run()).toEqual(all("ran"))
    expect(await ran()).toEqual(["install", "build", "lint", "test"])
    // With what the steps left still in place.
    expect(await run()).toEqual(all("hit"))
    // In a fresh checkout: nothing is installed or built, and nothing needs to be.
    await checkout()
    expect(await run()).toEqual(all("hit"))
    await write("docs/readme.md", "changed\n")
    await write("docs/new.md", "new\n")
    expect(await run()).toEqual(all("hit"))
    expect(await ran()).toEqual([])
    expect(exists("deps")).toBe(false)
  })

  tracedIt("defers only required producer archives before any step and revalidates after transfer", async () => {
    const { checkout, environment, kept, ran, read, root, run, write } = await job()
    expect(await run()).toEqual(all("ran"))
    await ran()
    await checkout()
    const archives = await kept()
    const dir = Path.join(root, ".flows")
    const names = archives.map((name) => name.slice(0, -4))
    expect(names).toHaveLength(2)
    for (const name of names) await write(".flows/archive-index/" + name, "a".repeat(64))
    await Fs.rename(Path.join(dir, "kept"), Path.join(dir, "download"))
    Object.assign(environment, { SMITHERS_CI_ARCHIVE_PROBE: "1" })
    expect(await run()).toEqual(all("hit"))
    await write("tests/t.txt", "changed\n")
    await expect(run()).rejects.toThrow("waiting for cached producer outputs")
    expect(await ran()).toEqual([])
    expect(JSON.parse(read(".flows/archive-request")).sort()).toEqual(names)
    Reflect.deleteProperty(environment, "SMITHERS_CI_ARCHIVE_PROBE")
    await Fs.rename(Path.join(dir, "download"), Path.join(dir, "kept"))
    expect(await run()).toEqual({ install: "hit", build: "hit", lint: "hit", test: "ran" })
    expect(await ran()).toEqual(["test"])
  })

  tracedIt("puts back what the steps before left when a step after them runs, and runs only that step", async () => {
    const { checkout, exists, kept, logs, ran, read, reasons, run, spent, write } = await job()
    expect(await run()).toEqual(all("ran"))
    await ran()
    // What the install and the build left is kept beside the cache; the lint and the test left nothing.
    expect(await kept()).toHaveLength(2)
    await checkout()
    // Only the test reads this file. It runs, and finds what the install and the build left: neither ran.
    await write("tests/t.txt", "test 2\n")
    expect(await run()).toEqual({ install: "hit", build: "hit", lint: "hit", test: "ran" })
    expect(await ran()).toEqual(["test"])
    expect(reasons).toEqual({ test: "tests/t.txt changed" })
    // The step that ran says what putting those files back took; the steps that did not run timed nothing.
    expect(Object.keys(spent)).toEqual(["test"])
    expect(spent["test"]?.ms["putBack"]).toBeGreaterThan(0)
    expect([read("deps/installed.txt"), read("deps/built.txt")]).toEqual(["locked 1\n", "locked 1\nsource 1\n"])
    expect(logs).toContain("//:install  what it left is put back for //:test")
    expect(logs).toContain("//:build  what it left is put back for //:test")
    // The test read what was put back as what those steps wrote: a fresh checkout is answered whole.
    await checkout()
    expect(await run()).toEqual(all("hit"))
    expect(exists("deps")).toBe(false)
    // Both states now have their records.
    await write("tests/t.txt", "test 1\n")
    expect(await run()).toEqual(all("hit"))
    expect(await ran()).toEqual([])
  })

  // The checkout holds a file, and a step writes over it. In a fresh checkout the file holds the checkout's
  // bytes again, which may be the bytes an older run of that step left. The step after it must not be answered
  // by what it read then: the step that writes the file is answered from another run now, and would write
  // something else.
  tracedIt("is not answered by what a step it reads from left in another of that step's runs", async () => {
    const { answer, reasons, run, setting } = await rewriting()
    expect(await run()).toEqual({ write: "ran", check: "ran" })
    expect(await run()).toEqual({ write: "hit", check: "hit" })
    // Another setting: the file is written anew, and the check fails on it.
    await Fs.writeFile(setting, "two\n")
    expect(await run()).toEqual({ write: "ran", check: "failed" })
    // A fresh checkout with that setting. The file holds `one`, as when the check passed, and the step that
    // writes it is answered from its run with `two`: the check runs on what that run left, and fails.
    await Fs.writeFile(answer, "one\n")
    expect(await run()).toEqual({ write: "hit", check: "failed" })
    // By the time the check is looked at alone, what that run left has been put back for it.
    expect(reasons).toEqual({ check: "answer.txt, which //:write left, changed" })
    expect(NodeFs.readFileSync(answer, "utf8")).toBe("two\n")
    // Back at the first setting, the first records answer, in a fresh checkout too.
    await Fs.writeFile(setting, "one\n")
    await Fs.writeFile(answer, "one\n")
    expect(await run()).toEqual({ write: "hit", check: "hit" })
  })

  tracedIt("fails as the step fails, with what the steps before it left in place", async () => {
    const { checkout, ran, run, write } = await job()
    expect(await run()).toEqual(all("ran"))
    await ran()
    await checkout()
    await write("tests/t.txt", "fail\n")
    expect(await run()).toEqual({ install: "hit", build: "hit", lint: "hit", test: "failed" })
    // Traced, then again untraced: the verdict is the untraced run's.
    expect(await ran()).toEqual(["test", "test"])
  })

  tracedIt("runs a step again when what an earlier step left for it differs", async () => {
    const { checkout, ran, reasons, run, write } = await job()
    expect(await run()).toEqual(all("ran"))
    await ran()
    await checkout()
    await write("lock.txt", "locked 2\n")
    expect(await run()).toEqual({ install: "ran", build: "ran", lint: "hit", test: "ran" })
    // Each step is compared after the steps before it ran: it finds what they left changed.
    expect(reasons).toEqual({
      install: "lock.txt changed",
      build: "deps/installed.txt, which //:install left, changed",
      test: "deps/built.txt, which //:build left, changed"
    })
    expect(await ran()).toEqual(["install", "build", "test"])
    await checkout()
    expect(await run()).toEqual(all("hit"))
    // Back at the first lockfile, the first records answer.
    await write("lock.txt", "locked 1\n")
    expect(await run()).toEqual(all("hit"))
    expect(await ran()).toEqual([])
  })

  tracedIt("runs a step in the middle of a job alone", async () => {
    const { checkout, exists, ran, run, write } = await job()
    expect(await run()).toEqual(all("ran"))
    await ran()
    await checkout()
    await write("lint.cfg", "lint 2\n")
    // What the install and the build left is put back for the lint; the test finds what it read and does not run.
    expect(await run()).toEqual({ install: "hit", build: "hit", lint: "ran", test: "hit" })
    expect(await ran()).toEqual(["lint"])
    expect(exists("deps/built.txt")).toBe(true)
    await checkout()
    expect(await run()).toEqual(all("hit"))
  })

  tracedIt("keeps a step's record when the steps before it ran again and left the same files", async () => {
    const { checkout, ran, reasons, run, write } = await job()
    expect(await run()).toEqual(all("ran"))
    await ran()
    await checkout()
    // The install reads this and writes the same tree: its record is a new one, what it left is not.
    await write("registry.cfg", "registry 2\n")
    // The build finds what it read of the install, so what it left is put back in place of a run.
    expect(await run()).toEqual({ install: "ran", build: "hit", lint: "hit", test: "hit" })
    expect(reasons).toEqual({ install: "registry.cfg changed" })
    expect(await ran()).toEqual(["install"])
    // The build's record names the install's new record, and the test's the build's: a fresh checkout is answered whole.
    await checkout()
    expect(await run()).toEqual(all("hit"))
    expect(await ran()).toEqual([])
  })

  tracedIt("answers a step nothing waits for from its record, whatever it left", async () => {
    const { checkout, ran, run } = await job()
    expect(await run(["build"])).toEqual({ install: "ran", build: "ran" })
    await checkout()
    expect(await run(["build"])).toEqual({ install: "hit", build: "hit" })
    await ran()
    // The whole job after it: the first two steps are answered and what they left is put back for the rest.
    expect(await run()).toEqual({ install: "hit", build: "hit", lint: "ran", test: "ran" })
    expect(await ran()).toEqual(["lint", "test"])
  })

  tracedIt("puts back what a step left for a target that is not observed", async () => {
    const { checkout, exists, ran, run } = await job()
    expect(await run(["after"])).toEqual({ install: "ran", build: "ran", after: "ran" })
    await ran()
    await checkout()
    // The target is answered from its declared files, but nothing says so before its turn: the files are there.
    expect(await run(["after"])).toEqual({ install: "hit", build: "hit", after: "hit" })
    expect(await ran()).toEqual([])
    expect(exists("deps/built.txt")).toBe(true)
  })

  tracedIt("runs a step again when what it left outside the workspace is not as it left it", async () => {
    // The install also puts a program where a home directory keeps them: nothing puts that back.
    const { checkout, logs, outside, ran, reasons, run, write } = await job({
      install: (elsewhere) =>
        `/bin/mkdir -p deps\n/bin/cat lock.txt > deps/installed.txt\n/bin/cat lock.txt > ${elsewhere}/tool`
    })
    expect(await run()).toEqual(all("ran"))
    await ran()
    await checkout()
    // While it is there as the install left it, the kept files stand for the install.
    await write("tests/t.txt", "test 2\n")
    expect(await run()).toEqual({ install: "hit", build: "hit", lint: "hit", test: "ran" })
    await ran()
    await checkout()
    await Fs.rm(Path.join(outside, "tool"))
    await write("tests/t.txt", "test 3\n")
    expect(await run()).toEqual({ install: "ran", build: "hit", lint: "hit", test: "ran" })
    // The record says which path keeps the kept files from standing for the install.
    expect(reasons["install"]).toBe(
      "a step after it runs, and what this one left cannot be put back: " +
        `${Path.join(outside, "tool")}, which it left outside the workspace, is not as it left it`
    )
    expect(await ran()).toEqual(["install", "test"])
    expect(NodeFs.readFileSync(Path.join(outside, "tool"), "utf8")).toBe("locked 1\n")
    expect(logs.filter((line) => line.includes("is not kept"))).toEqual([])
  })

  tracedIt("does not keep what cannot be put back, and runs such a step again", async () => {
    // A link into what the step wrote outside the workspace would lead nowhere on another machine.
    const linking = await job({
      install: (elsewhere) =>
        `/bin/mkdir -p deps ${elsewhere}/store\n/bin/cat lock.txt > ${elsewhere}/store/installed.txt\n` +
        `/bin/ln -s ${elsewhere}/store/installed.txt deps/installed.txt`
    })
    expect(await linking.run()).toEqual(all("ran"))
    expect(linking.logs).toContain(
      `//:install  what it left is not kept: deps/installed.txt is a link to ${linking.outside}/store/installed.txt, ` +
        "which it wrote outside the workspace; it runs again when a step after it runs"
    )
    await linking.ran()
    await linking.checkout()
    await linking.write("tests/t.txt", "test 2\n")
    expect(await linking.run()).toEqual({ install: "ran", build: "hit", lint: "hit", test: "ran" })
    expect(await linking.ran()).toEqual(["install", "test"])
    // Nor is what a step wrote into the repository's own store.
    const storing = await job({
      install: "/bin/mkdir -p deps\n/bin/cat lock.txt > deps/installed.txt\n: > .git/marker"
    })
    await storing.write(".git/HEAD", "ref: refs/heads/main\n")
    expect(await storing.run()).toEqual(all("ran"))
    expect(storing.logs).toContain(
      "//:install  what it left is not kept: it wrote .git/marker, in the repository's own store; " +
        "it runs again when a step after it runs"
    )
  })

  tracedIt("removes what the step removed when it puts back what the step left", async () => {
    // `unlink` removes the name without asking first whether it is there, so the file is nothing the step read.
    const { checkout, exists, ran, run, write } = await job({
      install: "/bin/mkdir -p deps\n/bin/cat lock.txt > deps/installed.txt\n/usr/bin/unlink stale.txt"
    })
    await write("stale.txt", "a file the install removes\n")
    expect(await run()).toEqual(all("ran"))
    expect(exists("stale.txt")).toBe(false)
    await ran()
    // A fresh checkout holds the file again.
    await checkout()
    await write("stale.txt", "a file the install removes\n")
    await write("tests/t.txt", "test 2\n")
    expect(await run()).toEqual({ install: "hit", build: "hit", lint: "hit", test: "ran" })
    expect(await ran()).toEqual(["test"])
    expect(exists("stale.txt")).toBe(false)
  })

  tracedIt("runs the step when its kept files cannot be put back", async () => {
    const { checkout, kept, logs, ran, read, root, run, write } = await job()
    expect(await run()).toEqual(all("ran"))
    await ran()
    await checkout()
    // The archive of what the install left is cut short, as a cache restored in part leaves it.
    const archives = await kept()
    for (const name of archives) {
      const file = Path.join(root, ".flows", "kept", name)
      if ((await Fs.readFile(file)).includes("installed.txt")) await Fs.writeFile(file, "not an archive")
    }
    await write("tests/t.txt", "test 2\n")
    expect(await run()).toEqual({ install: "hit", build: "hit", lint: "hit", test: "ran" })
    expect(logs).toContain("//:install  what it left could not be put back; it runs for //:test")
    expect(await ran()).toEqual(["install", "test"])
    expect(read("deps/built.txt")).toBe("locked 1\nsource 1\n")
  })

  /** The live services with another `tar`, or none. */
  const withTar = (tar: string | undefined): ExecutionServices => ({
    ...executionServicesLive,
    findOnPath: (name, ...rest) =>
      name === "tar" ? Effect.succeed(tar) : executionServicesLive.findOnPath(name, ...rest)
  })

  tracedIt("restores matching files in one process and checks mismatches separately", async () => {
    const { checkout, kept, ran, read, root, run, write } = await job()
    expect(await run()).toEqual(all("ran"))
    await ran()
    const tar = Path.join(root, ".flows", "tar")
    await write(tar, "#!/bin/sh\nexec tar \"$@\"\n", 0o755)
    let calls = 0
    const services: ExecutionServices = {
      ...withTar(tar),
      exec: (options, payload) => {
        if (payload.argv.includes(tar)) calls++
        return executionServicesLive.exec(options, payload)
      }
    }
    const restore = async (text: string) => {
      calls = 0
      await checkout()
      await write("tests/t.txt", text)
      expect(await run(["test"], services)).toEqual({ install: "hit", build: "hit", lint: "hit", test: "ran" })
      expect(await ran()).toEqual(["test"])
      expect(read("deps/built.txt")).toBe("locked 1\nsource 1\n")
    }
    await restore("first change\n")
    // The install includes a directory, the build only a file.
    expect(calls).toBe(NodeFs.existsSync("/usr/bin/cmp") ? 3 : 4)
    for (const archive of await kept()) {
      const file = Path.join(root, ".flows", "kept", archive.replace(/\.tar$/, ".json"))
      const data = JSON.parse(await Fs.readFile(file, "utf8"))
      await write(file, JSON.stringify({ ...data, touched: ["different.txt"] }))
    }
    await restore("second change\n")
    expect(calls).toBe(4)
  })

  tracedIt("keeps nothing on a host with no tar, or one whose tar fails, and runs such a step again", async () => {
    const none = await job()
    expect(await none.run(["test"], withTar(undefined))).toEqual(all("ran"))
    expect(await none.kept()).toEqual([])
    await none.ran()
    await none.checkout()
    await none.write("tests/t.txt", "test 2\n")
    expect(await none.run()).toEqual({ install: "ran", build: "ran", lint: "hit", test: "ran" })
    expect(await none.ran()).toEqual(["install", "build", "test"])

    const failing = await job()
    await failing.write(Path.join(failing.base, "tools", "tar"), "#!/bin/sh\nexit 1\n", 0o755)
    expect(await failing.run(["test"], withTar(Path.join(failing.base, "tools", "tar")))).toEqual(all("ran"))
    expect(failing.logs).toContain(
      "//:install  what it left could not be kept; it runs again when a step after it runs"
    )
    expect(await failing.kept()).toEqual([])
    expect(await Fs.readdir(Path.join(failing.root, ".flows", "kept"))).toEqual([])
  })

  tracedIt("runs the step when a host that kept its files has no tar to put them back", async () => {
    const { checkout, logs, ran, run, write } = await job()
    expect(await run()).toEqual(all("ran"))
    await ran()
    await checkout()
    await write("tests/t.txt", "test 2\n")
    expect(await run(["test"], withTar(undefined))).toEqual({ install: "hit", build: "hit", lint: "hit", test: "ran" })
    expect(logs).toContain("//:install  what it left could not be put back; it runs for //:test")
    expect(await ran()).toEqual(["install", "build", "test"])
  })

  tracedIt(
    "puts back nothing from an archive that names a path elsewhere, or whose list of paths cannot be read",
    async () => {
      const { base, checkout, kept, logs, outside, ran, root, run, write } = await job({
        // The install also gives the workspace's own directory a mode, which is one more path it wrote.
        install: "/bin/chmod u+w .\n/bin/mkdir -p deps\n/bin/cat lock.txt > deps/installed.txt"
      })
      expect(await run()).toEqual(all("ran"))
      await ran()
      const directory = Path.join(root, ".flows", "kept")
      const [first, second] = await kept()
      // One archive now holds a file outside the workspace and the temporary directory.
      await write(Path.join(outside, "elsewhere.txt"), "not the run's\n")
      const packed = spawnSync("tar", ["-P", "-cf", Path.join(directory, first!), Path.join(outside, "elsewhere.txt")])
      expect(packed.status).toBe(0)
      // The other's list of the paths its run wrote is no longer one.
      await Fs.writeFile(Path.join(directory, second!.replace(/\.tar$/, ".json")), "not a list")
      await Fs.rm(Path.join(outside, "elsewhere.txt"))
      await checkout()
      await write("tests/t.txt", "test 2\n")
      expect(await run()).toEqual({ install: "hit", build: "hit", lint: "hit", test: "ran" })
      expect(logs).toContain("//:install  what it left could not be put back; it runs for //:test")
      expect(logs).toContain("//:build  what it left could not be put back; it runs for //:test")
      expect(await ran()).toEqual(["install", "build", "test"])
      expect(NodeFs.existsSync(Path.join(outside, "elsewhere.txt"))).toBe(false)
      expect(NodeFs.existsSync(base)).toBe(true)
    }
  )

  tracedIt("runs the step when its kept files cannot be unpacked where they were", async () => {
    const { checkout, logs, ran, read, root, run, write } = await job()
    expect(await run()).toEqual(all("ran"))
    await ran()
    await checkout()
    // A directory nothing can be written in, where the install's files go.
    const locked = Path.join(root, "deps")
    await Fs.mkdir(locked)
    await Fs.chmod(locked, 0o555)
    try {
      await write("tests/t.txt", "test 2\n")
      expect(await run()).toEqual({ install: "hit", build: "hit", lint: "hit", test: "ran" })
      expect(logs).toContain("//:install  what it left could not be put back; it runs for //:test")
      expect((await ran()).at(-1)).toBe("test")
      expect(read("deps/built.txt")).toBe("locked 1\nsource 1\n")
    } finally {
      await Fs.chmod(locked, 0o755)
    }
  })

  tracedIt(
    "fails the step that waits when the files cannot be put back and the step that left them fails now",
    async () => {
      // The install passes once in a checkout: what it keeps in the build's own cache directory is in no record.
      const { checkout, exists, ran, run, write } = await job({
        install:
          "test ! -f .flows/once || exit 1\n: > .flows/once\n/bin/mkdir -p deps\n/bin/cat lock.txt > deps/installed.txt"
      })
      expect(await run()).toEqual(all("ran"))
      await ran()
      await checkout()
      await write("tests/t.txt", "test 2\n")
      expect(await run(["test"], withTar(undefined))).toEqual({
        install: "hit",
        build: "hit",
        lint: "hit",
        test: "failed"
      })
      expect(await ran()).toEqual(["install"])
      expect(exists("deps/installed.txt")).toBe(false)
    }
  )

  tracedIt("keeps only the files of the records it still holds", async () => {
    const { checkout, kept, run, write } = await job()
    expect(await run(["install"])).toEqual({ install: "ran" })
    const first = await kept()
    expect(first).toHaveLength(1)
    // Each lockfile is another record, with its own kept files; a fifth record takes the place of the first.
    for (const lock of [2, 3, 4, 5]) {
      await checkout()
      await write("lock.txt", `locked ${lock}\n`)
      expect(await run(["install"])).toEqual({ install: "ran" })
    }
    const last = await kept()
    expect(last).toHaveLength(ObservedReads.maximumRecords)
    expect(last).not.toContain(first[0])
  })

  // What a step left is put back for a target that waits for it. Where no target waits for a step, in the build
  // or in the declarations, the archive would only be carried from run to run, and what a tool wrote in its own
  // cache while the step ran is most of it.
  tracedIt("keeps nothing of a step that no target waits for, and still answers it from its record", async () => {
    // One step that leaves a file, as a test leaves a report. No target is declared after it.
    const last = await fixture({ check: "/bin/cat input.txt > report.txt" })
    const archives = async (root: string): Promise<ReadonlyArray<string>> =>
      (await Fs.readdir(Path.join(root, ".flows", "kept")).catch(() => [])).sort()
    expect(await last.run()).toEqual({ check: "ran" })
    expect(await archives(last.root)).toEqual([])
    expect(last.logs.filter((line) => line.includes("not kept") || line.includes("could not be kept"))).toEqual([])
    // Its record answers it, in a fresh checkout too, where the file it left is gone.
    await Fs.rm(Path.join(last.root, "report.txt"))
    expect(await last.run()).toEqual({ check: "hit" })
    await last.write("input.txt", "pass, changed\n")
    expect(await last.run()).toEqual({ check: "ran" })
    expect(await archives(last.root)).toEqual([])

    // A step other targets are declared after keeps what it left, also in a build that runs it alone: the build
    // of the others comes later and puts it back.
    const waited = await job()
    expect(await waited.run(["install"])).toEqual({ install: "ran" })
    expect(await waited.kept()).toHaveLength(1)
    await waited.checkout()
    await waited.ran()
    expect(await waited.run()).toEqual({ install: "hit", build: "ran", lint: "ran", test: "ran" })
    expect(await waited.ran()).toEqual(["build", "lint", "test"])
    expect(waited.logs).toContain("//:install  what it left is put back for //:build")
    // The build left a file and the lint and the test wait for it; the test left none and nothing waits for it.
    expect(await waited.kept()).toHaveLength(2)
  })

  tracedIt("names a missing strace guard on the plain retry and on later runs without echoing its path", async () => {
    if (!("tracer" in host)) throw new Error("the test needs strace")
    const { root, run, unstored } = await job()
    const guard = Path.join(root, "private-install", "smthrs-observe")
    const services = { ...executionServicesLive, observer: () => ({ tracer: host.tracer, guard }) }
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await run(["test"], services)).toEqual(all("ran"))
      expect(unstored["install"]).toContain("smthrs-observe was not found when starting the strace guard")
      expect(unstored["install"]).not.toContain("private-install")
    }
    expect(unstored["install"]).toContain("runs unrecorded until")
  })

  // The fourth ship review's xid replay: the recorded run of a step failed once, the plain run passed, and for a
  // day every row of the step read as on a host that cannot record a run.
  tracedIt("says that its recorded run failed where a step another waits for runs unrecorded", async () => {
    // The install refuses to run under a recorder, as a debugger or a privileged program does.
    const refusing = "if /bin/grep -q -e '^TracerPid:[[:space:]]*[1-9]' -e '^Seccomp_filters:[[:space:]]*[1-9]' " +
      "/proc/self/status; then exit 1; fi\n" +
      "/bin/cat registry.cfg > /dev/null\n/bin/mkdir -p deps\n/bin/cat lock.txt > deps/installed.txt"
    const { logs, ran, root, run, unstored } = await job({ install: refusing })
    const before = Date.now()
    expect(await run()).toEqual(all("ran"))
    // The run that found it out says what happened to that run.
    expect(unstored["install"]).toBe("it passed, but failed while its reads were recorded")
    await ran()
    // Every run after it, for a day: the step runs with no record, and its row says why and until when.
    expect((await run())["install"]).toBe("ran")
    const reason = unstored["install"]!
    const said =
      /^its recorded run failed and its plain run passed; it runs unrecorded until (\d{4}-\d\d-\d\d) (\d\d:\d\d) UTC$/
        .exec(reason)
    expect(said, reason).not.toBeNull()
    const until = Date.parse(`${said![1]}T${said![2]}:00Z`)
    // A day after the recorded run that failed, to the minute.
    expect(until).toBeGreaterThanOrEqual(before + CacheEvidence.attemptMemoryMs - 60_000)
    expect(until).toBeLessThanOrEqual(Date.now() + CacheEvidence.attemptMemoryMs)
    expect(await ran()).toContain("install")
    expect(logs).toContain(`//:install  not cached: ${reason}`)
    // The general line is for a host that cannot record a run, and is not said here.
    expect(Object.values(unstored)).not.toContain(
      "a step after it may read what it leaves, and its reads are not recorded"
    )
    // Its plain run is its verdict: when that fails, the step fails and the steps after it do not run.
    await Fs.rm(Path.join(root, "lock.txt"))
    expect(await run()).toEqual({ install: "failed", build: "skipped", lint: "skipped", test: "skipped" })
  })

  tracedIt("is answered whole when its steps share a group of files", async () => {
    const { checkout, ran, run } = await job({ shared: true })
    expect(await run()).toEqual(all("ran"))
    await ran()
    await checkout()
    expect(await run()).toEqual(all("hit"))
    expect(await ran()).toEqual([])
  })

  posixIt("runs every observed step unstored on a host that cannot observe a run", async () => {
    const { ran, run, unstored, write } = await job()
    const unobserving: ExecutionServices = {
      ...executionServicesLive,
      observer: () => ({ reason: "strace is not installed" })
    }
    expect(await run(["test"], unobserving)).toEqual(all("ran"))
    const awaitedReason = "a step after it may read what it leaves, and its reads are not recorded"
    const terminalReason = "this host cannot record what it reads: strace is not installed"
    expect(unstored).toEqual({
      install: awaitedReason,
      build: awaitedReason,
      lint: awaitedReason,
      test: terminalReason
    })
    // Every observed step, including the terminal step, runs again unstored instead of hitting declared inputs.
    expect(await run(["test"], unobserving)).toEqual(all("ran"))
    expect(await run(["test"], unobserving)).toEqual(all("ran"))
    await write("docs/readme.md", "changed\n")
    await ran()
    expect(await run(["test"], unobserving)).toEqual(all("ran"))
    expect(await ran()).toEqual(["install", "build", "lint", "test"])
  })

  // `npm ci` reads an entry of its cache and writes it back at every run. A job that restores the cache from
  // another run's save puts an older entry there before each install.
  tracedIt("answers a locked install whose own cache outside the workspace holds another run's entries", async () => {
    const locked = await job({ install: "npm ci" })
    const entry = Path.join(locked.outside, "cache", "index")
    const caching = `#!/bin/sh\n/bin/cat ${entry} > /dev/null\necho fetched >> ${entry}\n` +
      "/bin/mkdir -p deps\n/bin/cat lock.txt > deps/installed.txt\n"
    await locked.write(Path.join(locked.base, "tools", "npm"), caching, 0o755)
    await locked.write(entry, "saved by another run\n")
    expect(await locked.run()).toEqual(all("ran"))
    expect(locked.unstored).toEqual({})
    // A fresh checkout, and the cache as the other run saved it.
    await locked.checkout()
    await locked.write(entry, "saved by another run\n")
    expect(await locked.run()).toEqual(all("hit"))
    // The same program asked for anything else read and changed the entry: it runs again.
    const open = await job({ install: "npm install" })
    const other = Path.join(open.outside, "cache", "index")
    await open.write(Path.join(open.base, "tools", "npm"), caching.replaceAll(entry, other), 0o755)
    await open.write(other, "saved by another run\n")
    expect(await open.run()).toEqual(all("ran"))
    await open.checkout()
    await open.write(other, "saved by another run\n")
    expect(await open.run()).toEqual({ install: "ran", build: "hit", lint: "hit", test: "hit" })
    expect(open.reasons).toEqual({ install: `${other} changed` })
  })

  tracedIt("allows the locked installer itself to connect while refusing an unlocked install", async () => {
    const server = Net.createServer((socket) => socket.end())
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    try {
      const port = (server.address() as Net.AddressInfo).port
      const fetching = `#!${process.execPath}\n` +
        "const fs = require('fs')\n" +
        `require('net').connect(${port}, '127.0.0.1').on('connect', function () {\n` +
        "  this.end()\n" +
        "  fs.mkdirSync('deps', { recursive: true })\n" +
        "  fs.writeFileSync('deps/installed.txt', fs.readFileSync('lock.txt'))\n" +
        "})\n"
      const locked = await job({ install: "npm ci" })
      await locked.write(Path.join(locked.base, "tools", "npm"), fetching, 0o755)
      expect(await locked.run()).toEqual(all("ran"))
      expect(locked.unstored).toEqual({})
      await locked.checkout()
      expect(await locked.run()).toEqual(all("hit"))

      const open = await job({ install: "npm install" })
      await open.write(Path.join(open.base, "tools", "npm"), fetching, 0o755)
      expect(await open.run()).toEqual(all("ran"))
      expect(open.unstored).toEqual({ install: `it reached a program outside the run on local port ${port}` })
      await open.checkout()
      expect(await open.run()).toEqual({ install: "ran", build: "hit", lint: "hit", test: "hit" })
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })

  tracedIt("refuses an arbitrary program a package manager starts that connects outside the run", async () => {
    const server = Net.createServer((socket) => socket.end())
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    try {
      const port = (server.address() as Net.AddressInfo).port
      // The package manager's lockfile does not determine which service its arbitrary subprocess contacts.
      const fetching = `#!/bin/sh\n${process.execPath} -e "require('net').connect(${port}, '127.0.0.1')` +
        `.on('connect', function () { this.end() })"\n/bin/mkdir -p deps\n/bin/cat lock.txt > deps/installed.txt\n`
      for (const install of ["npm ci", "npm install"]) {
        const fixture = await job({ install })
        await fixture.write(Path.join(fixture.base, "tools", "npm"), fetching, 0o755)
        expect(await fixture.run()).toEqual(all("ran"))
        expect(fixture.unstored).toEqual({ install: `it reached a program outside the run on local port ${port}` })
        await fixture.checkout()
        expect(await fixture.run()).toEqual({ install: "ran", build: "hit", lint: "hit", test: "hit" })
      }
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })
  // `cargo build` downloads the crates Cargo.lock pins. With no Cargo.lock it asks the registry which versions
  // there are and writes one: the same program, the same connection, and nothing fixed what it fetched.
  tracedIt(
    "stores a build that fetches what the lockfile it read pins, and none that writes its lockfile",
    async () => {
      const server = Net.createServer((socket) => socket.end())
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
      try {
        const port = (server.address() as Net.AddressInfo).port
        // A build tool: it reads its lockfile, making one when there is none, fetches, and builds what was pinned.
        const cargo = `#!${process.execPath}\n` +
          "const fs = require('fs')\n" +
          "let lock\n" +
          "try { lock = fs.readFileSync('Cargo.lock', 'utf8') } catch { lock = 'chosen now\\n' }\n" +
          `require('net').connect(${port}, '127.0.0.1').on('connect', function () {\n` +
          "  this.end()\n" +
          "  if (!fs.existsSync('Cargo.lock')) fs.writeFileSync('Cargo.lock', lock)\n" +
          "  fs.mkdirSync('deps', { recursive: true })\n" +
          "  fs.writeFileSync('deps/installed.txt', lock)\n" +
          "})\n"
        const locked = await job({ install: "cargo build" })
        await locked.write(Path.join(locked.base, "tools", "cargo"), cargo, 0o755)
        await locked.write("Cargo.lock", "pinned 1\n")
        expect(await locked.run()).toEqual(all("ran"))
        expect(locked.unstored).toEqual({})
        await locked.checkout()
        expect(await locked.run()).toEqual(all("hit"))
        // Another lockfile is another build.
        await locked.write("Cargo.lock", "pinned 2\n")
        expect(await locked.run()).toEqual({ install: "ran", build: "ran", lint: "hit", test: "ran" })
        expect(locked.reasons["install"]).toBe("Cargo.lock changed")
        expect(locked.read("deps/built.txt")).toBe("pinned 2\nsource 1\n")
        // No lockfile: the tool chose, and wrote what it chose.
        const open = await job({ install: "cargo build" })
        await open.write(Path.join(open.base, "tools", "cargo"), cargo, 0o755)
        expect(await open.run()).toEqual(all("ran"))
        expect(open.unstored).toEqual({
          install: `it reached a program outside the run on local port ${port}`
        })
      } finally {
        await new Promise((resolve) => server.close(resolve))
      }
    }
  )
  // `cargo doc` opens the repository's git store to list a package's files, at every commit, and a note of
  // the compiler it rewrites at every run. A record that held either would never answer another commit. In
  // its home it notes when each crate was last used: the step after it reads that note, never the same twice.
  tracedIt("answers a cargo step at another commit, and none of a program that reads the commit itself", async () => {
    const tool = `#!${process.execPath}\n` +
      "const fs = require('fs')\n" +
      "fs.readFileSync('.git/HEAD')\n" +
      "try { fs.readFileSync('target/.rustc_info.json') } catch {}\n" +
      "fs.mkdirSync('deps', { recursive: true })\n" +
      "fs.mkdirSync('target', { recursive: true })\n" +
      "fs.writeFileSync('target/.rustc_info.json', String(Math.random()))\n" +
      "const note = process.argv[4] + '/.global-cache'\n" +
      "try { fs.readFileSync(note) } catch {}\n" +
      "fs.writeFileSync(note, String(Math.random()))\n" +
      "fs.writeFileSync('deps/installed.txt', fs.readFileSync('lock.txt'))\n"
    const commit = (name: string) => `ref: refs/heads/${name}\n`
    const listing = await job({ install: (home) => `cargo doc --target-dir ${home}` })
    await listing.write(Path.join(listing.base, "tools", "cargo"), tool, 0o755)
    await listing.write(".git/HEAD", commit("one"))
    expect(await listing.run()).toEqual(all("ran"))
    expect(listing.unstored).toEqual({})
    await listing.checkout()
    await listing.write(".git/HEAD", commit("two"))
    expect(await listing.run()).toEqual(all("hit"))
    // `cargo package` writes the commit into what it packs: the same program, and the commit is what it read.
    const pack = async () => {
      const fixture = await job({ install: (home) => `cargo package --target-dir ${home}` })
      await fixture.write(Path.join(fixture.base, "tools", "cargo"), tool, 0o755)
      await fixture.write(".git/HEAD", commit("one"))
      expect(await fixture.run()).toEqual(all("ran"))
      await fixture.checkout()
      return fixture
    }
    const dirty = await pack()
    expect((await dirty.run())["install"]).toBe("ran")
    expect(dirty.reasons["install"]).toBe("target/.rustc_info.json changed")

    const fresh = await pack()
    await Fs.rm(Path.join(fresh.root, "target"), { recursive: true })
    await Fs.unlink(Path.join(fresh.outside, ".global-cache"))
    await fresh.write(".git/HEAD", commit("two"))
    expect((await fresh.run())["install"]).toBe("ran")
    expect(fresh.reasons["install"]).toBe(".git/HEAD changed")
  })

  /**
   * A producer-consumer workspace whose `build` writes separate declaration and
   * implementation outputs (`dist/index.d.ts` and `dist/index.js`), read by
   * `typecheck` and `runtime` respectively.
   */
  const splitOutputs = async () => {
    const base = await Fs.realpath(await Fs.mkdtemp(Path.join(Os.tmpdir(), "smithers-observed-manifest-e2e-")))
    temporary.push(base)
    const root = Path.join(base, "ws")
    const write = async (name: string, text: string): Promise<void> => {
      const file = Path.join(root, name)
      await Fs.mkdir(Path.dirname(file), { recursive: true })
      await Fs.writeFile(file, text)
    }
    await write("src/types.txt", "export declare function answer(): number\n")
    await write("src/impl.txt", "42\n")
    await write("src/app.txt", "app v1\n")
    await write(".flows/runs.log", "")
    const step = (name: string, shell: string, after: ReadonlyArray<unknown>) =>
      S.Shell.Test({
        sandbox: "none",
        shell: `echo ${name} >> .flows/runs.log\n${shell}`,
        observe: true,
        data: [S.glob("**"), ...after] as never
      })
    const build = step(
      "build",
      "/bin/mkdir -p dist\n/bin/cat src/types.txt > dist/index.d.ts\n/bin/cat src/impl.txt > dist/index.js",
      []
    )
    const typecheck = step(
      "typecheck",
      "/bin/cat src/app.txt dist/index.d.ts > /dev/null\n/bin/grep -q number dist/index.d.ts",
      [build]
    )
    const runtime = step("runtime", "/bin/grep -q '^42$' dist/index.js", [build])
    const index = PackageIndex.make({
      root,
      workspace: S.Workspace("observed-manifest", {
        repository: "git+https://example.invalid/observed-manifest.git",
        cache: S.Cache({ directory: ".flows" }),
        host: S.Host({ bins: ["sh"] })
      }),
      factory: undefined,
      packages: [{ file: "PACKAGE.ts", packagePath: "", value: S.Package({ targets: { build, typecheck, runtime } }) }]
    })
    const environment = {
      PATH: [...("tracer" in host ? [Path.dirname(host.tracer)] : []), "/usr/bin", "/bin"].join(Path.delimiter)
    }
    const logs: Array<string> = []
    const reasons: Record<string, string | undefined> = {}
    const run = async (names: ReadonlyArray<string>): Promise<Record<string, string>> => {
      const options = {
        index,
        cacheDirectory: ".flows",
        verb: "auto" as const,
        patterns: names.map((name) => `//:${name}`),
        environment,
        log: (line: string) => {
          logs.push(line)
        }
      }
      const summary = await withPath(environment.PATH, async () =>
        Effect.runPromise(
          executeEffect(await plan(options), options).pipe(
            Effect.provideService(ExecutionServices, executionServicesLive)
          )
        ))
      for (const name of Object.keys(reasons)) delete reasons[name]
      for (const result of summary.results) {
        if (result.notReused !== undefined) reasons[result.label.split(":")[1]!] = result.notReused
      }
      return Object.fromEntries(summary.results.map((result) => [result.label.split(":")[1]!, result.status]))
    }
    const ran = async (): Promise<ReadonlyArray<string>> => {
      const file = Path.join(root, ".flows", "runs.log")
      const names = (await Fs.readFile(file, "utf8")).split("\n").filter((name) => name !== "")
      await Fs.writeFile(file, "")
      return names
    }
    const checkout = (): Promise<void> => Fs.rm(Path.join(root, "dist"), { recursive: true, force: true })
    const exists = (name: string): boolean => NodeFs.existsSync(Path.join(root, name))
    return { root, write, run, ran, checkout, exists, logs, reasons }
  }

  tracedIt(
    "reuses a declaration reader in preflight across changed upstream records without restoring",
    async () => {
      const { checkout, exists, ran, reasons, root, run, write } = await splitOutputs()
      expect(await run(["typecheck", "runtime"])).toEqual({ build: "ran", typecheck: "ran", runtime: "ran" })
      const initial = await ran()
      expect(initial[0]).toBe("build")
      expect(initial.slice(1).sort()).toEqual(["runtime", "typecheck"])

      // Implementation-only edit: `.d.ts` stays identical while `.js` introduces a runtime bug.
      await write("src/impl.txt", "99\n")
      await checkout()
      expect(await run(["build"])).toEqual({ build: "ran" })
      expect(await ran()).toEqual(["build"])

      // Fresh checkout with absent outputs AND removed kept tar archives: `typecheck` still hits in preflight!
      await checkout()
      for (const name of await Fs.readdir(Path.join(root, ".flows", "kept"))) {
        if (name.endsWith(".tar")) await Fs.rm(Path.join(root, ".flows", "kept", name))
      }
      expect(await run(["typecheck"])).toEqual({ build: "hit", typecheck: "hit" })
      expect(await ran()).toEqual([])
      expect(exists("dist")).toBe(false)

      // Record a new implementation-only build (with its archive intact), then run both `typecheck` and `runtime`.
      await write("src/impl.txt", "100\n")
      await checkout()
      expect(await run(["build"])).toEqual({ build: "ran" })
      await ran()
      await checkout()
      expect(await run(["typecheck", "runtime"])).toEqual({ build: "hit", typecheck: "hit", runtime: "failed" })
      expect(await ran()).toEqual(["runtime", "runtime"])
      expect(reasons["runtime"]).toBe("dist/index.js, which //:build left, changed")

      // A declaration change invalidates `typecheck` in preflight and catches the type failure.
      await write("src/types.txt", "export declare function answer(): string\n")
      await checkout()
      expect(await run(["build"])).toEqual({ build: "ran" })
      await ran()
      await checkout()
      expect(await run(["typecheck"])).toEqual({ build: "hit", typecheck: "failed" })
      expect(reasons["typecheck"]).toBe("dist/index.d.ts, which //:build left, changed")
    }
  )

  tracedIt("falls back conservatively to archive restore when a producer manifest in CAS is tampered", async () => {
    const { checkout, exists, logs, ran, root, run, write } = await splitOutputs()
    expect(await run(["typecheck"])).toEqual({ build: "ran", typecheck: "ran" })
    await ran()
    await write("src/impl.txt", "99\n")
    await checkout()
    expect(await run(["build"])).toEqual({ build: "ran" })
    await ran()

    // Corrupt every manifest object in CAS while leaving observed-read records and kept tar archives intact.
    const cas = Path.join(root, ".flows", "cas")
    let tampered = 0
    for (const name of await Fs.readdir(cas)) {
      const file = Path.join(cas, name)
      const raw = await Fs.readFile(file)
      if (raw[0] !== 0x1f || raw[1] !== 0x8b) continue
      const firstLine = Zlib.gunzipSync(raw).toString("utf8").split("\n")[0] ?? ""
      if (!firstLine.includes(ObservedManifest.format)) continue
      const broken = Buffer.from(raw)
      broken[broken.length - 1] = broken[broken.length - 1]! ^ 1
      await Fs.writeFile(file, broken)
      tampered += 1
    }
    expect(tampered).toBeGreaterThan(0)

    await checkout()
    expect(await run(["typecheck"])).toEqual({ build: "hit", typecheck: "hit" })
    expect(await ran()).toEqual([])
    expect(logs).toContain("//:build  what it left is put back for //:typecheck")
    expect(exists("dist/index.d.ts")).toBe(true)
  })

  tracedIt(
    "preserves negative reads, listings, symlinks, executable bits, and overlapping producers across changed records",
    async () => {
      const base = await Fs.realpath(await Fs.mkdtemp(Path.join(Os.tmpdir(), "smithers-observed-manifest-edge-")))
      temporary.push(base)
      const root = Path.join(base, "ws")
      const write = async (name: string, text: string): Promise<void> => {
        const file = Path.join(root, name)
        await Fs.mkdir(Path.dirname(file), { recursive: true })
        await Fs.writeFile(file, text)
      }
      await write("seed.txt", "seed 1\n")
      await write("flag.txt", "clean\n")
      await write("stale.txt", "remove me\n")
      await write(".flows/runs.log", "")
      const step = (name: string, shell: string, after: ReadonlyArray<unknown>) =>
        S.Shell.Test({
          sandbox: "none",
          shell: `echo ${name} >> .flows/runs.log\n${shell}`,
          observe: true,
          data: [S.glob("**"), ...after] as never
        })
      const first = step(
        "first",
        "/bin/mkdir -p out\nprintf 'iface\\n' > out/iface.txt\n" +
          "printf 'first\\n' > out/shared.txt\n/usr/bin/unlink stale.txt",
        []
      )
      const second = step(
        "second",
        [
          "flag=$(/bin/cat flag.txt)",
          "/bin/cat seed.txt > out/impl.txt",
          "printf 'second\\n' > out/shared.txt",
          "printf '#!/bin/sh\\necho ok\\n' > out/tool.sh",
          "case \"$flag\" in nox) mode=0644 ;; owner) mode=0700 ;; *) mode=0755 ;; esac",
          "/bin/chmod \"$mode\" out/tool.sh",
          "if [ \"$flag\" = relink ]; then /bin/ln -s impl.txt out/link; else /bin/ln -s iface.txt out/link; fi",
          "if [ \"$flag\" = extra ]; then printf 'extra\\n' > out/extra.txt; fi"
        ].join("\n"),
        [first]
      )
      const check = step(
        "check",
        [
          "set -e",
          "/bin/cat out/iface.txt out/shared.txt > /dev/null",
          "test ! -e stale.txt",
          "test ! -e out/extra.txt",
          "test -x out/tool.sh",
          "test \"$(stat -c %a out/tool.sh)\" = 755",
          "test -L out/link",
          "test \"$(readlink out/link)\" = iface.txt",
          "ls out > /dev/null"
        ].join("\n"),
        [second]
      )
      const index = PackageIndex.make({
        root,
        workspace: S.Workspace("observed-manifest-edge", {
          repository: "git+https://example.invalid/observed-manifest-edge.git",
          cache: S.Cache({ directory: ".flows" }),
          host: S.Host({ bins: ["sh"] })
        }),
        factory: undefined,
        packages: [{ file: "PACKAGE.ts", packagePath: "", value: S.Package({ targets: { first, second, check } }) }]
      })
      const environment = {
        PATH: [...("tracer" in host ? [Path.dirname(host.tracer)] : []), "/usr/bin", "/bin"].join(Path.delimiter)
      }
      const run = async (names: ReadonlyArray<string>): Promise<Record<string, string>> => {
        const options = {
          index,
          cacheDirectory: ".flows",
          verb: "auto" as const,
          patterns: names.map((name) => `//:${name}`),
          environment,
          log: () => undefined
        }
        const summary = await withPath(environment.PATH, async () =>
          Effect.runPromise(
            executeEffect(await plan(options), options).pipe(
              Effect.provideService(ExecutionServices, executionServicesLive)
            )
          ))
        return Object.fromEntries(summary.results.map((result) => [result.label.split(":")[1]!, result.status]))
      }
      const ran = async (): Promise<ReadonlyArray<string>> => {
        const file = Path.join(root, ".flows", "runs.log")
        const names = (await Fs.readFile(file, "utf8")).split("\n").filter((name) => name !== "")
        await Fs.writeFile(file, "")
        return names
      }
      const checkout = async (): Promise<void> => {
        await Fs.rm(Path.join(root, "out"), { recursive: true, force: true })
        await write("stale.txt", "remove me\n")
      }

      expect(await run(["check"])).toEqual({ first: "ran", second: "ran", check: "ran" })
      await ran()

      // Only `out/impl.txt` bytes change (same listing names/types, symlink, mode, overlap, and deletion):
      // `check` hits in preflight without restoring `out/`.
      await write("seed.txt", "seed 2\n")
      await checkout()
      expect(await run(["second"])).toEqual({ first: "hit", second: "ran" })
      await ran()
      await checkout()
      expect(await run(["check"])).toEqual({ first: "hit", second: "hit", check: "hit" })
      expect(await ran()).toEqual([])
      expect(NodeFs.existsSync(Path.join(root, "out"))).toBe(false)

      // Changing just permissions (`owner`) keeps the bytes and the executable bit but must still miss.
      for (const flag of ["extra", "relink", "nox", "owner"]) {
        await write("flag.txt", `${flag}\n`)
        await checkout()
        expect(await run(["second"])).toEqual({ first: "hit", second: "ran" })
        await ran()
        await checkout()
        expect(await run(["check"]), flag).toEqual({ first: "hit", second: "hit", check: "failed" })
        expect(await ran(), flag).toEqual(["check", "check"])
      }
    }
  )
})
