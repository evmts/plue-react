// Opt-in diagnostic for an empty Cloudflare sandbox. No checkout or environment from the host.
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { isAbsolute, join } from "node:path"
import { fileURLToPath } from "node:url"

const job = "smithers-wevm.yml:diagnostic"
const workflow = ".github/workflows/smithers-wevm.yml"
const reviewed = [
  ".github/workflows/pull-request.yml",
  ".github/workflows/verify.yml",
  ".github/actions/install-dependencies/action.yml"
]
export const cases = {
  incur: {
    revision: "277215b4211daa2ad88aec179ea164b380e1a256",
    files: [
      "64e1a66f0932c9eedf7602179f8417e7b0d950a7",
      // Only Windows setup and action pins outside the test command changed.
      [
        "70a346bbe654f406de6467b331e468d9978e3626",
        "04c6581b664a5b1940e721ae96de89c31233148d",
        "ad8ca59dfb8524619e7124b81e7fd25b506b95e5"
      ],
      "1584f231ec4e2dd1fef8d7338fbd750228c5b1bd"
    ],
    check: "pnpm run test --bail=1 --coverage",
    source: "verify.yml:test"
  },
  viem: {
    revision: "ca54d52d80d9e320063dfc60d693a91d8f73664d",
    files: [
      "8a8e90915fb3aec214fb14145899989d5a7bf6a4",
      // Tempo's hardfork matrix changed independently of vectors.
      ["9370a1859f7f82e17f9bca132220a157e41d3fe8", "8ca424723f1b26ac5bcbddd8f11811099c157559"],
      "014641f6a5af52877bbe098f425445e8c0f44e63"
    ],
    // The earlier action pins changed together. Do not allow mixed workflow versions.
    earlierFiles: [
      "b822f09bd6cfa44f22e89915a4971e9c30dc22d1",
      "5b0c938748492d58712be35cdb86d9d48e35ef21",
      "b1ced0ea327e2f1b104f58e3131a4e0f4b568844"
    ],
    check: "pnpm vectors",
    source: "verify.yml:vectors"
  }
}

function requireThat(condition, reason) {
  if (!condition) throw new Error(reason)
}

function run(cwd, env, exe, args, input) {
  const result = spawnSync(exe, args, { cwd, env, input, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 })
  // Never return a program's raw output on failure.
  requireThat(
    result.status === 0,
    `${exe === "git" ? "git " + args[0] : exe} failed (${result.status ?? "interrupted"})`
  )
  return result.stdout.trimEnd()
}

const git = (ctx, args, input) => run(ctx.root, ctx.env, "git", args, input)
const fetch = (ctx, url, sha, depth) =>
  git(ctx, ["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--depth=" + depth, url, sha])

// A Git link alone does not include the submodule's files. Materialize the pinned trees in
// the scratch index, including any nested links. Reject alternate transports and ambiguous URLs.
export function moduleURL(url) {
  url = url.replace(/^(?:git@github\.com:|ssh:\/\/git@github\.com\/)/, "https://github.com/")
  requireThat(/^https:\/\/github\.com\/[\w-]+\/[\w-][\w.-]*$/.test(url), "Submodule requires review")
  return url
}

function expand(ctx, commit, prefix, depth, pins) {
  const links = git(ctx, ["ls-tree", "-rz", commit]).split("\0").filter((x) => x.startsWith("160000 "))
  if (!links.length) return
  requireThat(depth < 8, "Excessive submodule nesting")
  const config = git(ctx, [
    "config",
    "--blob",
    commit + ":.gitmodules",
    "-z",
    "--get-regexp",
    "^submodule\\..*\\.path$"
  ])
  for (const line of links) {
    const [, sha, path] = /^160000 commit ([a-f0-9]{40})\t(.+)$/.exec(line) ?? []
    requireThat(path && path.split("/").every((p) => /^[\w-][\w.-]*$/.test(p)), "Submodule path requires review")
    const keys = config.split("\0").filter((pair) => pair.endsWith("\n" + path))
    requireThat(keys.length === 1, "Missing or ambiguous submodule mapping")
    const key = keys[0].split("\n")[0].slice(0, -4) + "url"
    const url = moduleURL(git(ctx, ["config", "--blob", commit + ":.gitmodules", "--get-all", key]))
    if (!pins.has(sha)) {
      fetch(ctx, url, sha, 1)
      pins.add(sha)
    }
    git(ctx, ["update-index", "--force-remove", "--", prefix + path])
    git(ctx, ["read-tree", "--prefix=" + prefix + path + "/", sha])
    expand(ctx, sha, prefix + path + "/", depth + 1, pins)
  }
}

