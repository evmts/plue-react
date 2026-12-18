import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { cases, checkTools, history, moduleURL, outcomeOf, summarize } from "./replay.mjs"

const { test } = process.env.VITEST ? await import("vitest") : await import("node:test")

const diagnostic = ".github/workflows/smithers-wevm.yml"
const reviewed = [
  ".github/workflows/pull-request.yml",
  ".github/workflows/verify.yml",
  ".github/actions/install-dependencies/action.yml"
]

// No external repository, dependency install or remote access in this suite.
function fixture(t, changes = {}) {
  const root = mkdtempSync(join(tmpdir(), "wevm-test-"))
  const cleanup = () => rmSync(root, { force: true, recursive: true })
  if (process.env.VITEST) t.onTestFinished(cleanup)
  else t.after(cleanup)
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

test("replays ten first-parent commits after a separate warmup across reviewed workflow versions", (t) => {
  const { ctx, git, revision, files, parent, add } = fixture(t)
  let tip = revision
  const expected = [parent, revision]
  git("read-tree", tip)
  const current = reviewed.map((path) => add(path, "updated " + path))
  for (let i = 0; i < 9; i++) {
    add("source.txt", String(i))
    tip = git("commit-tree", git("write-tree"), "-p", tip, "-m", "change " + i)
    expected.push(tip)
  }
  git("read-tree", "--empty")
  const { ids } = history(ctx, { ...cases.viem, revision: tip, files: current, earlierFiles: files }, 10)
  assert.deepEqual(ids.map(({ source }) => source), expected)
  assert.equal(git("rev-parse", "HEAD~10"), ids[0].scratch)
})

test("rejects unreviewed combinations of individually reviewed workflow files", (t) => {
  const { ctx, git, revision, files } = fixture(t, { [reviewed[0]]: "updated" })
  const mixed = [git("rev-parse", revision + ":" + reviewed[0]), files[0], files[2]]
  assert.throws(() => history(ctx, { ...cases.viem, revision, files: mixed, earlierFiles: files }, 1), /Workflow drift/)
})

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
    const args of [["owner/repo", "/cli"], ["incur", "cli"], ["incur", "/cli", "0"], ["viem", "/cli", "11"], [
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

test("Incur requires both pinned tools in the isolated login shell", () => {
  const env = { HOME: "/empty", PATH: "/tools:/bin" }
  const correct = "v24.22.1\n12.16.1"
  const calls = []
  const execute = (login) => (cwd, child, exe, args) => {
    calls.push([cwd, child, exe, args])
    if (exe === "node") return "v24.22.1"
    if (exe === "pnpm") return "12.16.1"
    if (exe === "forge") return "forge Version: 1.8.7"
    if (!login) throw new Error("untrusted child output")
    return login
  }
  checkTools("incur", "/tmp", env, execute(correct))
  assert.deepEqual(calls.at(-1), ["/tmp", env, "/bin/bash", ["-lc", "node --version && pnpm --version"]])
  for (const login of ["v26.4.0\n12.16.1", "v24.22.1\n12.15.0", undefined]) {
    assert.throws(() => checkTools("incur", "/tmp", env, execute(login)), /image-wide Bash login PATH/)
  }
  checkTools("viem", "/tmp", env, execute(undefined))
  assert.equal(calls.at(-1)[2], "forge")
})

test("keeps incomplete CLI output out of failure JSON", () => {
  for (
    const [status, stdout, reason] of [
      [3, "", "unsupported"],
      [4, "raw failure", "failed"],
      [0, "untrusted text", "invalid-report"],
      [1, "{\"version\":1}", "invalid-report"]
    ]
  ) {
    assert.deepEqual(outcomeOf({ status, stdout }, []), { passed: false, phase: "replay", exit: status, reason })
  }
})

function replayFixture() {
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
  return { ids, run, row, report }
}

test("retains failed installs and their blocked checks as failed JSON outcomes", () => {
  const { ids, row, report } = replayFixture()
  const blocked = { ok: false, wallMs: 30, counts: { ran: 0, hit: 0, failed: 1, skipped: 1 } }
  for (const mode of ["baseline", "normal"]) {
    const commits = [{ ...row, [mode]: blocked, mismatches: [{ mode: "normal" }] }]
    const stdout = JSON.stringify({ ...report, commits, mismatches: 1 })
    const result = outcomeOf({ status: 1, stdout }, ids)
    assert.equal(result.passed, false)
    assert.deepEqual(result.rows[0][mode], { ok: false, ms: 30, ...blocked.counts })
  }
  const both = { ...row, baseline: blocked, normal: blocked }
  const failed = summarize({ ...report, commits: [both] }, ids)
  assert.equal(failed.passed, false)
  assert.equal(failed.rows[0].normal.skipped, 1)
  for (
    const changed of [{ ok: true }, { counts: { ...blocked.counts, skipped: 0 } }, {
      counts: { ...blocked.counts, failed: 0, skipped: 2 }
    }]
  ) {
    const commits = [{ ...row, baseline: { ...blocked, ...changed } }]
    assert.throws(() => summarize({ ...report, commits }, ids), /Incomplete check/)
  }
})

test("reports only verified scoped pairs, rejects omissions, and preserves failures", () => {
  const { ids, run, row, report } = replayFixture()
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
      { withheld: "not an array" },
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

test("retains evidence but refuses a pass for tool, inventory or cache differences", () => {
  const { ids, row, report } = replayFixture()
  for (
    const [key, changes] of [
      ["toolDifferences", {
        toolVersions: [{ job: "smithers-wevm.yml:diagnostic", tool: "node", asked: "22", found: "24" }]
      }],
      ["unread", { notRead: [{}] }],
      ["unread", { commits: [{ ...row, notRead: [{}] }] }],
      ["withheld", { withheld: ["private-name"] }]
    ]
  ) {
    const result = outcomeOf({ status: 0, stdout: JSON.stringify({ ...report, ...changes }) }, ids)
    assert.equal(result.passed, false)
    assert.equal(result[key], 1)
    assert.equal(result.rows.length, 1)
    assert.equal(JSON.stringify(result).includes("private-name"), false)
  }
})

test("reports cache decisions with fixed labels and no raw CLI text", () => {
  const { ids, row, report, run } = replayFixture()
  const network = {
    step: "smithers-wevm.yml:diagnostic:1",
    kept: false,
    command: "private",
    reason: "it opened a network connection (pnpm to private port 53)"
  }
  const other = { step: "smithers-wevm.yml:diagnostic:2", kept: true, reason: "/private/file changed" }
  row.normal = { ...run, notReused: [network, other] }
  const result = summarize(report, ids)
  assert.deepEqual(result.rows[0].normal.notReused, [
    { step: "install", kept: false, reason: "network-port-53" },
    { step: "check", kept: true, reason: "input-changed" }
  ])
  assert.doesNotMatch(JSON.stringify(result), /private/)
  row.normal.notReused = [{ ...network, reason: network.reason.replace("53", "530") }, {
    step: "private",
    kept: "private"
  }, null]
  assert.deepEqual(summarize(report, ids).rows[0].normal.notReused, [
    { step: "install", kept: false, reason: "network" },
    { step: "unknown", kept: null, reason: "other" }
  ])
})

test("distinguishes a changed directory listing from a changed input without emitting either path", () => {
  const { ids, row, report, run } = replayFixture()
  const step = "smithers-wevm.yml:diagnostic:2"
  for (
    const [reason, label] of [
      ["/private/scratch gained or lost an entry", "directory-changed"],
      ["private.ts changed", "input-changed"],
      ["other private reason", "other"]
    ]
  ) {
    row.normal = { ...run, notReused: [{ step, kept: true, reason }] }
    const result = summarize(report, ids)
    assert.deepEqual(result.rows[0].normal.notReused, [{ step: "check", kept: true, reason: label }])
    assert.doesNotMatch(JSON.stringify(result), /private/)
  }
})

test("keeps one decision per known step and counts discarded labels", () => {
  const { ids, row, report, run } = replayFixture()
  const install = { step: "smithers-wevm.yml:diagnostic:1", kept: false, reason: "it opened a network connection" }
  const check = { step: "smithers-wevm.yml:diagnostic:2", kept: true, reason: "private changed" }
  row.normal = { ...run, notReused: [null, install, install, check] }
  const { normal } = summarize(report, ids).rows[0]
  assert.deepEqual(normal.notReused.map((d) => d.step), ["install", "check"])
  assert.equal(normal.omittedDecisions, 2)
  assert.doesNotMatch(JSON.stringify(normal), /private/)
})
