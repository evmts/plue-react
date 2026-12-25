/** Runs one crash trial: a fake provider, a client that is SIGKILLed, then two clients racing to recover. */
import { type ChildProcess, spawn } from "node:child_process"
import { mkdtempSync } from "node:fs"
import { createServer, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { join } from "node:path"
import type { ClientOptions } from "./flow.ts"
import { type Arm, type Decision, isLookupCapable, isUnresolvable, type Trial } from "./plan.ts"

/** The provider's promise: an accepted request lands within this long, or never. */
export const SETTLES_WITHIN_MS = 4_000
/** Lands a late write even if recovery never contacts the provider. */
const LATEST_LANDING_MS = 3_000
const CLIENT_TIMEOUT_MS = 60_000

export interface Outcome {
  readonly trial: Trial
  readonly arm: Arm
  readonly effects: number
  readonly decisions: ReadonlyArray<Decision>
  readonly duplicate: boolean
  readonly conflict: boolean
  readonly stopped: boolean
  /** Both clients completed with the receipt of the one effect that exists. */
  readonly recovered: boolean
  /** Empty when the trial exercised the crash it was meant to. */
  readonly invalid: string
}

export const judge = (
  effects: ReadonlyArray<string>,
  decisions: ReadonlyArray<Decision>
): Pick<Outcome, "duplicate" | "conflict" | "stopped" | "recovered"> => {
  const [first] = decisions
  const agree = decisions.every((d) => JSON.stringify(d) === JSON.stringify(first))
  // "Completed" with a receipt the provider never issued contradicts the provider.
  const untrue = decisions.some((d) => d._tag === "completed" && !effects.includes(d.receipt))
  return {
    duplicate: effects.length > 1,
    conflict: !agree || untrue,
    stopped: decisions.length > 0 && decisions.every((d) => d._tag === "stopped"),
    recovered: effects.length === 1 && decisions.length > 0 &&
      decisions.every((d) => d._tag === "completed" && d.receipt === effects[0])
  }
}

export const runTrial = async (arm: Arm, trial: Trial, scratch: string, clientPath: string): Promise<Outcome> => {
  const directory = mkdtempSync(join(scratch, `${arm}-${trial.id}-`))
  const objects: Array<{ readonly key: string; readonly receipt: string }> = []
  const problems: Array<string> = []
  let victim: ChildProcess | undefined
  let crashedAt: string | undefined
  let acceptedAt = 0
  let landing: (() => void) | undefined
  let landed: Promise<void> = Promise.resolve()

  const kill = (boundary: string) => {
    if (crashedAt !== undefined) problems.push(`second crash at ${boundary}`)
    crashedAt = boundary
    victim!.kill("SIGKILL")
  }
  const apply = (key: string) => {
    const existing = objects.find((object) => object.key === key)
    if (trial.provider === "enforces-key" && existing !== undefined) return existing.receipt
    const receipt = `r${objects.length + 1}`
    objects.push({ key, receipt })
    return receipt
  }
  const reply = (response: ServerResponse, receipt: string | null) => {
    response.setHeader("content-type", "application/json")
    response.end(JSON.stringify({ receipt }))
  }

  const server = createServer((request, response) => {
    const path = request.url!.slice(1)
    const key = String(request.headers["idempotency-key"])
    const fromVictim = request.headers["x-client"] === "victim"
    if (path.startsWith("crash/")) return kill(path.slice("crash/".length))
    if (fromVictim && path === "effect" && trial.boundary === "applied-no-reply") {
      apply(key)
      return kill(trial.boundary)
    }
    if (fromVictim && path === "effect" && trial.boundary === "in-flight") {
      acceptedAt = Date.now()
      if (trial.provider === "enforces-key") {
        // An enforcing provider claims the key when it accepts the request.
        apply(key)
        return kill(trial.boundary)
      }
      landed = new Promise((resolve) => {
        const land = () => {
          landing = undefined
          clearTimeout(latest)
          apply(key)
          if (Date.now() - acceptedAt >= SETTLES_WITHIN_MS) problems.push("landed after the declared bound")
          resolve()
        }
        const latest = setTimeout(land, LATEST_LANDING_MS)
        if (trial.landing === "early") land()
        else {
          landing = () => {
            landing = undefined
            const left = acceptedAt + LATEST_LANDING_MS - Date.now()
            setTimeout(land, Math.max(0, Math.min(trial.landAfterMs, left)))
            clearTimeout(latest)
          }
        }
      })
      return kill(trial.boundary)
    }
    // `find` reports only what has landed: a truthful, current, complete lookup.
    if (path === "find") reply(response, objects.find((object) => object.key === key)?.receipt ?? null)
    else reply(response, apply(key))
    if (!fromVictim) landing?.()
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

  const start = (client: string) => {
    const options: ClientOptions = {
      arm,
      provider: trial.provider,
      url,
      client,
      crashAt: client === "victim" ? trial.boundary : undefined,
      directory,
      settlesWithinMs: SETTLES_WITHIN_MS
    }
    const child = spawn(process.execPath, [clientPath, JSON.stringify(options)], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, NODE_COMPILE_CACHE: join(scratch, "compile-cache") },
      timeout: CLIENT_TIMEOUT_MS,
      killSignal: "SIGKILL"
    })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (chunk) => stdout += chunk)
    child.stderr.on("data", (chunk) => stderr += chunk)
    const closed = new Promise<{ signal: string | null; stdout: string; stderr: string }>((resolve) =>
      child.on("close", (_code, signal) => resolve({ signal, stdout, stderr }))
    )
    return { child, closed }
  }

  const first = start("victim")
  victim = first.child
  const death = await first.closed
  if (crashedAt !== trial.boundary || death.signal !== "SIGKILL") {
    problems.push(`crashed at ${crashedAt}: ${death.stdout}${death.stderr}`.slice(0, 600))
  }

  const decisions = await Promise.all(["restarted", "second"].map(async (client): Promise<Decision> => {
    const { stderr, stdout } = await start(client).closed
    try {
      // The engine logs to stdout first; the decision is the last line.
      return JSON.parse(stdout.trim().split("\n").at(-1)!) as Decision
    } catch {
      return { _tag: "error", detail: `no decision: ${stderr.slice(0, 400)}` }
    }
  }))
  // Count effects only after nothing is left in flight.
  await landed
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))

  const receipts = objects.map((object) => object.receipt)
  return { trial, arm, effects: receipts.length, decisions, ...judge(receipts, decisions), invalid: problems.join("; ") }
}

