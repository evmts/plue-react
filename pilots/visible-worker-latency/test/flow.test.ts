/** The real flow, host and browser, with a few interactions per visit. */
import { NodeRuntime } from "@smthrs/platform-node"
import { Effect } from "effect"
import assert from "node:assert/strict"
import { appendFile, mkdtemp, readdir, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import flow, { load, registration } from "../src/flow.ts"
import { launch, measure } from "../src/measure.ts"
import { cases, schedule } from "../src/protocol.ts"

const run = (root: string) =>
  Effect.runPromise(
    flow.execute({ out: join(root, "out"), interactions: 2, seed: 1 }, { executionId: "test" }).pipe(
      Effect.provide(NodeRuntime.layerHost(
        { filename: join(root, "engine.db"), workspaceRoot: root, owner: { hostId: "test" } },
        registration
      )),
      Effect.scoped
    )
  )

test("the flow measures one visit at a time, then replays without measuring again", { timeout: 180_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "visible-worker-latency-"))
  const first = await run(root)
  const records = (await readdir(join(root, "out"))).filter((name) => name !== "report.json")
  assert.equal(records.length, schedule().length)
  const written = async () => (await stat(join(root, "out", "worker-0-0.json"))).mtimeMs
  const before = await written()
  assert.deepEqual(await run(root), first)
  assert.equal(await written(), before)

  // The judge step already refuses overlapping visits; a changed record is refused too.
  await appendFile(first.report.file, " ")
  await assert.rejects(load(first.report), /changed after it was measured/)
})

test("captured frames separate worker delay from main-thread delay", { timeout: 60_000 }, async () => {
  const browser = await launch()
  try {
    const visit = (name: string) =>
      measure(browser, { case: cases.find((one) => one.name === name)!, repeat: 0, interactions: 5, seed: 1 })
    const slowWorker = await visit("worker-200")
    for (const one of slowWorker.interactions) {
      assert.ok(one.receivedAt! - one.start >= 200)
      assert.ok(one.eventDuration === null || one.eventDuration < 100)
    }
    const blockedMain = await visit("main-blocked")
    for (const one of blockedMain.interactions) {
      assert.ok(one.receivedAt! - one.start < 150)
      assert.ok(one.ackAt - one.start >= 200)
      assert.ok(one.eventDuration! >= 200)
    }
  } finally {
    await browser.close()
  }
})
