import { randomUUID } from "node:crypto"
import { homedir } from "node:os"
import { join } from "node:path"
import { parseArgs } from "node:util"
import * as Effect from "effect/Effect"
import { prepare, sync } from "./client.ts"
import { run } from "./flow.vibe"

process.umask(0o077)
try {
  const { values } = parseArgs({ options: {
    project: { type: "string" }, state: { type: "string" },
    folder: { type: "string" }, url: { type: "string" }, "dry-run": { type: "boolean" }
  } })
  if (!values.project || [values.folder, values.url, values["dry-run"]].filter(Boolean).length !== 1) {
    throw Error("Select a source and one destination")
  }
  const options = prepare({
    project: values.project,
    state: values.state ?? join(homedir(), ".smithers", "claude-sync"),
    sink: values.url ? { url: values.url, token: process.env.SMITHERS_SYNC_TOKEN } :
      values.folder ? { folder: values.folder } : undefined
  })
  const { state } = options
  const result = state
    ? await Effect.runPromise(run(randomUUID(), join(state, "flows.sqlite"), state, () => sync(options)))
    : await sync(options)
  console.log(JSON.stringify(result))
} catch {
  console.error("Claude sync failed. Check --project, private --state and one of --dry-run, --folder or --url with SMITHERS_SYNC_TOKEN. Rerun to resume.")
  process.exitCode = 1
}
