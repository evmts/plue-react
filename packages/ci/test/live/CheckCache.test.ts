import * as Effect from "effect/Effect"
import { globSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, it, vi } from "vitest"
import { decodeLocalReport } from "../../src/cli/LocalReport.ts"
import { checkWith } from "../../src/live/Check.vibe"
import * as Processes from "../../src/live/Progress.vibe"
import { makeOwnWith } from "../native/own.ts"
import { git, temporary } from "../native/repo.ts"

const stats = {
  unavailable: false,
  retries: 0,
  localHits: 0,
  remoteHits: 1,
  published: 0,
  misses: 0,
  uploaded: 0,
  downloaded: 780,
  remoteMs: 7
}
const success = {
  ok: true,
  counts: { hit: 1, ran: 0, failed: 0, skipped: 0 },
  results: [{ label: "//:a", status: "hit", key: "k", durationMs: 1 }],
  selected: ["//:a"]
}

const observe = async (
  root: string,
  env: Record<string, string>,
  args: Array<string>,
  receipt: unknown
) => {
  const captures: Array<ReadonlyArray<string>> = []
  const monitors: Array<{
    args: ReadonlyArray<string>
    env: Readonly<Record<string, string | undefined>>
    payload: string | undefined
  }> = []
  const runner: Parameters<typeof checkWith>[0] = {
    capture: (exe, command, cwd, childEnv) => {
      if (exe === "git") return Processes.capture(exe, command, cwd, childEnv)
      captures.push(command)
      return Effect.succeed(JSON.stringify({ targets: [{ label: "//:a" }] }))
    },
    monitor: (_, command, _cwd, childEnv, _notify, _risk, _progress, payload) =>
      Effect.sync(() => {
        monitors.push({ args: command, env: childEnv, payload: payload?.() })
        writeFileSync(command[command.indexOf("--results-file") + 1]!, JSON.stringify(receipt))
        return 0
      })
  }
  const code = await checkWith(runner, args, root, { PATH: process.env.PATH, ...env })
  expect(monitors).toHaveLength(1)
  return { code, captures, ...monitors[0]! }
}

it("uses the GitHub origin only for an eligible local check and reports peer operations", async () => {
  const root = makeOwnWith("true")
  const output = vi.spyOn(console, "log").mockImplementation(() => undefined)
  const errors = vi.spyOn(console, "error").mockImplementation(() => undefined)
  try {
    git(root, "config", "--local", "remote.origin.url", "ssh://git@github.com/Team/Example.git")
    const config = join(root, ".git", "config-home")
    const args = ["--base", "HEAD", "--json"]
    const login = await observe(root, { XDG_CONFIG_HOME: config }, args, { ...success, peerCache: stats })
    expect(login.code).toBe(0)
    expect(login.captures).toEqual([])
    expect(login.env).toMatchObject({
      SMITHERS_CACHE_LOGIN: "team/example",
      XDG_CONFIG_HOME: config,
      SMITHERS_CI_RECEIPT: "selection"
    })
    expect(login.payload).toBeUndefined()
    expect(JSON.parse(output.mock.calls[0]![0])).toMatchObject({ peerCache: stats, ok: true })
    expect(errors.mock.calls.flat().join(" ")).toContain("1 remote hits")
    const defaultHome = await observe(root, {}, args, success)
    expect(defaultHome.env.SMITHERS_CACHE_LOGIN).toBe("team/example")
    expect(defaultHome.env.XDG_CONFIG_HOME).toBeUndefined()
    const explicit = await observe(
      root,
      {
        SMITHERS_CACHE_READ_TOKEN: "test-reader",
        SMITHERS_CACHE_WRITE_TOKEN: "test-writer",
        SMITHERS_CACHE_URL: "https://cache.invalid"
      },
      args,
      { ...success, peerCache: { ...stats, unavailable: true, remoteHits: 0 } }
    )
    expect(explicit.code).toBe(0)
    expect(explicit.args).toContain("--peer-cache")
    expect(JSON.parse(explicit.payload!)).toEqual({
      url: "https://cache.invalid",
      read: "test-reader",
      write: "test-writer"
    })
    expect(explicit.env.SMITHERS_CACHE_LOGIN).toBeUndefined()
    expect(JSON.stringify([explicit.args, explicit.env, output.mock.calls, errors.mock.calls])).not.toContain(
      "test-writer"
    )
    expect(errors.mock.calls.flat().join(" ")).toContain("unavailable, continued locally")
    for (
      const name of [
        "SMITHERS_CACHE_TOKEN",
        "SMITHERS_CACHE_READ_TOKEN",
        "SMITHERS_CACHE_WRITE_TOKEN",
        "SMITHERS_CACHE_DISCOVERY"
      ]
    ) {
      const disabled = await observe(root, { [name]: "0" }, args, success)
      expect(disabled.env.SMITHERS_CACHE_LOGIN).toBeUndefined()
      expect(disabled.payload).toBeUndefined()
    }
    const protectedRun = await observe(root, {}, [...args, "--stage", "agent"], success)
    expect(protectedRun.env.SMITHERS_CACHE_LOGIN).toBeUndefined()
    expect(protectedRun.payload).toBeUndefined()
    const invalid = await observe(root, {}, args, { ...success, peerCache: { ...stats, downloaded: -1 } })
    expect(invalid.code).toBe(4)
  } finally {
    output.mockRestore()
    errors.mockRestore()
    rmSync(root, { recursive: true, force: true })
  }
})

