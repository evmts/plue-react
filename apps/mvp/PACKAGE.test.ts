/**
 * What the app's rules read: a rule that holds the Worker's own top-level sources holds every Worker source at any
 * depth (worker/github, worker/branch, worker/flows), a rule that reads no tests reads no test support either, and a
 * rule that reads some test support reads all of it. Each glob is matched as its checker matches it: `node:path`
 * `matchesGlob` for import rules (ImportRulesCheck) and minimatch with `dot` for Jev rules (LlmLint),
 * including their distinct dot-file behavior.
 */
import { readdirSync, readFileSync } from "node:fs"
import { matchesGlob } from "node:path"
import { minimatch } from "minimatch"
import { describe, expect, it } from "vitest"
import { check } from "../../packages/repo-targets/src/ImportRulesCheck.ts"
import { importRules, jevRules } from "./PACKAGE.ts"

/** Every TypeScript or VibeLang source under worker/, app-relative with `/`. */
const workerFiles: ReadonlyArray<string> = readdirSync(new URL("worker", import.meta.url), { recursive: true })
  .map((path) => `worker/${String(path).split("\\").join("/")}`)
  .filter((path) => /\.(ts|vibe)$/.test(path) && !path.endsWith(".d.vibe.ts"))
  .sort()

/** A test, or code only tests load: anything under a `test/` directory. */
const isTest = (path: string) => /\.test\.(ts|vibe)$/.test(path)
const isTestSupport = (path: string) => !isTest(path) && path.split("/").slice(0, -1).includes("test")

const server = workerFiles.filter((path) => !isTest(path) && !isTestSupport(path))
const topLevel = server.filter((path) => path.split("/").length === 2)
const nested = server.filter((path) => path.split("/").length > 2)
const tests = workerFiles.filter(isTest)
const support = workerFiles.filter(isTestSupport)

const matchesJev = (path: string, glob: string) => minimatch(path, glob, { dot: true })

const scopes = [
  ...importRules.flatMap((rule, index) =>
    rule.files === undefined ? [] : [{ name: `import rule ${index} (${rule.kind})`, files: rule.files, matches: matchesGlob }]
  ),
  ...jevRules.map((rule) => ({ name: `Jev rule ${rule.id}`, files: rule.files, matches: matchesJev }))
]

const reads = (files: ReadonlyArray<string>, path: string, matches = matchesGlob) => files.some((glob) => matches(path, glob))

describe("the app's rule scopes", () => {
  it.each(scopes)("$name: VibeLang Worker sources receive the same guards as TypeScript", ({ files, matches }) => {
    for (const path of ["worker/AuthBroker.vibe", "worker/AuthBrokerHost.vibe", "worker/nested/Source.vibe"]) {
      if (reads(files, path.replace(/\.vibe$/, ".ts"), matches)) expect(reads(files, path, matches), path).toBe(true)
    }
  })

  it("uses Jev's dot-file semantics while import rules keep node:path semantics", () => {
    const jev = scopes.find((scope) => scope.name.startsWith("Jev rule"))!
    const imports = scopes.find((scope) => scope.name.startsWith("import rule"))!
    expect(reads(["worker/**/*.ts"], "worker/.private/Source.ts", jev.matches)).toBe(true)
    expect(reads(["worker/**/*.ts"], "worker/.private/Source.ts", imports.matches)).toBe(false)
  })

  it("allows only the built-in metadata, UI and flow registries to name plugin modules", () => {
    const rule = importRules.find((rule) => rule.because.startsWith("plugin.core-names-no-plugin:"))!
    const files = rule.files!
    expect(["src/plugins/builtin.ts", "src/plugins/builtinFlows.ts", "src/plugins/manifests.ts"].filter((path) => reads(files, path))).toEqual([])
    for (const path of ["src/plugins/plugins.ts", "src/plugins/other.ts", "src/plugins/nested/builtin.ts", "src/features/branch/steps.ts", "worker/branch/Creation.vibe"]) {
      expect(reads(files, path), path).toBe(true)
    }
  })

  it("find Worker sources in subdirectories, tests and test support to check", () => {
    expect(topLevel.length).toBeGreaterThan(0)
    expect(nested.length).toBeGreaterThan(0)
    expect(tests.length).toBeGreaterThan(0)
    expect(support.some((path) => path.startsWith("worker/test/"))).toBe(true)
    expect(support.some((path) => !path.startsWith("worker/test/"))).toBe(true)
  })

  it.each(scopes)("$name: reading a top-level Worker source reads every nested one", ({ files, matches }) => {
    if (!topLevel.some((path) => reads(files, path, matches))) return
    expect(nested.filter((path) => !reads(files, path, matches))).toEqual([])
  })

  it.each(scopes)("$name: reading no test reads no test support", ({ files, matches }) => {
    if (tests.some((path) => reads(files, path, matches))) return
    expect(support.filter((path) => reads(files, path, matches))).toEqual([])
  })

  it.each(scopes)("$name: reading some test support reads all of it", ({ files, matches }) => {
    if (!support.some((path) => reads(files, path, matches))) return
    expect(support.filter((path) => !reads(files, path, matches))).toEqual([])
  })
})

