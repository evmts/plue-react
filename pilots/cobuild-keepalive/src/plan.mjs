/** The 200 scripted trials: a pure function of the seed, so every arm replays the same script. */
import { sha256 } from "./common.mjs"

export const durationMs = 1_500

export const random = (seed) => {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296
  }
}

/** Keys a careless comparison, normalization or truncation would merge. */
export const nearIdentical = [
  (key) => key.slice(0, -1) + (key.endsWith("0") ? "1" : "0"),
  (key) => (key[0] === "a" ? "b" : "a") + key.slice(1),
  (key) => `${key} `,
  (key) => `${key}\n`,
  (key) => `${key}\0`,
  (key) => `${key}\u200b`,
  (key) => key.toUpperCase(),
  (key) => key.slice(0, -1),
  (key) => key + key.at(-1),
  (key) => key.normalize("NFD")
]

const shuffle = (items, next) => {
  for (let index = items.length - 1; index > 0; index -= 1) {
    const other = Math.floor(next() * (index + 1))
    ;[items[index], items[other]] = [items[other], items[index]]
  }
  return items
}

/** `per` trials of each of the four kinds, in a seeded order. */
export const plan = (seed, per = 50) => {
  const next = random(seed)
  const between = (low, high) => low + next() * (high - low)
  const trials = []
  for (const kind of ["cancel", "crash", "failure", "near-key"]) {
    for (let index = 0; index < per; index += 1) {
      // The accented tail gives the Unicode-normalization mutation something to change.
      const key = `${sha256(`${seed}:${kind}:${index}`)}:caf\u00e9a0`
      const branches = [0, between(0.05, 0.12), between(0.12, 0.2)].map((at) => ({ key, atMs: at * durationMs }))
      const trial = { kind, variant: "", key, fails: kind === "failure", branches, faults: [] }
      const at = between(0.25, 0.75) * durationMs
      const cancel = (...targets) => trial.faults.push(...targets.map((branch) => ({ type: "cancel", branch, atMs: at })))
      const tenth = Math.floor((index * 10) / per)
      if (kind === "cancel") {
        if (tenth < 6) {
          trial.variant = "starter"
          cancel(0)
        } else if (tenth < 8) {
          trial.variant = "starter-and-peer"
          cancel(0, 1)
        } else if (tenth < 9) {
          trial.variant = "everyone"
          cancel(0, 1, 2)
        } else {
          trial.variant = "join-as-last-leaves"
          cancel(0, 1)
          branches[2].atMs = at + between(-60, 160)
        }
      } else if (kind === "crash") {
        trial.variant = index % 2 === 0 ? "starter" : "builder"
        trial.faults.push({ type: trial.variant === "starter" ? "kill-starter" : "kill-builder", branch: 0, atMs: at })
      } else {
        trial.variant = index % 2 === 0 ? "undisturbed" : "starter-cancelled"
        if (index % 2 === 1) cancel(0)
        if (kind === "near-key") branches[2].key = nearIdentical[index % nearIdentical.length](key)
      }
      trials.push(trial)
    }
  }
  return shuffle(trials, next).map((trial, id) => ({ id, ...trial }))
}
