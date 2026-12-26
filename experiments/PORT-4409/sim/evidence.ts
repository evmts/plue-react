/** The evidence queue over the simulated world. */

import { certify, makeLedger } from "../src/evidence.ts"
import type { Settings } from "../src/queue.ts"
import { decide, defaults } from "../src/queue.ts"
import { makeBytes } from "./bytes.ts"
import type { Bytes, Execution, Part, Queue, Workload } from "./world.ts"
import { partOf } from "./world.ts"

export const evidence = (settings: Settings = defaults) => (bytes: Bytes, workload: Workload): Queue => {
  const ledger = makeLedger()
  const content = makeBytes(bytes)
  let tip: ReadonlyArray<Part> = []
  let ready: Array<number> = []
  let proposed: Array<number> = []
  const revs = new Map<number, number>()
  const attempts = new Map<number, number>()
  const overtaken = new Map<number, number>()
  const working = new Map<number, number>()
  const rejected: Array<number> = []
  const running = new Set<string>()
  const part = (id: number): Part => partOf(id, revs.get(id) ?? 0)
  const on = (changes: ReadonlyArray<number>): ReadonlyArray<Part> => [...tip, ...changes.map(part)]
  return {
    started: (name) => void running.add(name),
    stopped: (name) => void running.delete(name),
    propose: (id) => void proposed.push(id),
    enqueue: (id) => {
      proposed = proposed.filter((other) => other !== id)
      ready.push(id)
    },
    foreign: (id) => {
      tip = [...tip, partOf(id, 0)]
      content.settle(tip)
    },
    finished: (name, passed) => {
      running.delete(name)
      ledger.record(name, passed)
    },
    repaired: (id) => {
      working.delete(id)
      revs.set(id, (revs.get(id) ?? 0) + 1)
      ready.push(id)
    },
    orders: () => {
      const view = (changes: ReadonlyArray<number>) => content.view(on(changes))
      const situation = {
        verdict: ledger.verdict,
        overtaken: (id: number) => overtaken.get(id) ?? 0,
        running: (key: string) => running.has(key),
        seconds: (check: number) => workload.checks[check]!,
        view
      }
      let decision = decide(settings, { ...situation, ready, proposed })
      while (decision.blame.length > 0) {
        for (const { change } of decision.blame) {
          ready = ready.filter((other) => other !== change)
          const used = attempts.get(change) ?? 0
          if (used >= workload.maxAttempts) rejected.push(change)
          else {
            attempts.set(change, used + 1)
            working.set(change, used + 1)
          }
        }
        decision = decide(settings, { ...situation, ready, proposed })
      }
      let tree: ReadonlyArray<Part> | undefined
      if (decision.land.length > 0) {
        const next = on(decision.land)
        if (certify(ledger, content.view(tip), content.view(next)) === undefined) {
          throw new Error(`the planner asked to land an unproven tree: ${decision.land.join()}`)
        }
        tree = next
        tip = next
        content.settle(tip)
        ready = ready.filter((change) => !decision.land.includes(change))
        for (const change of decision.overtook) overtaken.set(change, (overtaken.get(change) ?? 0) + 1)
      }
      return {
        // After a landing the queue is asked again, about the new tip.
        executions: tree !== undefined ? [] : decision.wants.map((want): Execution => ({
          name: want.key,
          check: want.check,
          parts: on(want.changes),
          setup: true,
          spare: want.spare
        })),
        tree,
        repairs: [...working].map(([id, attempt]) => ({ id, attempt })),
        rejected: rejected.splice(0)
      }
    }
  }
}