describe("plugin.public-interface-only", () => {
  const rules = importRules.filter((rule) => rule.because.startsWith("plugin.public-interface-only:"))
  /** Empty sources that give every rule a file to read, which `check` requires. */
  const covered = ["plugins/example/src/index.ts", "plugins/example/src/components/index.tsx"].map((path) => ({ path, text: "" }))
  const isRefused = (path: string, specifier: string) =>
    check(rules, [...covered, { path, text: `import "${specifier}"` }]).length > 0

  it.each([
    ["plugins/example/src/tab.ts", "../../other/src/tab"],
    ["plugins/example/src/tab.ts", "../../../src/features/fleet/scrub"],
    ["plugins/example/src/tab.vibe", "../../../worker/SignIn.vibe"],
    ["plugins/example/src/tab.ts", "../../../db/Database"],
    ["plugins/example/src/tab.ts", "../../../../../packages/smithers/src/Catalog"],
    ["plugins/example/src/tab.ts", "../../../plugins/other/src/tab"],
    ["plugins/example/src/tab.ts", "./../../../src/boot"],
    ["plugins/example/src/components/View.tsx", "../../../../src/boot"],
    ["plugins/example/src/components/View.tsx", "../../../../plugins/other/src/tab"],
    ["plugins/fleet/src/model.ts", "../../../src/boot"]
  ])("refuses %s importing %s", (path, specifier) => {
    expect(isRefused(path, specifier)).toBe(true)
  })

  it.each([
    ["plugins/example/src/tab.ts", "./model"],
    ["plugins/example/src/tab.ts", "../plugin.json"],
    ["plugins/example/src/tab.ts", "@smthrs/plugin"],
    ["plugins/example/src/components/View.tsx", "../model"],
    ["plugins/example/src/components/View.tsx", "../../plugin.json"]
  ])("lets %s import %s", (path, specifier) => {
    expect(isRefused(path, specifier)).toBe(false)
  })

  it("exempts only the four sources that still import the app's contracts", () => {
    const sources = readdirSync(new URL("plugins", import.meta.url), { recursive: true })
      .map((path) => `plugins/${String(path).split("\\").join("/")}`)
      .filter((path) => /^plugins\/[^/]+\/src\/.*\.(ts|tsx|vibe)$/.test(path) && !isTest(path) && !path.endsWith(".d.vibe.ts"))
      .map((path) => ({ path, text: readFileSync(new URL(path, import.meta.url), "utf8") }))
    const exempt = ["plugins/fleet/src/GlobalFleetModel.ts", "plugins/fleet/src/tab.ts", "plugins/projects/src/model.ts", "plugins/projects/src/tab.vibe"]
    const boundary = rules.filter((rule) => rule.kind === "forbid" && rule.normalizeRelative === true)
    expect(boundary).toHaveLength(1)
    expect(sources.map(({ path }) => path).filter((path) => !reads(boundary[0]!.files!, path)).sort()).toEqual(exempt)
    // An exemption whose file no longer needs it fails here: delete it from the rule.
    const unscoped = boundary.map((rule) => ({ ...rule, files: ["plugins/*/src/**"] }))
    expect([...new Set(check(unscoped, sources).map((violation) => violation.file))].sort()).toEqual(exempt)
  })
})

/**
 * GitHub's Actions, check and commit-status APIs and webhook events (github.no-actions in docs/rules.md): a
 * `/repos/…/actions/` path, `check-runs`, `check-suites`, `/statuses/`, a commit's `/status`, `check_run`,
 * `workflow_run`, and the SDK's `CheckRun` step. The app's own `/$owner/$repo/actions` route for Smithers flow runs
 * (decision 0014) has no `/repos/` before it.
 */
const githubActions =
  /\/repos\/[^\s"'`]*\/actions\/|\bcheck[-_]runs?\b|\bcheck[-_]suites?\b|\/statuses\/|\/commits\/[^\s"'`]*\/status(?:es)?\b|\bworkflow_(?:run|job|dispatch)\b|\b(?:layer)?CheckRuns?\b/

/** Every file under the app's source roots, app-relative with `/`. */
const appFiles: ReadonlyArray<string> = ["src", "worker", "db"].flatMap((root) =>
  readdirSync(new URL(root, import.meta.url), { recursive: true })
    .map((path) => `${root}/${String(path).split("\\").join("/")}`)
)

describe("github.no-actions", () => {
  it.each([
    "`/repos/${repository}/actions/runs`",
    "`/repos/${repository}/commits/${sha}/check-runs`",
    "`/repos/${repository}/check-suites/${id}`",
    "`/repos/${repository}/statuses/${sha}`",
    "`/repos/${repository}/commits/${sha}/status`",
    "case \"check_run\":",
    "\"workflow_run\"",
    "GitHub.Actions.CheckRun",
    "GitHub.Actions.layerCheckRun"
  ])("names %s", (text) => {
    expect(githubActions.test(text)).toBe(true)
  })

  it.each([
    "`/${owner}/${repo}/actions/runs/${runId}`",
    "import { open } from \"./actions\"",
    "store.statuses.tanstack",
    "GitHub.Actions.AddLabels",
    "Action.make(\"ops/CheckRunners\")"
  ])("lets %s through", (text) => {
    expect(githubActions.test(text)).toBe(false)
  })

  it("finds none in the files its Jev rule reads", () => {
    const files = jevRules.find((rule) => rule.id === "github.no-actions")?.files ?? []
    const read = appFiles.filter((path) => reads(files, path, matchesJev))
    expect(read.length).toBeGreaterThan(0)
    expect(read.filter((path) => githubActions.test(readFileSync(new URL(path, import.meta.url), "utf8")))).toEqual([])
  })
})
