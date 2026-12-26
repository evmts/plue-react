import { describe, expect, it } from "vitest"
import type { Step } from "../../src/contract/Inventory.vibe"
import {
  discoverTestFiles,
  extractVitestInvocation,
  inspectStep,
  inspectVitestConfig,
  inspectVitestStep,
  inspectVitestWords,
  shardTestFiles,
  splitVitestStep
} from "../../src/decompose/index.ts"

const readerOf = (files: Readonly<Record<string, string | null>>) => (path: string): string | null | undefined =>
  Object.hasOwn(files, path) ? files[path] : undefined

const step = (command: string, extra: Partial<Step> = {}): Step => ({
  id: "ci:test:1",
  command,
  cwd: "",
  env: {},
  secrets: [],
  ...extra
})

describe("inspectStep", () => {
  it("only walks the workspace for commands that need upstream packages", () => {
    let reads = 0
    const inspect = (command: string) =>
      inspectStep(step(command, { cwd: "app" }), {
        jobId: "ci",
        prior: [],
        relied: false,
        files: new Set(["app/example.test.ts", "app/tsconfig.json"]),
        readFile: readerOf({ "app/tsconfig.json": "{}" }),
        workspace: {
          manager: "pnpm",
          rootName: undefined,
          rootScripts: {},
          orchestrated: false,
          get packages() {
            reads++
            return [
              { name: "app", directory: "app", scripts: {}, dependencies: ["lib"] },
              { name: "lib", directory: "lib", scripts: {}, dependencies: [] }
            ]
          }
        }
      })

    expect(inspect("echo ready").recognized).toBeUndefined()
    expect(reads).toBe(0)
    expect(inspect("vitest run").recognized).toMatchObject({ kind: "vitest", runtimeDependencies: ["lib"] })
    expect(reads).toBeGreaterThan(0)
    reads = 0
    expect(inspect("tsc --noEmit").recognized?.kind).toBe("tsc")
    expect(reads).toBeGreaterThan(0)
  })
})

describe("extractVitestInvocation", () => {
  it("recognizes direct and package-manager-executed Vitest commands", () => {
    for (const prefix of [["nub", "exec"], ["nub", "exec", "--node"], ["nub", "x"]]) {
      expect(extractVitestInvocation([...prefix, "vitest", "run"])).toEqual(["run"])
      expect(extractVitestInvocation(prefix)).toBeUndefined()
      expect(extractVitestInvocation([...prefix, "other", "vitest"])).toBeUndefined()
    }
    expect(extractVitestInvocation([])).toBeUndefined()
    expect(extractVitestInvocation(["vitest", "run"])).toEqual(["run"])
    expect(extractVitestInvocation(["./node_modules/.bin/vitest", "run"])).toEqual(["run"])
    expect(extractVitestInvocation(["node_modules/.bin/vitest", "--run"])).toEqual(["--run"])
    expect(extractVitestInvocation(["pnpm", "exec", "vitest", "run"])).toEqual(["run"])
    expect(extractVitestInvocation(["yarn", "exec", "vitest", "run"])).toEqual(["run"])
    expect(extractVitestInvocation(["pnpm", "vitest", "run"])).toEqual(["run"])
    expect(extractVitestInvocation(["pnpm", "vitest", "run"], new Set(["vitest"]))).toBeUndefined()
    expect(extractVitestInvocation(["bun", "x", "vitest", "run"])).toEqual(["run"])
    expect(extractVitestInvocation(["bunx", "vitest", "run"])).toEqual(["run"])
    expect(extractVitestInvocation(["npx", "vitest", "run"])).toEqual(["run"])
    expect(extractVitestInvocation(["npx", "--no", "vitest", "run"])).toEqual(["run"])
    expect(extractVitestInvocation(["npx", "--no-install", "vitest", "run"])).toEqual(["run"])
    for (
      const other of [
        ["jest"],
        ["pnpm", "exec", "jest"],
        ["pnpm", "jest"],
        ["bun", "x", "jest"],
        ["bunx", "jest"],
        ["npx"],
        ["npx", "jest"]
      ]
    ) {
      expect(extractVitestInvocation(other)).toBeUndefined()
    }
  })
})

