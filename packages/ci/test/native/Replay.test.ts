import * as NodeServices from "@effect/platform-node/NodeServices"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import { execFileSync } from "node:child_process"
import { rmSync } from "node:fs"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import type { Failure, ReplayParts, ReplayRequest, RunReplay } from "../../src/contract/Parts.vibe"
import { type ReplayCommit, ReplayReport } from "../../src/contract/ReplayReport.vibe"
import { read } from "../../src/inventory/index.vibe"
import {
  committedWorkspace,
  generatedMark,
  type Host,
  installLabel,
  notTargets,
  own,
  run
} from "../../src/native/index.vibe"
import { DiskSpace } from "../../src/replay/Disk.vibe"
import { noPushUrl } from "../../src/replay/Environment.ts"
import { Options, type Probe, Progress } from "../../src/replay/index.vibe"
import { cannotRecord } from "../../src/replay/Reads.vibe"
import { unconfined } from "../replay/place.ts"
import {
  fakeSmthrs,
  installScript,
  linkedPlannerEnv,
  makeOwn,
  makeOwnWith,
  type Own,
  ownFiles,
  packageWithOpenTarget,
  packageWithUncached,
  smthrs
} from "./own.ts"
import { commit, git, refusedAt, repository, temporary } from "./repo.ts"

const head = (root: string): string => git(root, "rev-parse", "HEAD").trim()
import { cannotStart, noTemporaryDirectories, rows, scoreKeeping } from "./support.vibe"

const validPlan = `case " $* " in *" --plan "*) echo '{"targets":[]}'; exit 0;; esac`

const made: Array<string> = []
const keep = (root: string): string => {
  made.push(root)
  return root
}
afterAll(() => made.forEach((root) => rmSync(root, { recursive: true, force: true })))

type Parts = ReplayParts<Host>

/** The real reader, a fixed scorer, and a generator that must never be asked. */
const partsFor = (first: string): Parts => ({
  read,
  files: () => Effect.fail({ code: "invalid-document", message: "nothing may be generated", part: "generate" }),
  rows,
  score: scoreKeeping("//:c", first)
})

const said: Array<string> = []
const hostWith = (confine: { readonly confine?: () => Probe }) =>
  Layer.mergeAll(
    Layer.succeed(Options, { smthrs: [smthrs], reruns: 1, prepare: () => Effect.void, ...confine }),
    Layer.succeed(Progress, { say: (line) => Effect.sync(() => void said.push(line)) })
  )
const host = hostWith({})

const request = (root: string, extra: Partial<ReplayRequest> = {}): ReplayRequest => ({
  root,
  commits: 1,
  modes: ["normal"],
  ...extra
})

const onNodeWith =
  (chosen: typeof host) => <A, E>(work: Effect.Effect<A, E, Host | Layer.Success<typeof host>>): Promise<A> =>
    Effect.runPromise(Effect.provide(work, Layer.provideMerge(chosen, NodeServices.layer)) as Effect.Effect<A, E>)

/** On this machine as it is: where it can jail a run, the runs are jailed. */
const onNode = onNodeWith(host)

const failureOf = (attempt: Promise<unknown>): Promise<Failure> =>
  attempt.then(
    () => {
      throw new Error("the replay succeeded")
    },
    (cause: { readonly message: string }) => JSON.parse(JSON.stringify(cause)) as Failure
  )

const neverGeneric: RunReplay<Host> = () =>
  Effect.fail({ code: "invalid-document", message: "the generic replay was called", part: "replay" })

