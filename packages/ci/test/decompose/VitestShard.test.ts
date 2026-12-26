/**
 * The default Vitest split: `--shard=<i>/<n>` steps that Vitest fills when it runs (`Vitest.shardVitestStep`), and
 * the policy that decides when a step gets them (`Typed.splitDefaultVitestStep`).
 */

import { describe, expect, it } from "vitest"
import type { Step } from "../../src/contract/Inventory.vibe"
import {
  declaresShardableVitest,
  inspectStep,
  leavesShardsDecided,
  splitDefaultVitestStep,
  type TypedStepAnalysis
} from "../../src/decompose/Typed.ts"
import {
  inspectVitestWords,
  type RecognizedVitest,
  shardCountFor,
  shardVitestStep,
  surelyRunFiles
} from "../../src/decompose/Vitest.ts"

const readerOf = (files: Readonly<Record<string, string | null>>) => (path: string): string | null | undefined =>
  Object.hasOwn(files, path) ? files[path] : undefined

const step = (command: string, extra: Partial<Step> = {}): Step => ({
  id: "ci:test:3",
  command,
  cwd: "",
  env: {},
  secrets: [],
  ...extra
})

const testFiles = (count: number, directory = "test"): ReadonlyArray<string> =>
  Array.from({ length: count }, (_, index) => `${directory}/t${String(index).padStart(3, "0")}.test.ts`)

const recognized = (words: ReadonlyArray<string>, files: ReadonlyArray<string>, cwd = ""): RecognizedVitest => {
  const found = inspectVitestWords(words, cwd, { files: new Set(files), readFile: readerOf({}) })
  if (found.kind !== "recognized") throw new Error(`not recognized: ${JSON.stringify(found)}`)
  return found.target
}

describe("shardCountFor", () => {
  it("gives at least 8 files to a shard, in powers of two, at most 16 shards", () => {
    expect([0, 1, 15, 16, 31, 32, 63, 64, 127, 128, 255, 256, 10_000].map(shardCountFor)).toEqual([
      1,
      1,
      1,
      2,
      2,
      4,
      4,
      8,
      8,
      8,
      8,
      16,
      16
    ])
  })

  it("never plans a shard that Vitest's slicing leaves empty", () => {
    // Vitest: shard i of n runs the sorted files from (i - 1) * ceil(files / n) to i * ceil(files / n).
    for (let files = 0; files <= 2_000; files += 1) {
      const count = shardCountFor(files)
      const size = Math.ceil(files / count)
      if (count > 1) expect((count - 1) * size, `${files} files in ${count} shards`).toBeLessThan(files)
    }
  })
})

describe("surelyRunFiles", () => {
  it("leaves out what Vitest 1 to 3 exclude by default and Vitest 4 runs", () => {
    const files = [
      "pkg/test/a.test.ts",
      "pkg/dist/a.test.js",
      "pkg/cypress/e.test.ts",
      "pkg/.cache/c.test.ts",
      "pkg/vite.config.test.ts",
      "pkg/src/distance.test.ts"
    ]
    expect(surelyRunFiles({ cwd: "pkg", testFiles: files })).toEqual(["pkg/test/a.test.ts", "pkg/src/distance.test.ts"])
    expect(surelyRunFiles({ cwd: "", testFiles: ["dist/a.test.ts", "a.test.ts"] })).toEqual(["a.test.ts"])
  })

  it("checks whole directories and only the final config name relative to the suite", () => {
    const kept = [
      "dist/distinct/t.test.ts",
      "dist/sub/.gitkeep/t.test.ts",
      "dist/vite.config.ts/t.test.ts",
      "dist/sub/myvite.config.test.ts"
    ]
    const skipped = ["dist/sub/.idea/t.test.ts", "dist/sub/cypress/t.test.ts", "dist/sub/vitest.config.test.ts"]
    expect(surelyRunFiles({ cwd: "dist", testFiles: [...kept, ...skipped] })).toEqual(kept)
  })
})

