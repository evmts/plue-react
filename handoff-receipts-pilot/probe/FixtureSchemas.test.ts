/**
 * Decodes the pilot's journals with Smithers' own schemas and trace reader.
 *
 * Copy into `packages/smithers/gateway/test/` and set HANDOFF_TRACES to the
 * file `node src/main.ts traces` wrote (see the pilot README).
 */
import { RunState } from "@smthrs/engine-store/RunState"
import * as EngineEvent from "@smthrs/journal/EngineEvent"
import { ExecutionFact } from "@smthrs/journal"
import * as JournalEvent from "@smthrs/journal/JournalEvent"
import { Schema } from "effect"
import { readFileSync } from "node:fs"
import { expect, it } from "vitest"
import { engineExecutionEvidence } from "../src/EngineTrace.ts"

type Row = Record<string, any>
const { receipts, traces } = JSON.parse(readFileSync(process.env.HANDOFF_TRACES!, "utf8")) as {
  readonly receipts: Record<string, Array<Row>>
  readonly traces: Record<string, Array<Row>>
}

it.each(Object.entries(traces))("%s decodes as engine journal entries", (id, entries) => {
  for (const entry of entries) {
    Schema.decodeUnknownSync(Schema.toEncoded(JournalEvent.Entry))(entry)
    if (entry.payload.executionFact !== undefined) {
      const fact = Schema.decodeUnknownSync(ExecutionFact.Fact)(entry.payload.executionFact)
      expect(fact.observation.executionId).toBe(entry.runId)
    }
    if (entry.eventType === "flows.engine.run-decision" && entry.payload.state !== undefined) {
      Schema.decodeUnknownSync(RunState)(entry.payload.state)
    }
    if (/attempt-(started|finished)$/.test(entry.eventType)) {
      Schema.decodeUnknownSync(EngineEvent.CurrentAttempt)({ eventType: entry.eventType, payload: entry.payload })
    }
  }
  // Smithers' own reader must agree with the receipts on every run's agent, parent and status.
  const evidence = engineExecutionEvidence(entries.map((entry, index) => ({
    runId: "control",
    sequence: index,
    occurredAt: entry.emittedAtMs,
    kind: "control.engine.event",
    payload: {
      version: 1,
      executionId: entry.runId,
      generation: 0,
      sequence: entry.seq,
      eventId: entry.eventId,
      sourceId: entry.sourceId,
      sourceSequence: entry.sourceSeq,
      emittedAtMs: entry.emittedAtMs,
      eventType: entry.eventType,
      payload: entry.payload,
      meta: entry.meta ?? null
    }
  })))
  const seen = evidence.map((run) => {
    expect(run.coherent).toBe(true)
    return [run.executionId, run.flowName, run.parentExecutionId, run.status === "waiting" ? "suspended" : run.status]
  })
  const own = receipts[id]!.map((receipt) => [receipt.runId, receipt.agent, receipt.parentId, receipt.status])
  expect(seen.sort()).toEqual(own.sort())
})
