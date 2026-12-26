/**
 * One closed, replayable execution of an Effect program under an explicit list of preemptions.
 *
 * A *point* is a run-loop check at which the Effect runtime is able to preempt the running fiber and at which doing so
 * can change what happens next. Points are numbered in the order an execution reaches them. A schedule is an ascending
 * list of point numbers; everything between two of them is ordinary cooperative scheduling. The same program, input and
 * schedule therefore always give the same execution.
 */
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import type * as Exit from "effect/Exit"
import type * as Fiber from "effect/Fiber"
import * as Scheduler from "effect/Scheduler"

type AnyFiber = Fiber.Fiber<unknown, unknown>

/** The program under test, with its failure already captured. */
export type Program = Effect.Effect<Exit.Exit<unknown, unknown>>

export interface Limits {
  /** Queued tasks and timer wakes one execution may run. */
  readonly maxSteps: number
  /** Run-loop checks one execution may make. Bounds a synchronous loop that never suspends. */
  readonly maxOps: number
  /** Operations a slice runs before the ordinary, uncounted yield. Effect's own default is 2048. */
  readonly ceiling: number
}

export const defaultLimits: Limits = { maxSteps: 100_000, maxOps: 200_000, ceiling: 2048 }

export type Ending = "Completed" | "Deadlock" | "Limited"

export interface Execution {
  readonly ending: Ending
  readonly exit: Exit.Exit<unknown, unknown> | undefined
  /** Points reached. */
  readonly points: number
  /** Rolling digest of the control flow up to each point. Empty unless requested. */
  readonly digests: ReadonlyArray<number>
  /** Digest of the whole execution, up to the end of the root fiber. */
  readonly digest: number
  /** Digest at the last scheduled preemption, or undefined when that point was never reached. */
  readonly digestAtLast: number | undefined
  /** Ambient sources of nondeterminism the program touched. */
  readonly escapes: ReadonlyArray<string>
  /** Whether every fiber and finalizer finished after the root ended. */
  readonly released: boolean
  readonly timeline: ReadonlyArray<string>
}

/** Adds a label to the timeline of a counterexample. Does nothing outside a schedule proof. */
export const note = (label: string): Effect.Effect<void> =>
  Effect.withFiber((fiber) => {
    fiber.getRef(Recorder)?.(fiber, label)
    return Effect.void
  })

/** One atomic synchronous operation whose result labels the timeline at the moment it happens. */
export const step = <A>(run: () => A, label: (result: A) => string): Effect.Effect<A> =>
  Effect.withFiber((fiber) => {
    const result = run()
    fiber.getRef(Recorder)?.(fiber, label(result))
    return Effect.succeed(result)
  })

const Recorder = Context.Reference<((fiber: AnyFiber, label: string) => void) | undefined>(
  "experiments/PORT-4172/Recorder",
  { defaultValue: () => undefined }
)

interface Task {
  readonly run: () => void
  /** Set when the task does nothing but resume this preempted fiber. */
  readonly resumes: Seen | undefined
}

interface Seen {
  readonly id: number
  readonly fiber: AnyFiber
  /** Run-loop checks to pass over because no program code has run since the resume. */
  skip: number
}

interface Timer {
  readonly at: bigint
  readonly wake: () => void
}

class World {
  // One array per priority, kept in ascending priority order. `head` avoids shifting long queues.
  readonly lanes: Array<{ readonly priority: number; tasks: Array<Task>; head: number }> = []
  readonly timers: Array<Timer> = []
  readonly seen = new Map<AnyFiber, Seen>()
  readonly live = new Set<Seen>()
  readonly schedule: ReadonlyArray<number>
  readonly limits: Limits
  readonly digests: Array<number> | undefined
  readonly timeline: Array<string> | undefined
  now = 0n
  steps = 0
  ops = 0
  points = 0
  cursor = 0
  digest = 0
  digestAtLast: number | undefined
  releasing = false
  last: Seen | undefined
  /** The only fiber that can run before the current task returns, when that is known. */
  alone: Seen | undefined
  /** The fiber whose continuation is the next task to be enqueued. */
  yielding: Seen | undefined
  /** Whether the root fiber is being started, and so is alone as soon as it is seen. */
  starting = true
  spoke: Seen | undefined

  constructor(schedule: ReadonlyArray<number>, limits: Limits, digests: boolean, timeline: boolean) {
    this.schedule = schedule
    this.limits = limits
    this.digests = digests ? [] : undefined
    this.timeline = timeline ? [] : undefined
  }