describe("inspectVitestConfig and discoverTestFiles", () => {
  it("parses static configs, local imports, setupFiles, coverage, and globs safely", () => {
    const emptyFiles = new Set<string>(["test/a.test.ts", "test/b.spec.mts", "node_modules/skip.test.ts"])
    const noConfig = inspectVitestConfig("", undefined, emptyFiles, readerOf({}))
    expect(noConfig).toEqual({
      config: undefined,
      configFiles: [],
      environment: undefined,
      coverageEnabled: undefined,
      hasThresholds: false,
      include: undefined,
      exclude: undefined,
      diagnostics: []
    })
    expect(discoverTestFiles("", emptyFiles, undefined, undefined)).toEqual(["test/a.test.ts", "test/b.spec.mts"])

    const repo: Record<string, string | null> = {
      "packages/app/package.json": `{"name":"app"}`,
      "packages/app/vitest.config.ts": [
        "// globalSetup: ['./ignored.ts']",
        "/* projects: ['ignored'] */",
        "import helper from './helper'",
        "import outside from '../../../escape'",
        "import missing from './missing'",
        "import { defineConfig } from 'vitest/config'",
        "export default defineConfig({",
        "  test: {",
        "    environment: 'jsdom',",
        "    setupFiles: './setup.ts',",
        "    coverage: { provider: 'v8', enabled: false },",
        "    include: ['./tests/**/*.{test,spec}.?s', 'extra/**'],",
        "    exclude: ['tests/slow.test.ts',]",
        "  }",
        "})"
      ].join("\n"),
      "packages/app/helper.ts": `export const note = "a\\"b \`c\`"\nexport * from './unread'`,
      "packages/app/unread.ts": null,
      "packages/app/setup.ts": "",
      "packages/app/tests/a.test.ts": "",
      "packages/app/tests/sub/b.spec.js": "",
      "packages/app/tests/slow.test.ts": "",
      "packages/app/extra/nested/c.ts": "",
      "other/x.test.ts": ""
    }
    const files = new Set(Object.keys(repo))
    const parsed = inspectVitestConfig("packages/app", undefined, files, readerOf(repo))
    expect(parsed).toEqual({
      config: "packages/app/vitest.config.ts",
      configFiles: [
        "packages/app/helper.ts",
        "packages/app/package.json",
        "packages/app/setup.ts",
        "packages/app/unread.ts",
        "packages/app/vitest.config.ts"
      ],
      environment: "jsdom",
      coverageEnabled: false,
      hasThresholds: false,
      include: ["./tests/**/*.{test,spec}.?s", "extra/**"],
      exclude: ["tests/slow.test.ts"],
      diagnostics: []
    })
    expect(discoverTestFiles("packages/app", files, parsed.include, parsed.exclude)).toEqual([
      "packages/app/extra/nested/c.ts",
      "packages/app/tests/a.test.ts",
      "packages/app/tests/sub/b.spec.js"
    ])

    const cjsRepo: Record<string, string> = {
      "vitest.config.cjs": `module.exports = { test: { setupFiles: [], coverage: { thresholds: { lines: 100 } } } }`
    }
    const cjs = inspectVitestConfig("", "vitest.config.cjs", new Set(Object.keys(cjsRepo)), readerOf(cjsRepo))
    expect(cjs.diagnostics).toEqual([])
    expect(cjs.coverageEnabled).toBe(true)
    expect(cjs.hasThresholds).toBe(true)

    const plainCoverage: Record<string, string> = {
      "vitest.config.ts": `export default { test: { coverage: { provider: "v8" }, setupFiles: ["./s.ts"] } }`
    }
    const plain = inspectVitestConfig("", undefined, new Set(Object.keys(plainCoverage)), readerOf(plainCoverage))
    expect(plain.coverageEnabled).toBeUndefined()
    expect(plain.hasThresholds).toBe(false)
    expect(plain.configFiles).toEqual(["s.ts", "vitest.config.ts"])

    const deepChain: Record<string, string> = {}
    for (let index = 0; index <= 9; index += 1) {
      deepChain[`c${index}.ts`] = index === 9
        ? `export default {}`
        : `import "./c${index + 1}"\nexport default {}`
    }
    const deep = inspectVitestConfig("", "c0.ts", new Set(Object.keys(deepChain)), readerOf(deepChain))
    expect(deep.configFiles).toHaveLength(9)

    const setupRepo = {
      "vitest.config.ts":
        "import { defineConfig } from 'vitest/config'\nexport default defineConfig({ test: { setupFiles: ['./test/setup'] } })",
      "test/setup.ts": "import { helper } from './helpers/env'\nhelper()",
      "test/helpers/env.ts": "import './nested'\nexport const helper = () => {}",
      "test/helpers/nested.ts": "export const ready = true"
    }
    const withSetup = inspectVitestConfig("", undefined, new Set(Object.keys(setupRepo)), readerOf(setupRepo))
    expect(withSetup.diagnostics).toEqual([])
    expect(withSetup.configFiles).toEqual([
      "test/helpers/env.ts",
      "test/helpers/nested.ts",
      "test/setup.ts",
      "vitest.config.ts"
    ])
  })

  it("distinguishes empty selectors from omitted test settings", () => {
    const files = new Set(["vitest.config.ts", "unit.test.ts"])
    const selected = (test: string) => {
      const read = readerOf({ "vitest.config.ts": `export default { test: { ${test} } }` })
      const config = inspectVitestConfig("", undefined, files, read)
      expect(config.diagnostics).toEqual([])
      return discoverTestFiles("", files, config.include, config.exclude)
    }
    expect(selected("")).toEqual(["unit.test.ts"])
    expect(selected("include: []")).toEqual([])
    expect(selected("exclude: []")).toEqual(["unit.test.ts"])
  })

  it("never uses coverage filters as test selection filters", () => {
    const source = "export default { test: { coverage: { enabled: false, exclude: ['test/integration/**'] } } }"
    const files = new Set(["vitest.config.ts", "a.test.ts", "b.test.ts", "test/integration/failing.test.ts"])
    const config = inspectVitestConfig("", undefined, files, readerOf({ "vitest.config.ts": source }))
    expect(config.diagnostics).toEqual([])
    expect(config.exclude).toBeUndefined()
    expect(discoverTestFiles("", files, config.include, config.exclude)).toContain("test/integration/failing.test.ts")
  })

  it("applies default directory exclusions to whole segments relative to the suite", () => {
    const kept = ["pkg/.git-data/a.test.ts", "pkg/node_modules-old/b.spec.mjs"]
    const hidden = ["pkg/.git/a.test.ts", "pkg/src/node_modules/b.spec.mjs"]
    const files = new Set([...kept, ...hidden, "pkg/a.ts", "pkg2/outside.test.ts"])
    expect(discoverTestFiles("pkg", files, undefined, undefined)).toEqual(kept)
    expect(discoverTestFiles("pkg", files, undefined, [])).toEqual([...kept, ...hidden].sort())
    expect(discoverTestFiles("pkg", files, ["**/*.ts"], undefined)).toEqual([kept[0], "pkg/a.ts"])
    expect(discoverTestFiles("pkg/.git", files, undefined, undefined)).toEqual([hidden[0]])
  })

  it("keeps all explicitly included tests even under build output directories", () => {
    const files = new Set(["a.test.ts", "b.test.ts", "build/failing.test.ts", "dist/also.test.ts"])
    expect(discoverTestFiles("", files, ["**/*.test.ts"], [])).toEqual([...files])
  })

  it("fails closed on workspace, unreadable, dynamic, globalSetup, non-isolated, and invalid-glob configs", () => {
    const wsFiles = new Set(["vitest.workspace.ts", "packages/a/test.test.ts"])
    expect(inspectVitestConfig("packages/a", undefined, wsFiles, readerOf({})).diagnostics[0]?.code).toBe(
      "vitest-workspace-projects"
    )
    expect(inspectVitestConfig("", "../../escape.ts", new Set(), readerOf({})).diagnostics[0]?.code).toBe(
      "vitest-config-outside-repo"
    )
    expect(
      inspectVitestConfig("", "vitest.config.ts", new Set(["vitest.config.ts"]), readerOf({ "vitest.config.ts": null }))
        .diagnostics[0]?.code
    ).toBe("vitest-config-unreadable")

    const badConfigs: ReadonlyArray<readonly [source: string, code: string]> = [
      ["export default { test: false }", "vitest-config-dynamic"],
      ["export default { test: { include: [], include: ['**/*.ts'] } }", "vitest-config-dynamic"],
      ["export default { test: { include: '**/*.ts' } }", "vitest-config-dynamic"],
      ["export default { test: { setupFiles: ['./setup.ts', false] } }", "vitest-config-dynamic"],
      ["export default { test: { isolate: 'true' } }", "vitest-config-dynamic"],
      ["export default { test: { coverage: { thresholds: { lines: '90' } } } }", "vitest-config-dynamic"],
      ["const cov = { enabled: true }; export default { test: { coverage: cov } }", "vitest-config-dynamic"],
      ["export default { test: { coverage: cov } }", "vitest-config-dynamic"],
      ["export default { test: { 'coverage': { enabled: true } } }", "vitest-config-dynamic"],
      ["export default { test: { coverage } }", "vitest-config-dynamic"],
      ["export default { test: { ['coverage']: { enabled: true } } }", "vitest-config-dynamic"],
      ["export default { test: { coverage: { 'enabled': true } } }", "vitest-config-dynamic"],
      ["import defineConfig from './wrapper'\nexport default defineConfig({ test: {} })", "vitest-config-dynamic"],
      ["export default { test: { include: ['**/{unit*,integration*}/**/*.test.ts'] } }", "vitest-dynamic-include"],
      ["export default { test: { include: ['**/{*.test,*.spec}.ts'] } }", "vitest-dynamic-include"],
      ["export default { test: { exclude: ['test/**.test.ts'] } }", "vitest-dynamic-include"],
      ["export default suite({ test: {} })", "vitest-config-dynamic"],
      ["export default mergeConfig(base, { test: {} })", "vitest-config-dynamic"],
      ["export default defineConfig({ test: { env: process.env.CI } })", "vitest-config-dynamic"],
      ["export default defineConfig({ test: { root: 'sub' } })", "vitest-config-dynamic"],
      ["export default defineConfig({ test: { projects: ['a'] } })", "vitest-workspace-projects"],
      ["export default defineConfig({ test: { globalSetup: ['./g.ts'] } })", "vitest-global-setup"],
      ["export default defineConfig({ test: { isolate: false } })", "vitest-non-isolated"],
      ["export default defineConfig({ test: { sequence: { shuffle: true } } })", "vitest-custom-sequence"],
      ["export default defineConfig({ test: { environment: envName } })", "vitest-dynamic-environment"],
      ["export default defineConfig({ test: { coverage: { enabled: flag } } })", "vitest-config-dynamic"],
      ["export default defineConfig({ test: { coverage: { enabled: true", "vitest-config-dynamic"],
      ["export default defineConfig({ test: { setupFiles: dynamicList } })", "vitest-config-dynamic"],
      ["export default defineConfig({ test: { setupFiles: [unclosed } })", "vitest-config-dynamic"],
      ["export default defineConfig({ test: { setupFiles: [varPath] } })", "vitest-config-dynamic"],
      ["export default defineConfig({ test: { setupFiles: ['../out.ts'] } })", "vitest-config-outside-repo"],
      ["export default defineConfig({ test: { include: dynamicGlobs } })", "vitest-dynamic-include"],
      ["export default defineConfig({ test: { exclude: ['../out/**'] } })", "vitest-dynamic-include"],
      ["export default defineConfig({ test: { include: [''] } })", "vitest-dynamic-include"],
      ["export default defineConfig({ test: { include: ['a{b,{c}}'] } })", "vitest-dynamic-include"],
      ["export default defineConfig({ test: { include: ['a}b'] } })", "vitest-dynamic-include"],
      ["export default defineConfig({ test: { include: ['a{b'] } })", "vitest-dynamic-include"],
      ["export default defineConfig({ test: { include: ['a[0].test.ts'] } })", "vitest-dynamic-include"]
    ]
    for (const [source, code] of badConfigs) {
      const inspected = inspectVitestConfig(
        "",
        undefined,
        new Set(["vitest.config.ts"]),
        readerOf({ "vitest.config.ts": source })
      )
      expect(inspected.diagnostics.map((d) => d.code), source).toContain(code)
    }
  })
})

