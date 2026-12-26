/**
 * The return summary: where one run stopped, in at most five short lines.
 *
 * `Forensics.digest` from `@smthrs/cli` stays the only fold for status, cause
 * and approvals; this adds the two facts `smthrs status` does not show, which
 * file changed last and whether a check has passed since.
 */

const editFlows = new Set(["edit", "write", "apply_patch"])
const readers = /^(git|grep|rg|find|ls|cat|head|tail|sed|awk|echo|printf)\b/
const checks = [
  /\b(pytest|vitest|jest|tox|tsc|eslint|runtests\.py)\b/,
  /\b(npm|pnpm|yarn|bun|deno|cargo|go|make)\s+(run\s+)?\S*(test|check|lint)\S*/,
  /\bnode\s+(--test\b|\S*(test|check)\S*)/
]

const record = (value) => typeof value === "object" && value !== null && !Array.isArray(value) ? value : {}

/** Makes journal text safe for one terminal line. */
export const inert = (text, width = 100) => {
  // eslint-disable-next-line no-control-regex
  const line = String(text).split(/[\r\n]/)[0].replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "")
  const points = [...line]
  return points.length <= width ? line : `${points.slice(0, width - 1).join("")}…`
}

/**
 * Finds the last known check in a command. `own` is false when a pipe or a
 * later command can replace the check's exit code.
 */
export const checkOf = (command) => {
  const parts = command.split(/(&&|\|\||[;|\n])/)
  let last
  for (let i = 0; i < parts.length; i += 2) {
    const segment = parts[i].trim()
    if (!readers.test(segment) && checks.some((pattern) => pattern.test(segment))) last = i
  }
  if (last === undefined) return undefined
  let own = true
  for (let i = last + 1; i < parts.length; i += 2) if (parts[i] !== "&&" && parts[i + 1].trim() !== "") own = false
  return { text: parts[last].trim().replace(/['"]+$/, ""), own }
}

const pathsOf = (flowName, input) => {
  if (typeof input.path === "string") return [input.path]
  const patch = Object.values(input).filter((value) => typeof value === "string").join("\n")
  return flowName === "apply_patch"
    ? [...patch.matchAll(/^(?:\*\*\* (?:Update|Add|Delete) File: |\+\+\+ b\/)(.+)$/gm)].map((match) => match[1].trim())
    : []
}

/**
 * Finds the last change and the last check, with the journal sequence of each.
 * Only settled calls of this run count: a refused edit changed nothing.
 */
export const workOf = (events, runId) => {
  const open = []
  const files = new Map()
  let change
  let check
  // Each check's latest result since the last change.
  const since = new Map()
  const changedAt = (sequence, path) => {
    change = { sequence, path }
    since.clear()
  }
  let editsInTurn = 0
  for (const event of events) {
    if (event.runId !== undefined && event.runId !== runId) continue
    const payload = record(event.payload)
    if (event.kind === "control.agent.turn-opened") editsInTurn = 0
    if (event.kind === "control.agent.cell-call-started") open.push(payload)
    if (event.kind === "control.agent.mutation-observed" && payload.mutated === true && editsInTurn === 0) {
      changedAt(event.sequence, undefined)
    }
    if (event.kind !== "control.agent.cell-call-settled") continue
    const index = open.findIndex((call) =>
      payload.callId === undefined ? call.flowName === payload.flowName : call.callId === payload.callId
    )
    const [started] = index < 0 ? [] : open.splice(index, 1)
    if (payload.outcome !== "success" || started === undefined) continue
    const input = record(started.input)
    if (editFlows.has(payload.flowName)) {
      editsInTurn += 1
      const paths = pathsOf(payload.flowName, input)
      for (const path of paths) {
        files.delete(path)
        files.set(path, event.sequence)
      }
      changedAt(event.sequence, paths.at(-1))
    } else if (typeof input.command === "string") {
      const found = checkOf(input.command)
      const exitCode = record(payload.value).exitCode
      if (found !== undefined) {
        check = {
          sequence: event.sequence,
          command: found.text,
          result: !found.own || typeof exitCode !== "number" ? "unclear" : exitCode === 0 ? "passed" : "failed"
        }
        since.set(check.command, check)
      }
    }
  }
  // A narrower check that passed later does not clear a wider one that failed.
  const failing = [...since.values()].findLast(({ result }) => result === "failed")
  const mixed = failing !== undefined && check.result === "passed"
  const freshness = check === undefined ? "none" : since.size === 0 ? "stale" : failing === undefined ? check.result : "failed"
  return { change, check: failing ?? check, freshness, mixed, files: [...files.keys()].reverse() }
}

const stopped = (run, digest) => {
  const status = run.status ?? digest.status
  if (digest.parkedIncident !== undefined) return `at a limit: ${inert(digest.parkedIncident.message)}`
  if (status === "waiting-approval") return `waiting for you: ${inert(digest.parkedQuestion ?? "approval needed")}`
  if (status === "parked" && run.waitingReason === "released") return "parked: its host released it"
  if (status === "failed") return `failed: ${inert(digest.cause ?? "no cause recorded")}`
  if (status === "running") return "not stopped: last recorded as running"
  return inert(status ?? "not started")
}

const checkLine = ({ check, freshness, mixed }) => {
  if (freshness === "none") return "no known check ran"
  const command = inert(check.command, 70)
  if (freshness === "stale") return `not run since the last change (${check.result} before it): ${command}`
  if (freshness === "unclear") return `result unclear: ${command}`
  return `${freshness}: ${command}${mixed ? " (a later, different check passed)" : ""}`
}

const nextLine = (run, digest, work) => {
  const { runId } = run
  const status = run.status ?? digest.status
  // Run IDs are printed into commands, so anything a shell could read is refused.
  if (!/^[A-Za-z0-9._:-]+$/.test(runId)) return undefined
  if (digest.parkedIncident !== undefined) return `smthrs runs continue ${runId} | smthrs runs stop ${runId}`
  if (status === "waiting-approval") return `approve or deny; command in: smthrs status ${runId}`
  if (status === "parked") return `smthrs runs resume ${runId}`
  if (status === "failed") return `smthrs runs retry ${runId}`
  if (status === "running") return `smthrs runs monitor ${runId}`
  if (status === "completed" && work.change !== undefined && work.freshness !== "passed") {
    if (work.freshness === "none") return "run a check"
    return work.freshness === "failed" ? "look at the failed check" : "run the check again"
  }
  return undefined
}

/**
 * Builds the return summary for one run.
 *
 * @param run the run row: `runId`, `flowId`, `status`, `waitingReason`
 * @param events the run's ordered control events
 * @param digest `Forensics.digest(events, run.runId)` from `@smthrs/cli`
 */
export const returnCard = (run, events, digest) => {
  const work = workOf(events, run.runId)
  const changed = work.files.length === 0
    ? work.change === undefined ? "nothing recorded" : "files changed outside edit calls"
    : `${inert(work.files[0])}${work.files.length === 1 ? "" : ` and ${work.files.length - 1} more`}`
  const at = events.findLast((event) => event.runId === undefined || event.runId === run.runId)?.occurredAt
  const next = nextLine(run, digest, work)
  const rows = [
    ["Stopped", `${stopped(run, digest)}`],
    ["Last seen", at === undefined ? "never" : `${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC`],
    ["Changed", changed],
    ["Check", checkLine(work)],
    ...(next === undefined ? [] : [["Next", next]])
  ]
  return {
    work,
    text: rows.map(([label, value]) => `${label.padEnd(11)}${value}`).join("\n")
  }
}