export function history(ctx, spec, count) {
  const sources = git(ctx, ["rev-list", "--first-parent", "--max-count=" + (count + 1), spec.revision]).split("\n")
    .reverse()
  requireThat(sources.length === count + 1, "Missing first-parent history for warmup")
  const recipe = `name: Scoped diagnostic
on: [push]
permissions:
  contents: read
jobs:
  diagnostic:
    runs-on: ubuntu-latest
    env:
      CI: 'true'
    steps:
      - uses: actions/checkout@v7
      - run: pnpm install
      - run: ${spec.check}
`
  const oid = git(ctx, ["hash-object", "-w", "--stdin"], recipe)
  const pins = new Set()
  const ids = []
  for (const source of sources) {
    const blobs = reviewed.map((path) => git(ctx, ["rev-parse", source + ":" + path]))
    requireThat(
      [spec.files, spec.earlierFiles].some((files) =>
        files && blobs.every((blob, i) => [files[i]].flat().includes(blob))
      ),
      "Workflow drift at " + source
    )
    requireThat(!git(ctx, ["ls-tree", source, "--", workflow]), "Diagnostic workflow already exists")
    git(ctx, ["read-tree", source])
    expand(ctx, source, "", 0, pins)
    git(ctx, ["update-index", "--add", "--cacheinfo", "100644," + oid + "," + workflow])
    const tree = git(ctx, ["write-tree"])
    const parent = ids.at(-1)?.scratch
    const scratch = git(ctx, ["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", "Diagnostic for " + source])
    ids.push({ source, scratch })
  }
  git(ctx, ["read-tree", "--empty"])
  git(ctx, ["checkout", "--quiet", "--detach", ids.at(-1).scratch])
  return { ids, submoduleCommits: pins.size }
}

const elapsed = (n) => Number.isFinite(n) && n >= 0
const count = (n) => Number.isSafeInteger(n) && n >= 0
// rc.23 reports jobs only at the top level. Newer versions report each commit as well.
const complete = (entry, fallback) => {
  const jobs = entry.jobs === undefined ? fallback : entry.jobs
  return jobs?.replayed === 1 && jobs.total === 1 &&
    !entry.notReplayed?.length && !entry.runnerSteps?.length && !entry.stepsLeftOut?.length
}

// Raw reasons may contain commands, paths and network destinations. Only emit fixed labels.
function reuseDetails(entries) {
  // Prefer the two known steps over duplicates or an unrecognized label.
  const decisions = new Map()
  for (const entry of entries) {
    const key = entry?.step === job + ":1" || entry?.step === job + ":2" ? entry.step : "unknown"
    if (!decisions.has(key)) decisions.set(key, entry)
  }
  if (decisions.size > 2) decisions.delete("unknown")
  return [...decisions.values()].map((entry) => {
    const step = entry?.step === job + ":1" ? "install" : entry?.step === job + ":2" ? "check" : "unknown"
    const kept = typeof entry?.kept === "boolean" ? entry.kept : null
    const reason = typeof entry?.reason === "string" ? entry.reason : ""
    if (reason.endsWith(" gained or lost an entry")) return { step, kept, reason: "directory-changed" }
    if (reason.endsWith(" changed")) return { step, kept, reason: "input-changed" }
    if (!reason.startsWith("it opened a network connection")) return { step, kept, reason: "other" }
    return { step, kept, reason: /[ (]port 53\)/.test(reason) ? "network-port-53" : "network" }
  })
}

export function summarize(report, ids, exit = 0) {
  requireThat(
    report?.version === 1 && report.asked?.jobs?.length === 1 && report.asked.jobs[0] === job &&
      report.asked.needed?.length === 0 && complete(report),
    "Unexpected job selection"
  )
  requireThat(
    report.commits?.length === ids.length - 1 && report.firstRun?.commit === ids[0].scratch &&
      elapsed(report.firstRun.baselineMs) && elapsed(report.firstRun.normalMs) &&
      !report.stopped && !report.notReplayedCommits?.length,
    "Incomplete replay"
  )
  requireThat(count(report.mismatches) && count(report.flaky ?? 0), "Missing result counts")
  let mismatches = 0
  const rows = ids.slice(1).map(({ source, scratch }, index) => {
    const row = report.commits[index]
    requireThat(row.commit === scratch && complete(row, report.jobs), "Unexpected or incomplete replay commit")
    requireThat(Array.isArray(row.mismatches), "Missing commit mismatch counts")
    mismatches += row.mismatches.length
    const pair = { source, scratch }
    for (const mode of ["baseline", "normal"]) {
      const run = row[mode]
      const { ran, hit, failed, skipped } = run?.counts ?? {}
      requireThat(
        // If install fails the CLI counts the dependent check as skipped.
        elapsed(run?.wallMs) && [ran, hit, failed, skipped].every(count) &&
          ran + hit + failed + skipped === 2 && failed <= 1 && skipped <= failed &&
          run.ok === (failed === 0) && (mode !== "baseline" || hit === 0),
        "Incomplete check"
      )
      pair[mode] = { ok: run.ok, ms: run.wallMs, ran, hit, failed, skipped }
      if (mode === "normal" && Array.isArray(run.notReused)) {
        pair.normal.notReused = reuseDetails(run.notReused)
        const omitted = run.notReused.length - pair.normal.notReused.length
        if (omitted > 0) pair.normal.omittedDecisions = omitted
      }
    }
    return pair
  })
  requireThat(mismatches === report.mismatches, "Inconsistent mismatch counts")
  const size = (value) => {
    requireThat(value === undefined || Array.isArray(value), "Invalid warning list")
    return value?.length ?? 0
  }
  const toolDifferences = size(report.toolVersions)
  const unread = Math.max(size(report.notRead), ...report.commits.map((row) => size(row.notRead)))
  const withheld = size(report.withheld)
  const passed = toolDifferences === 0 && unread === 0 && withheld === 0 && exit === 0 &&
    rows.every((r) => r.baseline.ok && r.normal.ok) && report.mismatches === 0 && !report.flaky
  return {
    passed,
    exit,
    rows,
    mismatches: report.mismatches,
    flaky: report.flaky ?? 0,
    warmupMs: { baseline: report.firstRun.baselineMs, normal: report.firstRun.normalMs },
    toolDifferences,
    unread,
    withheld
  }
}

