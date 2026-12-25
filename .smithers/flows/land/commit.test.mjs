import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  writeSync
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"
import { after, test } from "node:test"
import { pathToFileURL } from "node:url"
import { overrideInbox } from "./review.mjs"

const sourceLoader = import.meta.resolve("vibelang/register")

const script = resolve(import.meta.dirname, "commit.mjs")
const { landWorkspace } = await import("./workspace.mjs")
process.env.PATH = `${resolve(import.meta.dirname, "../../../node_modules/.bin")}:${process.env.PATH}`
// The fixtures start a fresh production CLI for every gate. Reuse compiled
// code only within this test file and leave V8 coverage runs unmodified.
const cache = mkdtempSync(join(tmpdir(), "smithers-commit-compile-"))
after(() => rmSync(cache, { recursive: true, force: true }))
const compile = process.env.NODE_V8_COVERAGE || process.env.NODE_COMPILE_CACHE
  ? {}
  : { NODE_COMPILE_CACHE: cache }

// Only the initial, identical declarations share an index. Every checkout
// owns its file and every gate still reads the checkout after its edits.
let initialIndex
const copyHygiene = (directory) => {
  writeFileSync(
    join(directory, "pnpm-lock.yaml"),
    "lockfileVersion: '9.0'\nsettings:\n  autoInstallPeers: true\n  excludeLinksFromLockfile: false\nimporters:\n  .: {}\n"
  )
  // Exercise this checkout's production build CLI, rather than an installed release.
  const gateBin = join(directory, ".git/test-bin")
  mkdirSync(gateBin, { recursive: true })
  writeFileSync(
    join(gateBin, "smthrs"),
    `#!/bin/sh
NODE_OPTIONS= exec "${process.execPath}" --import "${sourceLoader}" "${
      resolve(import.meta.dirname, "../../../packages/smithers/build/build-cli/src/main.ts")
    }" "$@"
`,
    { mode: 0o755 }
  )
  mkdirSync(join(directory, "packages/repo-targets/contracts"), { recursive: true })
  copyFileSync(
    resolve(import.meta.dirname, "../../../packages/repo-targets/contracts/check-tracked-hygiene.mjs"),
    join(directory, "packages/repo-targets/contracts/check-tracked-hygiene.mjs")
  )
  mkdirSync(join(directory, "packages/repo-targets/scripts"), { recursive: true })
  copyFileSync(
    resolve(import.meta.dirname, "../../../packages/repo-targets/scripts/workspace-root.mjs"),
    join(directory, "packages/repo-targets/scripts/workspace-root.mjs")
  )

  rmSync(join(directory, "node_modules"), { recursive: true, force: true })
  rmSync(join(directory, "WORKSPACE.ts"), { force: true })
  symlinkSync(resolve(import.meta.dirname, "../../../node_modules"), join(directory, "node_modules"), "dir")
  writeFileSync(join(directory, ".gitignore"), "node_modules\n.flows/\n")
  writeFileSync(
    join(directory, "package.json"),
    "{\"name\":\"landing-fixture\",\"private\":true,\"packageManager\":\"pnpm@11.25.0\"}\n"
  )
  writeFileSync(join(directory, "yarn.lock"), "")
  writeFileSync(join(directory, "pnpm-workspace.yaml"), "verifyDepsBeforeRun: false\n")
  mkdirSync(join(directory, ".smithers"), { recursive: true })
  writeFileSync(
    join(directory, ".smithers/WORKSPACE.ts"),
    `import { Smithers as S } from "@smthrs/targets"
const packageJson = S.file("//package.json")
export const Workspace = S.Workspace("landing", {
  repository: "git+https://example.invalid/landing.git",
  cache: S.Cache({ directory: ".flows" }),
  runtime: S.Runtime.Node({ version: ">=26.4.0" }),
  packageManager: S.PackageManager.Pnpm({ version: "11.25.0", runtime: S.Runtime.Node({ version: ">=26.4.0" }) }),
  nodeModules: S.Npm.NodeModules({ packageJson }),
})
`
  )
  writeFileSync(
    join(directory, "PACKAGE.ts"),
    `import { Smithers as S } from "@smthrs/targets"
const workflow = (output) => S.GithubCiGen({ workflowName: "Fixture", output, mode: "check", concurrency: "commit", workflowDispatch: false,
  jobs: [{ id: "check", runsOn: "ubuntu-latest", toolchain: S.CiToolchain.Needs({ install: true }), steps: [{ verb: S.Verb.Lint, pattern: "//:targetIndex" }] }] })
export const Package = S.Package({ targets: { driftCi: workflow(".github/workflows/drift.yml"), platformCi: workflow(".github/workflows/platform.yml"), targetIndex: S.TargetIndex({}), ci: workflow(".github/workflows/ci.yml") } })
`
  )
  writeFileSync(
    join(directory, "packages/repo-targets/PACKAGE.ts"),
    `import { Smithers as S } from "@smthrs/targets"
export const Package = S.Package({ targets: {
  trackedHygiene: S.Shell.Diff({ shell: "node packages/repo-targets/contracts/check-tracked-hygiene.mjs --projected-tree", sandbox: "none", changes: [] }),
  conflictMarkers: S.Shell.Diff({ shell: "! git grep --no-index -n '^<<<<<<< ' -- . ':!packages/repo-targets/PACKAGE.ts' ':!node_modules'", sandbox: "none", changes: [] }),
} })
`
  )
  mkdirSync(join(directory, ".github/workflows"), { recursive: true })
  // Literal, independently specified workflow fixture; never generated by the test.
  const workflowBytes = [
    "name: \"Fixture\"",
    "on:",
    "  push:",
    "    branches: [\"main\"]",
    "  pull_request:",
    "concurrency:",
    "  group: ${{ github.workflow }}-${{ github.event_name }}-${{ github.ref }}-${{ github.sha }}",
    "  cancel-in-progress: false",
    "permissions:",
    "  contents: read",
    "jobs:",
    "  \"check\":",
    "    runs-on: \"ubuntu-latest\"",
    "    steps:",
    "      - uses: \"actions/checkout@11d5960a326750d5838078e36cf38b85af677262\"",
    "        with:",
    "          \"persist-credentials\": \"false\"",
    "      - uses: \"pnpm/action-setup@0977fd99725f1db4007ccb2928dbb4e90d06cc86\"",
    "      - id: setup",
    "        run: \"pnpm install --frozen-lockfile --ignore-scripts\"",
    "      - if: ${{ !cancelled() && steps.setup.conclusion == 'success' }}",
    `        run: "pnpm exec smthrs lint '//:targetIndex' --verbose"`,
    ""
  ].join("\n")
  for (const file of ["drift.yml", "platform.yml", "ci.yml"]) writeFileSync(join(directory, ".github/workflows", file), workflowBytes)
  if (initialIndex === undefined) initialIndex = generateIndex(directory)
  else writeFileSync(join(directory, ".smithers/target-index.json"), initialIndex)
}

