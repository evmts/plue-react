/**
 * An observed shell test that is given variables of the host whose values
 * differ from one run to the next, end to end.
 *
 * Every case plans and executes real targets through the PACKAGE.ts surface,
 * in a real git repository, with real commands under the host's own
 * `strace`. The variable stands for the commit a CI run is for: one run is
 * given one value, the next run another.
 */
import { Smithers as S } from "@smthrs/targets"
import * as ExecSandbox from "@smthrs/targets/ExecSandbox"
import * as Effect from "effect/Effect"
import { spawnSync } from "node:child_process"
import * as Fs from "node:fs/promises"
import * as Os from "node:os"
import * as Path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import * as ObservedReads from "../src/internal/ObservedReads.ts"
import { executeEffect, ExecutionServices, executionServicesLive } from "../src/internal/PackageRunner.ts"
import { plan } from "../src/PackageExec.ts"
import { PackageIndex } from "../src/PackageIndex.ts"

const temporary: Array<string> = []
afterEach(async () => {
  await Promise.all(temporary.splice(0).map((root) => Fs.rm(root, { recursive: true, force: true })))
})

/** The host's tracer, when it has one that can trace a process here. */
const host = ObservedReads.observer(ExecSandbox.host())
const tracedIt = it.skipIf("reason" in host)
const posixIt = it.skipIf(process.platform === "win32")

/** A commit id, and a value too short to look for. */
const commit = "SMTHRS_OBSERVED_COMMIT"
const attempt = "SMTHRS_OBSERVED_ATTEMPT"
/** A run's id: made up for each run, so a file of the workspace naming it shows nothing (`observe.byValue`). */
const runId = "SMTHRS_OBSERVED_RUN"
const id = (digit: string): string => digit.repeat(40)

