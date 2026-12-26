/** One job, one way of running it, one kind of trouble, judged by what the fake services ended up holding. */
import { Effect } from "effect"
import { spawn } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { type Entry, type Fault, World, type WorldOptions } from "../fakes/World.ts"
import type { LiveReport } from "../baseline/Agent.ts"
import { look, type Seen } from "../baseline/Authored.ts"
import { type ChangeSet, describe } from "../src/ChangeSet.ts"
import { type Host, rehearse } from "../src/Change.ts"
import { Reports } from "../src/Reports.ts"
import type { Report } from "../src/Settle.ts"
import { type Arm, start } from "./Arms.ts"

export const program = readFileSync(new URL("../cells/follow-up.js", import.meta.url), "utf8")
export const accounts = ["zoom", "jira-software", "linear", "airtable", "trello", "telegram", "sendgrid", "twilio"]
  .map((provider) => ({ id: `${provider}-team`, provider }))
export const waits = { searchMs: 450, reportMs: 450, pollMs: 20 }

/** Seeded, so every arm meets the same trouble. */
export const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

export interface Trouble extends WorldOptions {
  /** After the person says yes to a write to this service, someone else changes the same thing. */
  readonly edit?: "airtable" | "trello"
  /** Kill the process that runs the job once this many writes have landed, then start it again. */
  readonly killAfter?: number
  /** The same, but at the moment this write arrives, and the write itself is lost. */
  readonly killBefore?: number
}

const spots: ReadonlyArray<readonly [service: string, at: number]> = [
  ["jira-software", 1], ["jira-software", 2], ["jira-software", 3], ["jira-software", 4],
  ["airtable", 1], ["trello", 1], ["telegram", 1], ["sendgrid", 1], ["twilio", 1]
]

export const scenarios: Readonly<Record<string, (next: () => number) => Trouble>> = {
  "nothing goes wrong": () => ({}),
  "two answers are lost": (next) => ({ faults: some(next, 2, () => next() < 0.5 ? "lost-reply" : "error-after") }),
  "two requests never arrive": (next) => ({ faults: some(next, 2, () => "lost-request") }),
  "two services are busy (429)": (next) => ({ faults: some(next, 2, () => "rate-limit") }),
  "one service refuses (403)": (next) => ({ faults: [{ service: spots[3 + Math.floor(next() * 6)]![0], at: 1, kind: "forbidden" }] }),
  "someone edits it after the yes": (next) => ({ edit: next() < 0.5 ? "airtable" : "trello" }),
  "lost answers, reports late, doubled, out of order": (next) => ({
    faults: [{ service: "sendgrid", at: 1, kind: "lost-reply" }, { service: "twilio", at: 1, kind: "lost-reply" }],
    echoes: () => Array.from({ length: 1 + Math.floor(next() * 3) }, () => 10 + Math.floor(next() * 300))
  }),
  "lost answer, search lags": (next) => ({
    faults: [{ service: "jira-software", at: 1 + Math.floor(next() * 4), kind: "lost-reply" }],
    searchLagMs: 100 + Math.floor(next() * 200)
  }),
  "the process is killed after a write lands": (next) => ({ killAfter: 1 + Math.floor(next() * 9) }),
  "the process is killed and that write is lost": (next) => ({ killBefore: 1 + Math.floor(next() * 9) })
}

const some = (next: () => number, count: number, kind: () => Fault["kind"]): ReadonlyArray<Fault> => {
  const left = [...spots]
  return Array.from({ length: count }, () => {
    const [service, at] = left.splice(Math.floor(next() * left.length), 1)[0]!
    return { service, at, kind: kind() }
  })
}

export interface Judged {
  /** What is out there now. */
  readonly end: "all done" | "nothing left behind" | "half done"
  readonly repeated: number
  readonly overwrote: boolean
  /** How often the person was asked. */
  readonly asked: number
  /** Effects others could see before the person had been shown the whole job. */
  readonly outBeforeShown: number
  /** What the arm itself says a person must go and check. */
  readonly toCheck: number
  /** The arm said the job was finished, but it was not, or it was done twice. */
  readonly wrongClaim: boolean
  readonly requests: number
  /** From the start until the person had been shown everything. The person answers at once. */
  readonly shownMs: number
  /** From the start until the job ended, rehearsal included. */
  readonly totalMs: number
}

const names = ["Finish the pricing page copy", "Fix the redirect map", "Book the launch review", "Send the customer list to support"]