const generateIndex = (directory) => {
  const indexed = spawnSync(process.execPath, [
    "--import",
    sourceLoader,
    resolve(import.meta.dirname, "../../../packages/smithers/build/build-cli/src/main.ts"),
    "target",
    "//:targetIndex",
    "--write"
  ], { cwd: directory, encoding: "utf8", env: { ...process.env, ...compile, NODE_OPTIONS: "" } })
  assert.equal(indexed.status, 0, indexed.stderr + indexed.stdout)
  return readFileSync(join(directory, ".smithers/target-index.json"), "utf8")
}

test("starting index matches regeneration in a second checkout after the first copy changes", (t) => {
  const root = mkdtempSync(join(tmpdir(), "smithers-index-checkouts-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const first = mkdtempSync(join(root, "first-")), second = mkdtempSync(join(root, "second-"))
  const index = ".smithers/target-index.json"
  copyHygiene(first)
  writeFileSync(join(first, index), "[]")
  copyHygiene(second)
  const actual = readFileSync(join(second, index), "utf8")
  rmSync(join(second, index))
  assert.equal(actual, generateIndex(second))
  assert.equal(readFileSync(join(first, index), "utf8"), "[]")
})

let commandNumber = 0
const command = (cwd, bin, args, environment = {}) => {
  const number = ++commandNumber, started = performance.now()
  const trace = (stage) => {
    if (process.env.SMITHERS_LAND_TEST_PROGRESS) {
      writeSync(2, `LAND_FIXTURE command=${number} tool=${basename(bin)} ${stage}\n`)
    }
  }
  trace("started")
  // Incomplete legacy Git gates must use an isolated audit inbox too.
  if (args[0] === script) {
    const home = join(cwd, ".git/test-home"), seam = join(home, "inbox.mjs")
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, "inbox.md"), "", { flag: "a" })
    writeFileSync(
      seam,
      `import { overrideInbox } from ${
        JSON.stringify(pathToFileURL(resolve(import.meta.dirname, "review.mjs")).href)
      }\noverrideInbox.path = ${JSON.stringify(join(home, "inbox.md"))}\n`
    )
    args = ["--import", seam, ...args]
  }
  // Fixture commands never need a production admission hour. Retain their output
  // and fail with a named case if a nested invocation or publication gets stuck.
  const result = spawnSync(bin, args, {
    cwd,
    encoding: "utf8",
    timeout: 180000,
    killSignal: "SIGKILL",
    env: {
      ...process.env,
      ...compile,
      ...environment,
      NODE_OPTIONS: "",
      PATH: `${join(cwd, ".git/test-bin")}:${process.env.PATH}`,
      HOME: join(cwd, ".git/test-home")
    }
  })
  trace(
    `finished status=${result.status} error=${result.error?.code ?? "none"} elapsedMs=${
      Math.round(performance.now() - started)
    }`
  )
  if (result.error) {
    result.stderr = `${result.stderr ?? ""}\nFixture command ${number} (${basename(bin)}): ${result.error.code}\n`
  }
  return result
}
const ok = (cwd, bin, args) => {
  const result = command(cwd, bin, args)
  assert.equal(result.status, 0, result.stderr + result.stdout)
  return result.stdout.trim()
}