export function checkTools(name, root, env, execute = run) {
  const version = (exe) => execute(root, env, exe, ["--version"])
  const node = version("node")
  const pnpm = version("pnpm")
  requireThat(node === "v24.22.1", "Put Node 24.22.1 first on PATH")
  requireThat(pnpm === "12.16.1", "Use pnpm 12.16.1")
  if (name === "incur") {
    // Incur's completion tests launch login shells inside a fresh replay home.
    const message = "Set an image-wide Bash login PATH with Node 24.22.1 and pnpm 12.16.1"
    let login
    try {
      login = execute(root, env, "/bin/bash", ["-lc", "node --version && pnpm --version"])
    } catch {
      throw new Error(message)
    }
    requireThat(login === node + "\n" + pnpm, message)
  } else {
    requireThat(/^forge Version: 1\.8\.7\b/m.test(version("forge")), "Use Foundry v1.8.7")
  }
}

// When no baseline step passes Smithers can refuse the replay without a report.
// Never include untrusted child output in the failure document.
export function outcomeOf({ status, stdout }, ids) {
  const failure = { passed: false, phase: "replay", exit: status }
  if (!stdout || ![0, 1].includes(status)) {
    const reason = { 2: "usage", 3: "unsupported", 4: "failed" }[status] ?? "incomplete"
    return { ...failure, reason }
  }
  try {
    return summarize(JSON.parse(stdout), ids, status)
  } catch {
    return { ...failure, reason: "invalid-report" }
  }
}

function main([name, cli, size = "1", ...extra]) {
  requireThat(
    Object.hasOwn(cases, name) && cli && isAbsolute(cli) && ["1", "3", "10"].includes(size) && !extra.length,
    "Usage: node replay.mjs <incur|viem> /absolute/path/to/smithers-ci.mjs [1|3|10]"
  )
  requireThat(process.platform === "linux" && process.getuid() !== 0, "Use a disposable unprivileged Linux sandbox")
  requireThat(process.versions.node.startsWith("26."), "Use Node 26 for the launcher")
  const spec = cases[name]
  const root = mkdtempSync(join(tmpdir(), "wevm-replay-"))
  try {
    const home = join(root, "home")
    mkdirSync(home)
    const env = {
      HOME: home,
      PATH: process.env.PATH,
      LANG: "C.UTF-8",
      CI: "true",
      GIT_TERMINAL_PROMPT: "0",
      SMITHERS_CI_REQUIRE_JAIL: "1"
    }
    checkTools(name, root, env)
    const repo = join(root, "repo")
    mkdirSync(repo)
    const ctx = { root: repo, env: { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "https" } }
    git(ctx, ["init", "-q", "--template=", "-b", "main"])
    git(ctx, ["config", "user.name", "Smithers diagnostic"])
    git(ctx, ["config", "user.email", "diagnostic@example.invalid"])
    fetch(ctx, "https://github.com/wevm/" + name + ".git", spec.revision, Number(size) + 1)
    const { ids, submoduleCommits } = history(ctx, spec, Number(size))
    const metadata = {
      scope: "Partial diagnostic only",
      upstream: "wevm/" + name,
      job: spec.source,
      check: spec.check,
      warmup: ids[0],
      submoduleCommits
    }
    console.error(JSON.stringify({ ...metadata, ids }))
    const result = spawnSync(process.execPath, [cli, "replay", "--job", job, "--commits", size, "--json"], {
      cwd: repo,
      env,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024
    })
    const outcome = outcomeOf(result, ids)
    console.log(JSON.stringify({ ...metadata, ...outcome }))
    if (!outcome.passed) process.exitCode = result.status || 1
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// Node 20 has no import.meta.main. Direct invocations must still reach the version check.
if (
  import.meta.main ??
    (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))
) {
  main(process.argv.slice(2))
}
