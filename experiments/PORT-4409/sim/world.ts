/**
 * The world the queues are measured in: a virtual clock, one pool of machines, a ground truth of which trees really
 * pass, and people who repair a change that was sent back. Every queue gets the same workload, machines and luck. Luck
 * is a function of the seed, the check, the bytes it reads and how often it has read them, never of the order a queue
 * asks in.
 */

/** A change someone hands in. */
export interface Change {
  readonly id: number
  /** When it is opened for review, in virtual seconds. */
  readonly proposed: number
  /** When a person approves it and hands it in. */
  readonly at: number
  /** The checks that read something the change touches. */
  readonly reads: ReadonlyArray<number>
  /** A check the change really breaks, until it is repaired. */
  readonly breaks: number | undefined
  /** An earlier change it cannot live with, and the check that notices. */
  readonly clash: { readonly with: number; readonly check: number } | undefined
}

/** A commit someone puts on the target past the queue. */
export interface Foreign {
  readonly id: number
  readonly at: number
  readonly reads: ReadonlyArray<number>
  readonly breaks: number | undefined
  /** An earlier foreign commit whose damage this one undoes. */
  readonly repairs: number | undefined
}

export interface Workload {
  readonly name: string
  readonly seed: number
  /** The seconds each required check takes, by check. */
  readonly checks: ReadonlyArray<number>
  readonly changes: ReadonlyArray<Change>
  readonly foreign: ReadonlyArray<Foreign>
  /** The chance that one execution fails for no reason. */
  readonly flake: number
  readonly machines: number
  /** Seconds an execution costs on top of the check, for a queue that starts checks one by one. */
  readonly setup: number
  readonly fixSeconds: number
  /** The chance that a repair really repairs. */
  readonly fixRate: number
  readonly maxAttempts: number
}

/** One revision of one change (or foreign commit) on a tree: `id * 16 + rev`. */
export type Part = number
export const partOf = (id: number, rev: number): Part => id * 16 + rev
export const idOf = (part: Part): number => Math.floor(part / 16)
export const revOf = (part: Part): number => part % 16

/** One execution a queue wants done. */
export interface Execution {
  /** Unique within the queue. */
  readonly name: string
  readonly check: number
  /** Every part of the tree the check reads. */
  readonly parts: ReadonlyArray<Part>
  readonly setup: boolean
  /** Stopped when an execution that is not spare needs its machine. */
  readonly spare?: boolean
}

/** What a queue tells the world after it has heard the news. */
export interface Orders {
  /** Everything that should be running or waiting for a machine, best first. Anything else is stopped. */
  readonly executions: ReadonlyArray<Execution>
  /** The next tree of the target, when the queue moves it. The queue is asked again at once. */
  readonly tree: ReadonlyArray<Part> | undefined
  /** Changes sent back for repair, by id and attempt. */
  readonly repairs: ReadonlyArray<{ readonly id: number; readonly attempt: number }>
  /** Changes the queue has given up on. */
  readonly rejected: ReadonlyArray<number>
}

/** A queue under test. */
export interface Queue {
  /** Someone opened the change for review. */
  readonly propose?: (id: number) => void
  readonly enqueue: (id: number) => void
  /** An execution got a machine, or was stopped before it finished. */
  readonly started?: (name: string) => void
  readonly stopped?: (name: string) => void
  readonly finished: (name: string, passed: boolean, seconds: number) => void
  readonly repaired: (id: number, attempt: number) => void
  readonly foreign: (id: number) => void
  readonly orders: () => Orders
}

/** What the queue needs to know about bytes: the parts of a tree each check reads. */
export interface Bytes {
  readonly checks: number
  readonly reads: (part: Part) => ReadonlyArray<number>
}

export interface Outcome {
  readonly landed: number
  /** Changes that break nothing and clash with nobody; how many were sent back at least once, or given up on. */
  readonly good: number
  readonly goodSentBack: number
  readonly goodRejected: number
  /** Times a change was sent back although it broke nothing on the target of that moment. */
  readonly wrongBlames: number
  readonly blames: number
  readonly rejected: number
  /** Landings after which a check fails that passed before. Must be 0. */
  readonly regressions: number
  /** Minutes from handing in to landing, for good changes; `Infinity` when it never landed. */
  readonly waits: ReadonlyArray<number>
  /** Machine minutes spent, stopped executions included. */
  readonly machineMinutes: number
  readonly executions: number
  readonly span: number
}

