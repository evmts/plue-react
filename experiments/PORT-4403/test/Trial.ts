/** One random deploy: a run parked under one program, picked up under an edit of it. */

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Host from "./Host.ts"
import * as Programs from "./Programs.ts"

/** Fresh databases. Nothing here deletes them: set EXPERIMENT_TMP to choose where they go. */
const root = mkdtempSync(join(process.env["EXPERIMENT_TMP"] ?? tmpdir(), "port-4403-"))
let files = 0
export const file = (): string => join(root, `${++files}.sqlite`)

/**
 * `upgrade` is the candidate. `published` is the package as it ships. `unguarded`
 * is the package as it ships with the second build on another host id, where its
 * plan check does not fire: steps then replay by address, which is what lifting
 * the check alone would do.
 */
export type Mode = "upgrade" | "published" | "unguarded"

export interface Trial {
  readonly seed: number
  readonly before: Programs.Program
  readonly after: Programs.Program
  readonly status: string
  readonly value: unknown
  readonly code: string | undefined
  /** What a fresh run of the new program returns. */
  readonly expected: unknown
  readonly done: ReadonlyArray<string>
  readonly made: ReadonlyArray<string>
  /** Calls the new program makes that nothing the run did stands for. */
  readonly missing: ReadonlyArray<string>
  /** Whether a write the run made was replaced by another of the same action. */
  readonly conflict: boolean
  /** Writes that happened more often than the old and the new program ever ask for. */
  readonly repeated: ReadonlyArray<string>
  readonly waiting: { readonly reason?: string } | undefined
  readonly preview: Awaited<ReturnType<Host.Host["preview"]>> | undefined
}

export const run = async (seed: number, mode: Mode): Promise<Trial> => {
  const random = Programs.randomOf(seed)
  const before = Programs.programOf(random)
  const after = Programs.editOf(random, before, 2)
  const world: Programs.World = []
  const database = file()
  const build = (program: Programs.Program, release: number): Host.Build => ({
    flow: Programs.flowOf(program),
    implementations: Programs.implementations(program, world),
    ...(mode === "upgrade" ? { policy: { release } } : {})
  })

  const first = Host.open(database, build(before, 1), "host-1")
  const parked = await first.start("run", { id: "run" })
  await first.close()
  const done = [...world]
  // A run may park before steps beside the gate have started, never after ones behind it have.
  if (parked.status !== "suspended" || difference(done, Programs.predict(before, "gate").calls).length > 0) {
    throw new Error(`seed ${seed}: the old program did not park as predicted: ${parked.status} ${parked.message}`)
  }

  const second = Host.open(database, build(after, 2), mode === "unguarded" ? "host-2" : "host-1")
  const preview = mode === "upgrade" ? await second.preview("run") : undefined
  const settled = await second.approve("run", "gate")
  const waiting = await second.waiting("run")
  await second.close()

  const fresh = Programs.predict(after)
  const [added, removed] = [Programs.unexplained(fresh.calls, done), Programs.unexplained(done, fresh.calls)]
  const tagOf = (made: string) => made.slice(0, made.indexOf("("))
  const allowed = [...done, ...added]
  // A new version of a read has to be read again. A new version of a write does not undo the old one.
  const standing = done.filter((made) =>
    made.startsWith("write/") || before.versions[tagOf(made) as "read/A"] === after.versions[tagOf(made) as "read/A"]
  )
  return {
    seed,
    before,
    after,
    status: settled.status,
    value: settled.value,
    code: settled.code,
    expected: fresh.value,
    done,
    made: world.slice(done.length),
    missing: difference(fresh.calls, standing),
    conflict: added.some((made) => removed.some((other) => tagOf(other) === tagOf(made))),
    repeated: Programs.unexplained(world, allowed),
    waiting: waiting as never,
    preview
  }
}

/** `calls` without `others`, one for one. */
export const difference = (calls: ReadonlyArray<string>, others: ReadonlyArray<string>): ReadonlyArray<string> => {
  const left = Programs.countsOf(others)
  return calls.filter((made) => {
    const count = left.get(made) ?? 0
    left.set(made, count - 1)
    return count <= 0
  })
}

const same = (left: unknown, right: unknown) => {
  const text = (value: unknown) =>
    JSON.stringify(
      typeof value === "object" && value !== null ? Object.entries(value).sort(([a], [b]) => a < b ? -1 : 1) : value
    )
  return text(left) === text(right)
}

/** Everything wrong with a trial, in words. Empty is a pass. */
export const faults = (trial: Trial): ReadonlyArray<string> => {
  const found: Array<string> = []
  const sorted = (calls: ReadonlyArray<string>) => [...calls].sort().join(" ")
  if (trial.repeated.length > 0) found.push(`repeated a write: ${trial.repeated.join(" ")}`)
  if (trial.status === "completed") {
    if (trial.conflict) found.push("completed although a write was replaced by another")
    if (!same(trial.value, trial.expected)) {
      found.push(`stale value: ${JSON.stringify(trial.value)} is not ${JSON.stringify(trial.expected)}`)
    }
    if (sorted(trial.made) !== sorted(trial.missing)) {
      found.push(`made ${sorted(trial.made)}, needed ${sorted(trial.missing)}`)
    }
  } else if (trial.status === "suspended") {
    if (trial.waiting?.reason !== "upgrade") found.push(`parked on ${trial.waiting?.reason}`)
    if (difference(trial.made, trial.missing).length > 0) found.push(`held, and made ${sorted(trial.made)}`)
    if (!trial.conflict && !needless(trial)) found.push("held without a reason")
  } else found.push(`${trial.status}: ${trial.code}`)
  const preview = trial.preview
  if (preview !== undefined) {
    const held = trial.status === "suspended"
    if (preview.verdict === "held" !== held && !(held && preview.mayHold.length > 0)) {
      found.push(`preview said ${preview.verdict}`)
    }
    if (preview.verdict === "held" && trial.made.length > 0) found.push("a held run moved")
  }
  return found
}

/** A hold on a write that a later write, whose input is not known yet, may turn out to account for. */
export const needless = (trial: Trial): boolean =>
  !trial.conflict && trial.preview !== undefined &&
  trial.preview.holds.some((hold) =>
    trial.preview!.steps.some((step) =>
      step.action === hold.action && step.outcome === "later" && step.why.startsWith("reads")
    )
  )
