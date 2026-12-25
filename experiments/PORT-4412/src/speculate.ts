/**
 * Approach C, part 2: run steps at once and return what running them one by
 * one would have.
 *
 * Nothing about files is declared or predicted. The order of the plan is the
 * specification. Every step starts on the best view available and its file
 * observations are recorded. A step's layer is committed only in plan order,
 * and only when the committed history shows it exactly what it saw. Otherwise
 * it runs again, now knowing which steps it depends on.
 *
 * The first step not yet committed always runs on final history, so its result
 * is always accepted: every plan finishes, whatever its steps do.
 */
import { type Base, influences, type Layer, type Reads, sameObservations, touches } from "./layers.ts"

export interface Step {
  readonly id: string
  /** Steps this one must follow whatever their files say. Only files pass between steps here, not values. */
  readonly after?: ReadonlyArray<string> | undefined
  /** Work that must happen exactly once: it never runs on a guess (`compensable`, `irreversible`). */
  readonly once?: boolean | undefined
}

export interface Outcome {
  readonly code: number
  readonly reads: Reads
  readonly layer: Layer
}

export interface Running {
  readonly done: Promise<Outcome>
  readonly cancel: () => void
}

export interface Host<S extends Step> {
  readonly base: Base
  readonly start: (step: S, view: ReadonlyArray<Layer>, attempt: number) => Running
}

export interface Options {
  readonly concurrency: number
  /** Steps each step is expected to depend on: `Report.graph` of an earlier run. A hint, never trusted. */
  readonly learned?: ReadonlyMap<string, ReadonlyArray<string>> | undefined
  /** How often one step may run before it waits for certainty. */
  readonly attempts?: number | undefined
  /** Replaceable only so tests can prove that the check is what keeps results right. */
  readonly validate?: typeof sameObservations | undefined
}

export interface Report {
  readonly ok: boolean
  /** The step that failed, exactly as it would have failed alone. */
  readonly failed?: { readonly id: string; readonly code: number } | undefined
  /** Accepted layers, oldest first. */
  readonly layers: ReadonlyArray<Layer>
  readonly runs: ReadonlyMap<string, number>
  /** Which earlier steps each step actually depended on. */
  readonly graph: ReadonlyMap<string, ReadonlyArray<string>>
  readonly reads: ReadonlyMap<string, Reads>
}

interface Result extends Outcome {
  readonly view: ReadonlyArray<Layer>
}