describe("replaying six real commits of a repository's own targets", () => {
  let repo: Own
  let report: ReplayReport
  const completed: Array<ReplayCommit> = []

  // This setup runs all three modes at six commits with real installs and child-process coverage.
  beforeAll(async () => {
    repo = makeOwn()
    keep(repo.root)
    report = await onNode(
      run(neverGeneric)(
        request(repo.root, { commits: 6, modes: ["normal", "fast"], settings: { scoreCutoff: 0.5, countCutoff: 0 } }),
        partsFor(repo.commits[0]!)
      ).pipe(
        Effect.updateService(Options, (options) => ({ ...options, environment: linkedPlannerEnv(process.env) })),
        Effect.provideService(Progress, {
          say: (line) => Effect.sync(() => void said.push(line)),
          completed: (pair) => Effect.sync(() => void completed.push(pair))
        })
      )
    )
  }, 2_700_000)

  const commit = (index: number) => report.commits[index]!
  const normalMismatches = (index: number) => commit(index).mismatches.filter((entry) => entry.mode === "normal")

  it("writes a report the contract decodes, oldest commit first", () => {
    expect(Schema.decodeUnknownSync(ReplayReport)(report)).toEqual(report)
    expect(report.commits.map((entry) => entry.commit)).toEqual(repo.commits)
    expect(report.commits.map((entry) => entry.changedFiles)).toEqual([1, 1, 1, 1, 1, 1])
    expect(report.speedup).toBe(report.baselineWallMs / report.normalWallMs)
  })

  it("publishes each completed pair once in report order, including failures and fast-mode results", () => {
    expect(completed.map((pair) => pair.commit)).toEqual(repo.commits)
    expect(completed).toEqual(report.commits)
  })

  it("names the repository, not the copy it ran in", () => {
    expect(report.repository).toBe(repo.root.slice(repo.root.lastIndexOf("/") + 1))
  })

  it("runs every target cold in the baseline and only what changed in normal mode", () => {
    expect(commit(0).baseline.counts).toEqual({ hit: 0, ran: 3, failed: 0, skipped: 0 })
    expect(commit(0).normal.counts).toEqual({ hit: 0, ran: 3, failed: 0, skipped: 0 })
    expect(commit(1).baseline.counts).toEqual({ hit: 0, ran: 3, failed: 0, skipped: 0 })
    expect(commit(1).normal.counts).toEqual({ hit: 2, ran: 1, failed: 0, skipped: 0 })
    // The fix restores a script the cache has seen, so nothing runs.
    expect(commit(3).baseline.counts).toEqual({ hit: 0, ran: 3, failed: 0, skipped: 0 })
    expect(commit(3).normal.counts).toEqual({ hit: 3, ran: 0, failed: 0, skipped: 0 })
  })

  it("gives a broken commit the same verdicts in both, the target behind the broken one included", () => {
    expect(commit(2).baseline).toMatchObject({ ok: false, counts: { hit: 0, ran: 1, failed: 1, skipped: 1 } })
    expect(commit(2).normal).toMatchObject({ ok: false, counts: { hit: 1, ran: 0, failed: 1, skipped: 1 } })
    expect(normalMismatches(2)).toEqual([])
  })

  it("reports a commit whose install fails as failed in every mode, and goes on", () => {
    for (const totals of [commit(4).baseline, commit(4).normal, commit(4).fast]) {
      expect(totals).toMatchObject({ ok: false, counts: { hit: 0, ran: 0, failed: 1, skipped: 0 } })
    }
    expect(commit(4).mismatches).toEqual([])
    expect(said).toContain(
      `5/6 ${
        repo.commits[4]!.slice(0, 7)
      } baseline: (install) failed: npm ci --no-audit --no-fund exited 1 in the repository root`
    )
    // The install script is no target's input, so the next commit comes back from the cache.
    expect(commit(5).baseline.counts).toEqual({ hit: 0, ran: 3, failed: 0, skipped: 0 })
    expect(commit(5).normal.counts).toEqual({ hit: 3, ran: 0, failed: 0, skipped: 0 })
  })

  it("has no mismatch between the baseline and normal mode on any commit", () => {
    expect(report.commits.flatMap((_, index) => normalMismatches(index))).toEqual([])
  })

  it("runs fast mode on what the scorer keeps", () => {
    // Every score of the first commit is low, so fast mode runs nothing there; nothing failed, so nothing differs.
    expect(commit(0).fast?.counts).toEqual({ hit: 0, ran: 0, failed: 0, skipped: 3 })
    expect(commit(0).mismatches).toEqual([])
    // Only b ran in normal mode and its score is low; a and c have no score, so they run.
    expect(commit(1).fast?.counts).toEqual({ hit: 0, ran: 2, failed: 0, skipped: 1 })
    const passed = report.commits.filter((entry) => entry.baseline.ok)
    expect(report.speedupCommits).toBe(passed.length)
    expect(report.fastWallMs).toBe(passed.reduce((total, entry) => total + (entry.fast?.wallMs ?? 0), 0))
    expect(report.selection).toBeDefined()
  })

  it("says what each run did as it goes, and why a target failed", () => {
    const short = (index: number) => repo.commits[index]!.slice(0, 7)
    expect(said).toContain(`1/6 ${short(0)} baseline`)
    expect(
      said.some((line) => /^1\/6 \w{7} baseline: 3 ran, 0 from the cache, 0 failed, 0 skipped in \d+ s$/.test(line))
    )
      .toBe(true)
    expect(said.some((line) => /^2\/6 \w{7} normal: 1 ran, 2 from the cache, 0 failed, 0 skipped in \d+ s$/.test(line)))
      .toBe(true)
    expect(said.some((line) => line.startsWith(`3/6 ${short(2)} baseline: //:a failed with exit code `))).toBe(true)
    expect(said.some((line) => line.startsWith(`3/6 ${short(2)} normal: //:a failed with exit code `))).toBe(true)
  })

  it("says which targets it replays and which CI job it leaves out", () => {
    expect(said).toContain("replaying the repository's own targets (WORKSPACE.ts): //:a //:b //:c")
    expect(report.targets).toEqual(["//:a", "//:b", "//:c"])
    expect(report.notReplayed).toEqual([{
      job: "ci.yml:docs",
      reasons: [{ feature: notTargets, detail: ".github/workflows/ci.yml: no step runs Smithers build targets" }]
    }])
  })

  it("leaves the repository as it found it", () => {
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: repo.root, encoding: "utf8" })).toBe("")
    expect(execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo.root, encoding: "utf8" }).trim()).toBe(
      repo.commits[5]
    )
  })
})

