/** The same promises with real files and real processes: the package's own `Driver` and `CommandCi` on one side. */

import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { audit } from "../real/audit.ts"
import { freshStore, regressions, runEvidence } from "../real/bench.ts"
import { runKernel } from "../real/kernel.ts"
import type { Day } from "../real/people.ts"
import { serve } from "../real/queue.ts"
import type { Change, Edit, Store } from "../real/store.ts"
import { chance } from "../sim/world.ts"

const scratch = mkdtempSync(join(tmpdir(), "evidence-queue-test-"))
const program = new URL("../real/queue.ts", import.meta.url).pathname

/** Packages that hold a number each. The check of a package passes while its number is even. */
const small = (names: ReadonlyArray<string>, milliseconds = 0, extra = ""): Readonly<Record<string, string>> => ({
  ...Object.fromEntries(names.flatMap((name) => [
    [`${name}/value.mjs`, "export default 0\n"],
    [
      `${name}/check.mjs`,
      `import value from "./value.mjs"\n${extra}await new Promise((done) => setTimeout(done, ${milliseconds}))\nif (value % 2 !== 0) throw new Error("odd")\n`
    ]
  ])),
  "checks.json": JSON.stringify({
    checks: names.map((name, index) => ({
      id: index + 1,
      name,
      inputs: [`${name}/`],
      command: ["node", `${name}/check.mjs`]
    }))
  })
})
const set = (name: string, from: number, to: number): Edit => ({
  path: `${name}/value.mjs`,
  find: `default ${from}\n`,
  replace: `default ${to}\n`
})
const change = (id: number, edits: ReadonlyArray<Edit>): Change => ({ id, title: `change ${id}`, author: "ana", edits })
const open = (name: string, files: Readonly<Record<string, string>>): Store => freshStore(scratch, name, files)
const propose = (store: Store, given: Change): string => {
  const digest = store.addChange(given)
  store.send({ _tag: "propose", id: given.id, digest, at: Date.now() })
  return digest
}
const approve = (store: Store, id: number, digest: string, kind: "person" | "agent" = "person"): void =>
  store.send({ _tag: "approve", id, approval: { by: "maintainer", kind, digest }, at: Date.now() })
const landed = (store: Store): ReadonlyArray<number> =>
  store.target().slice(1).flatMap((position) => position.foreign ? [] : position.landed.map((entry) => entry.id))
const until = async (ready: () => boolean): Promise<void> => {
  const limit = Date.now() + 60_000
  while (!ready()) {
    assert.ok(Date.now() < limit, "gave up waiting")
    await sleep(10)
  }
}

describe("a person decides", () => {
  it("lands nothing on an agent's word, on an approval of other edits, or on no approval at all", async () => {
    const store = open("approval", small(["a", "b", "c", "d"]))
    const [byAgent, before, , fine] = [
      propose(store, change(1, [set("a", 0, 2)])),
      propose(store, change(2, [set("b", 0, 2)])),
      propose(store, change(3, [set("c", 0, 2)])),
      propose(store, change(4, [set("d", 0, 2)]))
    ]
    approve(store, 1, byAgent, "agent")
    // Change 2 is rewritten after the person read it.
    propose(store, change(2, [set("b", 0, 4)]))
    approve(store, 2, before)
    approve(store, 4, fine)
    let stop = false
    const serving = serve(store, { machines: 4 }, () => stop)
    await until(() => landed(store).includes(4) && store.ledger().length === 4)
    // Every one of them has its evidence by now; only the approval is missing.
    await sleep(200)
    stop = true
    await serving
    assert.deepEqual(landed(store), [4])
    assert.deepEqual(store.outcomes().map(({ id, kind }) => [kind, id]), [["refused", 1], ["refused", 2]])
    assert.deepEqual(audit(store), [])
  })

  it("needs a new approval for a new revision, and a withdrawn change does not land", async () => {
    const store = open("revision", small(["a", "b"]))
    approve(store, 1, propose(store, change(1, [set("a", 0, 1)])))
    let stop = false
    const serving = serve(store, { machines: 4 }, () => stop)
    await until(() => store.outcomes().some((outcome) => outcome.kind === "returned"))
    const repair = propose(store, change(1, [set("a", 0, 2)]))
    const second = propose(store, change(2, [set("b", 0, 2)]))
    approve(store, 2, second)
    store.send({ _tag: "withdraw", id: 2, at: Date.now() })
    await until(() => store.ledger().length >= 4)
    await sleep(100)
    assert.deepEqual(landed(store), [])
    approve(store, 1, repair)
    await until(() => landed(store).length === 1)
    stop = true
    await serving
    assert.deepEqual(landed(store), [1])
    assert.deepEqual(audit(store), [])
  })
})

