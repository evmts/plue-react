/**
 * What the machine says about its processes, read into one shape on every
 * system: which process started which, and how much CPU each has used. A
 * replay reads it to tell a step that works from a step that waits for
 * something that will never come.
 *
 * @since 0.1.0
 */

/**
 * One process. `cpuMs` is the CPU time it has used, with the time of the
 * children it has waited for where the system counts that. Where the system
 * gives the two apart, `ownMs` is the time of the process itself and
 * `waitedMs` that of the children it has waited for, and `started` is when
 * the process started, in the system's own count: with the process id it
 * names one process, where an id alone is used again.
 *
 * @category models
 * @since 0.1.0
 */
export interface ProcessEntry {
  readonly pid: number
  readonly parent: number
  readonly cpuMs: number
  readonly ownMs?: number | undefined
  readonly waitedMs?: number | undefined
  readonly started?: number | undefined
}

/**
 * A process and everything under it. `leaves` are the processes with no
 * child: what a stuck tree is waiting in. All are empty when the process is
 * gone.
 *
 * @category models
 * @since 0.1.0
 */
export interface ProcessTree {
  readonly cpuMs: number
  readonly pids: ReadonlyArray<number>
  readonly leaves: ReadonlyArray<number>
}

/** Linux counts CPU time in hundredths of a second for every program. */
const msPerTick = 10

/**
 * One line of `/proc/<pid>/stat`. The program's name stands in parentheses
 * and may hold spaces, so the fields are counted from its end: the parent is
 * the second after it, the twelfth to fifteenth are the CPU time of the
 * process and of the children it waited for, and the twentieth is when it
 * started.
 *
 * @throws {never}
 * @category parsing
 * @since 0.1.0
 */
export const fromStat = (text: string): ProcessEntry | undefined => {
  const end = text.lastIndexOf(")")
  if (end === -1) return undefined
  const fields = text.slice(end + 2).trim().split(" ")
  const [pid, parent, started, ...ticks] = [
    text.slice(0, text.indexOf(" ")),
    fields[1],
    fields[19],
    ...fields.slice(11, 15)
  ]
    .map(Number)
  if (ticks.length !== 4 || ![pid, parent, started, ...ticks].every(Number.isInteger)) return undefined
  const [user, system, waitedUser, waitedSystem] = ticks as [number, number, number, number]
  return {
    pid: pid as number,
    parent: parent as number,
    cpuMs: (user + system + waitedUser + waitedSystem) * msPerTick,
    ownMs: (user + system) * msPerTick,
    waitedMs: (waitedUser + waitedSystem) * msPerTick,
    started: started as number
  }
}

/** `[[dd-]hh:]mm:ss[.cc]`, as `ps` prints CPU time. */
const psTime = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)(?:[.,](\d+))?$/

const millisOf = (time: string): number | undefined => {
  const found = psTime.exec(time)
  if (found === null) return undefined
  const [days, hours, minutes, seconds] = found.slice(1, 5).map((part) => Number(part ?? 0)) as [
    number,
    number,
    number,
    number
  ]
  const fraction = Number(`0.${found[5] ?? 0}`)
  return (((days * 24 + hours) * 60 + minutes) * 60 + seconds + fraction) * 1000
}

/**
 * What `ps -axo pid=,ppid=,time=` prints. A line it cannot read is left out:
 * one whose time is none, or whose process or parent is no number.
 *
 * @throws {never}
 * @category parsing
 * @since 0.1.0
 */
export const fromPs = (text: string): ReadonlyArray<ProcessEntry> =>
  text.split("\n").flatMap((line) => {
    const [pid, parent, time] = line.trim().split(/\s+/)
    const cpuMs = time === undefined || !/^\d+ \d+$/.test(`${pid} ${parent}`) ? undefined : millisOf(time)
    return cpuMs === undefined ? [] : [{ pid: Number(pid), parent: Number(parent), cpuMs }]
  })

