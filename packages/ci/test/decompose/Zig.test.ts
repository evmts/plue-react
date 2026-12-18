import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { ci, type Step } from "../../src/contract/Inventory.vibe"
import { splitWith } from "../../src/decompose/Split.vibe"
import * as Zig from "../../src/decompose/Zig.ts"
import { readWorkflow } from "../../src/inventory/GithubActions.vibe"
import { readJustfile } from "../../src/inventory/Justfile.vibe"
import { live, repository } from "../select/support.vibe"

const step = (command: string, extra: Partial<Step> = {}): Step => ({
  id: "justfile:test:1",
  command,
  cwd: "",
  env: {},
  secrets: [],
  ...extra
})

describe("Zig.soleBuild", () => {
  it("reads the build step of a command that is nothing but zig build", () => {
    expect(Zig.soleBuild("zig build test")).toBe("test")
    expect(Zig.soleBuild("zig build")).toBe("install")
    expect(Zig.soleBuild("set -euo pipefail\nzig build test")).toBe("test")
    expect(Zig.soleBuild("set -e; zig build 'test'")).toBe("test")
  })

  it("reads through bash -c, and leaves out a branch that cannot run", () => {
    // What needlefish's `test` recipe is, with no filter given.
    const recipe =
      `bash -c 'set -euo pipefail\nif [ -n "" ]; then zig build test -Dtest-filter=""; else zig build test; fi'`
    expect(Zig.soleBuild(recipe)).toBe("test")
    expect(Zig.soleBuild(`bash -c 'echo hi; zig build test'`)).toBeUndefined()
  })

  it("refuses a command whose verdict another command can change", () => {
    for (
      const command of [
        // Each of these can pass where `zig build test` fails, or run it only sometimes.
        "zig build test > output",
        "set -n; zig build test",
        "set -eo; zig build test",
        "set pipefail; zig build test",
        "zig build test || true",
        "zig build test; echo done",
        "echo start; zig build test",
        "zig build test | tee log",
        "zig build test &",
        "set -e && zig build test",
        `if [ -f go ]; then zig build test; fi`,
        "OPTIMIZE=fast zig build test",
        "OPTIMIZE=fast",
        "set -e"
      ]
    ) expect([command, Zig.soleBuild(command)]).toEqual([command, undefined])
  })

  it("refuses shell it does not read, a step from a variable, and another program", () => {
    expect(Zig.soleBuild("zig build $(cat step)")).toBeUndefined()
    expect(Zig.soleBuild("zig build $STEP")).toBeUndefined()
    expect(Zig.soleBuild("cargo test")).toBeUndefined()
    expect(Zig.soleBuild("zig test src/main.zig")).toBeUndefined()
  })
})

describe("Zig.sole", () => {
  it("keeps the flags that only change how the run is reported or how much runs at once", () => {
    expect(Zig.sole("zig build test")).toEqual({ step: "test", flags: [] })
    expect(Zig.sole("zig build test --summary all")).toEqual({ step: "test", flags: ["--summary", "all"] })
    // A flag may come before the step, and a build with no step is `install`.
    expect(Zig.sole("zig build --summary all test")).toEqual({ step: "test", flags: ["--summary", "all"] })
    expect(Zig.sole("zig build --color off")).toEqual({ step: "install", flags: ["--color", "off"] })
    expect(Zig.sole("set -e\nzig build test -j4 --verbose --error-style minimal --multiline-errors newline")).toEqual({
      step: "test",
      flags: ["-j4", "--verbose", "--error-style", "minimal", "--multiline-errors", "newline"]
    })
    expect(Zig.sole("zig build test --test-timeout 30s --seed 7 -freference-trace=8 -fno-reference-trace")).toEqual({
      step: "test",
      flags: ["--test-timeout", "30s", "--seed", "7", "-freference-trace=8", "-fno-reference-trace"]
    })
    expect(Zig.sole("zig build -freference-trace check")).toEqual({ step: "check", flags: ["-freference-trace"] })
  })

  it("refuses a flag that can change what is built or which steps run", () => {
    for (
      const command of [
        "zig build test -Doptimize=ReleaseSafe",
        "zig build -Doptimize=ReleaseSafe",
        "zig build test --release=fast",
        "zig build test --maxrss 1000000",
        "zig build test --skip-oom-steps",
        "zig build test --fuzz",
        "zig build run -- --port 80",
        // Two build steps are two builds, and a flag that needs a value has none.
        "zig build test docs",
        "zig build test --summary",
        "zig build test --summary=all"
      ]
    ) expect([command, Zig.sole(command)]).toEqual([command, undefined])
  })
})