/** A repeatable random number in [0, 1) for a name. */
export const chance = (seed: number, name: string): number => {
  let hash = (0x811c9dc5 ^ seed) >>> 0
  for (let index = 0; index < name.length; index++) hash = Math.imul(hash ^ name.charCodeAt(index), 0x01000193) >>> 0
  hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b) >>> 0
  hash = Math.imul(hash ^ (hash >>> 13), 0xc2b2ae35) >>> 0
  return ((hash ^ (hash >>> 16)) >>> 0) / 2 ** 32
}

/** The ground truth of a workload. `repaired` holds the first revision of each change that is no longer broken. */
export const truth = (workload: Workload, repaired: ReadonlyMap<number, number>) => {
  const changes = new Map(workload.changes.map((change) => [change.id, change]))
  const foreign = new Map(workload.foreign.map((commit) => [commit.id, commit]))
  const fails = (check: number, tree: ReadonlyArray<Part>): boolean => {
    const present = new Map(tree.map((part) => [idOf(part), revOf(part)]))
    for (const [id, rev] of present) {
      const change = changes.get(id)
      if (change !== undefined) {
        const mended = rev >= (repaired.get(id) ?? Infinity)
        if (change.breaks === check && !mended) return true
        if (change.clash?.check === check && present.has(change.clash.with) && !mended) return true
      }
      const commit = foreign.get(id)
      if (commit?.breaks === check) {
        if (![...present.keys()].some((other) => foreign.get(other)?.repairs === id)) return true
      }
    }
    return false
  }
  const reads = (part: Part): ReadonlyArray<number> => changes.get(idOf(part))?.reads ?? foreign.get(idOf(part))!.reads
  return { fails, reads }
}

