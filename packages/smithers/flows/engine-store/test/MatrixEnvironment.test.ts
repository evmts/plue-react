/** The canonical matrix keeps its existing inputs and declares an optional real PostgreSQL connection. */
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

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
import { Package } from "./packages/smithers/flows/engine-store/PACKAGE.ts"
const cwd = "packages/smithers/flows/engine-store"
const old = BuildAndCheckTypeScriptPackage({
  testProgram: Smithers.file("//packages/smithers/flows/database/scripts/test-matrix.mjs"),
  testData: ["test/fixtures/**/*.mjs"],
  testTimeoutMs: 1_200_000,
  reads: Object.values(WorkspaceSources({ cwd })),
  sources: Input.glob("{src,examples}/**/*.{ts,vibe}"),
  examples: [{
    page: Input.file("docs/quickstart.md"),
    example: Input.file("examples/vibe/quickstart.vibe"),
    test: Input.file("test/quickstart.test.vibe")
  }],
  cwd
})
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
const names = ["SMITHERS_TEST_PG_URL", "SMITHERS_TEST_COMPOSE_PG_URL", "SMITHERS_TEST_PGBOUNCER_URL"]
for (const name of names) assert.equal(environment[name], process.env[name])
assert.equal(environment.MATRIX_UNRELATED_CREDENTIAL, undefined)
for (const name of ["PGPASSWORD", "PGPASSFILE", "PGSERVICE", "PGSERVICEFILE"]) assert.equal(environment[name], undefined)
assert.deepEqual(Object.keys(call.payload.env), names.filter((name) => process.env[name] !== undefined))
console.log("matrix environment qualified")
`

const check = (url?: string, name = "SMITHERS_TEST_PG_URL") => {
  const result = spawnSync(process.execPath, ["--input-type=module", "--import=vibelang/register", "-e", probe], {
    cwd: root,
    encoding: "utf8",
    timeout: 20_000,
    env: {
      PATH: process.env.PATH,
      TMPDIR: process.env.TMPDIR,
      MATRIX_UNRELATED_CREDENTIAL: "private-fixture-marker",
      PGPASSWORD: "private-fixture-marker",
      PGPASSFILE: "private-fixture-marker",
      PGSERVICE: "private-fixture-marker",
      PGSERVICEFILE: "private-fixture-marker",
      ...(url === undefined ? {} : { [name]: url })
    }
  })
  // A missing exit status is a launch failure, timeout or signal. Never echo the child environment.
  if (result.status === null) {
    const code = (result.error as NodeJS.ErrnoException | undefined)?.code
    throw new Error(`Matrix probe exited without status (code ${code ?? "unknown"}, signal ${result.signal ?? "none"})`)
  }
  return result
}

describe("canonical PostgreSQL matrix configuration", () => {
  it("keeps the stock disposable-server declaration when no external URL is supplied", () => {
    const result = check()
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toBe("matrix environment qualified\n")
  })

  it.each([
    "postgres://matrix-owner@127.0.0.1:55491/postgres",
    "postgres://matrix-owner@127.0.0.1:55491/postgres?sslmode=disable",
    "postgresql://matrix-owner@localhost:55492/another?connect_timeout=2&sslmode=require"
  ])("declares a credential-free connection while preserving every existing test input: %s", (url) => {
    const result = check(url)
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toBe("matrix environment qualified\n")
  })

  it.each(["SMITHERS_TEST_COMPOSE_PG_URL", "SMITHERS_TEST_PGBOUNCER_URL"])(
    "declares %s and refuses credentials without exposing them",
    (name) => {
      const allowed = check("postgres://owner@localhost:55493/postgres", name)
      expect(allowed.status, allowed.stderr).toBe(0)
      expect(allowed.stdout).toBe("matrix environment qualified\n")
      const refused = check("postgres://owner:private-fixture-marker@localhost/postgres", name)
      expect(refused.status).not.toBe(0)
      expect(refused.stderr).toContain(`${name} requires a credential-free PostgreSQL URL`)
      expect(refused.stderr).not.toContain("private-fixture-marker")
    }
  )

  it.each([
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
  ])("refuses malformed, credential-bearing or unsupported configuration without echoing it (case %#)", (url) => {
    const result = check(url)
    expect(result.status).not.toBe(0)
    expect(result.stdout).toBe("")
    expect(result.stderr).toContain("SMITHERS_TEST_PG_URL requires a credential-free PostgreSQL URL")
    expect(result.stderr).not.toContain("private-fixture-marker")
  })
})