export const summarize = (outcomes: ReadonlyArray<Outcome>) => {
  const count = (f: (o: Outcome) => boolean) => outcomes.filter(f).length
  const unresolvable = outcomes.filter((o) => isUnresolvable(o.trial))
  const lookupCapable = outcomes.filter((o) => isLookupCapable(o.trial))
  const provable = outcomes.filter((o) => !isUnresolvable(o.trial) && !isLookupCapable(o.trial))
  return {
    trials: outcomes.length,
    invalid: count((o) => o.invalid !== ""),
    errors: count((o) => o.decisions.some((d) => d._tag === "error")),
    duplicates: count((o) => o.duplicate),
    conflicts: count((o) => o.conflict),
    unresolvableStopped: `${unresolvable.filter((o) => o.stopped).length}/${unresolvable.length}`,
    lookupCapableRecovered: `${lookupCapable.filter((o) => o.recovered).length}/${lookupCapable.length}`,
    opaqueProvableRecovered: `${provable.filter((o) => o.recovered).length}/${provable.length}`
  }
}
export type Summary = ReturnType<typeof summarize>

const ratio = (value: string) => {
  const [part, whole] = value.split("/").map(Number)
  return whole === 0 ? 1 : part! / whole!
}
/** The go criteria, fixed before the run. */
export const passes = (s: Summary) =>
  s.invalid === 0 && s.duplicates === 0 && s.conflicts === 0 &&
  ratio(s.unresolvableStopped) === 1 && ratio(s.lookupCapableRecovered) >= 0.95