/**
 * The tree under `root`. A process the table names twice, as one that got
 * another parent while the table was read, is in it once.
 *
 * @throws {never}
 * @category accessors
 * @since 0.1.0
 */
export const treeOf = (entries: ReadonlyArray<ProcessEntry>, root: number): ProcessTree => {
  const byPid = new Map(entries.map((entry) => [entry.pid, entry]))
  const children = new Map<number, Array<number>>()
  for (const entry of entries) {
    const siblings = children.get(entry.parent)
    if (siblings === undefined) children.set(entry.parent, [entry.pid])
    else siblings.push(entry.pid)
  }
  const pids: Array<number> = []
  const leaves: Array<number> = []
  let cpuMs = 0
  const waiting = byPid.has(root) ? [root] : []
  const seen = new Set(waiting)
  for (let next = waiting.pop(); next !== undefined; next = waiting.pop()) {
    pids.push(next)
    cpuMs += (byPid.get(next) as ProcessEntry).cpuMs
    const below = [...new Set(children.get(next) ?? [])].filter((pid) => !seen.has(pid))
    if (below.length === 0) leaves.push(next)
    for (const pid of below) {
      seen.add(pid)
      waiting.push(pid)
    }
  }
  return { cpuMs, pids, leaves }
}

/** The clock's grain: one tick of CPU time is the least that can be seen. */
const leastCpuMs = msPerTick

/**
 * How much CPU counts as work over `elapsedMs`: one hundredth of one core. A
 * program that waits still wakes now and then, and that stays below this.
 *
 * @throws {never}
 * @category accessors
 * @since 0.1.0
 */
export const workOver = (elapsedMs: number): number => Math.max(leastCpuMs, elapsedMs / 100)

/** What is known of one process: the most it was seen to have used, and who started it. */
interface Seen {
  /** The CPU time of the process itself. */
  own: number
  /** The time of the children it had waited for when it was first seen. */
  readonly first: number
  /** The most time of children it waited for that was seen. */
  waited: number
  /** Its parent when it was last seen, when that is a process of the tree. */
  parent: string | undefined
  /** Whether the last reading still held it. */
  alive: boolean
}

/**
 * The CPU time of one process tree, kept over readings of the machine's
 * processes.
 *
 * @category models
 * @since 0.1.0
 */
export interface CpuMeter {
  /** The process the tree starts at. */
  readonly root: number
  /** Every process the tree was seen to hold, by process id and start time. */
  readonly seen: Map<string, Seen>
}

/**
 * A meter for the tree under `root`, with nothing read.
 *
 * @throws {never}
 * @category constructors
 * @since 0.1.0
 */
export const meterOf = (root: number): CpuMeter => ({ root, seen: new Map() })

/** A process id is used again in time; with its start time it names one process. */
const keyOf = (entry: ProcessEntry): string => `${entry.pid}:${entry.started ?? 0}`

/** The CPU time of a process itself: where the system gives no such number, all it gives. */
const ownOf = (entry: ProcessEntry): number => entry.ownMs ?? entry.cpuMs

/**
 * Takes one reading of the machine's processes into `meter`. A process of the
 * tree that is new brings the time of the children it has already waited
 * for; one seen before keeps the most it was seen to have used; one that is
 * gone keeps what it had.
 *
 * @throws {never}
 * @category accessors
 * @since 0.1.0
 */