/** Runs `body` with the host's variables set as given; `undefined` unsets one. */
const given = async <A>(values: Readonly<Record<string, string | undefined>>, body: () => Promise<A>): Promise<A> => {
  const previous = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]))
  const set = (all: Readonly<Record<string, string | undefined>>): void => {
    for (const [name, value] of Object.entries(all)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
  set(values)
  try {
    return await body()
  } finally {
    set(previous)
  }
}

const fixture = async () => {
  const base = await Fs.realpath(await Fs.mkdtemp(Path.join(Os.tmpdir(), "smithers-observed-variables-")))
  temporary.push(base)
  const root = Path.join(base, "ws")
  const write = async (name: string, text: string): Promise<void> => {
    const file = Path.join(root, name)
    await Fs.mkdir(Path.dirname(file), { recursive: true })
    await Fs.writeFile(file, text)
  }
  // The workspace's own files are the ones git does not ignore. What is installed and what is built is ignored.
  await write(".gitignore", "node_modules\n.flows\nstamp.txt\nout\nenv.txt\n")
  expect(spawnSync("git", ["-C", root, "init", "--quiet"]).status).toBe(0)
  await write("input.txt", "pass\n")
  await write("docs/readme.md", "nothing reads this\n")
  // A test of the repository that reads the variable from its own code.
  await write(
    "node_modules/tool/check.cjs",
    "const key = \"SMTHRS_OBSERVED_\" + \"ATTEMPT\"; if (process.env[key] === \"2\") process.exitCode = 1"
  )
  await write("test/own.sh", `test -n "$${commit}"\n`)
  // A workflow that names the variable its runner sets, and a check that reads it as data and uses no variable.
  await write(".github/workflows/ci.yml", `jobs:\n  a:\n    steps:\n      - run: echo "$${commit}"\n`)
  await write("test/workflows.sh", "/bin/cat .github/workflows/ci.yml > /dev/null\n")
  // Tools: each names the variable in its own code, as many tools hold names they act on only sometimes.
  await write("node_modules/tool/quiet.sh", `test -n "$${commit}"\n`)
  await write("node_modules/tool/print.sh", `/usr/bin/printenv ${commit}\n`)
  await write("node_modules/tool/stamp.sh", `/usr/bin/printenv ${commit} > stamp.txt\n`)
  await write("node_modules/tool/pass.sh", `/bin/echo "$${commit}" > /dev/null\n`)
  await write("node_modules/tool/warn.sh", `/usr/bin/printenv ${commit} >&2\n`)
  // Sources a build compiles, one naming the run's id and one naming it and the commit, and the build's scripts.
  await write("src/report.ts", `export const run = process.env.${runId}\n`)
  await write("src/both.ts", `export const at = [process.env.${runId}, process.env.${commit}]\n`)
  await write("build/bundle.sh", `/usr/bin/printenv ${runId} > out/bundle.js\n`)
  await write("build/pass.sh", `/bin/echo "$${runId}" > /dev/null\n`)
  const reads = "/bin/cat input.txt > /dev/null"
  /** An observed test given the run's id by value. */
  const byValue = (shell: string) =>
    S.Shell.Test({
      sandbox: "none",
      data: [S.glob("**")],
      shell,
      observe: { env: [commit, runId], byValue: [runId] }
    })
  const observed = (shell: string) =>
    S.Shell.Test({ sandbox: "none", data: [S.glob("**")], shell, observe: { env: [commit, attempt] } })
  /** An observed test that reads the workflows as data. */
  const reading = (shell: string) =>
    S.Shell.Test({
      sandbox: "none",
      data: [S.glob("**")],
      shell,
      observe: { env: [commit, attempt], readAsData: [".github/workflows"] }
    })
  const index = PackageIndex.make({
    root,
    workspace: S.Workspace("observed-variables", {
      repository: "git+https://example.invalid/observed-variables.git",
      cache: S.Cache({ directory: ".flows" }),
      host: S.Host({ bins: ["sh"] })
    }),
    factory: undefined,
    packages: [{
      file: "PACKAGE.ts",
      packagePath: "",
      value: S.Package({
        targets: {
          plain: observed(reads),
          computed: observed(`"${process.execPath}" node_modules/tool/check.cjs`),
          module: observed(`"${process.execPath}" node_modules/tool/check.mjs`),
          named: observed(`${reads}; test -n "$${commit}"`),
          own: observed("/bin/sh test/own.sh"),
          quiet: observed("/bin/sh node_modules/tool/quiet.sh"),
          printed: observed("/bin/sh node_modules/tool/print.sh"),
          stamped: observed("/bin/sh node_modules/tool/stamp.sh"),
          passed: observed("/bin/sh node_modules/tool/pass.sh"),
          warned: observed("/bin/sh node_modules/tool/warn.sh"),
          counted: observed(`${reads}; : "\${${attempt}-}"`),
          workflows: reading("/bin/sh test/workflows.sh"),
          workflowsNamed: reading(`/bin/sh test/workflows.sh; test -n "$${commit}"`),
          workflowsOwn: reading("/bin/sh test/workflows.sh; /bin/sh test/own.sh"),
          workflowsUnmarked: observed("/bin/sh test/workflows.sh"),
          compiles: byValue("/bin/cat src/report.ts > /dev/null"),
          compilesBoth: byValue("/bin/cat src/both.ts > /dev/null"),
          scripted: byValue(`${reads}; test -n "$${runId}"`),
          bundles: byValue("/bin/mkdir -p out && /bin/sh build/bundle.sh"),
          envFile: byValue("/usr/bin/env > env.txt"),
          handed: byValue("/bin/sh build/pass.sh"),
          // The same variable given the way that always keys on it.
          inherited: S.Shell.Test({
            sandbox: "none",
            data: [S.glob("**")],
            shell: reads,
            observe: true,
            inheritEnv: [commit]
          })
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
    environment: {
      ...environment,
      [commit]: process.env[commit],
      [attempt]: process.env[attempt],
      [runId]: process.env[runId]
    },
    log: (line: string) => {
      logs.push(line)
    }
  })
  const onPath = async <A>(body: () => Promise<A>): Promise<A> => given({ PATH: environment.PATH }, body)
  const node = async (name: string) => (await onPath(() => plan(options([name])))).nodes.get(label(name))!
  /** Plans and executes the named targets; answers each one's status by name. */
  const run = async (
    names: ReadonlyArray<string>,
    services: ExecutionServices = executionServicesLive
  ): Promise<Record<string, string>> => {
    const summary = await onPath(async () =>
      Effect.runPromise(
        executeEffect(await plan(options(names)), options(names)).pipe(
          Effect.provideService(ExecutionServices, services)
        )
      )
    )
    return Object.fromEntries(summary.results.map((result) => [result.label.split(":")[1]!, result.status]))
  }
  const requested = async (values: Readonly<Record<string, string>>) => {
    const planned = await onPath(() =>
      plan({
        ...options(["plain", "inherited"]),
        environment: { ...environment, ...values }
      })
    )
    return {
      plain: planned.nodes.get(label("plain"))!,
      inherited: planned.nodes.get(label("inherited"))!
    }
  }
  return { root, write, run, node, logs, requested }
}

const each = (names: ReadonlyArray<string>, status: string): Record<string, string> =>
  Object.fromEntries(names.map((name) => [name, status]))

describe("a plan", () => {
  posixIt("plans each request with its own observed and inherited variables", async () => {
    const { requested } = await fixture()
    await given({ [commit]: id("a") }, async () => {
      const first = await requested({ [commit]: id("b") })
      const second = await requested({})
      expect(first.plain.observed?.variables[commit]).toBe(id("b"))
      expect(second.plain.observed?.variables[commit]).toBeUndefined()
      expect(first.inherited.env[commit]).toBe(id("b"))
      expect(second.inherited.env[commit]).toBeUndefined()
      expect(second.plain.observed?.key).toBe(first.plain.observed?.key)
      expect(second.inherited.observed?.key).not.toBe(first.inherited.observed?.key)
    })
  })

  posixIt(
    "gives an observed test the variables it names, and keeps their values out of its declaration's key",
    async () => {
      const { node } = await fixture()
      const first = await given({ [commit]: id("a"), [attempt]: undefined }, () => node("plain"))
      const second = await given({ [commit]: id("b"), [attempt]: "2" }, () => node("plain"))
      expect(first.refusal).toBeUndefined()
      expect(first.keyMaterial.body).toMatchObject({ environmentReads: 2 })
      expect(first.observed?.variables).toEqual({ [commit]: id("a"), [attempt]: undefined })
      expect(second.observed?.variables).toEqual({ [commit]: id("b"), [attempt]: "2" })
      // The run is given the value. The declaration's key is the same at every value.
      expect(first.env[commit]).toBe(id("a"))
      expect(second.env[commit]).toBe(id("b"))
      expect(second.observed?.key).toBe(first.observed?.key)
      // The preview includes every value even though only the observed key can authorize reuse.
      expect(second.keyPreview).not.toBe(first.keyPreview)
      // A variable given with `inheritEnv` is part of the declaration's key, as before.
      const kept = await given({ [commit]: id("a") }, () => node("inherited"))
      const moved = await given({ [commit]: id("b") }, () => node("inherited"))
      expect(kept.keyMaterial.body).not.toHaveProperty("environmentReads")
      expect(kept.observed?.variables).toEqual({})
      expect(moved.observed?.key).not.toBe(kept.observed?.key)
    }
  )
})

describe("an observed test given a variable that differs from run to run", () => {
  const used = ["named", "own", "printed", "warned", "stamped", "passed"]
  const unused = ["plain", "quiet"]
  const all = [...unused, ...used]

  tracedIt("is answered at another value when it never used the variable, and runs again when it did", async () => {
    const { logs, root, run } = await fixture()
    expect(await given({ [commit]: id("a") }, () => run(all))).toEqual(each(all, "ran"))
    expect(await given({ [commit]: id("a") }, () => run(all))).toEqual(each(all, "hit"))
    // Another commit. A test that never named the variable is a hit. So is one whose tool holds the name and
    // did nothing with the value that shows.
    expect(await given({ [commit]: id("b") }, () => run(all))).toEqual({ ...each(unused, "hit"), ...each(used, "ran") })
    for (const name of used) {
      expect(logs).toContain(`//:${name}  runs again: the variable ${commit} has another value`)
    }
    expect(logs.filter((line) => line.includes("runs again") && unused.some((name) => line.includes(`//:${name} `))))
      .toEqual([])
    expect(await Fs.readFile(Path.join(root, "stamp.txt"), "utf8")).toBe(`${id("b")}\n`)
    // Each value now has a record.
    expect(await given({ [commit]: id("b") }, () => run(all))).toEqual(each(all, "hit"))
    expect(await given({ [commit]: id("a") }, () => run(all))).toEqual(each(all, "hit"))
  })

  tracedIt("invalidates an installed script that branches silently on a short computed variable", async () => {
    const { run } = await fixture()
    const check = (value: string, other: string) =>
      given({ [attempt]: value, [commit]: other }, () => run(["computed"]))
    expect(await check("1", "a")).toEqual({ computed: "ran" })
    expect(await check("1", "b")).toEqual({ computed: "hit" })
    expect(await check("2", "b")).toEqual({ computed: "failed" })
  })

  tracedIt.each([
    `const { env: { ${attempt}: n } } = process`,
    `let { env: vars } = process; function unused() { vars = process }; const n = vars.${attempt}`,
    `var { env: vars } = process; if (false) var { nested: { vars } } = {}; const n = vars.${attempt}`,
    `let n; try { throw 0 } catch (vars) { var { env: vars } = process; n = vars.${attempt} }`,
    `const { process: runner } = globalThis; const n = runner.env.${attempt}`,
    `const n = global.process.env.${attempt}`
  ])("rechecks a silent branch after %s", async (read) => {
    const { run, write } = await fixture()
    await write("node_modules/tool/check.cjs", `${read}; if (n === "2") process.exitCode = 1`)
    const check = (value: string, other: string) =>
      given({ [attempt]: value, [commit]: other }, () => run(["computed"]))
    expect(await check("1", "a")).toEqual({ computed: "ran" })
    expect(await check("1", "b")).toEqual({ computed: "hit" })
    expect(await check("2", "b")).toEqual({ computed: "failed" })
  })

  tracedIt.each([
    `import { default as runner } from "node:process"; const n = runner.env.${attempt}`,
    `import * as runner from "node:process"; const n = runner.default.env.${attempt}`,
    `const { default: runner } = await import("node:process"); const n = runner.env.${attempt}`,
    `const { process: { env } } = globalThis; const n = env.${attempt}`
  ])("rechecks a silent branch of a module after %s", async (read) => {
    const { run, write } = await fixture()
    await write("node_modules/tool/check.mjs", `${read}; if (n === "2") process.exitCode = 1`)
    const check = (value: string, other: string) => given({ [attempt]: value, [commit]: other }, () => run(["module"]))
    expect(await check("1", "a")).toEqual({ module: "ran" })
    // Another commit alone leaves the pass usable: only the variable the module reads is kept.
    expect(await check("1", "b")).toEqual({ module: "hit" })
    expect(await check("2", "b")).toEqual({ module: "failed" })
  })

  tracedIt("reuses a step whose tools probe colors through global or re-export process", async () => {
    const { run, write } = await fixture()
    await write("node_modules/tool/runner.mjs", "export { default as runner } from \"node:process\"")
    await write(
      "node_modules/tool/check.mjs",
      "import { runner } from \"./runner.mjs\"; runner.cwd(); [\"TRAVIS\"].some((name) => name in global.process.env)"
    )
    const check = (other: string) => given({ [attempt]: "1", [commit]: other }, () => run(["module"]))
    expect(await check("a")).toEqual({ module: "ran" })
    expect(await check("b")).toEqual({ module: "hit" })
  })

  tracedIt("rechecks a module that reads the variable through another module's re-export", async () => {
    const { run, write } = await fixture()
    await write("node_modules/tool/runner.mjs", "export { env } from \"node:process\"")
    await write(
      "node_modules/tool/check.mjs",
      `import { env } from "./runner.mjs"; if (env.${attempt} === "2") process.exitCode = 1`
    )
    const check = (value: string) => given({ [attempt]: value, [commit]: "a" }, () => run(["module"]))
    expect(await check("1")).toEqual({ module: "ran" })
    expect(await check("1")).toEqual({ module: "hit" })
    expect(await check("2")).toEqual({ module: "failed" })
  })

  tracedIt("still runs again when a file it read changes, whatever the variable holds", async () => {
    const { run, write } = await fixture()
    expect(await given({ [commit]: id("a") }, () => run(["plain"]))).toEqual({ plain: "ran" })
    await write("docs/readme.md", "changed\n")
    expect(await given({ [commit]: id("b") }, () => run(["plain"]))).toEqual({ plain: "hit" })
    await write("input.txt", "pass, changed\n")
    expect(await given({ [commit]: id("b") }, () => run(["plain"]))).toEqual({ plain: "ran" })
  })

  tracedIt("finds a value too short to look for by its name alone, set or not", async () => {
    const { logs, run } = await fixture()
    expect(await given({ [attempt]: undefined }, () => run(["counted", "plain"]))).toEqual(
      each(["counted", "plain"], "ran")
    )
    expect(await given({ [attempt]: undefined }, () => run(["counted", "plain"]))).toEqual(
      each(["counted", "plain"], "hit")
    )
    expect(await given({ [attempt]: "1" }, () => run(["counted", "plain"]))).toEqual({ counted: "ran", plain: "hit" })
    expect(logs).toContain(`//:counted  runs again: the variable ${attempt} has another value`)
    expect(await given({ [attempt]: "1" }, () => run(["counted", "plain"]))).toEqual({ counted: "hit", plain: "hit" })
  })
})

describe("an observed test that reads the workflows as data", () => {
  // Lead's decision (2026-11-19): a workflow file a step's program reads is read as data. GitHub runs it; the step
  // does not. A runner variable's name in it says nothing of the step, which is still held to its own text and to
  // every other file it read.
  const reused = ["workflows"]
  const again = ["workflowsNamed", "workflowsOwn", "workflowsUnmarked"]
  const all = [...reused, ...again]

  tracedIt(
    "is answered at another commit when nothing it read changed, and runs again when its own text names it",
    async () => {
      const { logs, run } = await fixture()
      expect(await given({ [commit]: id("a") }, () => run(all))).toEqual(each(all, "ran"))
      expect(await given({ [commit]: id("b") }, () => run(all))).toEqual({
        ...each(reused, "hit"),
        ...each(again, "ran")
      })
      // The step's own text names it, a script it runs names it, and a test that does not read the workflows as data
      // counts the workflow's name, as before.
      for (const name of again) {
        expect(logs).toContain(`//:${name}  runs again: the variable ${commit} has another value`)
      }
    }
  )

  tracedIt("runs again when the workflow it read changes", async () => {
    const { logs, run, write } = await fixture()
    expect(await given({ [commit]: id("a") }, () => run(reused))).toEqual(each(reused, "ran"))
    expect(await given({ [commit]: id("b") }, () => run(reused))).toEqual(each(reused, "hit"))
    await write(".github/workflows/ci.yml", `jobs:\n  b:\n    steps:\n      - run: echo "$${commit}"\n`)
    expect(await given({ [commit]: id("b") }, () => run(reused))).toEqual(each(reused, "ran"))
    expect(logs).toContain("//:workflows  runs again: .github/workflows/ci.yml changed")
  })
})

describe("an observed test given a run's id by value", () => {
  // Static reads count even for a run ID marked byValue.
  const sources = ["compiles", "compilesBoth"]
  const all = [...sources, "scripted", "bundles", "envFile", "handed"]
  const first = "10000000001"
  const second = "10000000002"

  tracedIt("runs again when a file accesses the id, even if the value did not appear in the output", async () => {
    const { logs, root, run } = await fixture()
    expect(await given({ [commit]: id("a"), [runId]: first }, () => run(all))).toEqual(each(all, "ran"))
    // Another run of the same commit.
    expect(await given({ [commit]: id("a"), [runId]: second }, () => run(all))).toEqual(each(all, "ran"))
    // Its own text names the id; a bundler wrote its value into its output; `env > file` wrote it; a program was
    // handed it in its arguments.
    for (const name of all) {
      expect(logs).toContain(`//:${name}  runs again: the variable ${runId} has another value`)
    }
    expect(await Fs.readFile(Path.join(root, "out/bundle.js"), "utf8")).toBe(`${second}\n`)
    // A variable not given by value still counts by its name in a file read: the commit, named beside the id.
    expect(await given({ [commit]: id("b"), [runId]: second }, () => run(sources))).toEqual({
      compiles: "hit",
      compilesBoth: "ran"
    })
    expect(logs).toContain(`//:compilesBoth  runs again: the variable ${commit} has another value`)
  })
})

describe("a host that cannot observe a run", () => {
  posixIt("runs observed targets unstored without caching regardless of given variables", async () => {
    const { run, write } = await fixture()
    const unobserving: ExecutionServices = {
      ...executionServicesLive,
      observer: () => ({ reason: "strace is not installed" })
    }
    expect(await given({ [commit]: id("a") }, () => run(["plain"], unobserving))).toEqual({ plain: "ran" })
    expect(await given({ [commit]: id("a") }, () => run(["plain"], unobserving))).toEqual({ plain: "ran" })
    expect(await given({ [commit]: id("b") }, () => run(["plain"], unobserving))).toEqual({ plain: "ran" })
    expect(await given({ [commit]: id("b") }, () => run(["plain"], unobserving))).toEqual({ plain: "ran" })
    await write("docs/readme.md", "changed\n")
    expect(await given({ [commit]: id("b") }, () => run(["plain"], unobserving))).toEqual({ plain: "ran" })
  })
})
