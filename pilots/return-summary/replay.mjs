/**
 * Offline measurements. No person or model answers anything here.
 *
 *   node replay.mjs                                    synthetic runs
 *   node replay.mjs --recorded <smithers> --cli <cli>  public recorded runs too
 *
 * For each view it reports how many of the 30 answers have their facts on the
 * page, and how many lines down the last fact sits. That bounds what a reader
 * could answer; it is not reader accuracy.
 */
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { workOf } from "./card.mjs"
import { key } from "./questions.mjs"
import { loadForensics, render } from "./views.mjs"

/** The 1-based line that completes `facts`, or undefined when one is absent. */
export const depth = (text, facts) => {
  const lines = text.split("\n")
  const found = facts.map((fact) => lines.findIndex((line) => fact.test(line)) + 1)
  return found.includes(0) ? undefined : Math.max(...found)
}

export const coverage = (views) =>
  Object.fromEntries(["raw", "status", "card"].map((view) => {
    const byQuestion = {}
    const depths = []
    let lines = 0
    let characters = 0
    for (const [runId, answers] of Object.entries(key)) {
      const text = views[runId][view]
      lines += text.split("\n").length
      characters += text.length
      for (const [question, { facts }] of Object.entries(answers)) {
        const line = depth(text, facts)
        byQuestion[question] = (byQuestion[question] ?? 0) + (line === undefined ? 0 : 1)
        if (line !== undefined) depths.push(line)
      }
    }
    depths.sort((a, b) => a - b)
    return [view, {
      present: depths.length,
      asked: 30,
      byQuestion,
      lines,
      characters,
      medianLine: depths[Math.floor(depths.length / 2)]
    }]
  }))

const sources = {
  wave: {
    path: "packages/smithers/agent/harness/benchmarks/swebench/fixtures/wave11-journals.json",
    sha256: "fd70ad7f9c31242caaa59a8010fbd5c67ec32aad0d58405350520ae2d17ce550"
  },
  session: { path: "apps/tui/test/fixtures/fix-add.jsonl", sha256: "cd26e74c8de2e0b599dd9d292b11a0b5540df62c59b8add951d45d371d8bd96d" }
}

const pinned = (root, { path, sha256 }) => {
  const text = readFileSync(join(root, path), "utf8")
  const actual = createHash("sha256").update(text).digest("hex")
  if (actual !== sha256) throw new Error(`${path} changed: ${actual}`)
  return text
}

const recorder = (runId) => {
  const events = []
  return {
    events,
    add: (kind, payload, at) =>
      events.push({ sequence: events.length + 1, kind, runId, occurredAt: at ?? events.length, payload })
  }
}

/** Rebuilds the distilled wave; a run with no `complete` never recorded an end. */
const waveRun = (journal) => {
  const { add, events } = recorder(journal.instance)
  add("control.run.running", {})
  journal.frames.forEach((frame) => {
    add("control.agent.turn-opened", {})
    frame.calls.forEach((call, index) => {
      const callId = `${frame.seq}-${index}`
      add("control.agent.cell-call-started", { callId, flowName: call.flow, input: call.input })
      add("control.agent.cell-call-settled", {
        callId,
        flowName: call.flow,
        outcome: call.ok ? "success" : "failure",
        value: typeof call.exit === "number" ? { exitCode: call.exit } : null
      })
    })
    add("control.agent.mutation-observed", { mutated: frame.mutated })
  })
  const status = journal.frames.at(-1).transition === "complete" ? "completed" : "running"
  if (status === "completed") add("control.run.completed", {})
  return { run: { runId: journal.instance, status }, events }
}

/** Maps a recorded terminal session onto the control events its run journals. */
const sessionRun = (text) => {
  const { add, events } = recorder("fix-add")
  add("control.run.running", {})
  let calls = 0
  for (const line of text.trim().split("\n")) {
    const { at, event } = JSON.parse(line)
    if (event._tag === "turn-opened") add("control.agent.turn-opened", { seat: event.seat }, at)
    if (event._tag === "mutation-observed") add("control.agent.mutation-observed", { mutated: event.mutated }, at)
    if (event._tag === "cell-call-started") {
      calls += 1
      add("control.agent.cell-call-started", { flowName: event.call.flowName, input: event.call.input }, at)
    }
    if (event._tag === "cell-call-settled") {
      add("control.agent.cell-call-settled", { flowName: event.flowName, ...event.result }, at)
    }
    if (event._tag === "resolved") {
      add("control.agent.resolved", { text: event.message.content.map((part) => part.text ?? "").join("") }, at)
      add("control.run.completed", {}, at)
    }
  }
  if (calls === 0) throw new Error("the recorded session holds no calls")
  return { run: { runId: "fix-add", status: "completed" }, events }
}

export const recordedRuns = (root) => [
  ...JSON.parse(pinned(root, sources.wave)).journals.map(waveRun),
  sessionRun(pinned(root, sources.session))
]

/** Facts only: the recordings hold other projects' code, so no text is kept. */
export const recordedFacts = (Forensics, saved) => {
  const views = render(Forensics, saved)
  return saved.map(({ events, run }) => {
    const { change, freshness, files } = workOf(events, run.runId)
    const { card, raw, status } = views[run.runId]
    return {
      run: run.runId,
      status: run.status,
      filesChanged: files.length,
      lastChange: change?.path ?? null,
      check: freshness,
      lines: { raw: raw.split("\n").length, status: status.split("\n").length, card: card.split("\n").length },
      characters: { raw: raw.length, status: status.length, card: card.length }
    }
  })
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [recorded, root, flag, cli] = process.argv.slice(2)
  const views = JSON.parse(readFileSync(new URL("./views.json", import.meta.url), "utf8"))
  const result = { synthetic: coverage(views) }
  if (recorded !== undefined) {
    if (recorded !== "--recorded" || root === undefined || flag !== "--cli" || cli === undefined) {
      throw new Error("usage: replay.mjs [--recorded <smithers> --cli <node_modules/@smthrs/cli>]")
    }
    result.recorded = recordedFacts(await loadForensics(cli), recordedRuns(root))
  }
  console.log(JSON.stringify(result, null, 2))
}
