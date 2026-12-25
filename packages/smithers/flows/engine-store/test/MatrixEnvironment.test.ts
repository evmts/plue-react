/** The canonical matrix keeps its existing inputs and declares an optional real PostgreSQL connection. */
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { beforeAll, describe, expect, it } from "vitest"

const root = fileURLToPath(new URL("../../../../../", import.meta.url))
const probe = `
import assert from "node:assert/strict"
import * as Target from "@smthrs/targets/Target"
import * as Exec from "@smthrs/targets/Exec"
import { Smithers } from "@smthrs/targets"
import { BuildAndCheckTypeScriptPackage, WorkspaceSources } from "@smthrs/repo-targets"
import * as Input from "@smthrs/targets/Input"
import { plannedCalls } from "@smthrs/targets/test-support/plan"
import { suppliedEnv } from "./packages/repo-targets/contracts/check-test-pins.mjs"
import { readdirSync, readFileSync } from "node:fs"
import { inspect } from "node:util"
const cwd = "packages/smithers/flows/engine-store"
const workspaceSources = WorkspaceSources({ cwd })
const probeSources = {
  "sources-packages-repo-targets": Smithers.Filegroup({ cwd: "packages/repo-targets", srcs: [Input.glob("src/**")] }),
  ...Object.fromEntries(
    Object.entries(WorkspaceSources({ cwd: "packages/repo-targets" })).filter(([name]) =>
      name !== "sources-packages-smithers-flows-engine-store" && !(name in workspaceSources)
    )
  )
}
// Match Docs.test.ts independently so a new cross-package citation must
// enter the matrix key before a cached run can stand in for checking it.
const cited = new Set()
for (const dir of ["src", "scripts", "test"]) {
  for (const name of readdirSync(cwd + "/" + dir, { recursive: true })) {
    if (!name.endsWith(".ts") && !name.endsWith(".mjs")) continue
    const source = readFileSync(cwd + "/" + dir + "/" + name, "utf8")
    for (const [, path] of source.matchAll(/\\x60(packages[/A-Za-z0-9_.-]+[/]docs[/][A-Za-z0-9_./-]+[.]mdx?)\\x60/g)) {
      if (!path.startsWith(cwd + "/")) cited.add(path)
    }
  }
}
const old = BuildAndCheckTypeScriptPackage({
  testProgram: Smithers.file("//packages/smithers/flows/database/scripts/test-matrix.mjs"),
  testDeps: Object.values(probeSources),
  testData: [
    "test/fixtures/**/*.{mjs,cjs}",
    "scripts/**/*.{ts,mjs}",
    "PACKAGE.ts",
    "README.md",
    "docs/**/*.md",
    "eslint.config.js",
    Smithers.file("//eslint.invariants.js"),
    Smithers.file("//eslint.jsdoc.js"),
    Smithers.file("//packages/repo-targets/scripts/build-library.mjs"),
    Smithers.file("//packages/repo-targets/scripts/private-effect-adapters.mjs"),
    ...[...cited].sort().map((path) => Smithers.file("//" + path)),
    Smithers.file("//packages/repo-targets/contracts/check-test-pins.mjs"),
    Smithers.file("//packages/repo-targets/scripts/workspace-packages.mjs"),
    Smithers.pnpmWorkspace("//pnpm-workspace.yaml")
  ],
  // The target runs both backend suites and their coverage merge under one deadline.
  testTimeoutMs: 2_400_000,
  reads: Object.values(workspaceSources),
  sources: Input.glob("{src,examples}/**/*.{ts,vibe}"),
  examples: [{
    page: Input.file("docs/quickstart.md"),
    example: Input.file("examples/vibe/quickstart.vibe"),
    test: Input.file("test/quickstart.test.vibe")
  }],
  cwd
})
const names = ["SMITHERS_TEST_PG_URL", "SMITHERS_TEST_COMPOSE_PG_URL", "SMITHERS_TEST_PGBOUNCER_URL"]
function verify(Package) {
  const actual = Target.metadata(Package.test)
  const previous = Target.metadata(old.test)
  assert.deepEqual({ ...actual.attrs, env: {}, deps: [] }, { ...previous.attrs, deps: [] })
  assert.equal(actual.attrs.deps[0], Package.lib)
  assert.equal(actual.dependencies[0], Package.lib)
  assert.deepEqual(
    actual.attrs.deps.slice(1).map((dep) => Target.metadata(dep).attrs),
    previous.attrs.deps.slice(1).map((dep) => Target.metadata(dep).attrs)
  )
  assert.deepEqual(
    actual.dependencies.slice(1).map((dep) => Target.metadata(dep).attrs),
    previous.dependencies.slice(1).map((dep) => Target.metadata(dep).attrs)
  )
  assert.equal(actual.cacheable, false)
  assert.deepEqual(actual.kinds, previous.kinds)
  assert.deepEqual(actual.workspaceAttrs, previous.workspaceAttrs)
  assert.equal(suppliedEnv("packages/smithers/flows/engine-store").has("SMITHERS_TEST_PG_URL"), true)
  // The package executor supplies the workspace runtime before lowering the body.
  const resolved = Smithers.NodeTest({ ...actual.attrs, runtime: Smithers.Runtime.Node({ version: ">=26.4.0" }) })
  const [call] = plannedCalls(resolved)
  assert.equal(call.action, "smithers-build/exec")
  const environment = Exec.toolEnvironment(call.payload.env, [])
  for (const name of names) assert.equal(environment[name], process.env[name])
  assert.equal(environment.MATRIX_UNRELATED_CREDENTIAL, undefined)
  for (const name of ["PGPASSWORD", "PGPASSFILE", "PGSERVICE", "PGSERVICEFILE"]) assert.equal(environment[name], undefined)
  assert.equal(environment.SMITHERS_TEST_BUILT_PACKAGE, "engine-store")
  assert.equal(environment.SMITHERS_TEST_BAIL, "0")
  assert.deepEqual(Object.keys(call.payload.env), [
    "SMITHERS_TEST_BAIL",
    "SMITHERS_TEST_BUILT_PACKAGE",
    ...names.filter((name) => process.env[name] !== undefined)
  ])
}

// Keep the loader and build libraries warm. The declaration itself runs
// afresh for every case, including the final empty environment.
const results = []
for (const { name, url } of JSON.parse(readFileSync(0, "utf8"))) {
  for (const key of names) delete process.env[key]
  if (url !== undefined) process.env[name] = url
  let declaration
  try {
    declaration = await import("./packages/smithers/flows/engine-store/PACKAGE.ts?case=" + results.length)
  } catch (error) {
    assert.doesNotMatch(inspect(error), /private-fixture-marker/)
    results.push(String(error))
    continue
  }
  verify(declaration.Package)
  results.push(null)
}
console.log(JSON.stringify(results))
`

