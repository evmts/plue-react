/**
 * Seeded randomness. Every draw the scheduler or the simulator makes is a pure
 * function of a seed, so a ledger can be replayed and a coin can be audited.
 */
import { createHash } from "node:crypto"

/** A fresh uniform stream in [0, 1) for one named purpose. */
export const stream = (...parts) => {
  let state = createHash("sha256").update(JSON.stringify(parts)).digest().readUInt32LE(0)
  return () => {
    state = (state + 0x9e3779b9) >>> 0
    let mixed = state ^ (state >>> 16)
    mixed = Math.imul(mixed, 0x21f0aaad)
    mixed ^= mixed >>> 15
    mixed = Math.imul(mixed, 0x735a2d97)
    mixed ^= mixed >>> 15
    return (mixed >>> 0) / 4294967296
  }
}

export const normal = (uniform) => Math.sqrt(-2 * Math.log(1 - uniform())) * Math.cos(2 * Math.PI * uniform())

const gamma = (uniform, shape) => {
  if (shape < 1) return gamma(uniform, shape + 1) * uniform() ** (1 / shape)
  const d = shape - 1 / 3
  const c = 1 / Math.sqrt(9 * d)
  for (;;) {
    const x = normal(uniform)
    const v = (1 + c * x) ** 3
    if (v > 0 && Math.log(1 - uniform()) < 0.5 * x * x + d - d * v + d * Math.log(v)) return d * v
  }
}

export const beta = (uniform, a, b) => {
  const x = gamma(uniform, a)
  const y = gamma(uniform, b)
  return x + y === 0 ? (uniform() < a / (a + b) ? 1 : 0) : x / (x + y)
}

/** The index drawn from unnormalised weights. */
export const pick = (uniform, weights) => {
  let total = 0
  for (const weight of weights) total += weight
  let mark = uniform() * total
  for (let index = 0; index < weights.length; index += 1) {
    mark -= weights[index]
    if (mark < 0) return index
  }
  return weights.length - 1
}