export const speculate = async <S extends Step>(
  steps: ReadonlyArray<S>,
  host: Host<S>,
  options: Options
): Promise<Report> => {
  const validate = options.validate ?? sameObservations
  const attempts = options.attempts ?? 3
  if (!(options.concurrency >= 1)) throw new Error("concurrency must be at least 1")
  const order = new Map(steps.map((step, index) => [step.id, index]))
  if (order.size !== steps.length) throw new Error("two steps share an id")
  const required = steps.map((step, index) =>
    (step.after ?? []).map((id) => {
      const at = order.get(id)
      if (at === undefined || at >= index) throw new Error(`step ${step.id} must come after ${id}`)
      return at
    })
  )
  const expected = steps.map((step, index) =>
    (options.learned?.get(step.id) ?? []).flatMap((id) => {
      const at = order.get(id)
      return at === undefined || at >= index ? [] : [at]
    })
  )
  const results: Array<Result | undefined> = steps.map(() => undefined)
  /** Whether the current history shows a finished step what it saw. */
  const fresh = steps.map(() => false)
  const running = new Map<number, Running>()
  const runs = steps.map(() => 0)
  let committed = 0

  const viewBefore = (index: number): ReadonlyArray<Layer> =>
    results.slice(0, index).flatMap((result) => result !== undefined && result.code === 0 ? [result.layer] : [])

  const refresh = (index: number): void => {
    const result = results[index]!
    fresh[index] = validate(host.base, result.reads, result.view, viewBefore(index))
  }

  /** Which earlier steps each finished step used, as far as anyone can tell now. Forgotten when that may change. */
  const used: Array<ReadonlySet<number> | undefined> = steps.map(() => undefined)

  /** Earlier steps a step waits for: those it used last time, or those it is expected to use. */
  const producers = (index: number): Iterable<number> => {
    const result = results[index]
    if (result === undefined) return [...required[index]!, ...expected[index]!]
    let known = used[index]
    if (known === undefined) {
      const needed = influences(host.base, result.reads, viewBefore(index))
      known = new Set(required[index]!)
      for (let at = 0; at < index; at++) if (needed.has(results[at]?.layer as Layer)) (known as Set<number>).add(at)
      used[index] = known
    }
    return known
  }

  /** Steps whose result is settled as far as anyone can tell now. */
  const settled = (): ReadonlyArray<boolean> => {
    const solid: Array<boolean> = []
    for (let index = 0; index < steps.length; index++) {
      solid.push(
        index < committed || (results[index] !== undefined && fresh[index]! && !running.has(index) &&
          [...producers(index)].every((at) => solid[at]))
      )
    }
    return solid
  }

  return new Promise<Report>((resolve, reject) => {
    let over = false
    const finish = (failed?: Report["failed"]) => {
      over = true
      for (const attempt of running.values()) attempt.cancel()
      const accepted = results.slice(0, committed) as ReadonlyArray<Result>
      resolve({
        ok: failed === undefined,
        failed,
        layers: accepted.map((result) => result.layer),
        runs: new Map(steps.map((step, index) => [step.id, runs[index]!])),
        graph: new Map(accepted.map((_, index) => [steps[index]!.id, [...producers(index)].sort((left, right) => left - right).map((at) => steps[at]!.id)])),
        reads: new Map(accepted.map((result, index) => [steps[index]!.id, result.reads]))
      })
    }

    const start = (index: number) => {
      const view = viewBefore(index)
      const attempt = host.start(steps[index]!, view, ++runs[index]!)
      running.set(index, attempt)
      const abort = (cause: unknown) => {
        if (over) return
        over = true
        for (const other of running.values()) other.cancel()
        reject(cause)
      }
      // A cancelled attempt was removed already: neither its result nor its error is wanted.
      const wanted = () => !over && running.get(index) === attempt
      attempt.done.then((outcome) => {
        if (!wanted()) return
        running.delete(index)
        const previous = results[index]
        results[index] = { ...outcome, view }
        used[index] = undefined
        refresh(index)
        for (let later = index + 1; later < steps.length; later++) {
          const result = results[later]
          if (result === undefined) continue
          const moved = [previous?.layer, outcome.layer].some((layer) => layer !== undefined && touches(layer, result.reads))
          if (!moved) continue
          used[later] = undefined
          refresh(later)
        }
        advance()
      }, (cause: unknown) => {
        if (wanted()) abort(cause)
      }).catch(abort)
    }

    const advance = () => {
      while (committed < steps.length && results[committed] !== undefined && !running.has(committed)) {
        refresh(committed)
        if (!fresh[committed]) break
        const { code } = results[committed]!
        if (code !== 0) return finish({ id: steps[committed]!.id, code })
        committed++
      }
      if (committed === steps.length) return finish()
      const solid = settled()
      for (let index = committed; index < steps.length; index++) {
        if (running.has(index) || (results[index] !== undefined && fresh[index])) continue
        if (index === committed) {
          // The one step that cannot be wrong never waits for ones that can.
          if (running.size >= options.concurrency) {
            const youngest = Math.max(...running.keys())
            const attempt = running.get(youngest)!
            running.delete(youngest)
            attempt.cancel()
          }
          start(index)
          continue
        }
        if (running.size >= options.concurrency) break
        if (steps[index]!.once || runs[index]! >= attempts) continue
        if ([...producers(index)].every((at) => solid[at])) start(index)
      }
    }
    advance()
  })
}