/** Looks only at what the services hold. It never reads what an arm says about itself. */
export const inspect = (world: World, edit: Trouble["edit"]): Pick<Judged, "end" | "repeated" | "overwrote"> => {
  const removed = new Set(world.ledger.filter((entry) => entry.kind === "remove").map((entry) => entry.id))
  const live = world.ledger.filter((entry) => !removed.has(entry.id))
  const of = (service: string) => live.filter((entry) => entry.service === service)
  const issues = of("jira-software") as ReadonlyArray<Entry & { readonly content: { readonly key: string; readonly summary: string } }>
  const sends = ["telegram", "sendgrid", "twilio"].map(of)
  const keys = names.map((name) => issues.find((issue) => issue.content.summary.startsWith(name))?.content.key)
  const row = world.rows.get("app1/tblMeetings/rec1")!.fields
  const card = world.cards.get("card-relaunch")!.idList
  const says = (entries: ReadonlyArray<Entry>, wanted: ReadonlyArray<string | undefined>) =>
    entries.length > 0 && entries.every((entry) => wanted.every((key) => key !== undefined && JSON.stringify(entry.content).includes(key)))
  const repeated = names.reduce((sum, name) => sum + Math.max(0, issues.filter((issue) => issue.content.summary.startsWith(name)).length - 1), 0) +
    sends.reduce((sum, entries) => sum + Math.max(0, entries.length - 1), 0)
  const all = keys.every((key) => key !== undefined) && row.Status === "Tracked" && row.Tickets === keys.join(", ") &&
    card === "list-follow-up" && says(sends[0]!, keys) && says(sends[1]!, keys) && says(sends[2]!, [keys[3]])
  const statusNow = edit === "airtable" ? "On hold (Priya)" : "Open"
  const listNow = edit === "trello" ? "list-blocked" : "list-doing"
  const none = issues.length === 0 && sends.every((entries) => entries.length === 0) &&
    (row.Status === statusNow || row.Status === "Open") && row.Tickets === "" && (card === listNow || card === "list-doing")
  return {
    end: all ? "all done" : none ? "nothing left behind" : "half done",
    repeated,
    overwrote: edit === "airtable" ? row.Status !== statusNow : edit === "trello" ? card !== listNow : false
  }
}

const childPath = fileURLToPath(new URL("./Child.ts", import.meta.url))

export interface Trial extends Judged {
  readonly report: LiveReport | Report
  readonly world: World
  readonly set: ChangeSet | undefined
}

export const trial = async (arm: Arm, trouble: Trouble, options: { readonly job?: string; readonly latencyMs?: number; readonly waits?: Host["waits"]; readonly program?: string } = {}): Promise<Trial> => {
  const directory = mkdtempSync(join(tmpdir(), "port-4384-"))
  const asksFile = join(directory, "asks.jsonl")
  writeFileSync(asksFile, "")
  let kill: (() => void) | undefined
  const world = await new World({
    latencyMs: options.latencyMs ?? 2,
    ...trouble,
    onArrived: (n) => {
      if (n !== trouble.killBefore || kill === undefined) return false
      kill()
      return true
    },
    onLanded: (entry, n) => {
      if (n === trouble.killAfter) kill?.()
      return trouble.onLanded?.(entry, n)
    }
  }).start()
  const reports = await new Reports().start()
  world.door = { url: reports.url, secret: reports.secret }
  const host: Host = { place: { origin: world.origin, reports: reports.url }, connections: accounts, waits: options.waits ?? waits }
  const job = options.job ?? "job"
  const source = options.program ?? program
  const asks: Array<number> = []
  const started = performance.now()
  let shownMs = 0
  let edited = false
  const asked = (services: ReadonlyArray<string>) => {
    asks.push(world.ledger.length)
    shownMs = performance.now() - started
    if (trouble.edit !== undefined && !edited && services.includes(trouble.edit)) {
      edited = true
      world.someoneEdits(trouble.edit)
    }
  }
  try {
    let set: ChangeSet | undefined
    let seen: Seen | undefined
    if (arm === "change set") {
      set = await Effect.runPromise(rehearse(host, job, source))
      describe(set)
      asked(set.effects.map((effect) => effect.service))
    } else if (arm === "authored flow") {
      seen = await look(host)
      asked(accounts.map((account) => account.provider))
    }
    let report: LiveReport | Report
    if (trouble.killAfter === undefined && trouble.killBefore === undefined) {
      const running = start(arm, { host, job, program: source, directory, set, seen, person: (service) => Effect.sync(() => (asked([service]), true)) })
      try {
        report = await running.run()
      } finally {
        await running.stop()
      }
    } else {
      const input = join(directory, "input.json")
      const output = join(directory, "output.json")
      writeFileSync(input, JSON.stringify({ arm, host, job, program: source, directory, set, seen, asksFile, output }))
      const run = () =>
        new Promise<number | null>((done) => {
          const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", childPath, input], { stdio: ["ignore", "ignore", "inherit"] })
          kill = () => child.kill("SIGKILL")
          child.on("exit", (code) => done(code))
        })
      await run()
      kill = undefined
      if (!existsSync(output)) await run()
      report = JSON.parse(readFileSync(output, "utf8"))
      for (const line of readFileSync(asksFile, "utf8").split("\n").filter(Boolean)) asks.push(JSON.parse(line).landed)
    }
    const totalMs = performance.now() - started
    await world.echoesDelivered()
    const found = inspect(world, trouble.edit)
    const shown = arm === "change set" || arm === "authored flow" ? 0 : Math.max(0, ...asks)
    const finished = "finished" in report ? report.finished : report.verdict.startsWith("complete")
    const toCheck = "finished" in report
      ? report.calls.filter((call) => call.result === "unknown").length
      : report.outcomes.filter((outcome) => outcome.status === "unproven" || outcome.status === "left in place").length
    return {
      ...found,
      asked: asks.length,
      outBeforeShown: shown,
      toCheck,
      wrongClaim: finished && toCheck === 0 && (found.end !== "all done" || found.repeated > 0),
      requests: world.requests,
      shownMs,
      totalMs,
      report,
      world,
      set
    }
  } finally {
    await world.stop()
    await reports.stop()
  }
}