  record(fiber: AnyFiber): Seen {
    if (this.last?.fiber === fiber) return this.last
    let entry = this.seen.get(fiber)
    if (entry === undefined) {
      entry = { id: this.seen.size, fiber, skip: 0 }
      this.seen.set(fiber, entry)
      this.live.add(entry)
      if (this.starting) {
        this.starting = false
        this.alone = entry
      }
    }
    this.last = entry
    return entry
  }

  say(entry: Seen, text: string): void {
    const who = entry.id === 0 ? "main " : `fork${entry.id}`
    this.timeline!.push(`${this.spoke === entry ? "     " : who} | ${text}`)
    this.spoke = entry
  }

  /** Whether a yield now would let anything else happen before this fiber continues. */
  contended(entry: Seen): boolean {
    if (this.alone !== entry) return true
    const lane = this.lanes[0]
    return lane !== undefined && lane.priority <= 0
  }

  decide(fiber: AnyFiber): boolean {
    const entry = this.record(fiber)
    if (++this.ops > this.limits.maxOps) return this.yield(entry)
    if (this.releasing) return fiber.currentOpCount >= this.limits.ceiling && this.yield(entry)
    this.digest = Math.imul(this.digest ^ (entry.id * 4099 + fiber.currentOpCount), 0x01000193) >>> 0
    if (entry.skip > 0) {
      entry.skip--
      return false
    }
    if (fiber.currentOpCount >= this.limits.ceiling) return this.yield(entry)
    if (!this.contended(entry)) return false
    const point = this.points++
    this.digests?.push(this.digest)
    if (point !== this.schedule[this.cursor]) return false
    this.cursor++
    if (this.cursor === this.schedule.length) this.digestAtLast = this.digest
    if (this.timeline !== undefined) this.say(entry, `-- preempted at point ${point} --`)
    return this.yield(entry)
  }

  yield(entry: Seen): true {
    this.yielding = entry
    return true
  }

  readonly scheduler: Scheduler.Scheduler = {
    executionMode: "sync",
    shouldYield: (fiber) => this.decide(fiber),
    makeDispatcher: () => ({
      scheduleTask: (run, priority) => this.enqueue(run, priority),
      flush: () => {
        for (let task = this.take(); task !== undefined; task = this.take()) this.perform(task)
      }
    })
  }

  enqueue(run: () => void, priority: number): void {
    const resumes = this.yielding
    this.yielding = undefined
    let index = this.lanes.length
    while (index > 0 && this.lanes[index - 1]!.priority > priority) index--
    let lane = this.lanes[index - 1]
    if (lane === undefined || lane.priority !== priority) {
      lane = { priority, tasks: [], head: 0 }
      this.lanes.splice(index, 0, lane)
    }
    lane.tasks.push({ run, resumes })
  }

  take(): Task | undefined {
    const lane = this.lanes[0]
    if (lane === undefined) return undefined
    const task = lane.tasks[lane.head++]!
    if (lane.head === lane.tasks.length) this.lanes.shift()
    return task
  }

  perform(task: Task): void {
    this.alone = task.resumes
    // The first check of a resumed slice precedes the runtime's own continuation; only the second precedes the
    // program's next operation. Both stand for "resumed and at once preempted again", so one of them is enough.
    if (task.resumes !== undefined) task.resumes.skip = 1
    task.run()
    // An interruption can have run the fiber already, which leaves its queued resume with nothing to do.
    if (task.resumes !== undefined) task.resumes.skip = 0
    this.alone = undefined
  }

  readonly clock: Clock.Clock = {
    currentTimeMillisUnsafe: () => Number(this.now / 1_000_000n),
    currentTimeMillis: Effect.sync(() => Number(this.now / 1_000_000n)),
    currentTimeNanosUnsafe: () => this.now,
    currentTimeNanos: Effect.sync(() => this.now),
    monotonicTimeNanosUnsafe: () => this.now,
    monotonicTimeNanos: Effect.sync(() => this.now),
    sleep: (duration) =>
      Effect.callback<void>((resume) => {
        if (!Duration.isFinite(duration)) return
        const timer: Timer = { at: this.now + Duration.toNanosUnsafe(duration), wake: () => resume(Effect.void) }
        // Stable insertion: timers due together wake in the order they were set.
        let index = this.timers.length
        while (index > 0 && this.timers[index - 1]!.at > timer.at) index--
        this.timers.splice(index, 0, timer)
        return Effect.sync(() => {
          const position = this.timers.indexOf(timer)
          if (position >= 0) this.timers.splice(position, 1)
        })
      })
  }