describe("shardVitestStep", () => {
  const suite = recognized(["vitest", "run", "--passWithNoTests"], testFiles(32))

  it("counts only eligible files and stops when the shard count cannot grow", () => {
    const plan = { wrapperManager: undefined, parallel: true }
    const files = [...testFiles(260, "dist"), ...testFiles(255)]
    const split = () => shardVitestStep(step("vitest run"), { ...suite, testFiles: files }, plan)
    expect(split()).toHaveLength(8)
    files.push("last.test.ts")
    Object.defineProperty(files, files.length, {
      get() {
        throw new Error("read past the shard limit")
      }
    })
    expect(split()).toHaveLength(16)
  })

  it("splits a direct run into shards that run at once and share Vitest's results cache", () => {
    const parts = shardVitestStep(
      step("set -e\nvitest run --passWithNoTests # unit\n", { name: "Unit", env: { CI: "true" } }),
      suite,
      { wrapperManager: undefined, parallel: true }
    )
    expect(parts).toEqual([1, 2, 3, 4].map((index) => ({
      id: `ci:test:3:shard-${index}-of-4`,
      name: `Unit (shard ${index}/4)`,
      command: `set -e\nvitest run --passWithNoTests --shard=${index}/4 # unit\n`,
      cwd: "",
      env: { CI: "true" },
      secrets: [],
      from: "ci:test:3",
      atOnce: true,
      shares: ["node_modules/.vite/vitest"]
    })))
  })

  it("runs shards in order when the suite ran its files one at a time, and names no step when the step had none", () => {
    const parts = shardVitestStep(step("vitest run"), suite, { wrapperManager: undefined, parallel: false })
    expect(parts?.every((part) => part.inOrder === true && part.atOnce === undefined && part.name === undefined))
      .toBe(true)
  })

  it("passes the flag through each package manager the way it passes arguments to a script", () => {
    const plan = (wrapperManager: "npm" | "pnpm" | "yarn" | "bun" | "nub") => ({ wrapperManager, parallel: true })
    expect(shardVitestStep(step("npm test"), suite, plan("npm"))?.[0]?.command).toBe("npm test -- --shard=1/4")
    expect(shardVitestStep(step("npm run test -- --bail 1"), suite, plan("npm"))?.[3]?.command).toBe(
      "npm run test -- --bail 1 --shard=4/4"
    )
    expect(shardVitestStep(step("pnpm test"), suite, plan("pnpm"))?.[0]?.command).toBe("pnpm test --shard=1/4")
    expect(shardVitestStep(step("yarn test"), suite, plan("yarn"))?.[0]?.command).toBe("yarn test --shard=1/4")
    expect(shardVitestStep(step("bun run test"), suite, plan("bun"))?.[0]?.command).toBe("bun run test --shard=1/4")
    // pnpm 7 and later pass `--` on to the script, where Vitest would read the flag as a file filter.
    expect(shardVitestStep(step("pnpm test -- --bail 1"), suite, plan("pnpm"))).toBeUndefined()
    // nub's handling of options after a script's name is not known.
    expect(shardVitestStep(step("nub run test"), suite, plan("nub"))).toBeUndefined()
  })

  it("names the results cache of the package Vitest runs in", () => {
    const nested = recognized(["vitest", "run"], testFiles(16, "packages/app/test"), "packages/app")
    const parts = shardVitestStep(step("vitest run", { cwd: "packages/app" }), nested, {
      wrapperManager: undefined,
      parallel: true
    })
    expect(parts?.map((part) => [part.id, part.shares])).toEqual([
      ["ci:test:3:shard-1-of-2", ["packages/app/node_modules/.vite/vitest"]],
      ["ci:test:3:shard-2-of-2", ["packages/app/node_modules/.vite/vitest"]]
    ])
  })

  it("keeps a step whole when sharding could change what runs or costs more than it saves", () => {
    const plan = { wrapperManager: undefined, parallel: true }
    // 15 files: one shard. 16 files, 8 of them in `dist`, which Vitest 1 to 3 skip: one shard.
    expect(shardVitestStep(step("vitest run"), recognized(["vitest", "run"], testFiles(15)), plan)).toBeUndefined()
    const halfDist = recognized(["vitest", "run"], [...testFiles(8), ...testFiles(8, "dist")])
    expect(shardVitestStep(step("vitest run"), halfDist, plan)).toBeUndefined()
    // Already sharded, or coverage on.
    expect(
      shardVitestStep(step("vitest run --shard=1/2"), recognized(["vitest", "run", "--shard=1/2"], testFiles(32)), plan)
    )
      .toBeUndefined()
    expect(
      shardVitestStep(step("vitest run --coverage"), recognized(["vitest", "run", "--coverage"], testFiles(32)), plan)
    )
      .toBeUndefined()
    // Redirected output, more than one command, or no command.
    expect(shardVitestStep(step("vitest run > out.log"), suite, plan)).toBeUndefined()
    expect(shardVitestStep(step("vitest run && echo done"), suite, plan)).toBeUndefined()
    expect(shardVitestStep(step("set -e"), suite, plan)).toBeUndefined()
    // An assignment alone is a command with no words, so no place to add the flag.
    expect(shardVitestStep(step("FOO=1"), suite, plan)).toBeUndefined()
    expect(shardVitestStep(step("vitest $("), suite, plan)).toBeUndefined()
  })
})

