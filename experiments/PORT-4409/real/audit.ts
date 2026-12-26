/**
 * The auditor: reads a store after the fact and trusts none of what the queue said about itself.
 *
 *   node real/audit.ts <store>
 *
 * For every position of the target it applies the landed changes to the position before and compares the trees,
 * computes every key again from the files, and requires for each check a pass in the ledger on exactly that key or an
 * unchanged key. It requires a person's approval of the exact edits for every change the queue landed. It prints one
 * line per problem and exits 1 if there is any.
 */

import type { Store } from "./store.ts"
import { openStore } from "./store.ts"

export const audit = (store: Store): ReadonlyArray<string> => {
  const problems: Array<string> = []
  const passed = new Set(store.ledger().filter((line) => line.passed).map((line) => line.key))
  const target = store.target()
  const seen = new Set<string>()
  for (const [index, position] of target.entries()) {
    const where = `position ${position.number}`
    if (position.number !== index) problems.push(`${where}: expected number ${index}`)
    if (index === 0) continue
    const before = target[index - 1]!
    let tree: string | undefined = before.tree
    for (const entry of position.landed) {
      if (seen.has(`${entry.id}.${entry.rev}`)) problems.push(`${where}: change ${entry.id} landed twice`)
      seen.add(`${entry.id}.${entry.rev}`)
      tree = tree === undefined ? undefined : store.apply(tree, store.change(entry.digest))
      if (position.foreign) continue
      if (entry.approval?.kind !== "person") problems.push(`${where}: change ${entry.id} has no person's approval`)
      else if (entry.approval.digest !== entry.digest) {
        problems.push(`${where}: change ${entry.id} was approved with other edits`)
      }
    }
    if (tree !== position.tree) problems.push(`${where}: its tree is not the tree before it with its changes applied`)
    if (position.foreign) continue
    const claimed = new Map(position.certificate?.map((line) => [line.check, line]) ?? [])
    const [old, now] = [store.view(before.tree), store.view(position.tree)]
    for (const check of old.keys()) if (!now.has(check)) problems.push(`${where}: check ${check} is gone`)
    for (const [check, key] of now) {
      const line = claimed.get(check)
      if (line?.key !== key) problems.push(`${where}: the certificate does not speak of what check ${check} reads`)
      else if (line.ground === "unchanged" ? old.get(check) !== key : !passed.has(key)) {
        problems.push(`${where}: check ${check} is said to be ${line.ground}, and is not`)
      }
    }
  }
  return problems
}

if (process.argv[1] === import.meta.filename) {
  const store = openStore(process.argv[2]!)
  const problems = audit(store)
  for (const problem of problems) process.stdout.write(`${problem}\n`)
  process.stdout.write(`${store.target().length - 1} moves of the target, ${problems.length} problems\n`)
  if (problems.length > 0) process.exitCode = 1
}
