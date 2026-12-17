// smthrs runs logs <id> --follow --format jsonl | node --import=vibelang/register scripts/watch-flow.mjs
import { RunTrace } from "@smthrs/gateway"
import { Schema } from "effect"
import { CiRun } from "../src/protocol/CiRun.ts"
import { serve } from "./serve-ci.mjs"

const checkRun = Schema.decodeUnknownSync(CiRun)
const event = Schema.decodeUnknownSync(Schema.Struct({
  runId: Schema.String, sequence: Schema.Int, occurredAt: Schema.Finite,
  kind: Schema.String, payload: Schema.Unknown,
}))

// The gateway owns plans, appended subgraphs, hidden steps and lifecycle. Only
// names, declared edges, outcomes and recorded times leave this process.
export function flowView() {
  const records = []
  let snapshot
  let title
  const append = line => {
    if (!line.trim()) return
    const frame = JSON.parse(line)
    if (frame.type === "done" && frame.ok === true) return
    const row = event(frame.type === "chunk" ? frame.data : frame)
    const last = records.at(-1)
    if (last && (last.runId !== row.runId || last.sequence > row.sequence)) throw new Error("Expected one ordered run")
    if (row.kind === "control.run.accepted" && typeof row.payload?.run?.flowId === "string") {
      title = row.payload.run.flowId
    }
    records.push(row)
  }
  const read = () => {
    const last = records.at(-1)
    if (!last || snapshot?.revision === records.length) return snapshot
    const run = { runId: last.runId, flowId: title ?? "Workflow", status: "running" }
    // A sequence cursor may identify more than one expanded record. Project
    // through that cursor and use the record count for the viewer revision.
    const view = RunTrace.monitorFromJournal(run, records, last.sequence, { includeJournal: false })
    const { graph, steps } = view.attempts[0]
    const status = view.state === "done" ? "passed" :
      view.state === "failed" || view.state === "interrupted" ? view.state : "running"
    const byId = new Map(steps.flatMap(step => [[step.id, step], [step.key, step]]))
    const labels = new Map()
    const used = new Set()
    for (const node of graph) {
      let name = node.label
      for (let i = 2; used.has(name); i++) name = node.label + " · " + i
      labels.set(node.id, name)
      used.add(name)
    }
    const results = graph.map(node => {
      const step = byId.get(node.id)
      const result = node.state === "done" ? "ran" : node.state === "failed" ? "failed" :
        status !== "running" || step?.state === "skipped" ? "skipped" : node.state === "current" ? "running" : "waiting"
      return {
        label: labels.get(node.id), status: result,
        needs: node.deps.filter(id => labels.has(id)).map(id => labels.get(id)),
        ...(step?.took_s === undefined ? {} : { durationMs: Math.round(step.took_s * 1000) }),
      }
    })
    snapshot = checkRun({
      id: view.id, title: view.title, status, durationMs: Math.round(view.time_s * 1000),
      revision: records.length, results,
    })
    return snapshot
  }
  return { append, read }
}

if (import.meta.main) {
  const { append, read } = flowView()
  let bytes = 0
  let pending = ""
  let server
  try {
    process.stdin.setEncoding("utf8")
    for await (const chunk of process.stdin) {
      bytes += Buffer.byteLength(chunk)
      if (bytes > 16 * 1024 * 1024) throw new Error()
      const lines = (pending + chunk).split("\n")
      pending = lines.pop()
      for (const line of lines) append(line)
      if (!server && read()) server = serve(read)
    }
    append(pending)
    if (!read()) throw new Error()
    server ??= serve(read)
    console.error("Journal closed. Press Ctrl+C to close the viewer.")
  } catch {
    server?.close()
    console.error("Expected one Smithers run journal in JSONL format (up to 16 MiB).")
    process.exitCode = 1
  }
}
