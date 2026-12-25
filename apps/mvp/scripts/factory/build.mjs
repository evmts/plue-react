import { gate } from "../../../../.smithers/flows/factory/gate.mjs"
import { execute, implementation } from "./runtime.mjs"
import { digest, prepare, verify } from "./repository.mjs"
import { readFileSync } from "node:fs"

const gateFiles = ["gate.mjs", "verify.mjs"].map((f) =>
  readFileSync(new URL("../../../../.smithers/flows/factory/" + f, import.meta.url))
)
export const toolchain = digest(
  Buffer.concat([Buffer.from(implementation + process.version), ...gateFiles, readFileSync(import.meta.filename)])
)
export const editionOf = (base, changes) => digest(JSON.stringify({ base, toolchain, changes }))

/** Every saved artifact belongs to exactly one request and exact set of source revisions. */
export async function build(repo, request, changes, progress) {
  const started = performance.now()
  const rows = []
  let ci
  let failure
  try {
    const tree = repo.snapshot(request.base)
    const outputs = new Map()
    await execute(repo, async (produce) => {
      for (const change of changes) {
        const step = { id: change.id, rev: change.rev, output: change.output, checks: [] }
        rows.push(step)
        progress("Generate", change.id)
        const at = performance.now()
        try {
          const packet = prepare(change, tree, outputs)
          step.input = digest(packet)
          const { body, reused } = await produce(packet)
          const hash = digest(body)
          Object.assign(step, { reused, digest: hash, body, bytes: Buffer.byteLength(body) })
          progress("Build", change.id)
          step.checks = verify(change, tree, body, outputs)
          const parents = (change.needs ?? []).map((key) => outputs.get(key).seal)
          step.seal = digest(JSON.stringify([change, request.base, toolchain, parents, step.input, hash]))
          outputs.set(change.id, step)
        } catch (error) {
          step.error = error.message.slice(0, 800)
          throw error
        } finally {
          step.ms = Math.round(performance.now() - at)
        }
      }
    })
    progress("Verify", "")
    ci = await gate(rows.map((row, i) => ({ ...row, contains: changes[i].contains })))
    progress("Repository", "")
    if (repo.head() !== request.base) throw new Error("Git HEAD moved during verification. Rebuild on the new commit.")
  } catch (error) {
    failure = rows.at(-1)?.error ?? error.message.slice(0, 1600)
  }
  return {
    ...request,
    toolchain,
    ms: Math.round(performance.now() - started),
    ended: Date.now(),
    reused: rows.filter((row) => row.reused === true).length,
    total: changes.length,
    state: failure ? "Failed" : "Passed",
    error: failure ?? null,
    ci: ci ?? null,
    rows
  }
}