describe("a change that keeps coming back", () => {
  it("is looked at again when it is handed in unchanged, and given up on the third time", async () => {
    const store = open("again", small(["a"]))
    const serving = serve(store, { machines: 2 })
    for (const kind of ["returned", "returned", "rejected"] as const) {
      const seen = store.outcomes().length
      approve(store, 1, propose(store, change(1, [set("a", 0, 1)])))
      await until(() => store.outcomes().length > seen)
      assert.equal(store.outcomes().at(-1)!.kind, kind)
    }
    store.send({ _tag: "close", at: Date.now() })
    await serving
    assert.deepEqual(landed(store), [])
    // Twice with the change and once without it: later rounds had nothing left to find out.
    assert.equal(store.ledger().length, 3)
  })
})

describe("a verdict covers what the check could read, and no more", () => {
  // The check of `a` quietly reads `b`, which it does not declare.
  const sly = (): Readonly<Record<string, string>> => {
    const files = small(["a", "b"])
    return {
      ...files,
      "a/check.mjs": `import value from "../b/value.mjs"\nif (value > 2) throw new Error("too much")\n`
    }
  }
  const run = async (name: string, files: Readonly<Record<string, string>>, reads: "box" | "tree"): Promise<Store> => {
    const store = open(name, files)
    approve(store, 1, propose(store, change(1, [set("b", 0, 4)])))
    approve(store, 2, propose(store, change(2, [{ path: "a/value.mjs", find: "0", replace: "2" }])))
    let stop = false
    const serving = serve(store, { machines: 4, reads }, () => stop)
    await until(() => landed(store).length === 2 || store.outcomes().length > 0)
    stop = true
    await serving
    return store
  }

  it("lands a broken target when checks may read what they do not declare: the control", async () => {
    const store = await run("sly-tree", sly(), "tree")
    assert.equal(await regressions(store), 1)
  })

  it("finds the undeclared file out when a check gets only the files it declares", async () => {
    const store = await run("sly-box", sly(), "box")
    assert.deepEqual(store.outcomes().map(({ check, id, kind }) => [kind, id, check]), [["held", 2, "a"]])
    assert.equal(landed(store).includes(2), false)
  })
})

describe("a queue that is killed", () => {
  it("goes on from its files, lands every change once, and keeps the verdicts it had", async () => {
    const names = Array.from({ length: 6 }, (_, index) => `p${index}`)
    const store = open("killed", small(names, 150))
    for (const [index, name] of names.entries()) {
      approve(store, index + 1, propose(store, change(index + 1, [set(name, 0, 2)])))
    }
    // Killed a little later each time, until it gets to the end.
    let kills = 0
    for (let patience = 250;; patience += 150) {
      const child = spawn(process.execPath, [program, store.root, "2"], { stdio: "inherit" })
      const ended = new Promise<NodeJS.Signals | null>((resolve) => child.on("exit", (_, signal) => resolve(signal)))
      const timer = setTimeout(() => child.kill("SIGKILL"), patience)
      if (landed(store).length === names.length) store.send({ _tag: "close", at: Date.now() })
      const signal = await ended
      clearTimeout(timer)
      if (signal === null) break
      kills++
      assert.ok(kills < 60)
    }
    assert.ok(kills > 0)
    assert.deepEqual([...landed(store)].sort(), [1, 2, 3, 4, 5, 6])
    assert.equal(store.ledger().length, 6)
    assert.deepEqual(audit(store), [])
    assert.equal(await regressions(store), 0)
  })

  it("does not move the target twice when two of them run at once", async () => {
    const names = ["a", "b", "c", "d", "e"]
    const store = open("twice", small(names, 50))
    for (const [index, name] of names.entries()) {
      approve(store, index + 1, propose(store, change(index + 1, [set(name, 0, 2)])))
    }
    store.send({ _tag: "close", at: Date.now() })
    const codes = await Promise.all(
      [1, 2].map(() =>
        new Promise((resolve) =>
          spawn(process.execPath, [program, store.root, "1"], { stdio: "inherit" }).on("exit", resolve)
        )
      )
    )
    assert.deepEqual(codes, [0, 0])
    assert.deepEqual([...landed(store)].sort(), [1, 2, 3, 4, 5])
    assert.deepEqual(audit(store), [])
  })
})