it("executes every affected check in default order when the diff exceeds the prediction budget", async () => {
  const root = makeOwnWith("true")
  const errors = vi.spyOn(console, "error").mockImplementation(() => undefined)
  try {
    for (let i = 0; i < 65; i++) writeFileSync(join(root, "new-" + i + ".ts"), "export {}\n")
    const run = await observe(root, {}, ["--predict"], success)
    expect(run.code).toBe(0)
    expect(run.captures).toHaveLength(1)
    expect(run.captures[0]).toEqual(expect.arrayContaining(["affected", "--list"]))
    expect(run.args).toEqual(expect.arrayContaining(["ci", "//:a"]))
    expect(run.env.SMITHERS_CI_PRIORITY).toBeUndefined()
    expect(errors.mock.calls.flat().join(" ")).toContain("Predictive analysis unavailable")
  } finally {
    errors.mockRestore()
    rmSync(root, { recursive: true, force: true })
  }
})

it("keeps failure and cache details and redacts the token in a detached run report", async ({ onTestFinished }) => {
  const root = makeOwnWith("true")
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const state = temporary("report")
  onTestFinished(() => rmSync(state, { recursive: true, force: true }))
  git(root, "checkout", "--detach", "--quiet")
  const commit = git(root, "rev-parse", "HEAD").trim()
  const secret = "synthetic-build-token"
  const run = await observe(root, { XDG_STATE_HOME: state, BUILD_API_TOKEN: secret }, ["--base", "HEAD"], {
    ok: false,
    counts: { hit: 0, ran: 0, failed: 1, skipped: 1 },
    results: [
      {
        label: "//:a",
        status: "failed",
        key: "build-key",
        durationMs: 12,
        exitCode: 7,
        error: "failed with " + secret,
        notReused: "source changed",
        notStored: "failed target"
      },
      { label: "//:b", status: "skipped", key: "", durationMs: 0, blockedBy: "//:a" }
    ]
  })
  expect(run.code).toBe(1)
  const files = globSync("**/report.json", { cwd: state })
  expect(files).toHaveLength(1)
  const raw = readFileSync(join(state, files[0]!), "utf8")
  expect(raw).not.toContain(secret)
  const report = decodeLocalReport(raw)
  expect(report).toBeDefined()
  expect(report).toMatchObject({
    ok: false,
    workspace: { commit, branch: null },
    targets: [
      {
        label: "//:a",
        status: "failed",
        key: "build-key",
        exitCode: 7,
        error: "failed with [withheld]",
        notReused: "source changed",
        notStored: "failed target"
      },
      { label: "//:b", status: "skipped", blockedBy: "//:a" }
    ]
  })
  expect(report?.targets[1]).not.toHaveProperty("key")
})