describe("Zig.split", () => {
  const groups = new Map([["test", ["test-core", "test cli"]], ["check", ["check-a"]], ["docs", []]])

  it("makes one step per named step, each with no inputs and leave to run beside the others", () => {
    const parts = Zig.split(step("set -e\nzig build test", { name: "Test" }), groups)
    expect(parts).toEqual([
      {
        id: "justfile:test:1:test-core",
        command: "zig build test-core",
        name: "Test (test-core)",
        cwd: "",
        env: {},
        secrets: [],
        from: "justfile:test:1",
        // One build ran the named steps at the same time, so the steps still may. They write Zig's two caches at
        // the same time too.
        atOnce: true,
        shares: [".zig-cache", "~/.cache/zig"]
      },
      {
        id: "justfile:test:1:test cli",
        // A name the shell would split is quoted.
        command: "zig build 'test cli'",
        name: "Test (test cli)",
        cwd: "",
        env: {},
        secrets: [],
        from: "justfile:test:1",
        // One build ran the named steps at the same time, so the steps still may. They write Zig's two caches at
        // the same time too.
        atOnce: true,
        shares: [".zig-cache", "~/.cache/zig"]
      }
    ])
    // Zig is told nothing of where its caches go: they are beside `build.zig` and in the job's home, as on a runner.
    expect(Zig.split(step("zig build test"), groups)?.map((part) => part.env)).toEqual([{}, {}])
    // A step with no name of its own gets none.
    expect(Zig.split(step("zig build test"), groups)?.map((part) => "name" in part)).toEqual([false, false])
  })

  it("gives each named step the flags the step gave", () => {
    const parts = Zig.split(step("zig build --color off test --summary all"), groups)
    expect(parts?.map((part) => part.command)).toEqual([
      "zig build test-core --color off --summary all",
      "zig build 'test cli' --color off --summary all"
    ])
  })

  it("splits steps starting in a valid static subdirectory with subdirectory-scoped cache shares", () => {
    const parts = Zig.split(step("zig build test", { cwd: "langs/zig", name: "Zig" }), groups)
    expect(parts).toEqual([
      {
        id: "justfile:test:1:test-core",
        command: "zig build test-core",
        name: "Zig (test-core)",
        cwd: "langs/zig",
        env: {},
        secrets: [],
        from: "justfile:test:1",
        atOnce: true,
        shares: ["langs/zig/.zig-cache", "~/.cache/zig"]
      },
      {
        id: "justfile:test:1:test cli",
        command: "zig build 'test cli'",
        name: "Zig (test cli)",
        cwd: "langs/zig",
        env: {},
        secrets: [],
        from: "justfile:test:1",
        atOnce: true,
        shares: ["langs/zig/.zig-cache", "~/.cache/zig"]
      }
    ])
    expect(Zig.validSubdir(step("zig build test", { cwd: "langs/zig" }))).toBe(true)
    expect(Zig.subdirOf("./langs/zig/")).toBe("langs/zig")
    expect(Zig.cachesFor("langs/zig")).toEqual(["langs/zig/.zig-cache", "~/.cache/zig"])
    expect(Zig.cachesFor(".")).toEqual([".zig-cache", "~/.cache/zig"])
    expect(Zig.split(step("zig build test", { cwd: "." }), groups)?.length).toBe(2)
  })

  it("keeps the command whole when the working directory is outside the root or chosen at runtime", () => {
    for (const cwd of ["/outside", "~/checkout", "../sibling", "$BUILD_DIR"]) {
      expect(Zig.split(step("zig build test", { cwd }), groups)).toBeUndefined()
    }
  })

  it("keeps a step with custom environment whole even when that build name has groups", () => {
    const custom = step("zig build test", { env: { ZIG_GLOBAL_CACHE_DIR: "custom" } })
    expect(Zig.atRoot(custom)).toBe(false)
    expect(Zig.split(custom, groups)).toBeUndefined()
  })

  it("leaves the step alone when it is more than one build, or its build step groups fewer than two", () => {
    expect(Zig.split(step("zig build test || true"), groups)).toBeUndefined()
    expect(Zig.split(step("zig build docs"), groups)).toBeUndefined()
    expect(Zig.split(step("zig build bench"), groups)).toBeUndefined()
    // One named step is the same work under another name.
    expect(Zig.split(step("zig build check"), groups)).toBeUndefined()
  })
})