// Each test runs real processes; a loaded machine must not turn that into a failure.
describe("replaying a repository's own targets", { timeout: 300_000 }, () => {
  // These repositories bring a `smthrs` the test wrote in the temporary directory, and the test reads what a run
  // wrote there. A jailed run has a temporary directory of its own, so these run with no jail.
  const onNode = onNodeWith(hostWith({ confine: unconfined }))

  /** A `smthrs` that records the shared-cache variables it was given and its command line, then runs the real one. */
  const recordingSmthrs = () => {
    const calls = keep(temporary("calls"))
    const command = fakeSmthrs(
      `echo "url=$SMITHERS_CACHE_URL tokens=[$SMITHERS_CACHE_TOKEN][$SMITHERS_CACHE_READ_TOKEN][$SMITHERS_CACHE_WRITE_TOKEN] $*" >> ${calls}/log\nexec $real "$@"`
    )
    const all = () => execFileSync("cat", [`${calls}/log`], { encoding: "utf8" }).trim().split("\n")
    // The plan that finds what a commit installs is printed once per commit, before its runs.
    const planned = /^url=\S* tokens=\[\S*\] ci (\S+ )+--plan --format json --workspace \S+$/
    return {
      command,
      log: () => all().filter((line) => !planned.test(line)),
      plans: () => all().filter((line) => planned.test(line))
    }
  }

  /** Runs `work` with the credentials of a shared cache in this process's environment. */
  const withSecrets = async <A>(work: () => Promise<A>): Promise<A> => {
    vi.stubEnv("SMITHERS_CACHE_TOKEN", "t0")
    vi.stubEnv("SMITHERS_CACHE_READ_TOKEN", "r0")
    vi.stubEnv("SMITHERS_CACHE_WRITE_TOKEN", "w0")
    try {
      return await work()
    } finally {
      vi.unstubAllEnvs()
    }
  }

  it("hands the recorder the person chose to every run of the copy's own smthrs", async () => {
    const calls = keep(temporary("recorder"))
    const command = fakeSmthrs(`echo "with=\${SMTHRS_OBSERVE_WITH-unset} $*" >> ${calls}/log\nexec $real "$@"`)
    const runs = () =>
      execFileSync("cat", [`${calls}/log`], { encoding: "utf8" }).trim().split("\n").filter((line) =>
        !line.includes("--plan")
      )
    const root = keep(makeOwnWith(command))
    vi.stubEnv("SMTHRS_OBSERVE_WITH", "strace")
    try {
      await onNode(own(request(root), partsFor("none"), "WORKSPACE.ts"))
    } finally {
      vi.unstubAllEnvs()
    }
    expect(runs().length).toBeGreaterThan(0)
    expect(runs().filter((line) => !line.startsWith("with=strace "))).toEqual([])
  })

  it("puts the stand-ins first on the PATH of what a commit's targets start", async () => {
    const first = "first=${PATH%%:*}\n[ \"${first##*/}\" = guard ]\n"
    const root = keep(makeOwnWith(smthrs, { "a.sh": first }))
    const report = await onNode(own(request(root, { targets: ["//:a"] }), partsFor("none"), "WORKSPACE.ts"))
    expect(report.commits[0]?.baseline.counts).toEqual({ hit: 0, ran: 1, failed: 0, skipped: 0 })
    expect(report.commits[0]?.normal.counts).toEqual({ hit: 0, ran: 1, failed: 0, skipped: 0 })
  })

  it("says once when a run reports that reads cannot be recorded", async () => {
    const reporting = fakeSmthrs(
      `echo "smthrs: reads are not observed on this host: no tracer; a target that asks for it is keyed by its declared inputs" >&2\nexec $real "$@"`
    )
    const root = keep(makeOwnWith(reporting))
    said.length = 0
    await onNode(own(request(root, { commits: 2 }), partsFor("none"), "WORKSPACE.ts"))
    expect(said.filter((line) => line.startsWith("this machine cannot record"))).toEqual([cannotRecord("no tracer")])
  })

  it("names the recorder the runs' records name, and none when they name none", async () => {
    const recorder = { name: "strace", why: "SMTHRS_OBSERVE_WITH=strace asks for strace" }
    // The real run, then the record it wrote, naming a recorder as a run with a step to observe does.
    const naming = fakeSmthrs(
      [
        "\"$real\" \"$@\"",
        "status=$?",
        `[ -f "$results" ] && ${process.execPath} -e '${
          [
            "const fs = require(\"node:fs\")",
            "const record = JSON.parse(fs.readFileSync(process.argv[1], \"utf8\"))",
            "fs.writeFileSync(process.argv[1], JSON.stringify({ ...record, recorder: JSON.parse(process.argv[2]) }))"
          ].join("; ")
        }' "$results" '${JSON.stringify(recorder)}'`,
        "exit $status"
      ].join("\n")
    )
    const named = await onNode(own(request(keep(makeOwnWith(naming))), partsFor("none"), "WORKSPACE.ts"))
    expect(named.recorder).toEqual(recorder)
    expect(Schema.decodeUnknownSync(ReplayReport)(named).recorder).toEqual(recorder)
    const unnamed = await onNode(own(request(keep(makeOwnWith(smthrs))), partsFor("none"), "WORKSPACE.ts"))
    expect(unnamed.commits[0]?.normal.ok).toBe(true)
    expect(unnamed).not.toHaveProperty("recorder")
  })

  it("replays the patterns asked for, and gives the shared cache --cache names to normal mode only", async () => {
    const recording = recordingSmthrs()
    const root = keep(makeOwnWith(recording.command))
    const replay = () =>
      onNode(own(
        request(root, { jobs: 2, cache: "https://cache.example.invalid", targets: ["//:c"] }),
        partsFor("none"),
        "WORKSPACE.ts"
      ))
    const refused = await withSecrets(() => failureOf(replay()))
    expect(refused.message).toContain("anonymous shared caches only")
    const report = await replay()
    expect(report.targets).toEqual(["//:c"])
    expect(report.commits[0]?.baseline.counts).toEqual({ hit: 0, ran: 1, failed: 0, skipped: 0 })
    expect(report.commits[0]?.normal.counts).toEqual({ hit: 0, ran: 1, failed: 0, skipped: 0 })
    expect(report.mismatches).toBe(0)
    const log = recording.log()
    expect(log).toHaveLength(2)
    // No run gets a credential, so the baseline neither reads a shared cache nor stores into one. Normal mode
    // alone is told where the cache --cache names is.
    expect(log[0]).toMatch(
      /^url= tokens=\[\]\[\]\[\] ci \/\/:c --workspace \S+ --cache-dir \.flows --no-cache --results-file \S+ --ui plain --jobs 2$/
    )
    expect(log[1]).toMatch(
      /^url=https:\/\/cache\.example\.invalid tokens=\[\]\[\]\[\] ci \/\/:c --workspace \S+ --cache-dir \.flows --results-file \S+ --ui plain --jobs 2$/
    )
    expect(said).toContain("replaying the repository's own targets (WORKSPACE.ts): //:c")
  })

  it("gives a commit's install and its own smthrs what a target gets of the environment, and no remote to push to", async () => {
    const seen = keep(temporary("seen"))
    const recording = fakeSmthrs(
      [
        `env > ${seen}/smthrs`,
        `echo "$HOME|$NODE_COMPILE_CACHE|$*" >> ${seen}/compilers`,
        `git remote get-url --push origin > ${seen}/push`,
        `git remote get-url origin > ${seen}/fetch`,
        `exec $real "$@"`
      ].join("\n")
    )
    const install = `${installScript(recording)}writeFileSync(${
      JSON.stringify(`${seen}/install`)
    }, Object.keys(process.env).join("\\n"))\n`
    const root = keep(makeOwnWith(recording, { "tools/install.mjs": install }))
    git(root, "remote", "add", "origin", "https://example.invalid/acme/own.git")
    const planted = {
      AI_GATEWAY_API_KEY: "dummy-key-123",
      SMITHERS_CACHE_TOKEN: "dummy-tok-456",
      TOOL_HOME: "/opt/tool"
    }
    Object.assign(process.env, planted)
    try {
      const report = await onNode(own(request(root), partsFor("none"), "WORKSPACE.ts"))
      expect(report.commits[0]?.normal.counts).toEqual({ hit: 0, ran: 3, failed: 0, skipped: 0 })
    } finally {
      for (const name of Object.keys(planted)) delete process.env[name]
    }
    const text = (name: string): string => execFileSync("cat", [`${seen}/${name}`], { encoding: "utf8" })
    for (const name of Object.keys(planted)) {
      expect(text("install").split("\n")).not.toContain(name)
      expect(text("smthrs")).not.toContain(`${name}=`)
    }
    expect(text("install").split("\n")).toContain("PATH")
    expect(text("install").split("\n")).not.toContain("NODE_COMPILE_CACHE")
    const calls = text("compilers").trim().split("\n").map((line) => {
      const [home, cache, argv] = line.split("|")
      if (!home || !argv) throw new Error("missing smthrs invocation")
      const phase = argv.includes("--plan") ? "plan" : "run"
      expect(cache).toBe(`${home}/.cache/smithers-ci/${phase}/node-compile-cache`)
      return { home, phase }
    })
    expect(calls.some(({ phase }) => phase === "plan")).toBe(true)
    expect(new Set(calls.filter(({ phase }) => phase === "run").map(({ home }) => home)).size).toBe(2)
    expect(text("smthrs")).not.toContain("SMITHERS_CACHE_URL=")
    expect(text("fetch").trim()).toBe("https://example.invalid/acme/own.git")
    expect(text("push").trim()).toBe(noPushUrl)
  })

  it("gives no run the credentials of a shared cache the workspace declares, so it is off in every mode", async () => {
    const recording = recordingSmthrs()
    const root = keep(makeOwnWith(recording.command))
    await withSecrets(() => onNode(own(request(root, { targets: ["//:c"] }), partsFor("none"), "WORKSPACE.ts")))
    const log = [...recording.plans(), ...recording.log()]
    expect(log).toHaveLength(3)
    for (const line of log) expect(line.startsWith("url= tokens=[][][] ci //:c ")).toBe(true)
  })

  it("reads no cache in the baseline's first pass only: its reruns reuse what that pass built", async () => {
    const recording = recordingSmthrs()
    const root = keep(makeOwnWith(recording.command, { "a.sh": "exit 1\n" }))
    const report = await onNode(own(request(root, { targets: ["//:a", "//:c"] }), partsFor("none"), "WORKSPACE.ts"))
    expect(report.commits[0]?.baseline.counts).toEqual({ hit: 0, ran: 1, failed: 1, skipped: 0 })
    expect(report.commits[0]?.mismatches).toEqual([])
    const commands = recording.log().map((line) => line.slice(line.indexOf(" ci ") + 1))
    expect(commands).toHaveLength(4)
    expect(commands[0]).toMatch(/^ci \/\/:a \/\/:c --workspace \S+ --cache-dir \.flows --no-cache --results-file/)
    expect(commands[1]).toMatch(/^ci \/\/:a --workspace \S+ --cache-dir \.flows --results-file/)
    expect(commands[2]).toMatch(/^ci \/\/:a \/\/:c --workspace \S+ --cache-dir \.flows --results-file/)
    expect(commands[3]).toMatch(/^ci \/\/:a --workspace \S+ --cache-dir \.flows --results-file/)
  })

  it("names a target that runs again though its key did not change", async () => {
    const root = keep(makeOwnWith(smthrs, { "PACKAGE.ts": packageWithUncached, "u.sh": "exit 0\n" }))
    const second = commit(root, "change the docs", { "docs.sh": "# changed\nexit 0\n" })
    const report = await onNode(
      own(request(root, { commits: 2, targets: ["//..."] }), partsFor("none"), "WORKSPACE.ts")
    )
    // Nothing a target reads changed, yet the target Smithers build does not cache runs at the second commit too.
    expect(report.commits[1]?.normal.counts).toEqual({ hit: 3, ran: 1, failed: 0, skipped: 0 })
    expect(report.mismatches).toBe(0)
    expect(said).toContain(
      `2/2 ${second.slice(0, 7)} normal: 1 ran again though its key did not change: //:u`
    )
  })

  it("names to smthrs only targets the patterns select, in fast mode: what they depend on runs with them", async () => {
    const recording = recordingSmthrs()
    const root = keep(makeOwnWith(recording.command))
    // The scorer keeps a, which b depends on and no pattern selects, and judges b safe to skip.
    const parts = { ...partsFor("none"), score: scoreKeeping("//:a", "none") }
    const asked = request(root, { modes: ["fast"], targets: ["//:b"], settings: { scoreCutoff: 0.5, countCutoff: 0 } })
    const report = await onNode(own(asked, parts, "WORKSPACE.ts"))
    expect(report.commits[0]?.normal.counts).toEqual({ hit: 0, ran: 2, failed: 0, skipped: 0 })
    // Only b was judged safe. Its dependency a had no selected root that needed it.
    expect(report.commits[0]?.fast?.counts).toEqual({ hit: 0, ran: 0, failed: 0, skipped: 1 })
    expect(report.commits[0]?.skipped?.map((entry) => entry.label)).toEqual(["//:b"])
    // The baseline and normal mode ran; fast mode had nothing to name. The plans are the one that finds what the
    // commit installs and the one fast mode scores.
    const commands = recording.log()
    expect(commands).toHaveLength(2)
    expect(recording.plans()).toHaveLength(2)
    expect(commands.some((line) => line.includes(" ci //:a "))).toBe(false)
  })

  it("names the repository by its remote, and runs fast mode with the default settings", async () => {
    const root = keep(makeOwnWith(smthrs))
    git(root, "remote", "add", "origin", "https://example.invalid/acme/own.git")
    const report = await onNode(own(request(root, { modes: ["fast"] }), partsFor("none"), "WORKSPACE.ts"))
    expect(report.repository).toBe("acme/own")
    expect(report.commits[0]?.normal.counts).toEqual({ hit: 0, ran: 3, failed: 0, skipped: 0 })
    expect(report.commits[0]?.fast?.ok).toBe(true)
    expect(report.selection).toBeDefined()
    expect(report.mismatches).toBe(0)
  })

  it("is unsupported, with the reason, when no commit can be installed", async () => {
    const root = keep(repository({ ...ownFiles(), "tools/install.mjs": "process.exit(1)\n" }))
    const failure = await failureOf(onNode(own(request(root), partsFor("none"), "WORKSPACE.ts")))
    expect(failure).toEqual({
      code: "unsupported",
      part: "replay",
      message: refusedAt(
        head(root).slice(0, 7),
        "(install)",
        "npm ci --no-audit --no-fund exited 1 in the repository root"
      )
    })
  })

  it("is unsupported, with the reason smthrs printed, when no target passes on this machine", async () => {
    const missing = `host binary "go" is declared in S.Host({ bins }) but is not present on PATH`
    const old = fakeSmthrs(
      [
        validPlan,
        `echo '//:a  failed  1ms  ${missing}'`,
        `echo '{"ok":false,"counts":{"hit":0,"ran":0,"failed":1,"skipped":1},"results":[{"label":"//:a","status":"failed","key":"k","durationMs":1},{"label":"//:b","status":"skipped","key":"k","durationMs":0}]}' > "$results"`,
        "exit 1"
      ].join("\n")
    )
    const root = keep(makeOwnWith(old))
    const failure = await failureOf(onNode(own(request(root), partsFor("none"), "WORKSPACE.ts")))
    expect(failure).toEqual({
      code: "unsupported",
      part: "replay",
      message: refusedAt(head(root).slice(0, 7), "//:a", missing)
    })
  })

  it("replays just the test roots of a native test command across a mixed package", async () => {
    const workflow = ownFiles()[".github/workflows/ci.yml"]!.replace(
      "ci '//:a' '//:b' '//:c'",
      "test '//...' --include-exclusive"
    )
    const root = keep(
      makeOwnWith(smthrs, { ".github/workflows/ci.yml": workflow, "PACKAGE.ts": packageWithOpenTarget })
    )
    const result = await onNode(own(request(root), partsFor("none"), "WORKSPACE.ts"))
    expect(result.commits[0]?.baseline.counts.ran).toBe(1)
    expect(result.commits[0]?.normal.counts.ran).toBe(1)
    expect(result.mismatches).toBe(0)
  })

  it.each([
    { flag: "--unknown-option", program: "true", reason: "cannot reproduce" },
    { flag: "--include-exclusive", program: "true", reason: "no target selection plan" },
    { flag: "--include-exclusive", program: "empty", reason: "selected no targets" },
    { flag: "--include-exclusive", program: "uninstalled", reason: "exited" }
  ])("reports a native selector that cannot be resolved ($reason)", async ({ flag, program, reason }) => {
    const workflow = ownFiles()[".github/workflows/ci.yml"]!.replace("ci '//:a' '//:b' '//:c'", `test '//...' ${flag}`)
    const empty = fakeSmthrs(`echo '{"verb":"test","pattern":"//...","roots":[],"targets":[]}'`)
    const root = keep(makeOwnWith(program === "empty" ? empty : "true", {
      ".github/workflows/ci.yml": workflow,
      ...(program === "uninstalled" ? { "tools/install.mjs": "process.exit(1)" } : {})
    }))
    const failure = await failureOf(onNode(own(request(root), partsFor("none"), "WORKSPACE.ts")))
    expect(failure.message).toContain(reason)
  })

  it("plans repeated selectors once per checkout and still verifies the combined actions", async () => {
    const calls = keep(temporary("selectors"))
    const planner = fakeSmthrs([
      "case \" $* \" in *\" --plan \"*)",
      `  echo "$(git rev-parse HEAD) $SMITHERS_CI_RECEIPT $*" >> ${calls}/plans`,
      `  echo '{"roots":["//:a"],"targets":[{"label":"//:a","key":"k"}]}'`,
      "  exit 0;; esac",
      `echo '{"ok":true,"counts":{"hit":0,"ran":1,"failed":0,"skipped":0},"results":[{"label":"//:a","status":"ran","key":"k","durationMs":1}]}' > "$results"`
    ].join("\n"))
    const workflow = `on: [push]
jobs:
  checks:
    runs-on: ubuntu-latest
    strategy:
      matrix:
        node: [22, 24, 26]
    steps:
      - run: smthrs test //:a
      - run: smthrs test //:a --include-exclusive
      - run: smthrs build //:a
      - run: smthrs ci //:a
`
    const root = keep(makeOwnWith(planner, { ".github/workflows/ci.yml": workflow }))
    commit(root, "change a", { "a.sh": "# changed\nexit 0\n" })
    const result = await onNode(own(request(root, { commits: 2 }), partsFor("none"), "WORKSPACE.ts"))
    expect(result.commits).toHaveLength(2)
    expect(result.mismatches).toBe(0)
    const plans = execFileSync("cat", [`${calls}/plans`], { encoding: "utf8" }).trim().split("\n")
      .map((line) => line.split(" --plan")[0])
    // Per commit, four distinct requests, the combined replay and install discovery.
    const expected = ["test //:a", "test //:a --include-exclusive", "build //:a", "ci //:a", "ci //:a", "ci //:a"]
    expect(plans).toHaveLength(2 * expected.length)
    for (const { commit } of result.commits) {
      const named = expected.map((args, i) =>
        `${commit} ${i === expected.length - 1 ? "replay-inputs" : "replay-actions"} ${args}`
      )
      expect(plans.filter((line) => line?.startsWith(commit))).toEqual(named)
    }
  })

  it.each(["other action", "extra action"])("refuses a combined plan with an %s", async (difference) => {
    const workflow = ownFiles()[".github/workflows/ci.yml"]!.replace("ci '//:a' '//:b' '//:c'", "build '//...'")
    const requested = { roots: ["//:a"], targets: [{ label: "//:a", key: "build" }] }
    const combined = {
      roots: requested.roots,
      targets: difference === "other action"
        ? [{ label: "//:a", keyPreview: "lint" }]
        : [{ label: "//:a", keyPreview: "build" }, { label: "//:extra", keyPreview: "extra" }]
    }
    const planner = fakeSmthrs(
      `case "$1" in build) echo '${JSON.stringify(requested)}';; ci) echo '${JSON.stringify(combined)}';; esac`
    )
    const root = keep(makeOwnWith(planner, { ".github/workflows/ci.yml": workflow }))
    const failure = await failureOf(onNode(own(request(root), partsFor("none"), "WORKSPACE.ts")))
    expect(failure.message).toContain("CI verbs select different actions")
  })

  it("is unsupported when the patterns select no target", async () => {
    const none = fakeSmthrs(
      `${validPlan}\necho '{"ok":true,"counts":{"hit":0,"ran":0,"failed":0,"skipped":0},"results":[]}' > "$results"`
    )
    const root = keep(makeOwnWith(none))
    const failure = await failureOf(onNode(own(request(root), partsFor("none"), "WORKSPACE.ts")))
    expect(failure.code).toBe("unsupported")
    expect(failure.message).toContain("the patterns selected nothing that ran")
  })

  it("is unsupported, with what smthrs printed, when it writes no run record at any commit", async () => {
    const root = keep(
      makeOwnWith(fakeSmthrs(`${validPlan}\necho "code: no_package"; echo "message: no package at //:c"; exit 1`))
    )
    const failure = await failureOf(onNode(own(request(root), partsFor("none"), "WORKSPACE.ts")))
    expect(failure).toEqual({
      code: "unsupported",
      part: "replay",
      message: refusedAt(head(root).slice(0, 7), "(smthrs)", "no package at //:c")
    })
  })

  it("counts a nonzero native command with a passing record as a failure", async () => {
    const record = {
      ok: true,
      counts: { hit: 0, ran: 1, failed: 0, skipped: 0 },
      results: [{ label: "//:a", status: "ran", key: "a", durationMs: 1 }]
    }
    const command = fakeSmthrs(`${validPlan}\necho '${JSON.stringify(record)}' > "$results"\nexit 19`)
    const root = keep(makeOwnWith(command))
    const failure = await failureOf(onNode(own(request(root), partsFor("none"), "WORKSPACE.ts")))
    expect(failure.message).toContain("smthrs ci exited 19")
  })

  it("counts a run record that is not one as no run record", async () => {
    const root = keep(makeOwnWith(fakeSmthrs(`${validPlan}\necho '{"ok":' > "$results"`)))
    const failure = await failureOf(onNode(own(request(root), partsFor("none"), "WORKSPACE.ts")))
    expect(failure.code).toBe("unsupported")
    expect(failure.message).toContain("  step     (smthrs)\n  error    smthrs ci wrote no run record")
  })

  it("reports a commit smthrs cannot plan as failed in both modes, and goes on", async () => {
    // The first commit has the install and no workspace yet; the second adds the workspace and its targets.
    const { "WORKSPACE.ts": workspaceText, "PACKAGE.ts": packageText, ...before } = ownFiles()
    const root = keep(repository(before))
    commit(root, "add the workspace", { "WORKSPACE.ts": workspaceText ?? "", "PACKAGE.ts": packageText ?? "" })
    const report = await onNode(own(request(root, { commits: 2 }), partsFor("none"), "WORKSPACE.ts"))
    for (const totals of [report.commits[0]?.baseline, report.commits[0]?.normal]) {
      expect(totals).toMatchObject({ ok: false, counts: { hit: 0, ran: 0, failed: 1, skipped: 0 } })
    }
    expect(report.commits[1]?.baseline.counts).toEqual({ hit: 0, ran: 3, failed: 0, skipped: 0 })
    expect(report.commits[1]?.normal.counts).toEqual({ hit: 0, ran: 3, failed: 0, skipped: 0 })
    expect(report.mismatches).toBe(0)
    expect(said.some((line) => /^1\/2 \w{7} baseline: \(install\) failed: smthrs ci --plan exited/.test(line))).toBe(
      true
    )
  })

  it.each([
    ["exit 37", "exited 37"],
    ["exec sleep 60", "past the limit"]
  ])("fails native preparation if the planner runs %s", async (body, diagnostic) => {
    const root = keep(makeOwnWith(fakeSmthrs(body)))
    const work = own(request(root), partsFor("none"), "WORKSPACE.ts").pipe(Effect.provideService(Options, {
      smthrs: [smthrs],
      reruns: 0,
      prepare: () => Effect.void,
      confine: unconfined,
      stepTimeout: "20 seconds"
    }))
    const failure = await failureOf(onNode(work))
    expect(failure.message).toContain("smthrs ci --plan")
    expect(failure.message).toContain(diagnostic)
  })

  it("fails preparation when smthrs prints an undecodable install plan", async () => {
    const noPlan = fakeSmthrs(`case "$*" in *--plan*) echo "no plan here"; exit 0;; esac\nexec $real "$@"`)
    const root = keep(makeOwnWith(noPlan))
    const failure = await failureOf(onNode(own(request(root, { modes: ["fast"] }), partsFor("none"), "WORKSPACE.ts")))
    expect(failure.code).toBe("unsupported")
    expect(failure.message).toContain("smthrs ci --plan printed no plan: no plan here")
  })

  it("uses the historical patterns when a post-trial selection plan cannot be read", async () => {
    const results = ["//:a", "//:b", "//:c"].map((label) => ({ label, status: "ran", key: label, durationMs: 1 }))
    const counted = { ok: true, counts: { ran: 3, hit: 0, failed: 0, skipped: 0 }, results }
    const trial = {
      ok: false,
      counts: { ...counted.counts, ran: 2, failed: 1 },
      results: [...results.slice(0, 2), { ...results[2], status: "failed", error: "unavailable" }]
    }
    const launcher = fakeSmthrs([
      "case \"$PWD\" in */trial/*) trial=1;; *) trial=0;; esac",
      "case \" $* \" in *\" --plan \"*)",
      `if [ "$trial" = 1 ]; then echo '{"targets":[]}'; else echo 'invalid selection plan'; fi`,
      "exit 0;; esac",
      `if [ "$trial" = 1 ]; then echo '${JSON.stringify(trial)}'; else`,
      "  case \" $* \" in *\" //:a //:b //:c \"*) ;; *) exit 43;; esac",
      `  echo '${JSON.stringify(counted)}'; fi > "$results"`
    ].join("\n"))
    const root = keep(makeOwnWith(launcher))
    const result = await onNode(own(request(root, { trial: true, reruns: 0 }), partsFor("none"), "WORKSPACE.ts"))
    expect(result.notReplayed?.some((entry) => entry.job === "//:c")).toBe(true)
    expect(result.commits[0]?.baseline.counts.ran).toBe(3)
    expect(result.commits[0]?.normal.counts.ran).toBe(3)
  })

  it("reports a malformed fast-mode plan after successful install planning", async () => {
    const seen = keep(temporary("plan-count"))
    const noFastPlan = fakeSmthrs([
      "case \" $* \" in *\" --plan \"*)",
      `if [ -f "${seen}/planned" ]; then`,
      "  [ \"$SMITHERS_CI_RECEIPT\" = replay-plan ] || exit 42",
      "  echo \"invalid second plan\"",
      "else",
      "  [ \"$SMITHERS_CI_RECEIPT\" = replay-inputs ] || exit 43",
      `  touch "${seen}/planned"`,
      `  echo '{"targets":[]}'`,
      "fi",
      "exit 0;; esac",
      `echo '{"ok":true,"counts":{"ran":1,"hit":0,"failed":0,"skipped":0},"results":[{"label":"//:a","status":"ran","key":"a","durationMs":1}]}' > "$results"`
    ].join("\n"))
    const root = keep(makeOwnWith(noFastPlan))
    const failure = await failureOf(onNode(own(request(root, { modes: ["fast"] }), partsFor("none"), "WORKSPACE.ts")))
    expect(failure).toMatchObject({
      code: "command-failed",
      message: "smthrs ci --plan printed no plan: invalid second plan"
    })
  })

  it.each([1, 2])("preserves completed measurements when the disk fills during commit %i", async (stopAt) => {
    const root = keep(
      makeOwnWith(
        fakeSmthrs(
          `${validPlan}\necho '{"ok":true,"counts":{"ran":1,"hit":0,"failed":0,"skipped":0},"results":[{"label":"//:a","status":"ran","key":"a","durationMs":1}]}' > "$results"`
        )
      )
    )
    const first = head(root)
    commit(root, "next", { "notes.txt": "next" })
    let full = false
    const completed: Array<ReplayCommit> = []
    const progress = {
      completed: (pair: ReplayCommit) => Effect.sync(() => void completed.push(pair)),
      say: (line: string) => {
        if (!line.startsWith(`${stopAt}/2 `) || !line.endsWith(" baseline")) return Effect.void
        return Effect.flatMap(
          Effect.sync(() => {
            full = true
          }),
          () => Effect.never
        )
      }
    }
    const run = onNode(
      own(request(root, { commits: 2 }), partsFor("none"), "WORKSPACE.ts").pipe(
        Effect.provideService(Options, {
          smthrs: [smthrs],
          reruns: 0,
          prepare: () => Effect.void,
          confine: unconfined,
          diskTick: "10 millis"
        }),
        Effect.provideService(Progress, progress),
        Effect.provideService(DiskSpace, {
          space: () => Effect.sync(() => ({ total: 100_000_000_000, free: full ? 0 : 90_000_000_000 })),
          held: () => Effect.succeed(42)
        })
      )
    )
    if (stopAt === 1) {
      expect((await failureOf(run)).message).toContain("the replay stopped before the disk filled")
      expect(completed).toEqual([])
      return
    }
    const report = await run
    expect(report.stopped).toContain("the replay stopped before the disk filled")
    expect(report.commits.map((row) => row.commit)).toEqual([first])
    expect(completed).toEqual(report.commits)
    expect(report.speedupCommits).toBe(1)
    expect(report.diskHeldBytes).toBe(42)
  })

  it("starts cold when the warm parent's target selection is unsupported", async () => {
    const files = ownFiles()
    const ci = ".github/workflows/ci.yml"
    const root = keep(
      repository({ ...files, [ci]: files[ci]!.replace("smthrs ci", "smthrs --workspace elsewhere ci") })
    )
    commit(root, "restore CI selection", { [ci]: files[ci]! })
    const report = await onNode(own(request(root, { warm: true }), partsFor("none"), "WORKSPACE.ts"))
    expect(report.cold).toBeDefined()
    expect(report.firstRun).toBeUndefined()
    expect(report.commits[0]?.normal.ok).toBe(true)
  })

  it("checks free space before cloning or installing", async () => {
    const work = own(request(keep(temporary("empty"))), partsFor("none"), "WORKSPACE.ts")
    const failed = await failureOf(onNode(Effect.provideService(work, DiskSpace, {
      space: () => Effect.succeed({ total: 100_000_000_000, free: 0 }),
      held: () => Effect.succeed(0)
    })))
    expect(failed.message).toContain("the replay stopped before the disk filled")
  })

  it("fails when it cannot make a directory to work in", async () => {
    const root = keep(makeOwnWith("true"))
    const failure = await failureOf(
      onNode(Effect.provide(own(request(root), partsFor("none"), "WORKSPACE.ts"), noTemporaryDirectories))
    )
    expect(failure.code).toBe("command-failed")
    expect(failure.message).toContain("could not make a directory")
  })

  it("fails with git's words on a directory that is not a repository", async () => {
    const failure = await failureOf(onNode(own(request(keep(temporary("empty"))), partsFor("none"), "WORKSPACE.ts")))
    expect(failure.code).toBe("command-failed")
    expect(failure.message).toContain("git clone failed")
  })

  it("fails when git cannot be started", async () => {
    const root = keep(makeOwnWith("true"))
    const failure = await failureOf(
      onNode(Effect.provide(own(request(root), partsFor("none"), "WORKSPACE.ts"), cannotStart("git")))
    )
    expect(failure.code).toBe("command-failed")
    expect(failure.message).toContain("could not run git")
  })
})