it("retains both concurrent check batches and preserves unreadable history", async () => {
  const root = makeOwnWith("true")
  const state = join(root, ".git", "smithers-ci")
  const file = join(state, "history.json")
  try {
    mkdirSync(state, { recursive: true })
    writeFileSync(file, JSON.stringify(Array.from({ length: 20 }, (_, i) => [{ label: String(i), status: "ran" }])))
    await Promise.all(["a", "b"].map((name) => observe(root, {}, [], {
      ...success, results: [{ ...success.results[0], label: "//:" + name }]
    })))
    const runs = JSON.parse(readFileSync(file, "utf8"))
    expect(runs).toHaveLength(20)
    expect(runs[0][0].label).toBe("2")
    expect([runs[18][0].label, runs[19][0].label].sort()).toEqual(["//:a", "//:b"])
    writeFileSync(file, "broken")
    await observe(root, {}, [], success)
    expect(readFileSync(file, "utf8")).toBe("broken")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it("keeps a failing verdict and its history when the reproduction receipt cannot be saved", async () => {
  const root = makeOwnWith("true")
  const errors = vi.spyOn(console, "error").mockImplementation(() => undefined)
  try {
    const state = join(root, ".git", "smithers-ci")
    mkdirSync(join(state, "last-failure.json"), { recursive: true })
    const run = await observe(root, {}, ["--base", "HEAD"], {
      ok: false,
      counts: { hit: 0, ran: 0, failed: 1, skipped: 0 },
      results: [{ label: "//:a", status: "failed", key: "k", durationMs: 2 }]
    })
    expect(run.code).toBe(1)
    expect(run.captures).toEqual([])
    expect(errors.mock.calls.flat().join(" ")).toContain("Could not save the local failure receipt")
    expect(JSON.parse(readFileSync(join(state, "history.json"), "utf8"))).toEqual([
      [{ label: "//:a", status: "failed", durationMs: 2 }]
    ])
  } finally {
    errors.mockRestore()
    rmSync(root, { recursive: true, force: true })
  }
})

it("never sends an empty affected selection to a worker pool", async () => {
  const root = makeOwnWith("true")
  let launches = 0
  try {
    const code = await checkWith(
      {
        capture: (exe, command, cwd, env) =>
          exe === "git" ? Processes.capture(exe, command, cwd, env) : Effect.succeed("{\"targets\":[]}"),
        monitor: () => Effect.sync(() => ++launches)
      },
      ["--base", "HEAD", "--remote", "pool"],
      root,
      { PATH: process.env.PATH }
    )
    expect(code).toBe(0)
    expect(launches).toBe(0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

it("keeps verification authoritative when live PR publishing is unavailable", async () => {
  const root = makeOwnWith("true")
  const errors = vi.spyOn(console, "error").mockImplementation(() => undefined)
  const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"))
  try {
    const run = await observe(
      root,
      {
        GITHUB_REF: "refs/pull/1/merge",
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_REPOSITORY: "invalid-repo",
        GITHUB_SHA: git(root, "rev-parse", "HEAD").trim(),
        SMITHERS_PR_TOKEN: "fixture"
      },
      ["--json"],
      success
    )
    expect(run.code).toBe(0)
    expect(run.args).toContain("--verbose")
    expect(network).not.toHaveBeenCalled()
    expect(errors.mock.calls.flat().join(" ")).toContain("could not publish")
  } finally {
    network.mockRestore()
    errors.mockRestore()
    rmSync(root, { recursive: true, force: true })
  }
})