test("jj: commit --push includes an ordinary unsnapshotted edit and audits the earlier receipt", () => {
  const directory = mkdtempSync(join(tmpdir(), "smithers-commit-unsnapshotted-"))
  const remote = join(directory, ".git/fixture-remote")
  try {
    ok(directory, "jj", ["git", "init", "."])
    ok(directory, "jj", ["config", "set", "--repo", "user.name", "Commit test"])
    ok(directory, "jj", ["config", "set", "--repo", "user.email", "test@example.com"])
    copyHygiene(directory)
    writeFileSync(join(directory, "README.md"), "before\n")
    ok(directory, "jj", ["commit", "-m", "initial"])
    ok(directory, "jj", ["bookmark", "set", "main", "-r", "@-"])
    ok(directory, "jj", ["git", "clone", directory, remote])
    ok(directory, "jj", ["git", "remote", "add", "origin", remote])
    ok(directory, "jj", ["git", "fetch"])
    ok(directory, "jj", ["bookmark", "track", "main@origin"])
    const stored = ok(directory, "jj", ["log", "--ignore-working-copy", "-r", "@", "--no-graph", "-T", "commit_id"])
    writeFileSync(join(directory, "README.md"), "ordinary editor bytes\n")
    assert.equal(ok(directory, "jj", ["file", "show", "--ignore-working-copy", "-r", stored, "README.md"]), "before")
    const validate =
      `node -e 'require("node:assert/strict").equal(require("node:fs").readFileSync("README.md","utf8"),"ordinary editor bytes\\n")'`
    const result = command(directory, process.execPath, [
      script,
      "--push",
      "--test",
      validate,
      "--message",
      "fix: ordinary edit"
    ])
    assert.equal(result.status, 0, result.stderr + result.stdout)
    assert.match(result.stdout, /^LANDED [a-f0-9]{40}$/m)
    assert.match(result.stderr, /gate: incomplete, stage=source-changed/)
    assert.equal(ok(remote, "jj", ["file", "show", "-r", "main", "README.md"]), "ordinary editor bytes")
    assert.equal(readFileSync(join(directory, "README.md"), "utf8"), "ordinary editor bytes\n")
    const rows = readFileSync(join(directory, ".git/test-home/smithers-builders/reviews/land-log.jsonl"), "utf8").trim()
      .split("\n").map(JSON.parse)
    assert.ok(rows.some((row) => row.gate === "incomplete" && row.stage === "source-changed"))
    assert.match(
      readFileSync(join(directory, ".git/test-home/inbox.md"), "utf8"),
      /gate: incomplete, stage=source-changed/
    )
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

for (const vcs of ["git", "jj"]) {
  test(`${vcs}: a push touching a required path needs a receipt or a recorded override`, () => {
    const directory = mkdtempSync(join(tmpdir(), "smithers-commit-review-"))
    const remote = mkdtempSync(join(tmpdir(), "smithers-commit-review-remote-"))
    try {
      copyHygiene(directory)
      ok(directory, "git", ["init", "-b", "main"])
      ok(directory, "git", ["config", "user.name", "Commit test"])
      ok(directory, "git", ["config", "user.email", "test@example.com"])
      ok(directory, "git", ["add", "."])
      ok(directory, "git", ["commit", "-m", "initial"])
      ok(remote, "git", ["init", "--bare", "-b", "main"])
      ok(directory, "git", ["remote", "add", "origin", remote])
      if (vcs === "jj") {
        ok(directory, "jj", ["git", "init", "--colocate"])
        ok(directory, "jj", ["config", "set", "--repo", "user.name", "Commit test"])
        ok(directory, "jj", ["config", "set", "--repo", "user.email", "test@example.com"])
      }
      // The inbox path is a test seam in the process, never an environment variable.
      const inbox = join(remote, "inbox.md")
      const seam = join(remote, "seam.mjs")
      writeFileSync(
        seam,
        `import { overrideInbox } from ${
          JSON.stringify(pathToFileURL(resolve(import.meta.dirname, "review.mjs")).href)
        }\noverrideInbox.path = ${JSON.stringify(inbox)}\n`
      )
      ok(directory, "node", [script, "--push", "--no-test", "first push"])
      const before = ok(remote, "git", ["rev-parse", "main"])
      mkdirSync(join(directory, ".smithers/flows/land"), { recursive: true })
      writeFileSync(join(directory, ".smithers/flows/land/gate.mjs"), "export const gate = 1\n")
      if (vcs === "git") {
        // A commit that later reverts itself still publishes: the net diff is empty, the history isn't.
        ok(directory, "git", ["add", "."])
        ok(directory, "git", ["commit", "-m", "touch the gate"])
        ok(directory, "git", ["rm", ".smithers/flows/land/gate.mjs"])
        ok(directory, "git", ["commit", "-m", "put it back"])
        const hidden = command(directory, process.execPath, [script, "--push", "--no-test", "unit"])
        assert.match(hidden.stderr, /Review required; nothing pushed/)
        assert.equal(ok(remote, "git", ["rev-parse", "main"]), before)
        // A merge can carry an edit neither parent has.
        ok(directory, "git", ["reset", "--hard", before])
        ok(directory, "git", ["switch", "-c", "side"])
        writeFileSync(join(directory, "side.txt"), "side\n")
        ok(directory, "git", ["add", "."])
        ok(directory, "git", ["commit", "-m", "side"])
        ok(directory, "git", ["switch", "main"])
        writeFileSync(join(directory, "beside.txt"), "beside\n")
        ok(directory, "git", ["add", "."])
        ok(directory, "git", ["commit", "-m", "beside"])
        ok(directory, "git", ["merge", "--no-commit", "--no-ff", "side"])
        mkdirSync(join(directory, ".smithers/flows/land"), { recursive: true })
        writeFileSync(join(directory, ".smithers/flows/land/gate.mjs"), "export const gate = 1\n")
        ok(directory, "git", ["add", "."])
        ok(directory, "git", ["commit", "-m", "merge"])
        const merged = command(directory, process.execPath, [script, "--push", "--no-test", "unit"])
        assert.match(merged.stderr, /Review required; nothing pushed/)
        assert.equal(ok(remote, "git", ["rev-parse", "main"]), before)
        ok(directory, "git", ["rm", ".smithers/flows/land/gate.mjs"])
        ok(directory, "git", ["commit", "-m", "drop it"])
        mkdirSync(join(directory, ".smithers/flows/land"), { recursive: true })
        writeFileSync(join(directory, ".smithers/flows/land/gate.mjs"), "export const gate = 1\n")
      }
      if (vcs === "jj") ok(directory, "jj", ["status"])
      const refused = command(directory, process.execPath, [
        script,
        "--push",
        "--no-test",
        "unit",
        "--message",
        "fix: the gate"
      ])
      assert.notEqual(refused.status, 0)
      assert.match(refused.stderr, /Review required; nothing pushed/)
      assert.match(refused.stderr, /gate\.mjs/)
      assert.equal(ok(remote, "git", ["rev-parse", "main"]), before)
      assert.notEqual(ok(directory, "git", ["log", "main", "-1", "--format=%s"]), "fix: the gate")
      const blank = command(directory, process.execPath, [
        "--import",
        seam,
        script,
        "--push",
        "--no-test",
        "unit",
        "--no-review-needed",
        " "
      ])
      assert.notEqual(blank.status, 0)
      const landing = [
        "--import",
        seam,
        script,
        "--push",
        "--no-test",
        "unit",
        "--message",
        "fix: the gate",
        "--no-review-needed",
        "fixture"
      ]
      const unseen = command(directory, process.execPath, landing)
      assert.match(unseen.stderr, /--no-review-needed refused: cannot write/)
      assert.equal(ok(remote, "git", ["rev-parse", "main"]), before)
      writeFileSync(inbox, "")
      ok(directory, process.execPath, landing)
      const landed = ok(remote, "git", ["rev-parse", "main"])
      const lines = readFileSync(inbox, "utf8").trim().split("\n")
      const [line, ...others] = lines.filter((row) => row.endsWith("reason=fixture"))
      assert.deepEqual(others, [])
      const gateLines = lines.filter((row) => row.includes("reason=gate: incomplete"))
      assert.equal(gateLines.length, vcs === "git" ? 1 : 0)
      if (vcs === "git") assert.match(gateLines[0], /stage=receipt-unreadable$/)
      // The shared-checkout route owes apps/mvp the same typecheck, and refuses a farm with no answer.
      mkdirSync(join(directory, "apps/mvp"), { recursive: true })
      writeFileSync(join(directory, "apps/mvp/x.txt"), "x\n")
      if (vcs === "jj") ok(directory, "jj", ["status"])
      const fakeClient = join(remote, "client")
      const clients = (body) => {
        writeFileSync(fakeClient, `#!/bin/sh\n${body}\n`, { mode: 0o755 })
        return { SMITHERS_MINI_RUN: fakeClient, SMITHERS_LAT_RUN: fakeClient }
      }
      const silent = command(directory, process.execPath, [script, "--push", "--no-test", "unit"], clients("exit 0"))
      assert.match(silent.stderr, /Cannot typecheck apps\/mvp: no farm client answered/)
      const broken = command(
        directory,
        process.execPath,
        [script, "--push", "--no-test", "unit"],
        clients("echo SMITHERS_TYPECHECK_EXIT=2")
      )
      assert.match(broken.stderr, /apps\/mvp does not typecheck/)
      assert.equal(ok(remote, "git", ["rev-parse", "main"]), landed)
      assert.match(
        line,
        new RegExp(
          `^\\d\\d:\\d\\dZ \\[land-override\\] who=\\S.*@.* commit=${
            vcs === "jj" ? "[0-9a-f]{40}" : landed
          } reason=fixture$`
        )
      )
      assert.equal(ok(remote, "git", ["log", "main", "-1", "--format=%s"]), "fix: the gate")
      const entries = readFileSync(join(directory, ".git/test-home/smithers-builders/reviews/land-log.jsonl"), "utf8")
        .trim().split("\n").map((row) => JSON.parse(row))
      const [entry] = entries.filter((row) => row.outcome === "override")
      const gates = entries.filter((row) => row.outcome === "gate")
      assert.equal(gates.length, vcs === "git" ? 1 : 0)
      if (vcs === "git") assert.equal(gates[0].stage, "receipt-unreadable")
      assert.equal(entry.outcome, "override")
      assert.equal(entry.reason, "fixture")
      assert.deepEqual(entry.paths, [".smithers/flows/land/gate.mjs"])
    } finally {
      rmSync(directory, { recursive: true, force: true })
      rmSync(remote, { recursive: true, force: true })
    }
  })

  test(`${vcs}: commits all contributors, preserves main, ignores secrets, pushes only on request`, () => {
    const directory = mkdtempSync(join(tmpdir(), "smithers-commit-test-"))
    const remote = mkdtempSync(join(tmpdir(), "smithers-commit-remote-"))
    try {
      copyHygiene(directory)
      ok(directory, "git", ["init", "-b", "main"])
      ok(directory, "git", ["config", "user.name", "Commit test"])
      ok(directory, "git", ["config", "user.email", "test@example.com"])
      writeFileSync(join(directory, ".gitignore"), ".env\nnode_modules\n.flows/\n")
      ok(directory, "git", ["add", "."])
      ok(directory, "git", ["commit", "-m", "initial"])
      ok(remote, "git", ["init", "--bare", "-b", "main"])
      ok(directory, "git", ["remote", "add", "origin", remote])
      if (vcs === "jj") {
        ok(directory, "jj", ["git", "init", "--colocate"])
        ok(directory, "jj", ["config", "set", "--repo", "user.name", "Commit test"])
        ok(directory, "jj", ["config", "set", "--repo", "user.email", "test@example.com"])
      }
      writeFileSync(join(directory, "first.txt"), "first contributor\n")
      writeFileSync(join(directory, "second.txt"), "second contributor\n")
      writeFileSync(join(directory, ".env"), "ignored test data\n")
      ok(directory, "node", [script, "--message", "test: both contributors"])
      assert.equal(ok(directory, "git", ["log", "main", "-1", "--format=%s"]), "test: both contributors")
      assert.match(ok(directory, "git", ["show", "main:first.txt"]), /first contributor/)
      assert.match(ok(directory, "git", ["show", "main:second.txt"]), /second contributor/)
      assert.equal(ok(directory, "git", ["ls-tree", "--name-only", "main", ".env"]), "")
      assert.equal(ok(remote, "git", ["for-each-ref", "refs/heads/main"]), "")
      const before = ok(directory, "git", ["rev-parse", "main"])
      ok(directory, "node", [script, "--push", "--test", "true"])
      assert.equal(ok(remote, "git", ["rev-parse", "main"]), before)
      assert.equal(ok(directory, "git", ["rev-parse", "main"]), before)
      assert.equal(readFileSync(join(directory, ".env"), "utf8"), "ignored test data\n")
      if (vcs === "jj") {
        ok(directory, "jj", ["new"])
        writeFileSync(join(directory, "third.txt"), "unlanded lineage\n")
        const refused = command(directory, "node", [script])
        assert.notEqual(refused.status, 0)
        assert.match(refused.stderr, /must be on main/)
        assert.equal(ok(directory, "git", ["rev-parse", "main"]), before)
      }
    } finally {
      rmSync(directory, { recursive: true, force: true })
      rmSync(remote, { recursive: true, force: true })
    }
  })
  for (const finding of ["scaffold", "dangling", "untracked", "deleted"]) {
    test(`${vcs}: ${finding} hygiene failure prevents commit and requested push`, () => {
      const directory = mkdtempSync(join(tmpdir(), "smithers-commit-hygiene-test-"))
      const remote = mkdtempSync(join(tmpdir(), "smithers-commit-hygiene-remote-"))
      try {
        copyHygiene(directory)
        ok(directory, "git", ["init", "-b", "main"])
        ok(directory, "git", ["config", "user.name", "Commit test"])
        ok(directory, "git", ["config", "user.email", "test@example.com"])
        writeFileSync(join(directory, "PACKAGE.ts"), "const target = { paths: ['source.ts'] }\n")
        writeFileSync(join(directory, "source.ts"), "export const value = 1\n")
        ok(directory, "git", ["add", "."])
        ok(directory, "git", ["commit", "-m", "initial"])
        ok(remote, "git", ["init", "--bare", "-b", "main"])
        ok(directory, "git", ["remote", "add", "origin", remote])
        ok(directory, "git", ["push", "origin", "main"])
        if (vcs === "jj") {
          ok(directory, "jj", ["git", "init", "--colocate"])
          ok(directory, "jj", ["config", "set", "--repo", "user.name", "Commit test"])
          ok(directory, "jj", ["config", "set", "--repo", "user.email", "test@example.com"])
        }
        if (finding === "deleted") {
          rmSync(join(directory, "source.ts"))
        } else if (finding === "untracked") {
          writeFileSync(join(directory, "fresh.ts"), `export const path = 'scratchpad/${"lanes"}/a'\n`)
        } else if (finding === "scaffold") {
          writeFileSync(join(directory, "source.ts"), `export const path = 'scratchpad/${"lanes"}/a'\n`)
        } else {
          writeFileSync(join(directory, "PACKAGE.ts"), "const target = { paths: ['deleted.ts'] }\n")
        }
        const before = ok(directory, "git", ["rev-parse", "main"])
        const stagedBefore = ok(directory, "git", ["diff", "--cached"])
        const parentBefore = vcs === "jj"
          ? ok(directory, "jj", ["log", "-r", "@-", "--no-graph", "-T", "commit_id"])
          : null
        const refused = command(directory, process.execPath, [
          script,
          "--message",
          "must not commit",
          "--push",
          "--test",
          "true"
        ])
        assert.notEqual(refused.status, 0)
        assert.match(
          refused.stderr,
          finding === "deleted"
            ? /PACKAGE\.ts:1: dangling: paths names "source\.ts", which no tracked file matches/
            : finding === "dangling"
            ? /PACKAGE\.ts:1: dangling: paths names "deleted\.ts", which no tracked file matches/
            : finding === "untracked"
            ? /fresh\.ts:1: scaffold: lane scaffolding/
            : /source\.ts:1: scaffold: lane scaffolding/
        )
        assert.match(refused.stderr, /tracked hygiene: 1 finding\(s\)/)
        assert.equal(ok(directory, "git", ["rev-parse", "main"]), before)
        assert.equal(ok(remote, "git", ["rev-parse", "main"]), before)
        assert.equal(ok(directory, "git", ["diff", "--cached"]), stagedBefore)
        if (vcs === "jj") {
          assert.equal(ok(directory, "jj", ["log", "-r", "@-", "--no-graph", "-T", "commit_id"]), parentBefore)
        }
        // A subsequent clean invocation proves the failed preflight released its lock.
        writeFileSync(join(directory, "PACKAGE.ts"), "const target = { paths: ['source.ts'] }\n")
        writeFileSync(join(directory, "source.ts"), "export const value = 1\n")
        if (finding === "untracked") rmSync(join(directory, "fresh.ts"))
        ok(directory, process.execPath, [script])
        assert.equal(ok(directory, "git", ["rev-parse", "main"]), before)
      } finally {
        rmSync(directory, { recursive: true, force: true })
        rmSync(remote, { recursive: true, force: true })
      }
    })
  }
}

for (const vcs of ["git", "jj"]) {
  for (
    const scenario of [
      "failure",
      "pipeline",
      "missing",
      "success",
      "waiver",
      "rejected",
      "moved",
      "repeat",
      "credentials"
    ]
  ) {
    test(`${vcs}: landing gate ${scenario}`, () => {
      const directory = mkdtempSync(join(tmpdir(), "smithers-landgate-"))
      const remote = mkdtempSync(join(tmpdir(), "smithers-landgate-remote-"))
      try {
        copyHygiene(directory)
        ok(directory, "git", ["init", "-b", "main"])
        ok(directory, "git", ["config", "user.name", "Commit test"])
        ok(directory, "git", ["config", "user.email", "test@example.com"])
        ok(directory, "git", ["add", "."])
        ok(directory, "git", ["commit", "-m", "initial"])
        ok(remote, "git", ["init", "--bare", "-b", "main"])
        ok(directory, "git", ["remote", "add", "origin", remote])
        ok(directory, "git", ["push", "origin", "main"])
        const before = ok(remote, "git", ["rev-parse", "main"])
        if (vcs === "jj") {
          ok(directory, "jj", ["git", "init", "--colocate"])
          ok(directory, "jj", ["config", "set", "--repo", "user.name", "Commit test"])
          ok(directory, "jj", ["config", "set", "--repo", "user.email", "test@example.com"])
        }
        if (vcs === "jj") ok(directory, "jj", ["bookmark", "track", "main", "--remote", "origin"])
        writeFileSync(join(directory, "change.txt"), "candidate\n")
        if (vcs === "jj") ok(directory, "jj", ["status"])
        // Advance the actual remote from receive hooks, without a competing checkout.
        // pre-receive rejects the stale candidate; post-receive removes a pushed
        // candidate while returning success, exercising the fetched-main check.
        if (scenario === "rejected" || scenario === "moved") {
          const hook = scenario === "rejected" ? "pre-receive" : "post-receive"
          const tree = ok(remote, "git", ["rev-parse", `${before}^{tree}`])
          writeFileSync(
            join(remote, "hooks", hook),
            `#!/bin/sh
export GIT_AUTHOR_NAME=Remote GIT_AUTHOR_EMAIL=remote@example.com
export GIT_COMMITTER_NAME=Remote GIT_COMMITTER_EMAIL=remote@example.com
unset GIT_QUARANTINE_PATH
other=$(echo moved | git commit-tree ${tree} -p ${before})
git update-ref refs/heads/main "$other"
${scenario === "rejected" ? "exit 1" : ""}
`,
            { mode: 0o755 }
          )
        }
        const testArgs = scenario === "missing" ?
          [] :
          scenario === "waiver" ?
          ["--no-test", "manual recovery"] :
          scenario === "credentials" ?
          [
            "--test",
            `node -e 'for (const key of ["GH_TOKEN", "GITHUB_TOKEN", "SMITHERS_GITHUB_PROXY"]) if (process.env[key] !== undefined) throw Error("credential leaked"); try { require("node:fs").readFileSync(require("node:path").join(require("node:os").homedir(), ".config/issue-claim/app.json")); process.exit(1) } catch (error) { if (error.code !== "ENOENT" && error.code !== "EACCES") throw error }'`
          ] :
          scenario === "failure" ?
          ["--test", "exit 7"] :
          scenario === "pipeline" ?
          ["--test", "false | cat"] :
          scenario === "repeat" ?
          ["--test", "true", "--test", "exit 8"] :
          ["--test", "true", "--test", "printf passed"]
        const result = command(
          directory,
          process.execPath,
          [script, "--push", ...testArgs],
          scenario === "credentials"
            ? { GH_TOKEN: "fixture-canary", GITHUB_TOKEN: "fixture-canary", SMITHERS_GITHUB_PROXY: "fixture-canary" }
            : {}
        )
        if (["success", "waiver", "credentials"].includes(scenario)) {
          assert.equal(result.status, 0, result.stderr + result.stdout)
          const sha = ok(remote, "git", ["rev-parse", "main"])
          assert.match(result.stdout, new RegExp(`LANDED ${sha}(?:\\n|$)`))
          assert.equal(ok(directory, "git", ["rev-parse", "refs/remotes/origin/main"]), sha)
          assert.match(
            ok(remote, "git", ["log", "-1", "--format=%B"]),
            scenario === "waiver"
              ? /Landing-Tests: none \(manual recovery\)/
              : scenario === "credentials"
              ? /Landing-Tests: node -e/
              : /Landing-Tests: true; printf passed/
          )
        } else {
          assert.notEqual(result.status, 0)
          assert.match(result.stderr, /NOT LANDED/)
          assert.doesNotMatch(result.stdout, /^LANDED /m)
          if (["failure", "pipeline", "repeat"].includes(scenario)) {
            assert.match(result.stderr, /Test command failed:/)
            assert.match(
              result.stderr,
              scenario === "pipeline" ? /false \| cat/ : scenario === "repeat" ? /exit 8/ : /exit 7/
            )
          }
          if (scenario === "missing") assert.match(result.stderr, /--test/)
          if (["rejected", "moved"].includes(scenario)) {
            assert.notEqual(ok(remote, "git", ["rev-parse", "main"]), before)
            if (scenario === "moved") {
              assert.equal(
                ok(directory, "git", ["rev-parse", "refs/remotes/origin/main"]),
                ok(remote, "git", ["rev-parse", "main"])
              )
            }
          } else {
            assert.equal(ok(remote, "git", ["rev-parse", "main"]), before)
            assert.equal(ok(directory, "git", ["rev-parse", "main"]), before)
            assert.equal(ok(directory, "git", ["diff", "--cached"]), "")
            if (vcs === "jj") {
              assert.equal(ok(directory, "jj", ["log", "-r", "@-", "--no-graph", "-T", "commit_id"]), before)
            }
          }
        }
      } finally {
        rmSync(directory, { recursive: true, force: true })
        rmSync(remote, { recursive: true, force: true })
      }
    })
  }
}

for (const vcs of ["git", "jj"]) {
  for (const mode of ["test", "no-test"]) {
    for (const gate of ["driftCi", "platformCi", "targetIndex", "ci", "trackedHygiene", "conflictMarkers", "workflowInput"]) {
      test(`${vcs}: mandatory ${gate} refuses --${mode} before publication`, () => {
        const directory = mkdtempSync(join(tmpdir(), "smithers-drift-refusal-"))
        const remote = mkdtempSync(join(tmpdir(), "smithers-drift-remote-"))
        try {
          copyHygiene(directory)
          ok(directory, "git", ["init", "-b", "main"])
          ok(directory, "git", ["config", "user.name", "Commit test"])
          ok(directory, "git", ["config", "user.email", "test@example.com"])
          ok(directory, "git", ["add", "."])
          ok(directory, "git", ["commit", "-m", "initial"])
          const before = ok(directory, "git", ["rev-parse", "HEAD"])
          ok(remote, "git", ["init", "--bare", "-b", "main"])
          ok(directory, "git", ["remote", "add", "origin", remote])
          ok(directory, "git", ["push", "origin", "main"])
          writeFileSync(
            join(remote, "hooks/pre-receive"),
            "#!/bin/sh\nprintf attempted >> \"$GIT_DIR/push-attempts\"\n",
            { mode: 0o755 }
          )
          if (vcs === "jj") {
            ok(directory, "jj", ["git", "init", "--colocate"])
            ok(directory, "jj", ["config", "set", "--repo", "user.name", "Commit test"])
            ok(directory, "jj", ["config", "set", "--repo", "user.email", "test@example.com"])
          }
          if (gate === "workflowInput") {
            const declaration = readFileSync(join(directory, "PACKAGE.ts"), "utf8")
            writeFileSync(
              join(directory, "PACKAGE.ts"),
              declaration.replace(
                "install: true",
                "install: true, workflowLint: S.CiToolchain.Actionlint({ release: \"1.7.11\", workflows: [\".github/workflows/missing.yml\"] })"
              )
            )
          } else if (gate === "targetIndex") writeFileSync(join(directory, ".smithers/target-index.json"), "[]\n")
          else if (gate === "trackedHygiene") {
            writeFileSync(join(directory, "leak.ts"), `export const leak = 'scratchpad/${"lanes"}/a'\n`)
          } else if (gate === "conflictMarkers") writeFileSync(join(directory, "marker.txt"), "<<<<<<< broken\n")
          else {writeFileSync(
              join(directory, ".github/workflows", gate === "driftCi" ? "drift.yml" : gate === "platformCi" ? "platform.yml" : "ci.yml"),
              "name: Stale\n"
            )}
          // Exercise the actual label separately: the early hygiene preflight must
          // not substitute for a passing trackedHygiene target contract.
          const label = gate === "workflowInput" ?
            "//:targetIndex" :
            ["trackedHygiene", "conflictMarkers"].includes(gate)
            ? `//packages/repo-targets:${gate}`
            : `//:${gate}`
          const checked = command(directory, process.execPath, [
            "--import",
            sourceLoader,
            resolve(import.meta.dirname, "../../../packages/smithers/build/build-cli/src/main.ts"),
            "lint",
            label
          ])
          assert.notEqual(checked.status, 0, checked.stdout + checked.stderr)
          const result = command(directory, process.execPath, [
            script,
            "--push",
            ...(mode === "test" ? ["--test", "true"] : ["--no-test", "manual recovery"])
          ])
          assert.notEqual(result.status, 0)
          assert.match(result.stderr, /NOT LANDED/)
          assert.doesNotMatch(result.stdout, /^LANDED /m)
          assert.equal(ok(directory, "git", ["rev-parse", "HEAD"]), before)
          assert.equal(ok(directory, "git", ["diff", "--cached"]), "")
          assert.equal(ok(remote, "git", ["rev-parse", "main"]), before)
          assert.throws(() => readFileSync(join(remote, "push-attempts")), { code: "ENOENT" })
        } finally {
          rmSync(directory, { recursive: true, force: true })
          rmSync(remote, { recursive: true, force: true })
        }
      })
    }
  }
}

for (const vcs of ["git", "jj"]) {
  for (const advance of [false, true]) {
    test(`${vcs}: ${advance ? "main advancement makes the receipt incomplete and publication preserves remote history" : "caller snapshots while queued proceed with an audited incomplete receipt"}`, async () => {
      const directory = mkdtempSync(join(tmpdir(), "smithers-commit-bound-"))
      const remote = mkdtempSync(join(tmpdir(), "smithers-commit-bound-remote-"))
      try {
        copyHygiene(directory)
        ok(directory, "git", ["init", "-b", "main"])
        ok(directory, "git", ["config", "user.name", "Commit test"])
        ok(directory, "git", ["config", "user.email", "test@example.com"])
        ok(directory, "git", ["add", "."])
        ok(directory, "git", ["commit", "-m", "initial"])
        ok(remote, "git", ["init", "--bare", "-b", "main"])
        ok(directory, "git", ["remote", "add", "origin", remote])
        if (vcs === "jj") {
          ok(directory, "jj", ["git", "init", "--colocate"])
          ok(directory, "jj", ["config", "set", "--repo", "user.name", "Commit test"])
          ok(directory, "jj", ["config", "set", "--repo", "user.email", "test@example.com"])
        }
        ok(directory, "node", [script, "--push", "--no-test", "first push"])
        const before = ok(remote, "git", ["rev-parse", "main"])
        writeFileSync(join(directory, "checked.txt"), "checked\n")
        // The caller stores the source to gate; land does not snapshot or sync it.
        const snapshot = () => {
          if (vcs === "jj") ok(directory, "jj", ["status"])
          else {
            ok(directory, "git", ["add", "."])
            ok(directory, "git", ["commit", "-m", "caller snapshot"])
          }
        }
        snapshot()
        const inbox = join(remote, "inbox.md"), seam = join(remote, "inbox.mjs")
        writeFileSync(inbox, "")
        writeFileSync(
          seam,
          `import { overrideInbox } from ${
            JSON.stringify(pathToFileURL(resolve(import.meta.dirname, "review.mjs")).href)
          }\noverrideInbox.path = ${JSON.stringify(inbox)}\n`
        )
        const lock = join(remote, "main-push.lock")
        mkdirSync(lock)
        writeFileSync(join(lock, "owner"), "the test\n")
        const validate =
          `node -e 'const fs=require("node:fs"),a=require("node:assert/strict"); a.equal(fs.existsSync("unrelated.txt"),false); a.equal(fs.existsSync("checked.txt"),true); a.equal(fs.existsSync("unchecked.txt"),${!advance}); fs.writeFileSync(".git/validation-ran","yes")'`
        const child = spawn(process.execPath, [
          "--import",
          seam,
          script,
          "--push",
          "--test",
          validate,
          "--message",
          "fix: checked"
        ], {
          cwd: directory,
          env: {
            ...process.env,
            SMITHERS_LAND_LOCK: lock,
            HOME: join(directory, ".git/test-home"),
            PATH: `${join(directory, ".git/test-bin")}:${process.env.PATH}`
          }
        })
        let stderr = ""
        const closed = new Promise((resolveClosed) => child.once("close", resolveClosed))
        let stdout = ""
        child.stdout.on("data", (chunk) => {
          stdout += chunk
        })
        await new Promise((resolveWaiting, reject) => {
          child.stderr.on("data", (chunk) => {
            stderr += chunk
            if (stderr.includes("AFFECTED receipt=") && stderr.includes(lock) && stderr.slice(stderr.indexOf(lock)).includes("WAITING landing queue")) resolveWaiting()
          })
          child.once("close", () => reject(new Error(`finished before waiting on the lock:\n${stderr}`)))
        })
        assert.throws(() => readFileSync(join(directory, ".git/validation-ran")), { code: "ENOENT" })
        if (advance) {
          const writer = join(remote, "fixture-writer")
          ok(remote, "git", ["clone", remote, writer])
          ok(writer, "git", ["config", "user.name", "Other lander"])
          ok(writer, "git", ["config", "user.email", "other@example.invalid"])
          writeFileSync(join(writer, "unrelated.txt"), "another land\n")
          ok(writer, "git", ["add", "unrelated.txt"])
          ok(writer, "git", ["commit", "-m", "unrelated land"])
          ok(writer, "git", ["push", "origin", "main"])
          // Observing main is the caller's action too; it must not rewrite the checked source.
          ok(directory, vcs, vcs === "jj" ? ["git", "fetch", "--ignore-working-copy"] : ["fetch", "origin"])
        } else {
          writeFileSync(join(directory, "unchecked.txt"), "written while queued\n")
          snapshot()
        }
        rmSync(lock, { recursive: true })
        assert.equal(await closed, advance ? 1 : 0, stderr)
        // Git's private index is a tree, without commit ancestry for a receipt hash.
        const stage = advance ? "main-advanced" : vcs === "jj" ? "source-changed" : "receipt-unreadable"
        assert.match(stderr, new RegExp(`gate: incomplete, stage=${stage}`))
        if (advance) {
          if (vcs === "jj") assert.match(stderr, /Remote main.*ancestor/)
          assert.doesNotMatch(stdout, /^LANDED /m)
          assert.equal(ok(remote, "git", ["show", "main:unrelated.txt"]), "another land")
          assert.equal(ok(remote, "git", ["ls-tree", "--name-only", "main", "checked.txt"]), "")
          assert.throws(() => readFileSync(join(directory, "unrelated.txt")), { code: "ENOENT" })
        } else {
          assert.equal(readFileSync(join(directory, ".git/validation-ran"), "utf8"), "yes")
          assert.notEqual(ok(remote, "git", ["rev-parse", "main"]), before)
          assert.equal(ok(remote, "git", ["show", "main:checked.txt"]), "checked")
          assert.equal(ok(remote, "git", ["show", "main:unchecked.txt"]), "written while queued")
          assert.equal(readFileSync(join(directory, "unchecked.txt"), "utf8"), "written while queued\n")
          const rows = readFileSync(join(directory, ".git/test-home/smithers-builders/reviews/land-log.jsonl"), "utf8")
            .trim().split("\n").map(JSON.parse)
          assert.ok(rows.some((row) => row.gate === "incomplete" && row.stage === stage))
          assert.match(readFileSync(inbox, "utf8"), new RegExp(`gate: incomplete, stage=${stage}`))
        }
      } finally {
        rmSync(directory, { recursive: true, force: true })
        rmSync(remote, { recursive: true, force: true })
      }
    })
  }
}

test("a concurrent commit waits for the shared lock; a land publishes only what its gate checked", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "smithers-commit-race-"))
  const remote = mkdtempSync(join(tmpdir(), "smithers-commit-race-remote-"))
  try {
    copyHygiene(directory)
    rmSync(join(directory, ".smithers/target-index.json"), { force: true })
    ok(directory, "git", ["init", "-b", "main"])
    ok(directory, "git", ["config", "user.name", "Commit test"])
    ok(directory, "git", ["config", "user.email", "test@example.com"])
    ok(directory, "git", ["add", "."])
    ok(directory, "git", ["commit", "-m", "initial"])
    ok(remote, "git", ["init", "--bare", "-b", "main"])
    ok(directory, "git", ["remote", "add", "origin", remote])
    ok(directory, "git", ["push", "origin", "main"])
    // `jj config set --repo` keeps the identity under the fixture's HOME, but
    // landWorkspace below runs jj in this process under the real HOME, where a
    // runner has no identity: its rebase would leave an empty committer, which
    // jj refuses to push. Both see the same identity through the environment.
    const identity = { JJ_USER: process.env.JJ_USER, JJ_EMAIL: process.env.JJ_EMAIL }
    t.after(() => {
      for (const [name, value] of Object.entries(identity)) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
    })
    process.env.JJ_USER = "Commit test"
    process.env.JJ_EMAIL = "test@example.com"
    ok(directory, "jj", ["git", "init", "--colocate"])
    ok(directory, "jj", ["config", "set", "--repo", "user.name", "Commit test"])
    ok(directory, "jj", ["config", "set", "--repo", "user.email", "test@example.com"])
    ok(directory, "jj", ["bookmark", "track", "main@origin"])
    writeFileSync(join(directory, "reviewed.txt"), "reviewed\n")
    ok(directory, "jj", ["status"])
    const previousInbox = overrideInbox.path
    overrideInbox.path = join(remote, "inbox.md")
    writeFileSync(overrideInbox.path, "")
    t.after(() => {
      overrideInbox.path = previousInbox
    })
    const lockPath = join(remote, "main-push.lock")
    let child, closed
    await landWorkspace(directory, {
      message: "fix: what the gate checked",
      validation: "fixture",
      lockPath,
      beforePush: () =>
        new Promise((resolvePaused, reject) => {
          // Paused between the gate and the push: a checkpoint with a protected edit arrives.
          mkdirSync(join(directory, ".smithers/flows/land"), { recursive: true })
          writeFileSync(join(directory, ".smithers/flows/land/late.mjs"), "export const late = 1\n")
          child = spawn(process.execPath, [script, "--message", "chore: a late checkpoint"], {
            cwd: directory,
            env: {
              ...process.env,
              SMITHERS_LAND_LOCK: lockPath,
              HOME: join(directory, ".git/test-home"),
              PATH: `${join(directory, ".git/test-bin")}:${process.env.PATH}`
            }
          })
          closed = new Promise((resolveClosed) => child.once("close", resolveClosed))
          child.stdout.resume()
          child.stderr.on("data", (chunk) => {
            if (String(chunk).includes("WAITING landing queue")) resolvePaused()
          })
          child.once("close", (status) =>
            reject(new Error(`the checkpoint finished before the land released the lock: ${status}`)))
        })
    })
    assert.equal(ok(remote, "git", ["log", "main", "-1", "--format=%s"]).split("\n")[0], "fix: what the gate checked")
    assert.equal(ok(remote, "git", ["log", "main", "-1", "--format=%ce"]), "test@example.com")
    assert.match(ok(remote, "git", ["show", "main:reviewed.txt"]), /reviewed/)
    assert.equal(ok(remote, "git", ["ls-tree", "--name-only", "main", ".smithers/flows/land/late.mjs"]), "")
    assert.equal(await closed, 0)
    assert.equal(ok(remote, "git", ["ls-tree", "--name-only", "main", ".smithers/flows/land/late.mjs"]), "")
  } finally {
    rmSync(directory, { recursive: true, force: true })
    rmSync(remote, { recursive: true, force: true })
  }
})

