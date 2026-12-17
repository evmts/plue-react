import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { cases, history, moduleURL, summarize } from "./replay.mjs"

const diagnostic = ".github/workflows/smithers-wevm.yml"
const reviewed = [
  ".github/workflows/pull-request.yml",
  ".github/workflows/verify.yml",
  ".github/actions/install-dependencies/action.yml"
]

// No external repository, dependency install or remote access in this suite.
function fixture(t, changes = {}) {
  const root = mkdtempSync(join(tmpdir(), "wevm-test-"))
  t.after(() => rmSync(root, { force: true, recursive: true }))
  const env = { HOME: root, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "" }
  const git = (...args) => execFileSync("git", args, { cwd: root, env, encoding: "utf8" }).trim()
  const add = (file, contents) => {
    const oid = execFileSync("git", ["hash-object", "-w", "--stdin"], {
      cwd: root,
      env,
      encoding: "utf8",
      input: contents
    }).trim()
    git("update-index", "--add", "--cacheinfo", "100644," + oid + "," + file)
    return oid
  }
  git("init", "-q", "--template=", "-b", "main")
  git("config", "user.name", "Test")
  git("config", "user.email", "fixture@example.invalid")
  const files = reviewed.map((path) => add(path, "original " + path))
  add("source.txt", "first")
  const parent = git("commit-tree", git("write-tree"), "-m", "base")
  add("source.txt", "second")
  for (const [path, text] of Object.entries(changes)) add(path, text)
  const revision = git("commit-tree", git("write-tree"), "-p", parent, "-m", "tip")
  git("read-tree", "--empty")
  return { ctx: { root, env }, git, revision, files, parent, add }
}

