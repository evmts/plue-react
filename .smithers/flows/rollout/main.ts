import { mkdirSync, realpathSync } from "node:fs"
import { isAbsolute, resolve, sep } from "node:path"
import { pathToFileURL } from "node:url"
import { cursor, drain, enqueue, exclusive } from "./delivery.ts"
import { type Production, production } from "./production.ts"
import { approved, draft, propose, review } from "./proposal.ts"
import { assertHistory, fetchMain } from "./source.ts"

async function main() {
  const [mode, value, adapter] = process.argv.slice(2)
  const root = realpathSync(process.cwd())
  if (mode === "plan" && value) {
    const tip = fetchMain(root)
    process.stdout.write(JSON.stringify({ tip, proposal: propose(root, value, tip) ?? null }, null, 2) + "\n")
    return
  }
  if (
    !value || !isAbsolute(value) ||
    (mode === "review" ? adapter !== undefined : !adapter || !["init", "once"].includes(mode ?? ""))
  ) {
    throw new Error("Usage: plan BASE_SHA | init /state BASE_SHA | review /state | once /state /private/host.mjs")
  }
  process.umask(0o077)
  mkdirSync(value, { recursive: true })
  const state = realpathSync(value)
  const outside = (path: string) => path !== root && !path.startsWith(root + sep)
  if (!outside(state)) throw new Error("Keep state outside the source repository")
  await exclusive(state, async (db) => {
    const previous = cursor(db)
    const tip = fetchMain(root)
    if (mode === "review") {
      if (!previous) throw new Error("Missing explicit delivery baseline")
      const result = await draft(root, state, previous, tip, db)
      process.stdout.write(JSON.stringify({ tip, result }) + "\n")
      return
    }
    if (!adapter) throw new Error("Missing baseline or adapter")
    if (mode === "init") {
      if (previous) throw new Error("Delivery cursor already initialized")
      assertHistory(root, adapter, tip)
      enqueue(db, adapter, [])
      process.stdout.write("Baseline recorded " + adapter + "\n")
      return
    }
    if (!previous) throw new Error("Missing explicit delivery baseline")
    if (!isAbsolute(adapter) || !outside(realpathSync(adapter))) throw new Error("Expected a private host module")
    const host: Production = (await import(pathToFileURL(resolve(adapter)).href)).default
    if (typeof host?.withLease !== "function" || typeof host.fablePassed !== "function") {
      throw new Error("Missing production adapter")
    }
    const merged = approved(root, previous, tip)
    if (merged) enqueue(db, merged.sha, merged.jobs)
    const results = await drain(state, db, production(root, state, host))
    if (!merged) {
      const proposal = propose(root, previous, tip)
      // Wait for outstanding npm writes to establish their immutable tags
      // before reserving another version. Independent app PRs can proceed.
      if (proposal && !(proposal.npm && results.some((r) => r.target === "npm" && r.status !== "verified"))) {
        await review(root, state, proposal)
      }
    }
    process.stdout.write(JSON.stringify({ tip, results }) + "\n")
    if (results.some((row) => row.status === "failed")) process.exitCode = 1
  })
}

main().catch(() => {
  // Child/provider errors may contain credential-bearing command lines.
  process.stderr.write("Main delivery stopped. Check the origin, cursor, state lock and private host.\n")
  process.exitCode = 1
})
