/** A small seeded linear congruential generator, so every failure can be run again. */
export const random = (seed: number) => {
  let state = 1 + Math.abs(seed) % 2147483645
  const next = (): number => {
    state = state * 48271 % 2147483647
    return state / 2147483647
  }
  for (let warm = 0; warm < 8; warm++) next()
  const below = (limit: number): number => Math.floor(next() * limit)
  return { next, below, pick: <A>(values: ReadonlyArray<A>): A => values[below(values.length)]! }
}