for (const [name, check] of [["incur", "pnpm run test --bail=1 --coverage"], ["viem", "pnpm vectors"]]) {
  test("keeps the original " + name + " commands, checkout and two source revisions intact", (t) => {
    const { ctx, git, revision, files, parent } = fixture(t, { [reviewed[1]]: "reviewed sibling job change" })
    files[1] = [files[1], git("rev-parse", revision + ":" + reviewed[1])]
    const { ids } = history(ctx, { ...cases[name], revision, files }, 1)
    assert.deepEqual(ids.map((i) => i.source), [parent, revision])
    assert.equal(git("rev-parse", "HEAD"), ids[1].scratch)
    assert.equal(git("rev-parse", "HEAD~1"), ids[0].scratch)
    for (const { source, scratch } of ids) {
      assert.equal(git("diff", "--name-only", source, scratch), diagnostic)
      const recipe = git("show", scratch + ":" + diagnostic)
      assert.deepEqual([...recipe.matchAll(/- run: (.*)$/gm)].map((m) => m[1]), ["pnpm install", check])
      assert.doesNotMatch(recipe, /secrets|offline|\$\{\{|write|codecov/i)
    }
    assert.equal(git("status", "--porcelain"), "")
  })
}

test("rejects a short history, changed workflow or arbitrary collision before replay", (t) => {
  for (
    const [changes, count, error] of [
      [{}, 3, /history/],
      [{ [reviewed[1]]: "new test" }, 1, /Workflow drift/],
      [{ [diagnostic]: "existing workflow" }, 1, /already exists/]
    ]
  ) {
    const { ctx, revision, files } = fixture(t, changes)
    assert.throws(() => history(ctx, { ...cases.incur, revision, files }, count), error)
  }
})

test("rejects unknown projects, relative launchers, counts and extra arguments before setup", () => {
  const file = fileURLToPath(new URL("./replay.mjs", import.meta.url))
  for (
    const args of [["owner/repo", "/cli"], ["incur", "cli"], ["incur", "/cli", "0"], [
      "viem",
      "/cli",
      "1",
      "--allow-root"
    ]]
  ) {
    const { status, stderr } = spawnSync(process.execPath, [file, ...args], { encoding: "utf8", env: { PATH: "" } })
    assert.notEqual(status, 0)
    assert.match(stderr, /Usage: node replay/)
  }
})

test("only fetches public HTTPS submodule URLs on GitHub", () => {
  for (const url of ["https://github.com/org/project", "https://github.com/team/project.git"]) {
    assert.equal(moduleURL(url), url)
  }
  for (const url of ["git@github.com:team/project.git", "ssh://git@github.com/team/project.git"]) {
    assert.equal(moduleURL(url), "https://github.com/team/project.git")
  }
  for (
    const url of [
      "git@github.com.evil.invalid:o/r",
      "git@github.com:../project",
      "https://github.com.evil.invalid/o/r",
      "https://user@github.com/o/r",
      "file:///tmp/repo",
      "../x",
      "https://github.com/o/../x",
      "ssh://github.com/o/r"
    ]
  ) {
    assert.throws(() => moduleURL(url), /review/)
  }
})

test("materializes pinned gitlinks recursively in scratch trees with no network", (t) => {
  const outer = fixture(t)
  const nested = fixture(t)
  const repo = fixture(t)
  function attach(f, child, name) {
    f.git("read-tree", f.revision)
    f.add(
      ".gitmodules",
      "[submodule \"" + name + "\"]\n path = lib/" + name +
        "\n url = git@github.com:org/" + name + ".git\n"
    )
    f.git("update-index", "--add", "--cacheinfo", "160000," + child.revision + ",lib/" + name)
    f.revision = f.git("commit-tree", f.git("write-tree"), "-p", f.revision, "-m", "with " + name)
    f.git("read-tree", "--empty")
    child.git("update-ref", "refs/heads/main", child.revision)
    repo.git("config", "url.file://" + child.ctx.root + "/.git.insteadOf", "https://github.com/org/" + name + ".git")
  }
  attach(outer, nested, "inner")
  attach(repo, outer, "dependency")
  repo.ctx.env.GIT_ALLOW_PROTOCOL = "file"
  const { ids, submoduleCommits } = history(repo.ctx, { ...cases.viem, revision: repo.revision, files: repo.files }, 1)
  assert.equal(submoduleCommits, 2)
  assert.equal(repo.git("show", "HEAD:lib/dependency/lib/inner/source.txt"), "second")
  assert.equal(repo.git("rev-parse", ids[1].source + ":lib/dependency"), outer.revision)
  assert.equal(repo.git("status", "--porcelain"), "")
})

test("reports only verified scoped pairs, rejects omissions, and preserves failures", () => {
  const ids = [{ source: "s0", scratch: "d0" }, { source: "s1", scratch: "d1" }]
  const run = { ok: true, wallMs: 100, counts: { ran: 2, hit: 0, failed: 0, skipped: 0 } }
  const jobs = { replayed: 1, total: 1 }
  const row = {
    commit: "d1",
    jobs,
    mismatches: [],
    baseline: run,
    normal: { ...run, wallMs: 50, counts: { ...run.counts, ran: 1, hit: 1 } }
  }
  const report = {
    version: 1,
    asked: { jobs: ["smithers-wevm.yml:diagnostic"], needed: [] },
    jobs,
    firstRun: { commit: "d0", baselineMs: 100, normalMs: 90 },
    commits: [row],
    mismatches: 0,
    speedup: 2
  }
  const result = summarize(report, ids)
  assert.equal(result.passed, true)
  assert.equal(summarize({ ...report, commits: [{ ...row, jobs: undefined }] }, ids).passed, true)
  assert.equal(result.rows[0].normal.ms, 50)
  assert.deepEqual(result.warmupMs, { baseline: 100, normal: 90 })
  assert.equal(result.rows[0].source, "s1")
  assert.equal("speedup" in result, false)
  assert.equal(summarize(report, ids, 1).passed, false)
  for (
    const override of [
      { firstRun: { commit: "d0", baselineMs: 20 } },
      { withheld: ["token"] },
      { mismatches: 1 },
      { commits: [{ ...row, mismatches: [{ mode: "normal" }] }] },
      { commits: [{ ...row, mismatches: undefined }] },
      { commits: [{ ...row, baseline: { ...run, counts: { ...run.counts, ran: 0, hit: 2 } } }] },
      { commits: [{ ...row, normal: { ...run, counts: { ...run.counts, ran: 3 } } }] },
      { commits: [{ ...row, baseline: { ...run, counts: { ...run.counts, ran: 3 } } }] },
      { commits: [{ ...row, jobs: { replayed: 0, total: 1 } }] },
      { commits: [{ ...row, stepsLeftOut: [{}] }] },
      { asked: undefined },
      { commits: [] },
      { stopped: "timeout" },
      { commits: [{ ...row, commit: "d2" }] },
      { commits: [{ ...row, baseline: { ...run, counts: { ran: 1, hit: 0, failed: 0, skipped: 1 } } }] }
    ]
  ) {
    assert.throws(() => summarize({ ...report, ...override }, ids))
  }
  for (
    const override of [{ mismatches: 1, commits: [{ ...row, mismatches: [{ mode: "normal" }] }] }, { flaky: 1 }, {
      commits: [{ ...row, normal: { ...run, ok: false, counts: { ...run.counts, ran: 1, failed: 1 } } }]
    }]
  ) {
    assert.equal(summarize({ ...report, ...override }, ids).passed, false)
  }
})