describe("declaresShardableVitest", () => {
  const manifest = (spec: string, field = "devDependencies") => JSON.stringify({ name: "x", [field]: { vitest: spec } })

  it("reads one release or simple range of 1 or later, from the package and then the root", () => {
    for (const spec of ["^1.6.0", "~2.1", ">=3", ">= 3.0.0", "4.0.0-beta.1", "v3.2.4", "npm:vitest@^3.1.0", "2.x"]) {
      expect(declaresShardableVitest("", readerOf({ "package.json": manifest(spec) })), spec).toBe(true)
    }
    expect(declaresShardableVitest("", readerOf({ "package.json": manifest("^3.0.0", "dependencies") }))).toBe(true)
    expect(declaresShardableVitest("packages/a", readerOf({ "package.json": manifest("^3.0.0") }))).toBe(true)
    // The package's own declaration wins over the root's.
    expect(
      declaresShardableVitest(
        "packages/a",
        readerOf({ "package.json": manifest("^3.0.0"), "packages/a/package.json": manifest("^0.34.0") })
      )
    ).toBe(false)
  })

  it("refuses an old, unread or missing release", () => {
    for (const spec of ["^0.34.6", "catalog:", "workspace:*", "latest", "*", ">=0.30 <2", "^1 || ^2", ""]) {
      expect(declaresShardableVitest("", readerOf({ "package.json": manifest(spec) })), spec).toBe(false)
    }
    expect(declaresShardableVitest("", readerOf({ "package.json": JSON.stringify({ name: "x" }) }))).toBe(false)
    expect(declaresShardableVitest("", readerOf({ "package.json": JSON.stringify({ devDependencies: [] }) }))).toBe(
      false
    )
    expect(
      declaresShardableVitest("", readerOf({ "package.json": JSON.stringify({ devDependencies: { vitest: 3 } }) }))
    )
      .toBe(false)
    expect(declaresShardableVitest("", readerOf({ "package.json": null }))).toBe(false)
    expect(declaresShardableVitest("", readerOf({}))).toBe(false)
  })
})

describe("leavesShardsDecided", () => {
  it("accepts setup and installs without lifecycle scripts", () => {
    for (const command of ["npm ci --ignore-scripts", "corepack enable", "node -v && pnpm -v"]) {
      expect(leavesShardsDecided(step(command)), command).toBe(true)
    }
  })

  it("does not infer that an install, build or lint script leaves test discovery intact", () => {
    for (
      const command of [
        "npm ci",
        "pnpm install --frozen-lockfile",
        "npm run lint",
        "npm run build",
        "pnpm run compile",
        "tsc -b",
        "node scripts/gen.mjs",
        "npm run codegen",
        "npm run lint:fix",
        "pnpm run generate",
        "eslint --fix .",
        "prettier --write .",
        "prettier --check --write .",
        "prettier .",
        "tsc --watch",
        "npm run lint > lint.log",
        "npm run lint | tee lint.log",
        "npm run lint &",
        "npm run lint || true",
        "if npm run lint; then npm run typecheck; fi",
        "FOO=1 npm run lint",
        "npm run \"$SCRIPT\"",
        "npx",
        "# only a comment",
        "echo $("
      ]
    ) {
      expect(leavesShardsDecided(step(command)), command).toBe(false)
    }
  })
})

