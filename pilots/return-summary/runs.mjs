/**
 * Six synthetic saved runs, one per place a run can stop. Every value is
 * invented; the event shapes are `ControlSchema.ControlEvent`, as
 * `Control.watch` serves them.
 */
const START = Date.UTC(2026, 11, 1, 9, 0, 0)

/** Builds one run's ordered events; each step advances the clock 30 seconds. */
const recorder = (runId) => {
  const events = []
  let calls = 0
  const add = (kind, payload = {}, owner = runId) => {
    events.push({ sequence: events.length + 1, kind, runId: owner, occurredAt: START + events.length * 30_000, payload })
  }
  const call = (flowName, input, result) => {
    const callId = `${runId}-call-${++calls}`
    add("control.agent.cell-call-started", { callId, flowName, input })
    add("control.agent.cell-call-settled", { callId, flowName, outcome: "success", ...result })
  }
  return {
    events,
    add,
    status: (status, extra = {}) => add(`control.run.${status}`, { runId, status, ...extra }),
    turn: () => add("control.agent.turn-opened", { seat: "synthetic:seat" }),
    read: (path) => call("read", { path }, { value: { content: "(synthetic)", totalLines: 1 } }),
    edit: (path) => call("edit", { path, oldString: "a", newString: "b" }, { value: { path, replacements: 1 } }),
    refusedEdit: (path) =>
      call("edit", { path, oldString: "x", newString: "y" }, { outcome: "failure", message: "oldString was not found" }),
    bash: (command, exitCode) => call("bash", { command }, { value: { exitCode, stdout: "", stderr: "" } })
  }
}

const saved = (runId, flowId, status, build, waitingReason) => {
  const r = recorder(runId)
  r.status("running")
  build(r)
  return { run: { runId, flowId, status, ...(waitingReason === undefined ? {} : { waitingReason }) }, events: r.events }
}

export const runs = [
  saved("run-approval", "release-notes", "waiting-approval", (r) => {
    r.turn()
    r.read("CHANGELOG.md")
    r.edit("CHANGELOG.md")
    r.turn()
    r.edit("docs/release.md")
    r.bash("pnpm run docs:check", 0)
    r.add("control.approval.requested", {
      question: "Publish the 2.4.0 notes to the docs branch?",
      payload: { runId: "run-approval", action: "publish-notes" }
    })
    r.status("waiting-approval")
  }),
  saved("run-limit", "cache-eviction", "parked", (r) => {
    r.turn()
    r.edit("src/cache/evict.ts")
    r.bash("pnpm test src/cache", 0)
    r.turn()
    r.edit("src/cache/store.ts")
    r.refusedEdit("src/cache/index.ts")
    r.add("control.approval.requested", {
      question: "Continue past the token budget?",
      payload: { runId: "run-limit", action: "raise-budget" },
      incident: {
        classification: "Runaway",
        source: "tokens",
        message: "The run spent its token budget",
        used: 812000,
        max: 800000,
        allowance: 400000
      }
    })
    r.status("parked", { reason: "budget" })
  }, "budget"),
  saved("run-failed", "csv-import", "failed", (r) => {
    r.turn()
    r.read("src/import/csv.ts")
    r.edit("src/import/csv.ts")
    r.bash("pnpm exec vitest run test/import", 1)
    r.turn()
    r.status("failed", { cause: "ProviderError: the model provider closed the connection\n  at synthetic" })
  }),
  saved("run-released", "rate-limits", "parked", (r) => {
    r.turn()
    r.edit("api/limits.ts")
    r.edit("test/limits.test.ts")
    r.bash("pnpm test", 0)
    r.turn()
    r.read("api/routes.ts")
    r.status("parked", { reason: "released" })
  }, "released"),
  saved("run-overclaim", "retry-cap", "completed", (r) => {
    r.turn()
    r.edit("src/retry.ts")
    r.bash("pnpm test", 1)
    r.turn()
    r.edit("src/backoff.ts")
    r.add("control.agent.resolved", { text: "Added the retry cap. All tests pass." })
    r.status("completed")
  }),
  saved("run-resumed", "search-index", "running", (r) => {
    r.turn()
    r.edit("src/search/index.ts")
    r.add("control.approval.requested", {
      requestId: "req-1",
      question: "Rebuild the whole search index?",
      payload: { runId: "run-resumed", action: "rebuild" }
    })
    r.status("waiting-approval")
    r.add("control.approval.approved", { requestId: "req-1" })
    r.add("control.run.resumed", { runId: "run-resumed" })
    r.status("running")
    r.turn()
    r.edit("src/search/rank.ts")
    r.bash("pnpm run typecheck && pnpm test", 0)
    r.add("control.run.failed", { runId: "run-child", status: "failed", cause: "child stopped" }, "run-child")
  })
]
