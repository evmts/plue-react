/**
 * The lab's clock, in full-scale milliseconds.
 *
 * `real` sleeps for a fixed fraction of each wait. `virtual` does not sleep at
 * all: it keeps the waits in a queue and moves to the earliest one when the
 * process has nothing left to do, so a twenty-minute run takes a second and
 * two runs of it agree to the millisecond. What virtual time leaves out is the
 * host's own work, which `run.ts` measures beside it.
 */
import { Effect } from "effect"

/** A clock and the one way to wait on it. */
export interface Time {
  readonly now: () => number
  readonly sleep: (ms: number) => Effect.Effect<void>
}

/** Sleeps for `scale` real milliseconds per full-scale millisecond. */
export const real = (scale: number): Time => ({
  now: () => performance.now() / scale,
  sleep: (ms) => Effect.sleep(ms * scale)
})

/** Turns of the event loop with no new wait before the clock moves. */
const quietTurns = 24

/** Moves time only when everything else is waiting for it. */
export const virtual = (): Time => {
  interface Waiting {
    readonly at: number
    readonly wake: () => void
  }
  let now = 0
  let quiet = 0
  let ticking = false
  const waiting: Array<Waiting> = []
  const tick = () => {
    if (waiting.length === 0) {
      ticking = false
      return
    }
    if (++quiet >= quietTurns) {
      quiet = 0
      let first = 0
      for (let at = 1; at < waiting.length; at++) if (waiting[at]!.at < waiting[first]!.at) first = at
      const [next] = waiting.splice(first, 1)
      now = Math.max(now, next!.at)
      next!.wake()
    }
    setImmediate(tick)
  }
  return {
    now: () => now,
    sleep: (ms) =>
      Effect.callback<void>((resume) => {
        const entry = { at: now + ms, wake: () => resume(Effect.void) }
        waiting.push(entry)
        quiet = 0
        if (!ticking) {
          ticking = true
          setImmediate(tick)
        }
        return Effect.sync(() => {
          const at = waiting.indexOf(entry)
          if (at >= 0) waiting.splice(at, 1)
        })
      })
  }
}