describe("splitDefaultVitestStep", () => {
  const files: Readonly<Record<string, string | null>> = {
    "package.json": JSON.stringify({
      name: "app",
      scripts: { test: "vitest run", "test:serial": "vitest run --no-file-parallelism" },
      devDependencies: { vitest: "^3.2.0" }
    }),
    ...Object.fromEntries(testFiles(32).map((file) => [file, "export {}\n"]))
  }
  const fileSet = new Set(Object.keys(files))
  const readFile = readerOf(files)
  const analyze = (s: Step, prior: ReadonlyArray<Step> = [], relied = false): TypedStepAnalysis =>
    inspectStep(s, { jobId: "ci", prior, relied, files: fileSet, readFile, workspace: undefined })
  const install = step("npm ci --ignore-scripts", { id: "ci:test:1" })
  const lint = step("node -v", { id: "ci:test:2" })

  it("shards a test step after a script-free install and a version check, though the per-file split refuses it", () => {
    const test = step("npm test", { name: "Test" })
    const analysis = analyze(test, [install, lint], true)
    expect(analysis.recognized?.kind === "vitest" && analysis.recognized.shellFileSplitEligible).toBe(false)
    const parts = splitDefaultVitestStep(test, analysis, { readFile, prior: [install, lint], relied: false })
    expect(parts?.map((part) => [part.id, part.command, part.atOnce, part.inputs])).toEqual([
      ["ci:test:3:shard-1-of-4", "npm test -- --shard=1/4", true, undefined],
      ["ci:test:3:shard-2-of-4", "npm test -- --shard=2/4", true, undefined],
      ["ci:test:3:shard-3-of-4", "npm test -- --shard=3/4", true, undefined],
      ["ci:test:3:shard-4-of-4", "npm test -- --shard=4/4", true, undefined]
    ])
  })

  it("requires a package decision before sharding past install hooks and keeps bail counts global", () => {
    const test = step("npm test")
    const prior = [step("npm ci", { id: "install" })]
    const analysis = analyze(test, prior)
    const context = { prior, readFile, relied: false }
    expect(splitDefaultVitestStep(test, analysis, context)).toBeUndefined()
    const setting = (vitestShards: unknown) =>
      readerOf({
        "package.json": JSON.stringify({ devDependencies: { vitest: "^3.2.0" }, smithersCi: { vitestShards } })
      })
    expect(splitDefaultVitestStep(test, analysis, { ...context, readFile: setting(true) })).toHaveLength(4)
    for (const flag of [false, "true", null]) {
      expect(splitDefaultVitestStep(test, analysis, { ...context, prior: [], readFile: setting(flag) })).toBeUndefined()
    }
    const bail = step("npx vitest run --bail=1")
    expect(splitDefaultVitestStep(bail, analyze(bail), { ...context, prior: [] })).toBeUndefined()
  })

  it("runs the shards in order when the suite ran one file at a time", () => {
    const serial = step("npm run test:serial")
    expect(splitDefaultVitestStep(serial, analyze(serial), { readFile, prior: [], relied: false })?.[0]?.inOrder)
      .toBe(true)
    const pinned = step("npm test", { env: { VITEST_MAX_THREADS: "1" } })
    expect(splitDefaultVitestStep(pinned, analyze(pinned), { readFile, prior: [], relied: false })?.[0]?.inOrder)
      .toBe(true)
  })

  it("keeps the step whole when a later step relies on it, an earlier step may rewrite it, or a blocker holds", () => {
    const test = step("npm test")
    const context = { readFile, prior: [], relied: false }
    expect(splitDefaultVitestStep(test, analyze(test), { ...context, relied: true })).toBeUndefined()
    const gen = step("node scripts/gen.mjs", { id: "ci:test:2" })
    expect(splitDefaultVitestStep(test, analyze(test, [gen]), { ...context, prior: [gen] })).toBeUndefined()
    const timed = step("npm test", { runner: "__limit=10\nrunnerEntry" })
    expect(splitDefaultVitestStep(timed, analyze(timed), context)).toBeUndefined()
    const covered = step("npx vitest run --coverage")
    expect(splitDefaultVitestStep(covered, analyze(covered), context)).toBeUndefined()
    const typecheck = step("npx tsc --noEmit")
    expect(splitDefaultVitestStep(typecheck, analyze(typecheck), context)).toBeUndefined()
    // No Vitest release the shards can rely on.
    const old = readerOf({ ...files, "package.json": JSON.stringify({ name: "app", scripts: { test: "vitest run" } }) })
    expect(splitDefaultVitestStep(test, analyze(test), { ...context, readFile: old })).toBeUndefined()
  })
})