describe("inspectVitestWords, inspectVitestStep, and splitVitestStep", () => {
  const twoTests = new Set(["test/a.test.ts", "test/b.test.ts", "vitest.config.ts"])
  const cleanConfig = readerOf({
    "vitest.config.ts":
      `import { defineConfig } from 'vitest/config'\nexport default defineConfig({ test: { environment: "node", coverage: { enabled: false } } })`
  })
  const covConfig = readerOf({
    "vitest.config.ts": [
      "import { defineConfig } from 'vitest/config'",
      "export default defineConfig({",
      "  test: { coverage: { enabled: true, thresholds: { lines: 100 } } }",
      "})"
    ].join("\n")
  })

  it("recognizes safe Vitest runs, preserves coverage merging and runtime deps, and splits safely on opt-in", () => {
    const ok = inspectVitestStep(
      step("set -e\nset -o pipefail\nvitest run --passWithNoTests --bail 1 --color"),
      { files: twoTests, readFile: cleanConfig, runtimeDependencies: ["ui", "core", "ui"] }
    )
    expect(ok.kind).toBe("recognized")
    if (ok.kind === "recognized") {
      expect(ok.target.environment).toBe("node")
      expect(ok.target.coverage).toEqual({
        mode: "disabled",
        source: "config",
        requiresMerge: false,
        hasThresholds: false
      })
      expect(ok.target.passWithNoTests).toBe(true)
      expect(ok.target.bail).toBe(1)
      expect(ok.target.runtimeDependencyMode).toBe("full")
      expect(ok.target.runtimeDependencies).toEqual(["core", "ui"])
      expect(ok.target.typedTargetEligible).toBe(true)
      expect(ok.target.shellFileSplitEligible).toBe(true)

      const splitDirect = splitVitestStep(
        step("set -e\nvitest run # unit\n", { name: "Unit", env: { CI: "true" } }),
        ok.target
      )
      expect(splitDirect).toEqual([
        {
          id: "ci:test:1:test/a.test.ts",
          name: "Unit (test/a.test.ts)",
          command: "set -e\nvitest run test/a.test.ts # unit\n",
          cwd: "",
          env: { CI: "true" },
          secrets: [],
          from: "ci:test:1",
          inOrder: true
        },
        {
          id: "ci:test:1:test/b.test.ts",
          name: "Unit (test/b.test.ts)",
          command: "set -e\nvitest run test/b.test.ts # unit\n",
          cwd: "",
          env: { CI: "true" },
          secrets: [],
          from: "ci:test:1",
          inOrder: true
        }
      ])

      const splitNpm = splitVitestStep(step("npm test"), ok.target, "npm")
      expect(splitNpm?.map((part) => part.command)).toEqual([
        "npm test -- test/a.test.ts",
        "npm test -- test/b.test.ts"
      ])

      const splitNpmDash = splitVitestStep(step("npm run test -- --bail 1"), ok.target, "npm")
      expect(splitNpmDash?.map((part) => part.command)).toEqual([
        "npm run test -- --bail 1 test/a.test.ts",
        "npm run test -- --bail 1 test/b.test.ts"
      ])

      expect(splitVitestStep(step("echo a && echo b"), ok.target)).toBeUndefined()
      expect(splitVitestStep(step("vitest run > out.log --bail 1"), ok.target)).toBeUndefined()
    }

    const subFiles = new Set(["packages/app/test/a.test.ts", "packages/app/test/b.test.ts"])
    const subOk = inspectVitestWords(
      ["vitest", "--run=true", "--environment", "happy-dom", "--no-coverage"],
      "packages/app",
      { files: subFiles, readFile: readerOf({}) }
    )
    expect(subOk.kind).toBe("recognized")
    if (subOk.kind === "recognized") {
      expect(subOk.target.coverage).toEqual({
        mode: "disabled",
        source: "cli",
        requiresMerge: false,
        hasThresholds: false
      })
      const parts = splitVitestStep(step("pnpm test", { cwd: "packages/app" }), subOk.target, "pnpm")
      expect(parts?.map((part) => [part.id, part.command])).toEqual([
        ["ci:test:1:test/a.test.ts", "pnpm test test/a.test.ts"],
        ["ci:test:1:test/b.test.ts", "pnpm test test/b.test.ts"]
      ])
    }

    const covEnabled = inspectVitestWords(["vitest", "--no-watch"], "", { files: twoTests, readFile: covConfig })
    expect(covEnabled.kind).toBe("recognized")
    if (covEnabled.kind === "recognized") {
      expect(covEnabled.target.coverage).toEqual({
        mode: "enabled",
        source: "config",
        requiresMerge: true,
        hasThresholds: true
      })
      expect(covEnabled.target.typedTargetEligible).toBe(true)
      expect(covEnabled.target.shellFileSplitEligible).toBe(false)
      expect(covEnabled.target.shellFileSplitBlockers.map((d) => d.code)).toEqual(["vitest-coverage-requires-merge"])
      expect(splitVitestStep(step("vitest --no-watch"), covEnabled.target)).toBeUndefined()
    }

    const cliCovAndBlockers = inspectVitestWords(
      ["vitest", "--watch=false", "--coverage", "--silent", "--pool", "threads", "--maxWorkers=2", "--no-color"],
      "",
      { files: new Set<string>(), readFile: readerOf({}), precededByWrites: true, followed: true },
      "__limit=60\nmkdir -p -- \"$__state\""
    )
    expect(cliCovAndBlockers.kind).toBe("recognized")
    if (cliCovAndBlockers.kind === "recognized") {
      expect(cliCovAndBlockers.target.typedTargetBlockers.map((d) => d.code)).toEqual([
        "vitest-runner-wrapper",
        "vitest-preceded-by-writes",
        "vitest-cli-coverage-needs-flag",
        "vitest-cli-option-unmodeled",
        "vitest-too-few-files"
      ])
      expect(cliCovAndBlockers.target.shellFileSplitBlockers.map((d) => d.code)).toEqual([
        "vitest-coverage-requires-merge",
        "vitest-step-followed",
        "vitest-preceded-by-writes",
        "vitest-step-time-limit",
        "vitest-runner-wrapper",
        "vitest-too-few-files"
      ])
    }

    const defaultCov = inspectVitestWords(["vitest", "run", "--coverage.enabled=false"], "", {
      files: new Set(["a.test.ts"]),
      readFile: readerOf({})
    })
    expect(defaultCov.kind).toBe("recognized")
    if (defaultCov.kind === "recognized") {
      expect(defaultCov.target.coverage.source).toBe("cli")
      expect(defaultCov.target.shellFileSplitEligible).toBe(false)
    }

    const inlineFlags = inspectVitestWords(
      ["vitest", "run", "--config=vitest.config.ts", "--environment=node", "--bail=2"],
      "",
      { files: twoTests, readFile: cleanConfig }
    )
    expect(inlineFlags.kind).toBe("recognized")
    if (inlineFlags.kind === "recognized") {
      expect(inlineFlags.target.config).toBe("vitest.config.ts")
      expect(inlineFlags.target.bail).toBe(2)
    }

    const noFlags = inspectVitestWords(["vitest", "run"], "", { files: new Set(["a.test.ts"]), readFile: readerOf({}) })
    expect(noFlags.kind).toBe("recognized")
    if (noFlags.kind === "recognized") {
      expect(noFlags.target.coverage.source).toBe("default")
      expect(noFlags.target.shard).toBeUndefined()
    }

    // Sharded Vitest runs parse `--shard=K/N` and `--shard K/N` into structured shard metadata while keeping
    // safety blockers against uncoalesced splitting.
    const fiveFiles = new Set([
      "test/a.test.ts",
      "test/b.test.ts",
      "test/c.test.ts",
      "test/d.test.ts",
      "test/e.test.ts",
      "vitest.config.ts"
    ])
    for (const words of [["vitest", "run", "--shard=1/3"], ["vitest", "run", "--shard", "2/3"]]) {
      const sharded = inspectVitestWords(words, "", { files: fiveFiles, readFile: cleanConfig })
      expect(sharded.kind, words.join(" ")).toBe("recognized")
      if (sharded.kind === "recognized") {
        const expectedIndex = words.includes("--shard=1/3") ? 1 : 2
        expect(sharded.target.shard).toEqual({ index: expectedIndex, count: 3 })
        expect(sharded.target.typedTargetEligible).toBe(false)
        expect(sharded.target.typedTargetBlockers.map((d) => d.code)).toContain("vitest-sharded")
        expect(sharded.target.shellFileSplitEligible).toBe(false)
        expect(sharded.target.shellFileSplitBlockers.map((d) => d.code)).toContain("vitest-sharded")
        expect(splitVitestStep(step(words.join(" ")), sharded.target)).toBeUndefined()
      }
    }
    const sortedFiles = ["test/a.test.ts", "test/b.test.ts", "test/c.test.ts", "test/d.test.ts", "test/e.test.ts"]
    expect(shardTestFiles(sortedFiles, { index: 1, count: 3 })).toEqual(["test/a.test.ts", "test/b.test.ts"])
    expect(shardTestFiles(sortedFiles, { index: 2, count: 3 })).toEqual(["test/c.test.ts", "test/d.test.ts"])
    expect(shardTestFiles(sortedFiles, { index: 3, count: 3 })).toEqual(["test/e.test.ts"])
    expect(shardTestFiles([], { index: 1, count: 3 })).toEqual([])
    expect(shardTestFiles(sortedFiles, { index: 0, count: 3 })).toEqual([])
    const dupShard = inspectVitestWords(["vitest", "run", "--shard=1/3", "--shard", "1/3"], "", {
      files: fiveFiles,
      readFile: cleanConfig
    })
    expect(dupShard.kind).toBe("recognized")
  })

  it("rejects watch mode, sharding, changed filter, custom reporters, unknown flags, and complex shells", () => {
    expect(inspectVitestWords(["jest"], "", { files: twoTests, readFile: cleanConfig })).toEqual({ kind: "none" })
    expect(inspectVitestWords(["vitest", "run"], "/abs", { files: twoTests, readFile: cleanConfig })).toMatchObject({
      kind: "rejected",
      diagnostics: [{ code: "vitest-cwd-invalid" }]
    })

    const cases: ReadonlyArray<readonly [ReadonlyArray<string>, string]> = [
      [["vitest"], "vitest-implicit-watch-mode"],
      [["vitest", "watch"], "vitest-watch-mode"],
      [["vitest", "dev"], "vitest-watch-mode"],
      [["vitest", "--run=false"], "vitest-watch-mode"],
      [["vitest", "--run=maybe"], "vitest-unknown-flag"],
      [["vitest", "-w"], "vitest-watch-mode"],
      [["vitest", "bench"], "vitest-bench-mode"],
      [["vitest", "typecheck"], "vitest-typecheck-mode"],
      [["vitest", "run", "--typecheck"], "vitest-typecheck-mode"],
      [["vitest", "run", "--typecheck.enabled"], "vitest-typecheck-mode"],
      [["vitest", "related"], "vitest-unsupported-subcommand"],
      [["vitest", "test/a.test.ts", "--run"], "vitest-positional-filter"],
      [["vitest", "run", "auth"], "vitest-positional-filter"],
      [["vitest", "run", "--shard"], "vitest-unknown-flag"],
      [["vitest", "run", "--shard=0/2"], "vitest-unknown-flag"],
      [["vitest", "run", "--shard=3/2"], "vitest-unknown-flag"],
      [["vitest", "run", "--shard=abc"], "vitest-unknown-flag"],
      [["vitest", "run", "--shard=1/2", "--shard=2/2"], "vitest-unknown-flag"],
      [["vitest", "run", "--changed", "HEAD~1"], "vitest-changed-filter"],
      [["vitest", "run", "--changed"], "vitest-changed-filter"],
      [["vitest", "run", "--ui"], "vitest-ui-mode"],
      [["vitest", "run", "--merge-reports", ".vitest-reports"], "vitest-merge-reports"],
      [["vitest", "run", "--merge-reports"], "vitest-merge-reports"],
      [["vitest", "run", "--project", "unit"], "vitest-workspace-projects"],
      [["vitest", "run", "--workspace=ws.ts"], "vitest-workspace-projects"],
      [["vitest", "run", "--reporter", "json"], "vitest-custom-reporter"],
      [["vitest", "run", "--outputFile=out.json"], "vitest-custom-reporter"],
      [["vitest", "run", "--root", "sub"], "vitest-custom-root"],
      [["vitest", "run", "--root=sub"], "vitest-custom-root"],
      [["vitest", "run", "-t", "adds"], "vitest-filter-or-sequence"],
      [["vitest", "run", "--testNamePattern=adds"], "vitest-filter-or-sequence"],
      [["vitest", "run", "--sequence.shuffle"], "vitest-filter-or-sequence"],
      [["vitest", "run", "-c"], "vitest-unknown-flag"],
      [["vitest", "run", "--environment"], "vitest-unknown-flag"],
      [["vitest", "run", "--coverage=maybe"], "vitest-unknown-flag"],
      [["vitest", "run", "--passWithNoTests=maybe"], "vitest-unknown-flag"],
      [["vitest", "run", "--bail", "0"], "vitest-unknown-flag"],
      [["vitest", "run", "--bail"], "vitest-unknown-flag"],
      [["vitest", "run", "--pool"], "vitest-unknown-flag"],
      [["vitest", "run", "--unknown"], "vitest-unknown-flag"],
      [["vitest", "run", "-c", "missing.ts"], "vitest-config-unreadable"]
    ]
    for (const [words, code] of cases) {
      const inspected = inspectVitestWords(words, "", { files: twoTests, readFile: cleanConfig })
      expect(inspected.kind, words.join(" ")).toBe("rejected")
      if (inspected.kind === "rejected") {
        expect(inspected.diagnostics.map((d) => d.code), words.join(" ")).toContain(code)
      }
    }

    expect(inspectVitestStep(step("echo $("), { files: twoTests, readFile: cleanConfig })).toEqual({ kind: "none" })
    expect(inspectVitestStep(step("set -e"), { files: twoTests, readFile: cleanConfig })).toEqual({ kind: "none" })
    expect(inspectVitestStep(step("set bad\nvitest run"), { files: twoTests, readFile: cleanConfig })).toEqual({
      kind: "none"
    })
    for (
      const complex of [
        "vitest run > out.log",
        "vitest run && echo ok",
        "set -e && vitest run",
        "vitest run &",
        "if set -e; then vitest run; fi",
        "CI=1 vitest run",
        "vitest run \"$FILTER\""
      ]
    ) {
      expect(inspectVitestStep(step(complex), { files: twoTests, readFile: cleanConfig }), complex).toMatchObject({
        kind: "rejected",
        diagnostics: [{ code: "vitest-complex-shell" }]
      })
    }
  })
})
