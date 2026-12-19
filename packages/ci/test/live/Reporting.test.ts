import * as NodeServices from "@effect/platform-node/NodeServices"
import { Effect, Layer } from "effect"
import { FetchHttpClient } from "effect/http"
import { existsSync, readFileSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { join } from "node:path"
import { expect, it, onTestFinished } from "vitest"
import { diagnostic, feedback, reduceSummary } from "../../src/live/Feedback.vibe"
import { github, startReporting } from "../../src/live/GitHub.vibe"
import { capture, monitor } from "../../src/live/Progress.vibe"
import { remove, temporary } from "../cli/repo.ts"
import { publish } from "./Boundary.vibe"

const revision = "b".repeat(40)
const repo = { full_name: "example/project" }
const original = {
  number: 7,
  state: "open",
  head: { sha: "a".repeat(40), repo },
  base: { repo },
  merge_commit_sha: revision
}
const env = {
  GITHUB_REPOSITORY: repo.full_name,
  GITHUB_REF: "refs/pull/7/merge",
  GITHUB_SHA: revision,
  GITHUB_EVENT_NAME: "pull_request",
  GITHUB_RUN_ID: "909",
  GITHUB_RUN_ATTEMPT: "1",
  SMITHERS_CI_CHECKS: "true",
  SMITHERS_PR_TOKEN: "test-only-credential"
}
const privateText = "do-not-publish"
const rows = [
  {
    label: privateText,
    status: "failed",
    error: "src/example.ts(21,3): error " + privateText + "\nsrc/example.ts:21:3: dup"
  },
  { label: "@everyone", status: "skipped" }
]
const summary = { ok: false, elapsedMs: 30000, firstFailureMs: 20000, revision, results: rows }
const receipt = reduceSummary(summary, rows)
const finished = { ...env, SMITHERS_CI_RECEIPT: JSON.stringify(receipt), SMITHERS_CI_RESULT: "failure" }
const base = "/repos/" + repo.full_name

// Real HTTP and the SDK, with stateful loopback endpoints instead of a write on GitHub.
async function peer() {
  const comments: Array<{ id: number; body: string; user: { login: string; type: string } }> = []
  const checks: Array<
    { id: number; status: string; external_id: string; head_sha: string; name: string; app: { slug: string } }
  > = []
  const writes: Array<{ path: string; method: string; body: Record<string, unknown> }> = []
  const state = { reads: 0, current: original, truncated: false, denyChecks: false, denyComment: false }
  const progress = Promise.withResolvers<void>()
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://localhost")
    const path = url.pathname.slice(base.length)
    res.setHeader("content-type", "application/json")
    const respond = (value: unknown) => res.end(JSON.stringify(value))
    if (
      !url.pathname.startsWith(base) || req.headers.authorization !== "Bearer " + env.SMITHERS_PR_TOKEN ||
      (state.denyChecks && path.includes("check-runs")) || (state.denyComment && path.includes("comments"))
    ) {
      res.writeHead(403)
      return respond({})
    }
    if (req.method === "GET") {
      if (path === "/pulls/7") {
        state.reads++
        return respond(state.current)
      }
      if (path === "/issues/7/comments") return respond(comments)
      if (
        [original.head.sha, revision].some((sha) => path === "/commits/" + sha + "/check-runs") &&
        url.searchParams.get("check_name") === "Smithers CI"
      ) {
        return respond({ total_count: checks.length + Number(state.truncated), check_runs: checks })
      }
      res.writeHead(404)
      return respond({})
    }
    let raw = ""
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    writes.push({ path, method: req.method!, body })
    if (path === "/issues/7/comments") {
      comments.push({ ...body, id: 70, user: { login: "github-actions[bot]", type: "Bot" } })
    }
    if (path === "/issues/comments/70") {
      comments[0]!.body = body.body
      if (comments[0]!.body.includes("1 check completed")) progress.resolve()
    }
    if (path === "/check-runs") checks.push({ ...body, id: 80 + checks.length, app: { slug: "github-actions" } })
    if (path.startsWith("/check-runs/")) Object.assign(checks.find((x) => path === "/check-runs/" + x.id)!, body)
    return respond({})
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  onTestFinished(() => {
    server.closeAllConnections()
    server.close()
  })
  const origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port
  return { comments, checks, writes, state, origin, progress: progress.promise }
}

const session = (start: number, origin: string, mode: "finish" | "stale" | "abort" | "dirty") =>
  Effect.runPromise(Effect.provide(
    Effect.scoped(Effect.gen(function*() {
      const writer = yield* startReporting(revision, env, start, mode !== "dirty", origin)
      if (mode === "abort") return
      yield* writer.progress(2)
      yield* writer.progress(3)
      yield* writer.firstFailure(20000)
      yield* writer.finish({ ...summary, stale: mode === "stale" }, rows)
      yield* writer.finish(summary, rows)
    })),
    Layer.merge(NodeServices.layer, FetchHttpClient.layer)
  ))

it("publishes ordered progress and a single terminal check with deduplicated source annotations", async () => {
  const { comments, checks, writes, origin, state } = await peer()
  await session(Date.now() - 18000, origin, "finish")
  expect(comments).toHaveLength(1)
  expect(checks).toHaveLength(1)
  const thread = writes.filter((w) => w.path.includes("/issues/"))
  expect(thread.map((w) => w.method)).toEqual(["POST", "PATCH", "PATCH"])
  expect(state.reads).toBe(3)
  for (const [index, text] of ["Running", "First failure after 20.0s", "Failed"].entries()) {
    expect(thread[index]!.body.body).toContain(text)
  }
  expect(comments[0]!.body).toContain("smithers-ci reproduce " + revision)
  expect(checks[0]).toMatchObject({
    name: "Smithers CI",
    details_url: "https://github.com/example/project/actions/runs/909",
    head_sha: revision,
    status: "completed",
    conclusion: "failure",
    output: { annotations: [{ path: "src/example.ts", start_line: 21, end_line: 21, annotation_level: "failure" }] }
  })
  expect(JSON.stringify(writes)).not.toMatch(/test-only-credential|do-not-publish|@everyone|dup\b/)
  expect(writes.map((w) => w.method).filter((m) => m === "POST")).toHaveLength(2)
})

it("finishes aborted and stale verification without publishing a pass, and ignores dirty trees", async () => {
  for (const mode of ["abort", "stale", "dirty"] as const) {
    const { comments, checks, origin } = await peer()
    await session(Date.now(), origin, mode)
    if (mode === "dirty") {
      expect([comments, checks]).toEqual([[], []])
    } else {
      expect(checks[0]).toMatchObject({ status: "completed", conclusion: "failure" })
      expect(comments[0]!.body).toContain(mode === "abort" ? "Verification stopped" : "Checkout changed")
    }
  }
})

it("reconciles isolated jobs across retries, duplicates, changed heads, forks and partial lists", async () => {
  const { comments, checks, writes, state, origin } = await peer()
  state.current = { ...original, head: { ...original.head, repo: { full_name: "a/fork" } } }
  await github(["start"], env, origin)
  expect(writes).toHaveLength(0)
  state.current = original
  state.truncated = true
  await github(["start"], env, origin)
  expect(writes).toHaveLength(1)
  expect(checks).toHaveLength(0)
  state.truncated = false
  await github(["start"], env, origin)
  await github(["finish"], finished, origin)
  expect(writes).toHaveLength(4)
  await github(["start"], env, origin)
  await github(["finish"], finished, origin)
  expect(writes).toHaveLength(4)
  const rerun = { ...env, GITHUB_RUN_ATTEMPT: "2" }
  await github(["start"], rerun, origin)
  expect(checks).toHaveLength(2)
  expect(comments).toHaveLength(1)
  expect(comments[0]!.body).toContain("Running")
  await github(["finish"], finished, origin)
  expect(comments[0]!.body).toContain("Running")
  state.current = { ...original, merge_commit_sha: "c".repeat(40) }
  const before = writes.length
  await github(["finish"], rerun, origin)
  expect(writes.slice(before)).toEqual([{
    path: "/check-runs/81",
    method: "PATCH",
    body: { status: "completed", conclusion: "cancelled" }
  }])
})

it("requires a verified checkout receipt and the matching job result for success", async () => {
  const { checks, comments, origin, state } = await peer()
  const valid = { ...receipt, ok: true, failed: 0, incomplete: 0, ran: 1 }
  const result = { ...env, SMITHERS_CI_RESULT: "success" }
  const scenarios = [
    ["{}", "success", "failure"],
    [JSON.stringify(valid), "failure", "failure"],
    [JSON.stringify({ ...valid, revision: "a".repeat(40) }), "success", "failure"],
    [JSON.stringify({ ...valid, incomplete: 1 }), "success", "failure"],
    [JSON.stringify({ ...valid, ran: -1 }), "success", "failure"],
    [JSON.stringify(valid), "cancelled", "cancelled"],
    [JSON.stringify({ ...valid, ran: 0 }), "success", "neutral"],
    [JSON.stringify(valid), "success", "success"]
  ] as const
  for (const [i, [raw, status, conclusion]] of scenarios.entries()) {
    await github(["finish"], {
      ...result,
      SMITHERS_CI_RESULT: status,
      SMITHERS_CI_RECEIPT: raw,
      GITHUB_RUN_ATTEMPT: String(i + 1)
    }, origin)
    expect(checks.at(-1)).toMatchObject({ conclusion })
  }
  expect(comments[0]!.body).toContain("Passed")
  state.denyChecks = true
  await github(["start"], { ...env, GITHUB_RUN_ID: "1000" }, origin)
  expect(comments[0]!.body).toContain("Running")
  state.denyChecks = false
  state.denyComment = true
  await github(["finish"], { ...finished, GITHUB_RUN_ID: "1000" }, origin)
  expect(checks.at(-1)).toMatchObject({ conclusion: "failure" })
})

it("exhaustively checks verdict and count conservation over all short status traces", () => {
  const alphabet = ["hit", "ran", "failed", "skipped", "untrusted"]
  for (let seed = 0; seed < 3125; seed++) {
    const results = Array.from({ length: 5 }, (_, i) => ({ status: alphabet[Math.floor(seed / 5 ** i) % 5]! }))
    for (const ok of [false, true]) {
      const r = reduceSummary({ revision, elapsedMs: 123, results, ok })
      const view = feedback(revision, { phase: "finished", receipt: r })
      const passed = ok && results.every((x) => x.status === "ran" || x.status === "hit")
      if (r.ran + r.reused + r.failed + r.incomplete !== results.length || passed !== (view.conclusion === "success")) {
        throw new Error("Counterexample " + JSON.stringify({ seed, ok, results, r }))
      }
    }
  }
})

it("bounds diagnostic output and excludes hostile paths and free text", () => {
  const errors = [
    "../private.ts",
    "/tmp/private.py",
    ".hidden.ts",
    "https://example.com/path.ts",
    "src/../a.ts",
    "bad@tag.js",
    "x".repeat(250) + ".ts"
  ]
  const sample = [...errors, ...Array.from({ length: 20 }, (_, i) => "src/a-" + i + ".ts")]
  const found = reduceSummary(summary, [{
    status: "failed",
    error: sample.map((path) => path + ":1:2 " + privateText).join("\n")
  }])
  expect(found.locations.map((a) => a.path)).toEqual(sample.slice(errors.length, errors.length + 10))
  expect(JSON.stringify(found)).not.toContain(privateText)
})

it("pins isolated reports to the event head and refuses a merge receipt for that head", async () => {
  const { checks, comments, origin, state } = await peer()
  const head = original.head.sha
  const event = { ...finished, SMITHERS_CI_HEAD_SHA: head }
  await github(["start"], event, origin)
  expect(checks[0]).toMatchObject({ head_sha: head, status: "in_progress" })
  await github(["finish"], { ...event, SMITHERS_CI_RECEIPT: JSON.stringify({ ...receipt, revision: head }) }, origin)
  expect(checks).toHaveLength(1)
  expect(checks[0]).toMatchObject({ head_sha: head, status: "completed", conclusion: "failure" })
  expect(comments[0]!.body).toContain("smithers-ci reproduce " + head)
  expect(comments[0]!.body).not.toContain(revision)
  const greenMerge = { ...receipt, failed: 0, incomplete: 0, ran: 1, ok: true }
  await github(["finish"], {
    ...event,
    GITHUB_RUN_ATTEMPT: "2",
    SMITHERS_CI_RESULT: "success",
    SMITHERS_CI_RECEIPT: JSON.stringify(greenMerge)
  }, origin)
  expect(checks[1]).toMatchObject({ head_sha: head, conclusion: "failure" })
  expect(comments[0]!.body).toContain("Verification stopped")
  state.current = { ...original, head: { ...original.head, sha: "c".repeat(40) }, merge_commit_sha: head }
  await github(["start"], { ...event, GITHUB_RUN_ATTEMPT: "3" }, origin)
  expect(checks).toHaveLength(2)
})

it("declines malformed reporting requests and ambiguous duplicate bot records", async () => {
  const { origin, comments, writes, checks } = await peer()
  for (const args of [[], ["stopped"], ["start", "finish"]]) {
    expect(await github(args, env, origin)).toBe(2)
  }
  for (
    const override of [
      { GITHUB_SHA: "" },
      { GITHUB_SERVER_URL: "https://example.org" },
      { GITHUB_RUN_ID: "" },
      { GITHUB_RUN_ATTEMPT: "" },
      { GITHUB_EVENT_NAME: "push" },
      { SMITHERS_CI_HEAD_SHA: "invalid" }
    ]
  ) {
    expect(await github(["start"], { ...env, ...override }, origin)).toBe(2)
  }
  await publish(summary, { ...env, SMITHERS_CI_HEAD_SHA: original.head.sha }, true, rows, origin)
  expect(writes).toHaveLength(0)
  await github(["start"], env, origin)
  expect(writes).toHaveLength(2)
  comments.push({ ...comments[0]!, id: 72 })
  checks.push({ ...checks[0]!, id: 82 })
  await github(["finish"], finished, origin)
  expect(writes).toHaveLength(2)
})

it("updates an active PR before completion and ignores late observations", async () => {
  const { origin, progress, comments, checks } = await peer()
  await Effect.runPromise(Effect.provide(
    Effect.scoped(Effect.gen(function*() {
      const writer = yield* startReporting(revision, env, Date.now() - 16000, true, origin)
      yield* writer.progress(1)
      yield* Effect.timeout(Effect.promise(() => progress), "10 seconds")
      expect(comments[0]!.body).toContain("1 check completed")
      expect(checks[0]!.status).toBe("in_progress")
      yield* writer.finish(summary, rows)
      yield* writer.firstFailure(30)
      yield* writer.progress(2)
    })),
    Layer.merge(NodeServices.layer, FetchHttpClient.layer)
  ))
  expect(comments[0]!.body).toContain("Failed")
  expect(checks[0]!.status).toBe("completed")
})

it("exports only a schema-valid receipt and refuses malformed or stale output", async () => {
  const path = temporary("export")
  onTestFinished(() => remove(path))
  const output = join(path, "out")
  const options = { SMITHERS_CI_EXPORT: "true", GITHUB_OUTPUT: output }
  await publish({ ...summary, stale: true }, options, false, rows)
  await publish({ ...summary, elapsedMs: Number.NaN }, options, true, rows)
  expect(existsSync(output)).toBe(false)
  await Effect.runPromise(Effect.provide(
    Effect.scoped(Effect.gen(function*() {
      const writer = yield* startReporting(revision, options, Date.now(), true)
      expect(writer.live).toBe(false)
      expect(writer.observations).toEqual([])
      yield* writer.finish(summary, rows)
    })),
    Layer.merge(NodeServices.layer, FetchHttpClient.layer)
  ))
  const text = readFileSync(output, "utf8")
  expect(text).toMatch(/^smithers_receipt=\{[^\n]+\}\n$/)
  expect(JSON.parse(text.slice(text.indexOf("=") + 1))).toEqual(receipt)
  expect(text).not.toContain(privateText)
})

it("continues draining diagnostics after the first failure without counting repeated successes", async () => {
  const events: Array<string | number> = []
  const points: Array<NonNullable<ReturnType<typeof diagnostic>>> = []
  const source = [
    "smthrs: peer cache active (configured, read only)",
    "//:lib  ran  1ms",
    "//:lib  ran  1ms",
    "//:helper  hit  0ms",
    "//:lib: lib.ts:3:1: notice",
    "//:test: app/test.ts(8,1): private",
    "//:test  failed  2ms",
    "//:test2  failed  4ms",
    "//:later  ran  2ms",
    ...Array.from({ length: 300 }, (_, i) => "//:test: src/test.ts:" + (i + 1) + ":2: private")
  ].join("\n")
  const run = monitor(
    process.execPath,
    ["-e", "console.log(" + JSON.stringify(source) + "); process.exitCode = 1"],
    process.cwd(),
    {},
    (label) =>
      Effect.sync(() => {
        events.push(label)
      }),
    undefined,
    (count) =>
      Effect.sync(() => {
        events.push(count)
      }),
    () => "opaque",
    points
  )
  expect(await Effect.runPromise(Effect.provide(run, NodeServices.layer))).toBe(1)
  expect(events).toEqual([1, 2, "//:test"])
  expect(points).toHaveLength(256)
  const results = [{ status: "failed", label: "//:test" }, { status: "ran", label: "//:lib" }]
  const result = reduceSummary({ ...summary, results }, results, points)
  expect(result.locations).toEqual([
    { path: "app/test.ts", line: 8 },
    ...Array.from({ length: 9 }, (_, i) => ({ path: "src/test.ts", line: i + 1 }))
  ])
  expect(JSON.stringify(result)).not.toContain("private")
  expect(feedback(revision, { phase: "running", completed: 2, elapsedMs: 5000 }).markdown).toContain(
    "2 checks completed"
  )
})

it("requires successful planner exit even for plausible output", async () => {
  const valid = capture(process.execPath, ["-e", "console.log('{}')"], process.cwd(), {})
  await expect(Effect.runPromise(Effect.provide(valid, NodeServices.layer))).resolves.toBe("{}\n")
  const read = capture(process.execPath, ["-e", "console.log('{}'); process.exitCode=1"], process.cwd(), {})
  await expect(Effect.runPromise(Effect.provide(read, NodeServices.layer))).rejects.toThrow(/resolve/)
})

it("retains the first complete failure detail per target and bounds the local receipt", async () => {
  const failures = new Map<string, string>()
  const source = [
    "//:build  failed  1ms",
    "//:build  failed  1ms  initial detail",
    "//:build  failed  1ms  later detail",
    ...Array.from({ length: 50 }, (_, i) => "//:test" + i + "  failed  2ms  detail " + i)
  ].join("\n")
  const run = monitor(
    process.execPath,
    ["-e", "console.log(" + JSON.stringify(source) + "); process.exitCode = 1"],
    process.cwd(),
    {},
    () => Effect.void,
    undefined,
    undefined,
    undefined,
    undefined,
    failures
  )
  expect(await Effect.runPromise(Effect.provide(run, NodeServices.layer))).toBe(1)
  expect(failures.size).toBe(50)
  expect(failures.get("//:build")).toBe("initial detail")
  expect(failures.get("//:test48")).toBe("detail 48")
  expect(failures.has("//:test49")).toBe(false)
})

it("discards an unterminated diagnostic after a failed check", async () => {
  const points: Array<NonNullable<ReturnType<typeof diagnostic>>> = []
  const source = "//:test  failed  3ms\n//:test: src/incomplete.ts:1:2"
  const run = monitor(
    process.execPath,
    ["-e", "process.stdout.write(" + JSON.stringify(source) + "); process.exitCode = 1"],
    process.cwd(),
    {},
    () => Effect.void,
    undefined,
    undefined,
    undefined,
    points
  )
  expect(await Effect.runPromise(Effect.provide(run, NodeServices.layer))).toBe(1)
  expect(points).toEqual([])
})