const primary = "SMITHERS_TEST_PG_URL"
const valid = [
  "postgres://matrix-owner@127.0.0.1:55491/postgres",
  "postgres://matrix-owner@127.0.0.1:55491/postgres?sslmode=disable",
  "postgresql://matrix-owner@localhost:55492/another?connect_timeout=2&sslmode=require"
]
const invalid = [
  "",
  "postgres:///postgres",
  " postgres://owner@localhost/postgres",
  "postgres://owner@localhost/postgres\n",
  "unparseable-private-fixture-marker",
  "https://localhost/private-fixture-marker",
  "postgres://owner:private-fixture-marker@localhost/postgres",
  "postgres://owner@localhost/postgres?password=private-fixture-marker",
  "postgres://owner@localhost/postgres?passfile=private-fixture-marker",
  "postgres://owner@localhost/postgres?servicefile=private-fixture-marker",
  "postgres://owner@localhost/postgres?options=private-fixture-marker",
  "postgres://owner@localhost/postgres?sslmode=private-fixture-marker",
  "postgres://owner@localhost/postgres?connect_timeout=private-fixture-marker",
  "postgres://owner@localhost/postgres?connect_timeout=0",
  "postgres://owner@localhost/postgres?connect_timeout=100",
  "postgres://owner@localhost/postgres?sslmode=disable&sslmode=require",
  "postgres://owner@localhost/postgres#private-fixture-marker"
]
const cases = [
  { name: primary, url: undefined, allowed: true },
  ...valid.map((url) => ({ name: primary, url, allowed: true })),
  ...["SMITHERS_TEST_COMPOSE_PG_URL", "SMITHERS_TEST_PGBOUNCER_URL"].flatMap((name) => [
    { name, url: "postgres://owner@localhost:55493/postgres", allowed: true },
    { name, url: "postgres://owner:private-fixture-marker@localhost/postgres", allowed: false }
  ]),
  ...invalid.map((url) => ({ name: primary, url, allowed: false })),
  { name: primary, url: undefined, allowed: true }
]

describe("canonical PostgreSQL matrix configuration", () => {
  let outcomes: ReadonlyArray<string | null>
  beforeAll(() => {
    const result = spawnSync(process.execPath, ["--input-type=module", "--import=vibelang/register", "-e", probe], {
      cwd: root,
      encoding: "utf8",
      input: JSON.stringify(cases),
      timeout: 20_000,
      env: {
        PATH: process.env.PATH,
        TMPDIR: process.env.TMPDIR,
        MATRIX_UNRELATED_CREDENTIAL: "private-fixture-marker",
        PGPASSWORD: "private-fixture-marker",
        PGPASSFILE: "private-fixture-marker",
        PGSERVICE: "private-fixture-marker",
        PGSERVICEFILE: "private-fixture-marker"
      }
    })
    // A missing exit status is a launch failure, timeout or signal. Never echo the child environment.
    if (result.status === null) {
      const code = (result.error as NodeJS.ErrnoException | undefined)?.code
      throw new Error(
        `Matrix probe exited without status (code ${code ?? "unknown"}, signal ${result.signal ?? "none"})`
      )
    }
    expect(result.stderr).not.toContain("private-fixture-marker")
    expect(result.stdout).not.toContain("private-fixture-marker")
    expect(result.status, result.stderr).toBe(0)
    outcomes = JSON.parse(result.stdout)
    expect(outcomes).toHaveLength(cases.length)
  }, 20_000)

  cases.forEach(({ allowed, name, url }, index) => {
    const action = url === undefined ? "preserves the stock declaration" : allowed ? "declares" : "refuses"
    it(`${action} ${name} without exposing credentials (case ${index})`, () => {
      if (allowed) expect(outcomes[index]).toBeNull()
      else expect(outcomes[index]).toBe(`Error: ${name} requires a credential-free PostgreSQL URL`)
    })
  })
})