/** Runs one queue over one workload until every change has ended or `limit` virtual seconds have passed. */
export const simulate = (
  workload: Workload,
  make: (bytes: Bytes, workload: Workload) => Queue,
  limit = 60 * 24 * 3600
): Outcome => {
  const { changes, checks, flake, foreign, machines, seed } = workload
  const repaired = new Map<number, number>()
  const { fails, reads } = truth(workload, repaired)
  const queue = make({ checks: checks.length, reads }, workload)
  const byId = new Map(changes.map((change) => [change.id, change]))

  let now = 0
  let tree: ReadonlyArray<Part> = []
  let regressions = 0
  let spent = 0
  let count = 0
  let wrongBlames = 0
  let blames = 0
  const landedAt = new Map<number, number>()
  const rejected = new Set<number>()
  const sentBack = new Set<number>()
  const revs = new Map<number, number>()
  const running = new Map<string, { readonly from: number; readonly until: number; readonly passed: boolean }>()
  const tries = new Map<string, number>()
  const repairs = new Map<string, { readonly id: number; readonly attempt: number; readonly at: number }>()
  const known = new Set<string>()
  const arrivals = [...changes].sort((left, right) => left.at - right.at)
  const commits = [...foreign].sort((left, right) => left.at - right.at)
  const openings = [...changes].sort((left, right) => left.proposed - right.proposed)
  let opened = 0
  let arrived = 0
  let committed = 0
  const all = checks.map((_, check) => check)

  const move = (next: ReadonlyArray<Part>, byQueue: boolean): void => {
    if (byQueue && all.some((check) => !fails(check, tree) && fails(check, next))) regressions++
    for (const part of next.slice(tree.length)) if (byId.has(idOf(part))) landedAt.set(idOf(part), now)
    tree = next
  }

  while (now <= limit) {
    while (opened < openings.length && openings[opened]!.proposed <= now) {
      const { id } = openings[opened++]!
      queue.propose?.(id)
    }
    while (arrived < arrivals.length && arrivals[arrived]!.at <= now) queue.enqueue(arrivals[arrived++]!.id)
    while (committed < commits.length && commits[committed]!.at <= now) {
      const { id } = commits[committed++]!
      move([...tree, partOf(id, 0)], false)
      queue.foreign(id)
    }
    let orders = queue.orders()
    for (;;) {
      for (const id of orders.rejected) rejected.add(id)
      for (const { attempt, id } of orders.repairs) {
        const name = `${id}#${attempt}`
        if (known.has(name)) continue
        known.add(name)
        blames++
        const rev = revs.get(id) ?? 0
        // Wrong when the change, added to the target as it is, makes no passing check fail.
        const next = [...tree, partOf(id, rev)]
        if (!all.some((check) => !fails(check, tree) && fails(check, next))) wrongBlames++
        sentBack.add(id)
        repairs.set(name, { id, attempt, at: now + workload.fixSeconds })
      }
      if (orders.tree === undefined) break
      move(orders.tree, true)
      orders = queue.orders()
    }
    const wanted = new Map(orders.executions.map((execution) => [execution.name, execution]))
    for (const [name, execution] of running) {
      if (wanted.has(name)) continue
      spent += now - execution.from
      running.delete(name)
      queue.stopped?.(name)
    }
    const spares = orders.executions.filter((execution) => execution.spare === true && running.has(execution.name))
    for (
      const execution of [...orders.executions].sort((left, right) =>
        Number(left.spare ?? false) - Number(right.spare ?? false)
      )
    ) {
      if (running.has(execution.name)) continue
      if (running.size >= machines) {
        const victim = execution.spare === true ? undefined : spares.pop()
        if (victim === undefined) break
        spent += now - running.get(victim.name)!.from
        running.delete(victim.name)
        queue.stopped?.(victim.name)
      }
      const bytes = `${execution.check}|${
        execution.parts.filter((part) => reads(part).includes(execution.check)).sort((left, right) => left - right)
          .join()
      }`
      const attempt = tries.get(bytes) ?? 0
      tries.set(bytes, attempt + 1)
      count++
      queue.started?.(execution.name)
      running.set(execution.name, {
        from: now,
        until: now + checks[execution.check]! + (execution.setup ? workload.setup : 0),
        passed: !fails(execution.check, execution.parts) && chance(seed, `${bytes}#${attempt}`) >= flake
      })
    }
    const next = Math.min(
      ...[...running.values()].map((execution) => execution.until),
      ...[...repairs.values()].map((repair) => repair.at),
      ...(opened < openings.length ? [openings[opened]!.proposed] : []),
      ...(arrived < arrivals.length ? [arrivals[arrived]!.at] : []),
      ...(committed < commits.length ? [commits[committed]!.at] : [])
    )
    if (next === Infinity) break
    now = next
    for (const [name, execution] of [...running]) {
      if (execution.until > now) continue
      running.delete(name)
      spent += execution.until - execution.from
      queue.finished(name, execution.passed, execution.until - execution.from)
    }
    for (const [name, { at, attempt, id }] of [...repairs]) {
      if (at > now) continue
      repairs.delete(name)
      const rev = (revs.get(id) ?? 0) + 1
      revs.set(id, rev)
      const change = byId.get(id)!
      if (
        (change.breaks !== undefined || change.clash !== undefined) && !repaired.has(id)
        && chance(seed, `fix ${id} ${attempt}`) < workload.fixRate
      ) repaired.set(id, rev)
      queue.repaired(id, attempt)
    }
  }
  for (const execution of running.values()) spent += now - execution.from

  // A change is good when it breaks nothing and nobody clashes with it: no order of landing makes it anyone's fault.
  const rivals = new Set(changes.flatMap((change) => change.clash === undefined ? [] : [change.id, change.clash.with]))
  const good = changes.filter((change) => change.breaks === undefined && !rivals.has(change.id))
  return {
    landed: landedAt.size,
    good: good.length,
    goodSentBack: good.filter((change) => sentBack.has(change.id) || rejected.has(change.id)).length,
    goodRejected: good.filter((change) => rejected.has(change.id)).length,
    wrongBlames,
    blames,
    rejected: rejected.size,
    regressions,
    waits: good.map((change) => ((landedAt.get(change.id) ?? Infinity) - change.at) / 60),
    machineMinutes: spent / 60,
    executions: count,
    span: now / 60
  }
}