  drive(done: () => boolean): Ending {
    while (!done()) {
      if (this.steps >= this.limits.maxSteps || this.ops > this.limits.maxOps) return "Limited"
      this.steps++
      const task = this.take()
      if (task !== undefined) {
        this.perform(task)
        continue
      }
      const timer = this.timers.shift()
      if (timer === undefined) return "Deadlock"
      if (timer.at > this.now && this.timeline !== undefined) {
        this.timeline.push(`clock | ${Number(timer.at) / 1e6} ms`)
        this.spoke = undefined
      }
      this.now = timer.at
      timer.wake()
      // Everything due at this instant wakes before any queued task runs.
      while (this.timers[0]?.at === this.now) {
        this.steps++
        this.timers.shift()!.wake()
      }
    }
    return "Completed"
  }

  /** Interrupts what outlived the root and runs its finalizers, without preemptions. */
  release(): boolean {
    this.releasing = true
    this.steps = 0
    this.ops = 0
    const interrupted = new Set<Seen>()
    return this.drive(() => {
      for (const entry of this.live) {
        if (!interrupted.has(entry)) {
          interrupted.add(entry)
          entry.fiber.interruptUnsafe()
        }
        if (entry.fiber.pollUnsafe() !== undefined) this.live.delete(entry)
      }
      return this.live.size === 0 && this.lanes.length === 0
    }) === "Completed"
  }
}

/**
 * Runs `body` with the ambient clocks, timers and random source replaced by versions that report their use. `body` is
 * synchronous, so nothing outside the execution observes the replacements.
 */
const watchEscapes = <A>(escapes: Set<string>, body: () => A): A => {
  const watched: ReadonlyArray<readonly [object, string, string]> = [
    [Math, "random", "Math.random"],
    [Date, "now", "Date.now"],
    [performance, "now", "performance.now"],
    [globalThis, "setTimeout", "setTimeout"],
    [globalThis, "setInterval", "setInterval"],
    [globalThis, "setImmediate", "setImmediate"],
    [globalThis, "queueMicrotask", "queueMicrotask"]
  ]
  const restore: Array<() => void> = []
  for (const [owner, key, name] of watched) {
    const original = (owner as Record<string, unknown>)[key]
    if (typeof original !== "function") continue
    const own = Object.getOwnPropertyDescriptor(owner, key)
    Object.defineProperty(owner, key, {
      configurable: true,
      writable: true,
      enumerable: own?.enumerable ?? false,
      value: (...args: Array<unknown>) => {
        escapes.add(name)
        return Reflect.apply(original, owner, args)
      }
    })
    restore.push(() => {
      if (own === undefined) delete (owner as Record<string, unknown>)[key]
      else Object.defineProperty(owner, key, own)
    })
  }
  try {
    return body()
  } finally {
    for (const undo of restore) undo()
  }
}

/** Runs one execution to its end, synchronously. */
export const execute = (program: Program, context: Context.Context<never>, options: {
  readonly schedule: ReadonlyArray<number>
  readonly limits: Limits
  readonly digests?: boolean
  readonly timeline?: boolean
}): Execution => {
  const world = new World(options.schedule, options.limits, options.digests === true, options.timeline === true)
  const escapes = new Set<string>()
  let services = Context.add(context, Scheduler.Scheduler, world.scheduler)
  services = Context.add(services, Clock.Clock, world.clock)
  services = Context.add(services, Scheduler.PreventSchedulerYield, false)
  services = Context.add(
    services,
    Recorder,
    world.timeline === undefined ? undefined : (fiber, label) => world.say(world.record(fiber), label)
  )
  return watchEscapes(escapes, () => {
    const root = Effect.runForkWith(services)(program)
    world.alone = undefined
    const ending = world.drive(() => root.pollUnsafe() !== undefined)
    const exit = root.pollUnsafe()
    const { digest, digestAtLast, points } = world
    const released = world.release()
    return {
      ending,
      exit: exit?._tag === "Success" ? exit.value : exit,
      points,
      digests: world.digests ?? [],
      digest,
      digestAtLast,
      escapes: [...escapes],
      released,
      timeline: world.timeline ?? []
    }
  })
}
