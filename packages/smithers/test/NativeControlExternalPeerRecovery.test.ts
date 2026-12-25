import { execFile } from "node:child_process"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"
import { childEnvironment } from "./support/node-child.ts"
import { observerCleanup, releases } from "./support/peer-releases.ts"

const execute = promisify(execFile)
const fixture = fileURLToPath(new URL("./fixtures/external-peer-scenario.ts", import.meta.url))
// Each scenario owns its directory, database, processes and real lease clock.
// Overlap two waits at a time. Separate sequential suites prevent Vitest from
// launching all eight host trees together with the other CLI workers.
const pair = (name: string, scenarios: ReadonlyArray<readonly [string, string]>) => {
  describe(name, () => {
    for (const [mode, behavior] of scenarios) {
      const timeout = mode === "recover-released" || mode === "recover-running" ? 300_000 : 180_000
      it.concurrent(`public native flow ${behavior}`, async () => {
        const { stdout, stderr } = await execute(process.execPath, [
          "--experimental-strip-types",
          fixture,
          mode,
          String(Date.now() + timeout - 10_000)
        ], {
          env: childEnvironment(),
          timeout,
          maxBuffer: 1024 * 1024
        })
        process.stdout.write(stdout)
        process.stdout.write(stderr)
        const receipt = stdout.trim().split("\n").findLast((line) => line.startsWith("{\"mode\":"))
        expect(receipt).toBeDefined()
        expect(JSON.parse(receipt!)).toEqual({ mode, passed: true })
      }, timeout + 5_000)
    }
  })
}

pair("lease observations", [
  ["observe", "keeps one external worker through peer registration and observation"],
  ["stall", "reconfirms a live owner after a 25-second stall without restarting external work"]
])

pair("worker termination", [
  ["cancel", "cancels the external worker from another host"],
  ["stolen", "stops external work when a cross-host peer steals the paused owner’s lease"]
])

pair("owner exit", [
  ["recover", "recovers a genuinely dead owner and settles the parent"],
  ["recover-released", "recovers a gracefully released worker after the owner exits"]
])

pair("running and detached work", [
  ["recover-running", "releases a still-running root on graceful shutdown for peer recovery"],
  ["detached-stall", "reconfirms a detached worker of a completed root after a 25-second stall"]
])

it("distinguishes observer shutdown from a release before, during or after a stall", () => {
  const db = new DatabaseSync(":memory:")
  try {
    db.exec(`
      CREATE TABLE flows_runs (run_id TEXT PRIMARY KEY, state_json TEXT);
      CREATE TABLE flows_journal_events (event_id TEXT, run_id TEXT, seq INTEGER, event_type TEXT, payload_json TEXT);
    `)
    const add = (id: string, flowName: string | null, pid: number, cause: string, seq = 1) => {
      if (flowName) db.prepare("INSERT OR IGNORE INTO flows_runs VALUES (?, ?)").run(id, JSON.stringify({ flowName }))
      db.prepare("INSERT INTO flows_journal_events VALUES (?, ?, ?, 'flows.engine.run-decision', ?)").run(
        id + "-" + seq,
        id,
        seq,
        JSON.stringify({ decision: "interrupt-released", owner: { pid }, cause: { kind: cause } })
      )
    }
    const snapshot = () => observerCleanup(db, 11, "root", "worker")
    const discovery = "smithers/health/Discovery/fixture"
    expect(snapshot()).toEqual([])
    add("probe", discovery, 11, "interrupted")
    const before = snapshot()
    expect(before).toHaveLength(1)
    add("probe", discovery, 11, "interrupted", 2)
    expect(releases(db)).not.toEqual(before)
    for (
      const [id, flow, pid, cause] of [
        ["root", discovery, 11, "interrupted"],
        ["worker", discovery, 11, "interrupted"],
        ["child", "external-peer", 11, "interrupted"],
        ["unknown", null, 11, "interrupted"],
        ["probe", discovery, 22, "interrupted"],
        ["probe", discovery, 11, "lease-lapsed"],
        ["probe", discovery, 11, "defect"]
      ] as const
    ) {
      db.exec("DELETE FROM flows_journal_events; DELETE FROM flows_runs")
      add(id, flow, pid, cause)
      expect(snapshot).toThrow(/Unexpected release before owner stall/)
    }
  } finally {
    db.close()
  }
})
