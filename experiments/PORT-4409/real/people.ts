/**
 * The people of the day, the same for every queue: they approve changes, push past the queue once, and repair what is
 * sent back. Only a person approves, and an approval names the exact edits: a repair is approved again.
 */

import type { Planned } from "./shop.ts"
import type { Approval, Change, Store } from "./store.ts"

export interface Day {
  readonly changes: ReadonlyArray<Planned>
  readonly accident?: {
    readonly at: number
    readonly breaks: Change
    readonly repairedAt: number
    readonly repairs: Change
  }
  readonly repairMilliseconds: number
}

/** A change that went back to its author, and the target's tree at that moment. */
export interface SentBack {
  readonly id: number
  readonly digest: string
  readonly tree: string
}

const approve = (digest: string): Approval => ({ by: "maintainer", kind: "person", digest })

/** Starts the day. `approved` hands a queue a change; `sendBack` is how a queue returns one. */
export const startDay = (store: Store, day: Day, hear: {
  readonly approved: (id: number, digest: string, approval: Approval) => void
  readonly closed: () => void
}) => {
  const sentBack: Array<SentBack> = []
  const approvedAt = new Map<number, number>()
  const { accident, changes, repairMilliseconds } = day

  const push = (change: Change): void => {
    const digest = store.addChange(change)
    const landed = [{ id: 1_000_000_000 + change.id, rev: 0, digest, approval: undefined }]
    for (;;) {
      const position = store.target().at(-1)!
      const tree = store.apply(position.tree, change)!
      if (store.move(position.number, { tree, landed, foreign: true, certificate: undefined, at: Date.now() })) break
    }
  }
  for (const { at, change } of changes) {
    const digest = store.addChange(change)
    setTimeout(() => {
      approvedAt.set(change.id, Date.now())
      hear.approved(change.id, digest, approve(digest))
    }, at)
  }
  if (accident !== undefined) {
    setTimeout(() => push(accident.breaks), accident.at)
    setTimeout(() => push(accident.repairs), accident.repairedAt)
  }
  setTimeout(hear.closed, 1 + Math.max(accident?.repairedAt ?? 0, ...changes.map((planned) => planned.at)))

  return {
    approvedAt,
    sentBack,
    /** Gives a change back to its author, who hands in the next revision a little later. */
    sendBack: (id: number, digest: string, tree: string, ready: (digest: string, approval: Approval) => void): void => {
      sentBack.push({ id, digest, tree })
      const { change, repaired } = changes.find((planned) => planned.change.id === id)!
      setTimeout(() => {
        const files = store.files(store.target().at(-1)!.tree)
        const next = store.addChange({
          ...change,
          edits: repaired?.((path) => store.read(files.get(path)!)) ?? change.edits
        })
        ready(next, approve(next))
      }, repairMilliseconds)
    }
  }
}
