/**
 * The page every side runs in: the live query, the changes to it, and one
 * clock. A change writes a numbered mark into the top row; `watch`, injected
 * into every document, says when that mark was laid out, frame or no frame.
 */
import type { Arm } from "./arms/arm.ts"
import { now, random, type Run, runs, step } from "./rows.ts"

const clock = (): number => performance.timeOrigin + performance.now()

let rows: ReadonlyArray<Run> = []
const listeners = new Set<() => void>()
const drawn = new Map<number, number>()
const waiting = new Map<number, (at: number) => void>()
let mark = 0
const next = random(7)

addEventListener("message", ({ data }) => {
  if (!Array.isArray(data?.marks)) return
  for (const number of data.marks) {
    if (drawn.has(number)) continue
    drawn.set(number, data.at)
    waiting.get(number)?.(data.at)
  }
})

const until = (number: number, within: number): Promise<number | undefined> =>
  new Promise((resolve) => {
    if (drawn.has(number)) return resolve(drawn.get(number))
    const timer = setTimeout(() => resolve(undefined), within)
    waiting.set(number, (at) => {
      clearTimeout(timer)
      resolve(at)
    })
  })

/** The run a mark rides on: stalled and newest, so every side lists it first. */
const marked = (number: number): Run => ({
  ...runs(1)[0]!,
  key: "run-marked",
  number: 0,
  title: `§${number} watch`,
  state: "stalled",
  reason: null,
  queuedAt: new Date(now - 1000).toISOString()
})

/** Runs `act` and answers how long its mark took to be laid out, and the page's longest stall meanwhile. */
const time = async (act: () => void | Promise<void>, number: number, within: number) => {
  let beat = performance.now()
  let stall = 0
  let running = true
  const pulse = (): void => {
    const at = performance.now()
    stall = Math.max(stall, at - beat)
    beat = at
    if (running) setTimeout(pulse, 0)
  }
  setTimeout(pulse, 0)
  await new Promise((resolve) => setTimeout(resolve, 20))
  stall = 0
  beat = performance.now()
  const from = clock()
  await act()
  const at = await until(number, within)
  await new Promise((resolve) => setTimeout(resolve, 10))
  running = false
  return { ms: at === undefined ? undefined : at - from, stall }
}

const publish = (to: ReadonlyArray<Run>): void => {
  rows = to
  for (const listener of listeners) listener()
}

export const page = {
  /** Opens the view over `count` runs. */
  open: (count: number, within = 60_000) => {
    const [first, ...rest] = runs(count - 1)
    // One old run far down every side's order, for search to find. No change touches it or the marked one.
    const zebra: Run = { ...first!, key: "run-zebra", number: 1, state: "done", reason: null, title: "zebra §900001" }
    rows = [marked(0), { ...zebra, queuedAt: rest[Math.floor(count / 2)]!.queuedAt }, ...rest]
    const live = {
      current: () => rows,
      subscribe: (listener: () => void) => {
        listeners.add(listener)
        return () => void listeners.delete(listener)
      }
    }
    const into = document.getElementById("app")!
    return time(() => (globalThis.arm as Arm).mount(into, live, now), 0, within)
  },
  /** Publishes a snapshot in which `changes` runs changed, the marked one among them. */
  change: (changes: number, within = 60_000) => {
    const number = ++mark
    const snapshot = [marked(number), rows[1]!, ...step(rows.slice(2), changes - 1, next)]
    return time(() => publish(snapshot), number, within)
  },
  /** Types a word only one old run has. */
  search: (within = 60_000) => time(() => arm.search!("zebra"), 900_001, within),
  /** Makes the plugin's own code loop forever, and answers the page's longest stall in the `ms` after. */
  hang: async (ms: number) => {
    let beat = performance.now()
    let stall = 0
    const from = beat
    arm.hang!()
    while (performance.now() - from < ms) {
      await new Promise((resolve) => setTimeout(resolve, 0))
      stall = Math.max(stall, performance.now() - beat)
      beat = performance.now()
    }
    return stall
  },
  /**
   * Puts the focus on `target`, in the row of the run called `name`, publishes `turns` snapshots that leave that run
   * alone, and answers how far it strayed on screen, how often it lost the focus, and when it left the screen.
   */
  hold: async (target: HTMLElement, name: string, turns: number) => {
    target.focus({ preventScroll: true })
    const start = target.getBoundingClientRect().top
    let furthest = 0
    let lost = 0
    let gone: number | undefined
    for (let turn = 0; turn < turns; turn++) {
      const mine = rows.findIndex((run) => run.number !== null && `T${run.number} ${run.title}` === name)
      publish([rows[0]!, rows[1]!, rows[mine]!, ...step(rows.slice(2).toSpliced(mine - 2, 1), 20, next)])
      await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 20)))
      if (document.activeElement !== target) {
        lost += 1
        target.focus({ preventScroll: true })
      }
      const { bottom, top } = target.getBoundingClientRect()
      if (bottom < 0 || top > innerHeight) gone ??= turn + 1
      furthest = Math.max(furthest, Math.abs(top - start))
    }
    return { furthest, lost, gone }
  },
  rows: () => rows,
  publish,
  changed: (some: ReadonlyArray<Run>, changes: number) => step(some, changes, next),
  /** Publishes a snapshot with `changes` changes, none to the marked run or the searched one. */
  tick: (changes: number) => publish([...rows.slice(0, 2), ...step(rows.slice(2), changes, next)])
}

declare global {
  var bench: typeof page
}
globalThis.bench = page
