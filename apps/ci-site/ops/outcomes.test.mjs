import { strict as assert } from "node:assert"
import { test } from "node:test"
import { DatabaseSync } from "node:sqlite"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { outcomes } from "./outcomes.mjs"

const now = 1_797_580_000_000
const row = { id: "private-event", timestamp: now, event: "site.request_outcome", stage: "site",
  category: "infrastructure", status: 503, requestId: "private-request" }
const plan = { id: "plan", timestamp: now - 60000, message: "ci.repo_flow.plan",
  annotations: { run: "private-run", outcome: "planned" } }
const final = { id: "final", timestamp: now, message: "ci.repo_flow.status",
  annotations: { run: "private-run", outcome: "sent", state: "failure" } }

test("stage denominators count handled errors once and preserve unknown and missing evidence", t => {
  const db = new DatabaseSync(":memory:")
  t.after(() => db.close())
  const { add, summary } = outcomes(db, now)
  assert.equal(add(row), "added")
  assert.equal(add(row), "duplicate")
  assert.equal(add({ ...row, id: "legacy", event: "site.api_5xx" }), "skipped")
  add({ ...row, id: "hub", event: "sh_hub.request_outcome", stage: "sh_hub" })
  add({ ...row, id: "site2", category: "private-other", status: 200 })
  add({ ...row, id: "stream", event: "site.stream_outcome", category: "interrupted" })
  add({ ...row, id: "stop", event: "cloud.outcome", stage: "stop", ageMs: 1234, category: "pending" })
  const { byStage, plannedRuns } = summary()
  assert.equal(plannedRuns, null)
  assert.equal(byStage.site.http5xxRate, 0.5)
  assert.equal(byStage.site.categories.unknown.share, 0.5)
  assert.equal(byStage.stop.categories.pending.maxObservedAgeMs, 1234)
  assert.equal(byStage.stream.categories.interrupted.count, 1)
  assert.equal(byStage.sh_hub.observed, 1)
  assert.equal(byStage.sh_api, null)
  assert.ok(!JSON.stringify(summary()).includes("private-"))
})

test("out-of-order retries deduplicate by run and separate final verdict from publication", t => {
  const db = new DatabaseSync(":memory:")
  t.after(() => db.close())
  const { add, summary } = outcomes(db, now)
  add(final)
  add(plan)
  add({ ...plan, id: "plan2" })
  add({ ...final, id: "retry" })
  add({ ...plan, id: "plan3", annotations: { ...plan.annotations, run: "unresolved" } })
  add({ ...plan, id: "plan4", annotations: { ...plan.annotations, run: "denied" } })
  add({ ...final, id: "denied", annotations: { run: "denied", outcome: "refused", state: "success" } })
  assert.deepEqual({ ...summary().plannedRuns }, {
    executions: 3, published: 1, refused: 1, noFinalEvidence: 1, conflicting: 0,
    succeeded: 1, failed: 1, oldestUnresolvedMs: 60000, publicationRate: 1/3,
  })
  add({ ...final, id: "conflict", annotations: { ...final.annotations, state: "success" } })
  assert.equal(summary().plannedRuns.conflicting, 1)
  assert.equal(summary().plannedRuns.failed, 0)
})

test("records persist across restarts without private text and expire from rates", t => {
  const dir = mkdtempSync(join(tmpdir(), "outcome-test-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, "counts.sqlite")
  const db = new DatabaseSync(file)
  const { add, summary } = outcomes(db, now)
  for (const bad of [null, { ...row, timestamp: now + 1 }, { ...plan, id: "" }, { ...row, status: 0 }])
    assert.equal(add(bad), "skipped")
  add(plan)
  add(row)
  assert.equal(summary().plannedRuns.published, 0)
  assert.equal(summary().plannedRuns.publicationRate, 0)
  db.close()
  assert.equal(readFileSync(file).includes("private-"), false)
  const reopened = new DatabaseSync(file)
  t.after(() => reopened.close())
  const again = outcomes(reopened, now + 1)
  assert.equal(again.add(row), "duplicate")
  assert.equal(again.summary().byStage.site.observed, 1)
  assert.equal(outcomes(reopened, now + 3600001).summary().byStage.site, null)
  outcomes(reopened, now + 8 * 86400000)
  assert.equal(reopened.prepare("SELECT count(*) AS n FROM records").get().n, 0)
})