it("skips probes and keeps Zig builds whole when a runner supplies environment at runtime", async () => {
  const file = ".github/workflows/ci.yml"
  const workflow = `
on: push
jobs:
  dynamic:
    runs-on: ubuntu-latest
    steps:
      - env:
          BUILD_MODE: \${{ runner.temp }}
        run: zig build check
  inherited:
    runs-on: ubuntu-latest
    steps:
      - run: |
          echo 'BUILD_MODE=fast' >> "$GITHUB_ENV"
          echo "$RUNNER_TEMP/bin" >> "$GITHUB_PATH"
      - run: zig build test
`
  const justfile = "ci:\n    zig build test\n"
  const imported = readWorkflow(file, workflow).jobs
  expect(imported.find((job) => job.id === "ci.yml:inherited")?.steps).toHaveLength(2)
  const builds = imported.flatMap((job) => job.steps).filter((step) => step.command.startsWith("zig build "))
  expect(builds.map(({ command, env, runner }) => ({ command, env, runner }))).toEqual([
    { command: "zig build check", env: {}, runner: expect.any(String) },
    { command: "zig build test", env: {}, runner: expect.any(String) }
  ])
  const plain = readJustfile("justfile", justfile).jobs
  expect(plain.flatMap((job) => job.steps).map((step) => step.command)).toEqual(["zig build test"])

  await Effect.runPromise(live(Effect.gen(function*() {
    const { root, commits } = yield* repository([{ at: 0, files: { [file]: workflow, justfile } }])
    const requested: Array<ReadonlyArray<string>> = []
    const split = splitWith({
      zigGroups: (_root, names) =>
        Effect.sync(() => {
          requested.push(names)
          return [["test-core", "test-cli"]]
        })
    })
    const inventory = { version: 1 as const, repository: "example/zig", commit: commits[0]!, toolchains: [] }
    const importedOnly = yield* split(root, ci({ ...inventory, jobs: imported }))
    expect(requested).toEqual([])
    expect(importedOnly.jobs).toEqual(imported)
    const groups = new Map([["test", ["test-core", "test-cli"]]])
    expect(Zig.split(builds[1]!, groups)).toBeUndefined()

    const plainOnly = yield* split(root, ci({ ...inventory, jobs: plain }))
    expect(requested).toEqual([["test"]])
    expect(plainOnly.jobs.flatMap((job) => job.steps.map((step) => step.command)))
      .toEqual(["zig build test-core", "zig build test-cli"])
  })))
})

it("probes and splits subdirectory Zig projects when build.zig exists in that subdir", async () => {
  await Effect.runPromise(live(Effect.gen(function*() {
    const { root, commits } = yield* repository([{
      at: 0,
      files: {
        "langs/zig/build.zig": "// zig build\n",
        "langs/zig/src/main.zig": "pub fn main() void {}\n"
      }
    }])
    const probed: Array<readonly [dir: string, steps: ReadonlyArray<string>]> = []
    const split = splitWith({
      zigGroups: (dir, names) =>
        Effect.sync(() => {
          probed.push([dir, names])
          return [["test-unit", "test-integration"]]
        })
    })
    const inventory = ci({
      version: 1 as const,
      repository: "wevm/incur",
      commit: commits[0]!,
      toolchains: [],
      jobs: [{
        id: "ci.yml:zig",
        source: "github-actions",
        file: ".github/workflows/ci.yml",
        name: "Verify / Zig",
        needs: [],
        triggers: ["push"],
        matrix: [],
        steps: [step("zig build test", { id: "ci.yml:zig:1", cwd: "langs/zig", name: "Test Zig" })],
        unsupported: []
      }]
    })
    const after = yield* split(root, inventory)
    expect(probed).toHaveLength(1)
    expect(probed[0]?.[0].endsWith("/langs/zig")).toBe(true)
    expect(probed[0]?.[1]).toEqual(["test"])
    const splitSteps = after.jobs.flatMap((job) => job.steps)
    expect(splitSteps.map((s) => [s.id, s.command, s.cwd, s.atOnce, s.shares])).toEqual([
      ["ci.yml:zig:1:test-unit", "zig build test-unit", "langs/zig", true, ["langs/zig/.zig-cache", "~/.cache/zig"]],
      [
        "ci.yml:zig:1:test-integration",
        "zig build test-integration",
        "langs/zig",
        true,
        ["langs/zig/.zig-cache", "~/.cache/zig"]
      ]
    ])
  })))
})