export const observe = (meter: CpuMeter, entries: ReadonlyArray<ProcessEntry>): void => {
  const byPid = new Map(entries.map((entry) => [entry.pid, entry]))
  const children = new Map<number, Array<ProcessEntry>>()
  for (const entry of entries) {
    const siblings = children.get(entry.parent)
    if (siblings === undefined) children.set(entry.parent, [entry])
    else siblings.push(entry)
  }
  const here = new Set<string>()
  const start = byPid.get(meter.root)
  const waiting: Array<readonly [ProcessEntry, string | undefined]> = start === undefined ? [] : [[start, undefined]]
  for (let next = waiting.pop(); next !== undefined; next = waiting.pop()) {
    const [entry, parent] = next
    const key = keyOf(entry)
    // A table where a process is its own ancestor is walked once.
    if (here.has(key)) continue
    here.add(key)
    const waited = entry.waitedMs ?? 0
    const known = meter.seen.get(key)
    if (known === undefined) meter.seen.set(key, { own: ownOf(entry), first: waited, waited, parent, alive: true })
    else {
      known.own = Math.max(known.own, ownOf(entry))
      known.waited = Math.max(known.waited, waited)
      known.parent = parent
    }
    for (const child of children.get(entry.pid) ?? []) waiting.push([child, key])
  }
  for (const [key, known] of meter.seen) known.alive = here.has(key)
}

/**
 * The CPU time the tree has used, in milliseconds, as far as it was seen:
 * each process's own time, the time of the children it had waited for when
 * it was first seen, and what it waited for since that nothing seen accounts
 * for. That last part is the time of children too short-lived to be read, and
 * of what a child used after it was last read.
 *
 * A process that ends hands its time, and all it waited for, to the process
 * that waits for it. So what a process waited for is first set against
 * everything already counted under each child of it that is gone: the child,
 * and every process under the child that is gone too. A grandchild that was
 * read, and whose time then came up through a parent that ended between two
 * readings, is so counted once.
 *
 * @throws {never}
 * @category accessors
 * @since 0.1.0
 */
export const cpuMsOf = (meter: CpuMeter): number => {
  // The processes that are gone, by the process they were last seen under.
  const gone = new Map<string, Array<string>>()
  for (const [key, known] of meter.seen) {
    if (known.alive || known.parent === undefined) continue
    const siblings = gone.get(known.parent)
    if (siblings === undefined) gone.set(known.parent, [key])
    else siblings.push(key)
  }
  // Process descendants first without using a stack frame per generation.
  // A provisional zero terminates a cycle in inconsistent readings.
  const whole = new Map<string, number>()
  let total = 0
  for (const key of meter.seen.keys()) {
    const waiting: Array<{ key: string; finish: boolean }> = [{ key, finish: false }]
    while (waiting.length > 0) {
      const current = waiting.pop() as { key: string; finish: boolean }
      const children = gone.get(current.key) ?? []
      if (current.finish) {
        const known = meter.seen.get(current.key) as Seen
        const under = children.reduce((sum, child) => sum + (whole.get(child) as number), 0)
        const own = known.own + known.first + Math.max(0, known.waited - known.first - under)
        whole.set(current.key, own + under)
        total += own
      } else if (!whole.has(current.key)) {
        whole.set(current.key, 0)
        waiting.push({ key: current.key, finish: true })
        for (const child of children) waiting.push({ key: child, finish: false })
      }
    }
  }
  return total
}

/**
 * Start and CPU reading of the current quiet interval.
 *
 * @category models
 * @since 1.0.0
 */
export interface Silence {
  readonly since: number
  readonly spent: number | undefined
}

/**
 * Advance the quiet window by one process-tree reading. An unknown CPU
 * total resets the window. Only a measured stall returns `undefined`.
 *
 * @throws {never}
 * @category monitoring
 * @since 1.0.0
 */
export function stallSample(
  window: Silence,
  limitMs: number,
  now: number,
  touched: number,
  cpuMs: number | undefined
): Silence | undefined {
  if (cpuMs === undefined) return { since: now, spent: undefined }
  // A child that ended takes its time with it: the sum can fall.
  const spent = Math.min(window.spent ?? cpuMs, cpuMs)
  const elapsed = now - window.since
  if (touched > window.since || cpuMs - spent >= workOver(elapsed)) return { since: now, spent: cpuMs }
  return elapsed >= limitMs ? undefined : { since: window.since, spent }
}
