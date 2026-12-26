/** Generated trees: the same seed is the same tree everywhere. */
import type { Shape } from "../src/flows.ts"

/** A tree of at most three levels below its root; every fourth seed has a leaf that fails. */
export const generate = (seed: number): Shape => {
  let state = seed * 2_654_435_761 % 0x1_0000_0000
  const random = (below: number) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0
    return (state >>> 16) % below
  }
  const grow = (depth: number): Shape =>
    depth === 0 || random(3) === 0 ? random(30) : Array.from({ length: random(4) }, () => grow(depth - 1))
  const children = Array.from({ length: 1 + random(3) }, () => grow(2))
  return seed % 4 === 0 ? [...children, [1, "x"]] : children
}
