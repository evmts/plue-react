import { CliAdapter, Core, GuiAdapter, McpAdapter, Principal } from "@smthrs/app-core"
import { Effect } from "effect"
import { catalog, projections } from "../../plugins/factory/src/production/catalog.ts"
import { repository } from "./repository.mjs"
import { openStore } from "./store.mjs"

const run = Effect.runPromise
const plugin = "factory"
const authority = { subject: "Reviewer", capabilities: [] }
const credentials = Principal.make({
  verify: Principal.sessions({
    frame: { ...authority, session: "app", kind: "gui", door: "frame", plugin },
    strip: { ...authority, session: "review", kind: "gui", door: "person" },
    stdio: { ...authority, session: "agent", kind: "mcp" },
    terminal: { ...authority, session: "cli", kind: "incur" }
  })
})
const brief = ({ rows, ...rest }) => ({ ...rest, steps: (rows ?? []).map(({ body, ...step }) => step) })
export function service(cwd, stack) {
  const repo = repository(cwd)
  const store = openStore(repo, stack)
  async function engine() {
    const state = store.snapshot()
    const { base, name, edition, seq } = state
    const initialRows = [{ collection: "repository", key: "current", row: { name, base, edition, seq } }]
    for (const key of ["changes", "revisions", "reviews", "runs", "artifacts"]) {
      for (const entry of state[key]) {
        let row = key === "runs" ? brief(entry) : entry
        if (row.body?.length > 12000) row = { ...row, body: row.body.slice(0, 12000), truncated: true }
        initialRows.push({
          collection: key,
          key: key === "runs" ? row.request : key === "revisions" ? row.id + "@" + row.rev : row.id,
          row
        })
      }
    }
    return run(
      Core.make({
        credentials,
        projections,
        flows: catalog({ base, edition, now: Date.now() }),
        initialJournalSeq: seq,
        initialRows,
        initialReceipts: store.receipts(),
        persist: (receipt) =>
          Effect.try({
            try: () => store.persist(receipt, state),
            catch: (error) =>
              new Core.CoreError({
                reason: "operation_failed",
                target: receipt.cause.nodeId,
                detail: error.message
              })
          })
      })
    )
  }
  async function gui(tag, fields) {
    const adapter = await run(
      GuiAdapter.make({ engine: await engine(), frame: { session: "frame", plugin }, person: { session: "strip" } })
    )
    if (tag === "approve") return run(adapter.hostStrip.press("factory/approve", fields))
    return (await run(adapter.actions.dispatch("factory/" + tag, fields))).requested
  }
  const rpc = async (line) => {
    const adapter = await run(
      McpAdapter.make({ engine: await engine(), evidence: { kind: "mcp", transport: "stdio", tokenRef: "stdio" } })
    )
    return run(adapter.handle(line))
  }
  const cli = async (argv) => {
    const adapter = await run(
      CliAdapter.make({ engine: await engine(), evidence: { kind: "incur", sessionFile: "terminal" } })
    )
    return run(adapter.run(argv))
  }
  function state() {
    const { runs, ...rest } = store.snapshot()
    return { ...rest, runs: runs.map(brief), git: repo.history() }
  }
  return { ...store, repo, state, gui, rpc, cli }
}