describe("the auditor", () => {
  it("finds a landing nobody proved, one nobody approved, and a certificate that lies", async () => {
    const store = open("tampered", small(["a", "b"]))
    const digest = store.addChange(change(1, [set("a", 0, 1)]))
    const genesis = store.target()[0]!
    const tree = store.apply(genesis.tree, store.change(digest))!
    const key = store.view(tree).get(1)!
    const old = store.view(genesis.tree).get(2)!
    const position = {
      number: 1,
      tree,
      foreign: false,
      landed: [{ id: 1, rev: 0, digest, approval: { by: "bot", kind: "agent", digest } }],
      certificate: [{ check: 1, key, ground: "passed" }, { check: 2, key: old, ground: "unchanged" }],
      at: 0
    }
    writeFileSync(join(store.root, "target", "000001.json"), JSON.stringify(position))
    assert.deepEqual(audit(store), [
      "position 1: change 1 has no person's approval",
      "position 1: check 1 is said to be passed, and is not"
    ])
    store.record({ key, check: "a", passed: true, milliseconds: 1, at: 0 })
    writeFileSync(
      join(store.root, "target", "000001.json"),
      JSON.stringify({
        ...position,
        tree: genesis.tree,
        landed: [{ ...position.landed[0], approval: { by: "ana", kind: "person", digest } }]
      })
    )
    assert.deepEqual(audit(store), [
      "position 1: its tree is not the tree before it with its changes applied",
      "position 1: the certificate does not speak of what check 1 reads"
    ])
  })
})

describe("the package's own driver and CommandCi, and the evidence queue, on the same day", () => {
  const shape = { maxRuns: 2, maxBatch: 1 }
  const day = (more: Partial<Day> = {}): Day => ({
    changes: [1, 2].map((id) => ({ at: 300 + id, change: change(id, [set(["b", "c"][id - 1]!, 0, 2)]) })),
    repairMilliseconds: 50,
    ...more
  })
  const accident = {
    at: 0,
    breaks: change(1, [set("a", 0, 1)]),
    repairedAt: 8000,
    repairs: change(2, [set("a", 1, 2)])
  }

  it("today: a target broken by somebody else sends two good changes back twice each and then rejects both", async () => {
    const store = open("today-red", small(["a", "b", "c"]))
    const report = await runKernel(store, day({ accident }), { shape, machines: 8, ci: "today", flake: "0:0" })
    assert.deepEqual([landed(store), report.sentBack.length, [...report.rejected].sort()], [[], 4, [1, 2]])
  })

  it("evidence: both land, and nobody hears about it", async () => {
    const store = open("evidence-red", small(["a", "b", "c"]))
    const report = await runEvidence(store, day({ accident }), "0:0")
    assert.deepEqual([[...landed(store)].sort(), report.sentBack.length, report.rejected], [[1, 2], 0, []])
    assert.deepEqual(audit(store), [])
  })

  // One change, and luck that fails the first look at it and nothing else.
  const files = small(["a"])
  const one = day({ changes: [{ at: 10, change: change(1, [set("a", 0, 2)]) }] })
  const luck = (): string => {
    const store = open("luck", files)
    const before = store.target()[0]!.tree
    const tree = store.apply(before, one.changes[0]!.change)!
    const key = store.view(tree).get(1)!
    for (let seed = 1;; seed++) {
      if (chance(seed, `${key}#0`) < 0.4 && [1, 2, 3].every((attempt) => chance(seed, `${key}#${attempt}`) >= 0.4)) {
        return `${seed}:0.4`
      }
    }
  }

  it("today: one flake sends a good change back; a caching runner, the improved and the evidence queue look again", async () => {
    const flake = luck()
    const stores = new Map<string, Store>()
    const sentBack = new Map<string, number>()
    for (const ci of ["today", "cached", "improved"] as const) {
      stores.set(ci, open(`${ci}-flake`, files))
      sentBack.set(ci, (await runKernel(stores.get(ci)!, one, { shape, machines: 8, flake, ci })).sentBack.length)
    }
    stores.set("evidence", open("evidence-flake", files))
    sentBack.set("evidence", (await runEvidence(stores.get("evidence")!, one, flake)).sentBack.length)
    assert.deepEqual(Object.fromEntries(sentBack), { today: 1, cached: 0, improved: 0, evidence: 0 })
    for (const store of stores.values()) assert.deepEqual(landed(store), [1])
  })
})