test("git: credential store refuses before tests, gates and push", () => {
  const directory = mkdtempSync(join(tmpdir(), "smithers-credential-refusal-"))
  try {
    copyHygiene(directory)
    ok(directory, "git", ["init", "-b", "main"])
    const home = join(directory, ".git/test-home")
    mkdirSync(join(home, ".config/issue-claim"), { recursive: true })
    const result = command(directory, process.execPath, [script, "--push", "--test", "touch attempted"])
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /isolated home/)
    assert.throws(() => readFileSync(join(directory, "attempted")))
    assert.doesNotMatch(result.stdout, /^LANDED /m)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("jj: refused affected gate after unsnapshotted fix instructs caller to snapshot and rerun (#4463)", () => {
  const directory = mkdtempSync(join(tmpdir(), "smithers-commit-unsnapshotted-refusal-"))
  const remote = join(directory, ".git/fixture-remote")
  try {
    ok(directory, "jj", ["git", "init", "."])
    ok(directory, "jj", ["config", "set", "--repo", "user.name", "Commit test"])
    ok(directory, "jj", ["config", "set", "--repo", "user.email", "test@example.com"])
    copyHygiene(directory)
    mkdirSync(join(directory, "pkg"), { recursive: true })
    writeFileSync(join(directory, "pkg/state.txt"), "ok\n")
    writeFileSync(
      join(directory, "pkg/PACKAGE.ts"),
      `import { Smithers as S } from "@smthrs/targets"
export const Package = S.Package({ targets: {
  unit: S.Shell.Test({ shell: "true", sandbox: "none", data: [S.file("//pkg/state.txt")] }),
} })
`
    )
    ok(directory, "smthrs", ["target", "//:targetIndex", "--fix"])
    ok(directory, "jj", ["commit", "-m", "initial"])
    ok(directory, "jj", ["bookmark", "set", "main", "-r", "@-"])
    ok(directory, "jj", ["git", "clone", directory, remote])
    ok(directory, "jj", ["git", "remote", "add", "origin", remote])
    ok(directory, "jj", ["git", "fetch"])
    ok(directory, "jj", ["bookmark", "track", "main@origin"])
    // Snapshot a broken edit, then fix it in the working tree without running jj.
    writeFileSync(join(directory, "pkg/state.txt"), "broken\n")
    ok(directory, "jj", ["status"])
    writeFileSync(join(directory, "pkg/state.txt"), "fixed\n")
    const fakeBox = join(directory, ".git/test-bin/fake-cfbox")
    writeFileSync(
      fakeBox,
      `#!${process.execPath}
const fs = require("node:fs")
const path = require("node:path")
const args = process.argv.slice(2)
const source = args.find((arg) => !arg.startsWith("-") && fs.existsSync(path.join(arg, "pkg/state.txt")))
const state = fs.readFileSync(path.join(source, "pkg/state.txt"), "utf8").trim()
const payload = { targets: { results: [{ label: "//pkg:unit", status: state === "broken" ? "failed" : "ran" }] } }
const line = "SMITHERS_AFFECTED " + Buffer.from(JSON.stringify(payload)).toString("base64") + "\\n"
process.stdout.write(args[0] === "parallel" ? "[1] " + line + "cfbox: [1] exit 0; command ok\\n" : line)
`,
      { mode: 0o755 }
    )
    const before = ok(remote, "jj", ["log", "-r", "main", "--no-graph", "-T", "commit_id"])
    const refused = command(directory, process.execPath, [script, "--push", "--no-test", "regression"], {
      SMITHERS_CFBOX: fakeBox
    })
    assert.notEqual(refused.status, 0, refused.stdout + refused.stderr)
    assert.match(refused.stderr, /NOT LANDED:/)
    assert.match(refused.stderr, /checked the last snapshotted jj commit/)
    assert.match(refused.stderr, /jj status/)
    assert.equal(ok(remote, "jj", ["log", "-r", "main", "--no-graph", "-T", "commit_id"]), before)
    // After snapshotting the saved fix, commit --push passes the affected gate and lands.
    ok(directory, "jj", ["status"])
    const fixed = command(directory, process.execPath, [script, "--push", "--no-test", "regression"], {
      SMITHERS_CFBOX: fakeBox
    })
    assert.equal(fixed.status, 0, fixed.stdout + fixed.stderr)
    assert.match(fixed.stdout, /^LANDED [a-f0-9]{40}$/m)
    const after = ok(remote, "jj", ["log", "-r", "main", "--no-graph", "-T", "commit_id"])
    assert.notEqual(after, before)
    assert.equal(ok(remote, "jj", ["file", "show", "-r", "main", "pkg/state.txt"]), "fixed")
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test("commit reclaims its checkout lock after the holder is terminated", { timeout: 20_000 }, async (t) => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "commit-lease-recovery-")))
  const lock = join(tmpdir(), `smithers-commit-${createHash("sha256").update(directory).digest("hex")}.lease`)
  const ready = join(directory, "ready")
  const finish = join(directory, "finish")
  const reached = join(directory, "reached")
  mkdirSync(join(directory, ".jj"))
  const waitingCommand = `while [ ! -f "${finish}" ]; do sleep 0.05; done; exit 9`
  const holder = spawn(process.execPath, [script, "--test", `touch "${ready}"; ${waitingCommand}`], {
    cwd: directory,
    stdio: "ignore"
  })
  const exited = once(holder, "exit")
  t.after(async () => {
    if (holder.exitCode === null && holder.signalCode === null) holder.kill("SIGKILL")
    writeFileSync(finish, "")
    await exited
    for (const path of [lock, `${lock}.queue`, directory]) rmSync(path, { recursive: true, force: true })
  })
  const until = Date.now() + 5_000
  while (!existsSync(ready) && Date.now() < until && holder.exitCode === null) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.ok(existsSync(ready), "the first invocation took the lease")
  holder.kill("SIGTERM")
  await exited
  writeFileSync(finish, "")
  const second = spawnSync(process.execPath, [script, "--test", `touch "${reached}"; exit 9`], {
    cwd: directory,
    encoding: "utf8",
    timeout: 10_000
  })
  assert.equal(second.status, 1, second.stderr)
  assert.match(second.stderr, /Test command failed/)
  assert.ok(existsSync(reached), "the successor reached validation after the dead owner")
})
