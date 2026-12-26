/**
 * Says which declared fields differ between two versions of one step.
 *
 * `changedFields` answers in `PlanDiff`'s labels and order. `scheduling`
 * covers the approved fields a step key does not fold: a plan whose priority
 * or ordering changed has a new approval digest while `PlanDiff` calls every
 * node unchanged.
 */
import { canonical, type Declaration, mapIdentities } from "./Codec.ts"

const same = (left: unknown, right: unknown): boolean =>
  left === right || (left !== undefined && right !== undefined && canonical(left) === canonical(right))

export const changedFields = (
  before: Declaration,
  after: Declaration,
  rekeyed: (id: string) => boolean
): ReadonlyArray<string> => {
  const changed: Array<string> = []
  const [left, right] = [before.material, after.material]
  if (left.version !== right.version) changed.push("version")
  if (left.kind !== right.kind) changed.push("kind")
  if (!same(left.body, right.body)) changed.push("body")
  if (left.nondeterministic !== right.nondeterministic) changed.push("nondeterministic")
  if (!same(left.effects, right.effects)) changed.push("effects")
  if (!same(left.placement, right.placement)) changed.push("placement")
  for (let index = 0; index < Math.max(left.inputs.length, right.inputs.length); index++) {
    const next = right.inputs[index]
    if (!same(left.inputs[index], next) || (next !== undefined && next._tag !== "Literal" && rekeyed(next.from))) {
      changed.push(`input[${index}]`)
    }
  }
  if (!same(left.layers, right.layers)) changed.push("layers")
  if (!same(left.capabilities, right.capabilities)) changed.push("capabilities")
  return changed
}

/**
 * Whether the only declared change is a function identity that lasts one
 * process. The compiler gives one to every function declared without
 * `Node.capture`, so planning the same source again moves its key.
 */
export const reissued = (before: Declaration, after: Declaration, declared: ReadonlyArray<string>): boolean => {
  if (declared.length !== 1 || declared[0] !== "body") return false
  try {
    const [left, right] = [before, after].map(({ material }) => mapIdentities(material.body, () => null))
    return same(left, right)
  } catch (cause) {
    // Too deep to walk, so nothing shows that this is not an edit.
    if (cause instanceof RangeError) return false
    throw cause
  }
}

export const scheduling = (before: Declaration, after: Declaration): ReadonlyArray<string> => [
  ...(before.kind === after.kind ? [] : ["role"]),
  ...(["dependsOn", "conflicts", "strategy", "runtime", "priority"] as const).filter((field) =>
    !same(before[field], after[field])
  )
]
