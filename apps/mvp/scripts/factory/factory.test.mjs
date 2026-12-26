/**
 * Run after integration: node --test apps/mvp/scripts/factory/factory.test.mjs
 * Elsewhere: FACTORY_ROOT=/absolute/repo node --test ./factory.test.mjs
 * Uses installed repository dependencies, real jj/Git trees, SQLite, flows and CI.
 * No network, package installation, credentials, mocks or production writes.
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, resolve, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { execFileSync } from "node:child_process"
import { DatabaseSync } from "node:sqlite"

const root = resolve(process.env.FACTORY_ROOT ?? resolve(dirname(fileURLToPath(import.meta.url)), "../../../.."))
const source = (path) => import(pathToFileURL(join(root, path)).href)
const loadHost = () => source("apps/mvp/scripts/factory/service.mjs")
const recipe = await source(".smithers/flows/factory/recipe.ts")
const repositoryModule = () => source("apps/mvp/scripts/factory/repository.mjs")
const manifest = {
  version: 1,
  changes: [
    {
      id: "inputs",
      title: "Collect tracked imports",
      output: "generated/inputs.json",
      spec: "collect transitive",
      sources: ["src/main.ts"],
      scope: "src/",
      target: "//:check"
    },
    { id: "index", title: "Index inputs", output: "generated/index.mjs", spec: "index by path", needs: ["inputs"] },
    {
      id: "summary",
      title: "Embed the result",
      output: "generated/summary.json",
      spec: "emit\n{{inputs}}",
      needs: ["inputs"],
      contains: "//:check"
    }
  ]
}

function fixture(t, changes = manifest.changes) {
  const dir = mkdtempSync(join(tmpdir(), "factory-regression-"))
  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    TMPDIR: dir,
    CI: "true",
    NO_COLOR: "1",
    JJ_CONFIG: "",
    JJ_USER: "Factory Test",
    JJ_EMAIL: "factory@example.invalid"
  }
  const jj = (...args) =>
    execFileSync(
      "jj",
      ["--config", 'user.name="Factory Test"', "--config", 'user.email="factory@example.invalid"', ...args],
      { cwd: dir, env, encoding: "utf8", timeout: 15000, stdio: ["ignore", "pipe", "pipe"] }
    ).trim()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  jj("git", "init", "--colocate", ".")
  mkdirSync(join(dir, "src"), { recursive: true })
  mkdirSync(join(dir, ".smithers/flows/factory"), { recursive: true })
  writeFileSync(join(dir, "src/main.ts"), 'import { value } from "./dep.ts"\nexport { value }\n')
  writeFileSync(join(dir, "src/dep.ts"), "export const value = 42\n")
  writeFileSync(join(dir, ".smithers/flows/factory/stack.json"), JSON.stringify({ version: 1, changes }))
  jj("describe", "-m", "Tracked factory fixture")
  jj("new")
  return { dir, jj }
}
async function open(t, f) {
  const { service } = await loadHost()
  const app = service(f.dir)
  t.after(async () => {
    await app.wait()
    app.close()
  })
  return app
}
async function cli(app, tag, fields = {}) {
  return app.cli([`factory/${tag}`, ...Object.entries(fields).flatMap(([key, value]) => [`--${key}`, String(value)])])
}
async function goodCli(app, tag, fields) {
  const result = await cli(app, tag, fields)
  assert.equal(result.exitCode, 0, result.stderr)
  return JSON.parse(result.stdout)
}
async function rpc(app, method, params) {
  return JSON.parse(await app.rpc(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })))
}
async function tool(app, tag, fields = {}) {
  return rpc(app, "tools/call", { name: `factory__${tag}`, arguments: fields })
}
async function build(app, request) {
  await goodCli(app, "rebuild", { request, edition: app.snapshot().edition })
  await app.wait()
  return app.details(request)
}
function passed(run) {
  assert.equal(run.state, "Passed", JSON.stringify(run, null, 2))
  assert.equal(run.error, null)
  assert.equal(run.ci.target, "//:verify")
  assert.equal(run.ci.count, run.rows.length)
  assert.ok(run.ended >= run.at)
  for (const row of run.rows) {
    assert.equal(row.error, undefined)
    assert.match(row.seal, /^[a-f0-9]{64}$/)
    assert.match(row.digest, /^[a-f0-9]{64}$/)
    assert.ok(row.checks.length > 0)
  }
}

test("recipes: transitive collection, indices, literal dependencies and invalid templates", () => {
  const packet = {
    recipe: manifest.changes[0],
    files: {
      "src/main.ts": 'import { value } from "./dep.ts"',
      "src/dep.ts": "export const value=42"
    },
    upstream: {}
  }
  const body = recipe.generate(packet)
  assert.deepEqual(JSON.parse(body), { target: "//:check", paths: ["src/dep.ts"] })
  assert.equal(
    recipe.generate({ recipe: manifest.changes[1], files: {}, upstream: { inputs: body } }),
    'export const byPath = {\n  "src/dep.ts": [\n    "//:check"\n  ]\n}\n'
  )
  assert.equal(recipe.generate({ recipe: manifest.changes[2], files: {}, upstream: { inputs: body } }), body)
  assert.throws(
    () => recipe.generate({ recipe: { spec: "emit\n{{missing}}" }, files: {}, upstream: {} }),
    /Undeclared dependency/
  )
  assert.throws(
    () => recipe.generate({ recipe: { spec: "execute arbitrary code" }, files: {}, upstream: {} }),
    /Unknown recipe/
  )
  for (const path of ["../secret", "/etc/passwd", ".git/config", "a/../b", "a//b"])
    assert.throws(() => recipe.filePath(path))
})

test("repository: read pinned tracked blobs, ignore dirty/untracked files and reject unsafe inputs", async (t) => {
  const f = fixture(t)
  const { repository, prepare, verify } = await repositoryModule()
  const repo = repository(f.dir)
  const base = repo.head()
  const tree = repo.snapshot(base)
  writeFileSync(join(f.dir, "src/dep.ts"), "dirty worktree")
  writeFileSync(join(f.dir, "src/untracked.ts"), "untracked")
  assert.equal(tree.read("src/dep.ts"), "export const value = 42\n")
  assert.throws(() => tree.read("src/untracked.ts"), /Missing tracked file/)
  assert.throws(() => tree.read("../secret"), /Invalid repository path/)
  assert.throws(() => repo.snapshot("HEAD"), /Invalid commit/)
  const packet = prepare(manifest.changes[0], tree, new Map())
  const body = recipe.generate(JSON.parse(packet))
  assert.deepEqual(JSON.parse(body).paths, ["src/dep.ts"])
  assert.ok(verify(manifest.changes[0], tree, body, new Map()).length)
  assert.throws(
    () => prepare({ ...manifest.changes[0], sources: ["missing.ts"] }, tree, new Map()),
    /Missing tracked file/
  )
  assert.equal(repo.head(), base)
})

test("initial read: CLI and MCP share seeded changes without writing a journal event", async (t) => {
  const f = fixture(t),
    app = await open(t, f)
  const initial = app.snapshot()
  assert.equal(initial.changes.length, 3)
  assert.equal(initial.seq, 0)
  assert.deepEqual(initial.runs, [])
  assert.ok(initial.artifacts.every((a) => a.state === "Draft"))
  const cliRead = await goodCli(app, "changes")
  const mcpRead = await tool(app, "changes")
  assert.equal(mcpRead.error, undefined)
  assert.equal(mcpRead.result.isError, undefined)
  assert.deepEqual(mcpRead.result.structuredContent.output, cliRead.output)
  assert.equal(app.snapshot().seq, 0)
  assert.match(readFileSync(join(app.repo.dir, "factory.db")).subarray(0, 16).toString(), /SQLite format 3/)
})

test("CLI, MCP and GUI mutations share durable rows and reject stale revisions", async (t) => {
  const app = await open(t, fixture(t))
  await goodCli(app, "create", { id: "cli", title: "CLI output", output: "generated/cli.txt", spec: "emit\nCLI" })
  const mcp = await tool(app, "create", {
    id: "mcp",
    title: "MCP output",
    output: "generated/mcp.txt",
    spec: "emit\n{{cli}}"
  })
  assert.equal(mcp.error, undefined)
  assert.equal(mcp.result.isError, undefined, JSON.stringify(mcp))
  await app.gui("create", { id: "gui", title: "GUI output", output: "generated/gui.txt", spec: "emit\n{{mcp}}" })
  assert.deepEqual(
    app.snapshot().changes.map((c) => c.id),
    ["inputs", "index", "summary", "cli", "mcp", "gui"]
  )
  await goodCli(app, "amend", { id: "cli", rev: "1", spec: "emit\nCLI revision two" })
  const before = app.snapshot()
  const stale = await cli(app, "amend", { id: "cli", rev: "1", spec: "emit\nstale overwrite" })
  assert.notEqual(stale.exitCode, 0)
  assert.match(stale.stderr, /stale|revision moved/i)
  assert.deepEqual(app.snapshot(), before)
  assert.equal(before.revisions.filter((c) => c.id === "cli").length, 2)
})

test(
  "real flow and CI: second build reuses every output; repeated request is idempotent",
  { timeout: 150000 },
  async (t) => {
    const app = await open(t, fixture(t))
    const first = await build(app, "first")
    passed(first)
    assert.equal(first.reused, 0)
    assert.deepEqual(JSON.parse(first.rows[0].body).paths, ["src/dep.ts"])
    assert.ok(existsSync(join(app.repo.dir, "engine.db")))
    const again = await build(app, "first")
    assert.deepEqual(again, first)
    assert.equal(app.snapshot().runs.length, 1)
    const second = await build(app, "second")
    passed(second)
    assert.equal(second.reused, 3)
    assert.equal(app.snapshot().runs[1].rows[0].body, undefined)
    assert.deepEqual(app.details("first"), first)
    assert.deepEqual(
      second.rows.map((r) => r.body),
      first.rows.map((r) => r.body)
    )
    assert.deepEqual(
      second.rows.map((r) => r.seal),
      first.rows.map((r) => r.seal)
    )
  }
)

test("person-only approvals: CLI and MCP refuse; host strip accepts exact evidence", { timeout: 150000 }, async (t) => {
  const app = await open(t, fixture(t))
  const run = await build(app, "review")
  passed(run)
  const fields = { id: "summary", seal: run.rows[2].seal }
  const denied = await cli(app, "approve", fields)
  assert.notEqual(denied.exitCode, 0)
  const listed = await rpc(app, "tools/list")
  assert.ok(!listed.result.tools.some((x) => x.name === "factory__approve"))
  const mcp = await tool(app, "approve", fields)
  assert.ok(mcp.error || mcp.result?.isError, JSON.stringify(mcp))
  assert.equal(app.snapshot().reviews.length, 0)
  await assert.rejects(app.gui("approve", { ...fields, seal: "0".repeat(64) }))
  await app.gui("approve", fields)
  assert.equal(app.snapshot().artifacts.find((a) => a.id === "summary").state, "Accepted")
  assert.equal(app.snapshot().reviews[0].author, "Reviewer")
  await goodCli(app, "amend", { id: "summary", rev: "1", spec: "emit\nChanged {{inputs}}" })
  assert.equal(app.snapshot().artifacts.find((a) => a.id === "summary").state, "Draft")
  await assert.rejects(app.gui("approve", fields))
})

test("restart: separate service instances read SQLite state and reject stale build editions", async (t) => {
  const f = fixture(t),
    first = await open(t, f),
    second = await open(t, f)
  const old = second.snapshot()
  await goodCli(first, "create", {
    id: "saved",
    title: "Persisted",
    output: "generated/saved.txt",
    spec: "emit\nPersisted"
  })
  assert.equal(second.snapshot().changes.at(-1).id, "saved")
  const stale = await cli(second, "rebuild", { request: "stale", edition: old.edition })
  assert.notEqual(stale.exitCode, 0)
  assert.match(stale.stderr, /stale|stack changed/i)
  const reopened = await open(t, f)
  assert.deepEqual(reopened.snapshot(), first.snapshot())
  assert.equal(reopened.snapshot().runs.length, 0)
})

test(
  "restart: completed runs and durable cache survive closing and reopening the host",
  { timeout: 150000 },
  async (t) => {
    const f = fixture(t)
    const { service } = await loadHost()
    const first = service(f.dir)
    let before
    try {
      before = await build(first, "before-restart")
      passed(before)
    } finally {
      await first.wait()
      first.close()
    }
    const second = await open(t, f)
    assert.deepEqual(second.details("before-restart"), before)
    const after = await build(second, "after-restart")
    passed(after)
    assert.equal(after.reused, 3)
  }
)

test(
  "invalid input fails durably, is not reviewable, and remains failed after restart",
  { timeout: 150000 },
  async (t) => {
    const broken = [
      {
        id: "broken",
        title: "Missing tracked source",
        output: "generated/broken.json",
        spec: "collect direct",
        sources: ["src/missing.ts"],
        target: "//:broken"
      }
    ]
    const f = fixture(t, broken),
      app = await open(t, f)
    const result = await build(app, "invalid-input")
    assert.equal(result.state, "Failed")
    assert.match(result.error, /Missing tracked file/)
    assert.match(result.rows[0].error, /Missing tracked file/)
    assert.equal(result.ci, null)
    assert.equal(app.snapshot().artifacts[0].state, "Failed")
    await assert.rejects(app.gui("approve", { id: "broken", seal: "0".repeat(64) }))
    const restarted = await open(t, f)
    assert.deepEqual(restarted.details("invalid-input"), result)
  }
)

test("SQLite recovery: a dead build host becomes Failed instead of remaining Running", async (t) => {
  const f = fixture(t),
    app = await open(t, f)
  const db = new DatabaseSync(join(app.repo.dir, "factory.db"))
  try {
    const state = app.snapshot()
    // A persisted dead-owner record is crash input, not a mocked database or flow.
    assert.throws(() => process.kill(2147483647, 0), { code: "ESRCH" })
    const info = { request: "interrupted", edition: state.edition, base: state.base, state: "Running", at: Date.now() }
    db.prepare("INSERT INTO builds VALUES(?,?,?,?)").run(
      "expired",
      process.pid,
      JSON.stringify({ ...info, request: "expired", at: Date.now() - 660000 }),
      "[]"
    )
    db.prepare("INSERT INTO builds VALUES(?,?,?,?)").run(
      info.request,
      2147483647,
      JSON.stringify(info),
      JSON.stringify(state.changes)
    )
  } finally {
    db.close()
  }
  const restarted = await open(t, f)
  const failed = restarted.snapshot().runs.find((r) => r.request === "interrupted")
  assert.equal(restarted.details("expired").state, "Failed")
  assert.equal(failed.state, "Failed")
  assert.match(failed.error, /build host stopped/i)
})

test("repository history returns real commit IDs, timestamps and separate commits", async (t) => {
  const f = fixture(t)
  const { repository } = await repositoryModule()
  writeFileSync(join(f.dir, "src/dep.ts"), "export const value = 43\n")
  f.jj("describe", "-m", "Second tracked revision")
  f.jj("new")
  const repo = repository(f.dir)
  const history = repo.history()
  assert.equal(history.length, 2, JSON.stringify(history))
  assert.equal(history[0].sha, repo.head())
  for (const item of history) {
    assert.match(item.sha, /^[a-f0-9]{40,64}$/)
    assert.ok(Number.isFinite(item.at) && item.at > 0)
    assert.ok(item.title.length > 0)
  }
})

test("person-only approval is never offered to an agent or accepted without checked evidence", async (t) => {
  const app = await open(t, fixture(t))
  const before = app.snapshot()
  const fields = { id: "inputs", seal: "0".repeat(64) }
  assert.notEqual((await cli(app, "approve", fields)).exitCode, 0)
  const listed = await rpc(app, "tools/list")
  assert.ok(!listed.result.tools.some((tool) => tool.name === "factory__approve"))
  const denied = await tool(app, "approve", fields)
  assert.ok(denied.error || denied.result?.isError, JSON.stringify(denied))
  await assert.rejects(app.gui("approve", fields))
  assert.deepEqual(app.snapshot(), before)
})

test("same request creates one durable build even when the host fails; a changed edition cannot reuse it", async (t) => {
  const app = await open(t, fixture(t))
  const fields = { request: "deduplicated", edition: app.snapshot().edition }
  await goodCli(app, "rebuild", fields)
  await app.wait()
  const before = app.details(fields.request)
  await goodCli(app, "rebuild", fields)
  await app.wait()
  assert.equal(app.snapshot().runs.length, 1)
  assert.deepEqual(app.details(fields.request), before)
  await goodCli(app, "create", { id: "next", title: "New edition", output: "generated/next.txt", spec: "emit\nNext" })
  const refused = await cli(app, "rebuild", { ...fields, edition: app.snapshot().edition })
  assert.notEqual(refused.exitCode, 0)
  assert.match(refused.stderr, /conflict|another edition/i)
  assert.equal(app.snapshot().runs.length, 1)
})

test("invalid mutations and missing template dependencies leave durable state unchanged", async (t) => {
  const app = await open(t, fixture(t))
  const before = app.snapshot()
  for (const fields of [
    { id: "bad", title: "Bad", output: "../escape.txt", spec: "emit\ntext" },
    { id: "bad", title: "Bad", output: "generated/bad.txt", spec: "emit\n{{absent}}" },
    { id: "bad", title: "Bad", output: "generated/bad.txt", spec: "emit\n  " },
    { id: "bad", title: "Bad", output: "GENERATED/INPUTS.JSON", spec: "emit\ntext" }
  ]) {
    const refused = await cli(app, "create", fields)
    assert.notEqual(refused.exitCode, 0, JSON.stringify(fields))
    assert.deepEqual(app.snapshot(), before)
  }
})

test("tracked HEAD movement changes edition and invalidates an earlier read", async (t) => {
  const f = fixture(t),
    app = await open(t, f)
  const before = app.snapshot()
  writeFileSync(join(f.dir, "src/dep.ts"), "export const value = 99\n")
  f.jj("describe", "-m", "Advance pinned source")
  f.jj("new")
  const after = app.snapshot()
  assert.notEqual(after.base, before.base)
  assert.notEqual(after.edition, before.edition)
  const refused = await cli(app, "rebuild", { request: "old-head", edition: before.edition })
  assert.notEqual(refused.exitCode, 0)
  assert.match(refused.stderr, /stale|stack changed/i)
  assert.equal(app.snapshot().runs.length, 0)
})

test("fresh CLI and MCP processes reopen the same durable SQLite state", async (t) => {
  const f = fixture(t),
    app = await open(t, f)
  await app.gui("create", {
    id: "process",
    title: "Persisted through GUI",
    output: "generated/process.txt",
    spec: "emit\nAcross processes"
  })
  const env = { PATH: process.env.PATH, HOME: f.dir, TMPDIR: f.dir, CI: "true", NO_COLOR: "1" }
  const main = join(root, "apps/mvp/scripts/factory/main.mjs")
  const command = (verb, input) =>
    execFileSync(process.execPath, [main, "--repo", f.dir, verb], {
      cwd: f.dir,
      env,
      input,
      encoding: "utf8",
      timeout: 20000,
      maxBuffer: 1048576
    })
  const status = JSON.parse(command("status"))
  assert.deepEqual(status.changes, app.snapshot().changes)
  assert.equal(status.seq, app.snapshot().seq)
  const response = JSON.parse(
    command(
      "mcp",
      JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "factory__changes", arguments: {} }
      }) + "\n"
    )
  )
  assert.equal(response.id, 7)
  assert.equal(response.error, undefined)
  assert.equal(response.result.isError, undefined)
  const viaCli = await goodCli(app, "changes")
  assert.deepEqual(response.result.structuredContent.output, viaCli.output)
})

test("a side-effect import brings its transitive inputs into the generated set", () => {
  const body = recipe.generate({
    recipe: manifest.changes[0],
    files: {
      "src/main.ts": 'import "./setup.ts"',
      "src/setup.ts": 'import "./other.ts"',
      "src/other.ts": "export const ready = true"
    },
    upstream: {}
  })
  assert.deepEqual(JSON.parse(body).paths, ["src/other.ts", "src/setup.ts"])
})

test("CI rejects a syntax error in TypeScript before approval", { timeout: 150000 }, async (t) => {
  const app = await open(
    t,
    fixture(t, [{ id: "broken", title: "Invalid syntax", output: "broken.ts", spec: "emit\nexport const value = ;" }])
  )
  const failed = await build(app, "syntax")
  assert.equal(failed.state, "Failed")
  assert.match(failed.error, /Smithers CI/)
  await assert.rejects(app.gui("approve", { id: "broken", seal: failed.rows[0].seal }))
  await goodCli(app, "amend", { id: "broken", rev: "1", spec: "emit\nexport const value: number = 1" })
  passed(await build(app, "syntax-repaired"))
})

test("a repository with no managed files retains its original tree", async (t) => {
  const f = fixture(t, [])
  const app = await open(t, f)
  const { tree } = await source("apps/mvp/scripts/factory/output.mjs")
  const result = tree(app)
  assert.equal(result.tree, execFileSync("git", ["-C", f.dir, "rev-parse", "HEAD^{tree}"], { encoding: "utf8" }).trim())
  assert.deepEqual(result.paths, [])
  assert.equal(app.snapshot().reviews.length, 0)
})

test("reconstruct disjoint spans, reject overlap, keep local paths first", async () => {
  const { assemble, declare } = await source("apps/mvp/scripts/factory/reconstruct.mjs")
  const x = { from: 1, to: 2, text: "A" }
  const y = { from: 3, to: 5, text: "B" }
  assert.equal(assemble("12x456", [y, x]), "1AxB6")
  assert.throws(() => assemble("12x456", [x, x]), /Overlapping/)
  assert.throws(() => assemble("12x456", [{ ...x, to: 8 }]), /invalid/)
  assert.equal(declare("files", "pkg/PACKAGE.ts", ["pkg/a"], { indent: 2, wrapper: "S.file" }), '\n  S.file("a")\n')
  assert.throws(() => declare("unknown", "a/PACKAGE.ts", ["a/b"]), /Unknown/)
  assert.equal(
    declare("files", "pkg/PACKAGE.ts", ["app/test.ts", "pkg/doc.md"]),
    '\n    Smithers.file("doc.md"),\n    Smithers.file("//app/test.ts")\n  '
  )
})

test("path parity alone cannot pass reconstruction when the declared bytes differ", async (t) => {
  const change = {
    ...manifest.changes[0],
    declaration: "paths",
    witness: "src/PACKAGE.ts",
    start: "inputs = [",
    end: "]"
  }
  const f = fixture(t, [change])
  writeFileSync(join(f.dir, "src/PACKAGE.ts"), 'const inputs = ["dep.ts"]\n')
  f.jj("describe", "-m", "Use different formatting with the same paths")
  f.jj("new")
  const app = await open(t, f)
  const run = await build(app, "mismatch")
  assert.equal(run.state, "Failed")
  assert.match(run.rows[0].checks[0], /1 inputs match/)
  assert.match(run.error, /Reconstructed bytes differ/)
  assert.ok(!run.proof && !run.ci)
  assert.notEqual(run.comparison.expected, run.comparison.actual)
  assert.match(run.rows[0].error, /src\/PACKAGE.ts:1 .*inputs/)
  assert.equal(app.snapshot().artifacts[0].state, "Failed")
})

test("alternate layout, mismatched region attribution and temporary object cleanup", async (t) => {
  const a = {
    ...manifest.changes[0],
    declaration: "files",
    wrapper: "S.file",
    indent: 2,
    witness: "src/PACKAGE.ts",
    start: "const a = [",
    end: "]"
  }
  const b = { ...a, id: "second", output: "second.json", start: "const b = [" }
  const f = fixture(t, [a, b])
  const original = 'const a = [\n  S.file("dep.ts")\n]\nconst b = [\n   S.file("dep.ts")\n]\n'
  writeFileSync(join(f.dir, "src/PACKAGE.ts"), original)
  f.jj("describe", "-m", "Two blocks with one indentation change")
  f.jj("new")
  const app = await open(t, f)
  const run = await build(app, "mixed")
  assert.equal(run.state, "Failed")
  assert.notEqual(run.comparison.actual, run.comparison.expected)
  assert.equal(run.rows[0].error, undefined)
  assert.equal(run.comparison.mismatches.length, 1)
  assert.match(run.rows[1].error, /PACKAGE.ts:5 .*second/)
  assert.throws(() => execFileSync("git", ["-C", f.dir, "cat-file", "-e", run.comparison.actual], { stdio: "ignore" }))
  assert.equal(readFileSync(join(f.dir, "src/PACKAGE.ts"), "utf8"), original)
})

test("Code shows committed bytes, rejects stale views and attributes a deletion to the surviving folder", async (t) => {
  const f = fixture(t)
  const { repository } = await repositoryModule()
  const repo = repository(f.dir)
  const base = repo.head()
  const src = repo.browse("src", base)
  assert.equal(src.kind, "tree")
  assert.deepEqual(
    src.children.map((c) => c.path),
    ["src/dep.ts", "src/main.ts"]
  )
  assert.deepEqual(repo.browse("", base, "DEP.ts").matches, ["src/dep.ts"])
  assert.equal(repo.browse("src/dep.ts", base).text, "export const value = 42\n")
  writeFileSync(join(f.dir, "src/dep.ts"), "a dirty edit")
  assert.equal(repo.browse("src/dep.ts", base).text, "export const value = 42\n")
  assert.throws(() => repo.browse("../.git/config", base), /not found/)
  rmSync(join(f.dir, "src/dep.ts"))
  f.jj("describe", "-m", "Remove helper")
  f.jj("new")
  assert.throws(() => repo.browse("src", base), /Repository moved/)
  assert.equal(repo.browse("").children.find((c) => c.path === "src").commit.title, "Remove helper")
  assert.equal(repo.browse("src").children.length, 1)
  writeFileSync(join(f.dir, "résumé.md"), "Résumé")
  f.jj("describe", "-m", "Add résumé")
  f.jj("new")
  const file = repo.browse("").children.find((c) => c.path.normalize() === "résumé.md")
  assert.equal(file.commit.title, "Add résumé")
  assert.equal(file.commit.author, "Factory Test")
  assert.equal(repo.browse("src").commit.title, "Remove helper")
})
