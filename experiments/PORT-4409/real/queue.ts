/**
 * The evidence queue for real: letters in, a proven target out. `node real/queue.ts <store> [machines]` serves a store.
 *
 * Its memory is the store: a queue that is killed starts again from the ledger, the letters, the target and the record
 * of what was sent back. Two rules sit in front of the target:
 *
 * - only a change a person approved is ready, and only with the exact edits they approved;
 * - the target moves only with a certificate from `certify`, onto a position nobody else has taken.
 */

import type { ChildProcess } from "node:child_process"
import { spawn } from "node:child_process"
import type { Key } from "../src/evidence.ts"
import { certify, makeLedger } from "../src/evidence.ts"
import { decide, defaults } from "../src/queue.ts"
import type { Approval, Landed, Outcome, Store } from "./store.ts"
import { openStore } from "./store.ts"

const runner = new URL("./run-check.ts", import.meta.url).pathname
/** The third time a change comes back broken, the queue gives up on it. */
const maxAttempts = 3

export interface Options {
  readonly machines: number
  /** `<seed>:<rate>` for `run-check.ts`. */
  readonly flake?: string
  /** What a check gets to read: the declared files, or (only to show what goes wrong) the whole tree. */
  readonly reads?: "box" | "tree"
}

interface Entry {
  readonly id: number
  readonly rev: number
  readonly digest: string
  readonly approval: Approval | undefined
}

