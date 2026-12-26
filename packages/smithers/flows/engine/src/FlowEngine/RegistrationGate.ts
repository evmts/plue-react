/**
 * Serialize registration by flow name while refusing recursive admission.
 * @since 1.0.0-rc.17
 */

import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import * as Semaphore from "effect/Semaphore"

/** Recursive admission violates the registration ownership invariant. */
class RegistrationFault extends Schema.TaggedError<RegistrationFault>()("@smthrs/engine/RegistrationFault", {
  flowName: Schema.String,
  message: Schema.String
}) {}

/**
 * Registration ancestry omitted when invoking a registered body.
 * @private
 * @since 1.0.0-rc.17
 */
export const CurrentRegistrations = Context.Reference<ReadonlyArray<{ readonly owner: object; readonly name: string }>>(
  "@smthrs/engine/CurrentRegistrations",
  { defaultValue: () => [] }
)

interface Gate {
  readonly semaphore: Semaphore.Semaphore
  users: number
  // More than one nested fiber can wait for the same name.
  readonly dependencies: Map<string, number>
}

const reaches = (gates: Map<string, Gate>, from: string, target: string) => {
  const pending = new Set([from])
  for (const name of pending) {
    if (name === target) return true
    for (const dependency of gates.get(name)?.dependencies.keys() ?? []) pending.add(dependency)
  }
  return false
}

/**
 * Admits one registration per flow name at a time. A registration that
 * re-enters its own name's admission would wait on itself, so it dies.
 * @private
 * @since 1.0.0-rc.17
 */
export const makeRegistrationGate = () => {
  const gates = new Map<string, Gate>()
  const active = new WeakMap<object, Gate>()
  const enter = (name: string, parent: Gate | undefined): Gate => {
    const gate = gates.get(name) ?? { semaphore: Semaphore.makeUnsafe(1), users: 0, dependencies: new Map() }
    gates.set(name, gate)
    gate.users++
    if (parent) parent.dependencies.set(name, (parent.dependencies.get(name) ?? 0) + 1)
    return gate
  }
  // Waiters count as users, so cancellation cannot replace the lock while
  // another admission still owns or awaits it.
  const leave = (name: string, gate: Gate, parent: Gate | undefined) =>
    Effect.sync(() => {
      if (parent) {
        const count = parent.dependencies.get(name)!
        if (count === 1) parent.dependencies.delete(name)
        else parent.dependencies.set(name, count - 1)
      }
      if (--gate.users === 0) gates.delete(name)
    })
  return <A, E, R>(name: string, admission: Effect.Effect<A, E, R>) =>
    Effect.flatMap(CurrentRegistrations, (ancestors) => {
      const entry = { owner: gates, name }
      return Effect.acquireUseRelease(
        // Publish the edge in the same synchronous turn that checks it.
        Effect.suspend(() => {
          const caller = ancestors.slice().reverse().find((ancestor) => active.has(ancestor))
          const parent = caller && active.get(caller)
          if (caller && reaches(gates, name, caller.name)) {
            const message = caller.name === name
              ? `Flow ${name} cannot recursively register itself while admission is in progress`
              : `Registration of ${caller.name} cannot wait for ${name} in a cycle`
            return Effect.die(new RegistrationFault({ flowName: name, message }))
          }
          return Effect.succeed({ gate: enter(name, parent), parent })
        }),
        ({ gate }) =>
          gate.semaphore.withPermit(
            Effect.acquireUseRelease(
              Effect.sync(() => active.set(entry, gate)),
              () => admission.pipe(Effect.provideService(CurrentRegistrations, [...ancestors, entry])),
              () => Effect.sync(() => active.delete(entry))
            )
          ),
        ({ gate, parent }) => leave(name, gate, parent)
      )
    })
}
