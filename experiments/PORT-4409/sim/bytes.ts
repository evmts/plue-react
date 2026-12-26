/**
 * Content keys without content: in the simulated world the bytes a check reads are fixed by the set of parts that touch
 * them, whatever order those parts were applied in, so that set is the key.
 */

import type { View } from "../src/evidence.ts"
import type { Bytes, Part } from "./world.ts"

export const makeBytes = (bytes: Bytes) => {
  // Each distinct set of parts is one number; adding a part to a set is remembered.
  const sets: Array<ReadonlyArray<Part>> = [[]]
  const numbers = new Map<string, number>([["", 0]])
  const added = new Map<string, number>()
  const add = (set: number, part: Part): number => {
    const step = `${set}+${part}`
    const seen = added.get(step)
    if (seen !== undefined) return seen
    const next = [...sets[set]!, part].sort((left, right) => left - right)
    const name = next.join()
    let number = numbers.get(name)
    if (number === undefined) {
      number = sets.push(next) - 1
      numbers.set(name, number)
    }
    added.set(step, number)
    return number
  }
  interface Node {
    readonly sets: ReadonlyArray<number>
    readonly view: View
    readonly next: Map<Part, Node>
  }
  const node = (held: ReadonlyArray<number>): Node => ({
    sets: held,
    view: new Map(held.map((set, check) => [check, `${check}@${set}`])),
    next: new Map()
  })
  const genesis = Array.from({ length: bytes.checks }, () => 0)
  const grow = (held: ReadonlyArray<number>, part: Part): ReadonlyArray<number> => {
    const next = [...held]
    for (const check of bytes.reads(part)) next[check] = add(next[check]!, part)
    return next
  }
  const extend = (from: Node, part: Part): Node => {
    let to = from.next.get(part)
    if (to === undefined) {
      to = node(grow(from.sets, part))
      from.next.set(part, to)
    }
    return to
  }
  // Views are remembered from the target's tip on. When the tip moves, what was remembered about older tips goes.
  let tip: ReadonlyArray<Part> = []
  let root = node(genesis)
  const others = new Map<string, View>()
  const onTip = (tree: ReadonlyArray<Part>): boolean =>
    tree.length >= tip.length && tip.every((part, index) => tree[index] === part)
  return {
    /** Remembers views from this tree on. */
    settle: (tree: ReadonlyArray<Part>): void => {
      if (tree.length === tip.length && onTip(tree)) return
      root = onTip(tree) ? node(tree.slice(tip.length).reduce(grow, root.sets)) : node(tree.reduce(grow, genesis))
      others.clear()
      tip = [...tree]
    },
    /** The view of a tree. */
    view: (tree: ReadonlyArray<Part>): View => {
      if (onTip(tree)) return tree.slice(tip.length).reduce(extend, root).view
      const name = tree.join()
      let seen = others.get(name)
      if (seen === undefined) {
        seen = node(tree.reduce(grow, genesis)).view
        others.set(name, seen)
      }
      return seen
    }
  }
}