/** Runs until the letters are closed and every approved change has landed or gone back, or `stop` says so. */
export const serve = async (store: Store, options: Options, stop: () => boolean = () => false): Promise<void> => {
  const ledger = makeLedger()
  const seconds = new Map<string, number>()
  for (const line of store.ledger()) {
    ledger.record(line.key, line.passed)
    seconds.set(line.check, line.milliseconds / 1000)
  }
  const running = new Map<Key, ChildProcess>()
  const stopOne = (key: Key): void => {
    const child = running.get(key)
    running.delete(key)
    child?.kill()
  }
  let wake = (): void => {}

  for (;;) {
    // What people said and what became of it, read from the store every time: this process remembers nothing of it.
    const target = store.target()
    const tip = target.at(-1)!
    const past = store.outcomes()
    const name = ({ id, rev }: { readonly id: number; readonly rev: number }): string => `${id}.${rev}`
    const over = new Set([
      ...target.flatMap((position) => position.landed.map(name)),
      ...past.filter((each) => each.kind === "returned" || each.kind === "rejected").map(name)
    ])
    const entries = new Map<number, Entry>()
    const refused: Array<Entry> = []
    let closed = false
    for (const letter of store.letters()) {
      if (letter._tag === "close") closed = true
      else if (letter._tag === "withdraw") entries.delete(letter.id)
      else if (letter._tag === "propose") {
        // A new proposal replaces the one before it, and its approval with it.
        const { digest, id } = letter
        entries.set(id, { id, rev: (entries.get(id)?.rev ?? -1) + 1, digest, approval: undefined })
      } else {
        const { approval, id } = letter
        const entry = entries.get(id)
        if (entry !== undefined && approval.kind === "person" && approval.digest === entry.digest) {
          entries.delete(id)
          entries.set(id, { ...entry, approval })
        } else refused.push({ id, rev: entry?.rev ?? 0, digest: approval.digest, approval })
      }
    }
    const checks = new Map(store.checks(tip.tree).map((check) => [check.id, check.name]))
    const note = (kind: Outcome["kind"], entry: Entry, check?: number, failing?: Key, passing?: Key): void => {
      const { digest, id, rev } = entry
      // Every word of it can be executed again: this check, on this tree, with and without these edits.
      store.note({ kind, id, rev, digest, check: checks.get(check!), failing, passing, tree: tip.tree, at: Date.now() })
    }
    const noted = (kind: Outcome["kind"], entry: Entry, tree?: string): boolean =>
      past.some((each) =>
        each.kind === kind && each.digest === entry.digest && (tree === undefined || each.tree === tree)
      )
    for (const entry of refused) if (!noted("refused", entry)) note("refused", entry)

    const open = [...entries.values()].filter((entry) => !over.has(name(entry)))
    if (stop() || (closed && open.length === 0)) break

    const trees = new Map<string, string | undefined>([["", tip.tree]])
    const treeOf = (changes: ReadonlyArray<number>): string | undefined => {
      const path = changes.join()
      if (!trees.has(path)) {
        const before = treeOf(changes.slice(0, -1))
        const { digest } = entries.get(changes.at(-1)!)!
        trees.set(path, before === undefined ? undefined : store.apply(before, store.change(digest)))
      }
      return trees.get(path)
    }
    const overtaken = target.flatMap((position) => position.overtook ?? [])
    const decision = decide(defaults, {
      ready: open.filter((entry) => entry.approval !== undefined).map((entry) => entry.id),
      proposed: open.filter((entry) => entry.approval === undefined).map((entry) => entry.id),
      verdict: ledger.verdict,
      overtaken: (change) => overtaken.filter((other) => other === change).length,
      running: (key) => running.has(key),
      seconds: (check) => seconds.get(checks.get(check) ?? "") ?? 1,
      view: (changes) => {
        const tree = treeOf(changes)
        return tree === undefined ? undefined : store.view(tree)
      }
    })

    for (const { change, check } of decision.held) {
      const entry = entries.get(change)!
      if (!noted("held", entry, tip.tree)) note("held", entry, check)
    }
    for (const { change, check, failing, passing } of decision.blame) {
      const before = past.filter((each) => each.kind === "returned" && each.id === change).length
      note(before + 1 >= maxAttempts ? "rejected" : "returned", entries.get(change)!, check, failing, passing)
    }
    if (decision.blame.length > 0) continue

    if (decision.land.length > 0) {
      const tree = treeOf(decision.land)!
      const certificate = certify(ledger, store.view(tip.tree), store.view(tree))
      if (certificate === undefined) throw new Error("the planner asked to land an unproven tree")
      const landed = decision.land.map((change): Landed => entries.get(change)!)
      const { overtook } = decision
      store.move(tip.number, { tree, landed, foreign: false, certificate, overtook, at: Date.now() })
      // Moved, or somebody else was first: either way the target is somewhere new.
      continue
    }

    const wanted = new Set(decision.wants.map((want) => want.key))
    for (const key of [...running.keys()]) if (!wanted.has(key)) stopOne(key)
    const spares = decision.wants.filter((want) => want.spare && running.has(want.key)).map((want) => want.key)
    for (const { changes, check, key, spare } of decision.wants.toSorted((a, b) => Number(a.spare) - Number(b.spare))) {
      if (running.has(key)) continue
      if (running.size >= options.machines) {
        const victim = spare ? undefined : spares.pop()
        if (victim === undefined) break
        stopOne(victim)
      }
      const tree = treeOf(changes)!
      const from = Date.now()
      const child = spawn(process.execPath, [runner, store.root, tree, String(check), options.reads ?? "box"], {
        env: { ...process.env, MQ_FLAKE: options.flake ?? "0:0" },
        stdio: "ignore"
      })
      running.set(key, child)
      child.on("exit", (code) => {
        if (running.get(key) !== child) return
        running.delete(key)
        // Killed from outside is no verdict. The key stays wanted and is executed again.
        if (code !== null) {
          const line = { key, check: store.checks(tree).find((each) => each.id === check)!.name, passed: code === 0 }
          store.record({ ...line, milliseconds: Date.now() - from, at: Date.now() })
          ledger.record(key, line.passed)
          seconds.set(line.check, (Date.now() - from) / 1000)
        }
        wake()
      })
    }
    await new Promise<void>((resolve) => {
      wake = resolve
      setTimeout(resolve, 20)
    })
  }
  for (const key of [...running.keys()]) stopOne(key)
}

if (process.argv[1] === import.meta.filename) {
  const [root, machines = "8"] = process.argv.slice(2) as [string, string?]
  await serve(openStore(root), { machines: Number(machines) })
}