describe("the replay part for any repository", { timeout: 120_000 }, () => {
  const generic: RunReplay<Host> = (given) =>
    Effect.succeed({
      version: 1,
      repository: `generic ${given.commits}`,
      commits: [],
      baselineWallMs: 0,
      normalWallMs: 0,
      speedup: 0,
      mismatches: 0
    })

  it("finds the workspace file an owner committed", async () => {
    expect(await onNode(committedWorkspace(keep(makeOwnWith("true"))))).toBe("WORKSPACE.ts")
    const { "WORKSPACE.ts": text, ...rest } = ownFiles()
    expect(await onNode(committedWorkspace(keep(repository({ ...rest, ".smithers/WORKSPACE.ts": text ?? "" })))))
      .toBe(".smithers/WORKSPACE.ts")
  })

  it("sends a repository without one, or with a generated one, to the generic replay", async () => {
    const plain = keep(repository({ "README.md": "plain\n" }))
    const converted = keep(repository({ ".smithers/WORKSPACE.ts": `${generatedMark} Do not edit.\n` }))
    const uncommitted = keep(repository({ "README.md": "plain\n" }))
    execFileSync("cp", [`${keep(makeOwnWith("true"))}/WORKSPACE.ts`, `${uncommitted}/WORKSPACE.ts`])
    // A workspace file no commit holds does not count: a replay runs commits.
    for (const root of [plain, converted, uncommitted, keep(temporary("empty"))]) {
      expect(await onNode(committedWorkspace(root))).toBeUndefined()
      expect((await onNode(run(generic)(request(root, { commits: 4 }), partsFor("none")))).repository).toBe("generic 4")
    }
  })

  it("refuses an imported matrix variant when the commit has its own workspace", async () => {
    const root = keep(makeOwnWith("true"))
    const selection = request(root, { only: ["ci.yml:test"], variant: { node: "22" } })
    expect(await failureOf(onNode(run(neverGeneric)(selection, partsFor("none"))))).toEqual({
      code: "unsupported",
      part: "replay",
      message: "--variant requires imported CI jobs. This commit has its own workspace."
    })
  })

  it("refuses patterns for a repository that has no workspace of its own", async () => {
    const plain = keep(repository({ "README.md": "plain\n" }))
    const failure = await failureOf(onNode(run(generic)(request(plain, { targets: ["//:a"] }), partsFor("none"))))
    expect(failure).toEqual({
      code: "unsupported",
      part: "replay",
      message:
        "--targets names Smithers build patterns, and this repository has no Smithers workspace of its own (.smithers/WORKSPACE.ts or WORKSPACE.ts)"
    })
  })

  it("sends every repository to the generic replay when git cannot be started", async () => {
    const root = keep(makeOwnWith("true"))
    expect(await onNode(Effect.provide(committedWorkspace(root), cannotStart("git")))).toBeUndefined()
  })

  it("marks the result of a failed install with a label no target has", () => {
    expect(installLabel.startsWith("//")).toBe(false)
  })
})
