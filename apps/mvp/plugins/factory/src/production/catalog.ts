import { Core } from "@smthrs/app-core"

/** The same catalog serves the CLI, host-drawn review strip and MCP. */
export const collections = ["changes", "reviews", "runs", "artifacts", "revisions", "repository"] as const
export const projections: Core.Projection[] = collections.map((name) => ({
  name: "factory/" + name,
  title: "Read factory " + name,
  collection: name
}))

const text = { type: "string", minLength: 1, maxLength: 8192 } as const

const payload = (required: string[], optional: string[] = []): Core.Flow["payload"] => ({
  type: "object",
  properties: Object.fromEntries([...required, ...optional].map((key) => [key, text])),
  required,
  additionalProperties: false
})

const fault = (code: string, message: string) => new Core.Failed(code, message)
const identifier = /^[a-z][a-z0-9-]{0,47}$/
const pathPattern = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*(\/[A-Za-z0-9_-][A-Za-z0-9_.-]*)*$/
const fields = (row: Core.Json | undefined): Core.Fields =>
  typeof row === "object" && row !== null && !Array.isArray(row) ? (row as Core.Fields) : {}

export function catalog(context: { base: string; now: number; edition: string }): Core.Flow[] {
  const common = { at: context.now, base: context.base }
  const actor = (tx: Core.Tx) => (tx.act === "agent" ? "Agent" : tx.subject)
  return [
    {
      tag: "factory/create",
      title: "Append a file recipe to the stack",
      description:
        "Provide an id, title, output path and spec starting with emit and a newline. Reference a prior change as {{id}}.",
      payload: payload(["id", "title", "spec", "output"], ["contains"]),
      run(p, tx) {
        const id = String(p.id)
        const spec = String(p.spec)
        const output = String(p.output)
        if (!identifier.test(id) || ["all", "constructor", "prototype"].includes(id) || tx.get("changes", id)) {
          return fault("invalid_id", "Choose a unique lowercase change ID.")
        }
        if (
          !String(p.title).trim() ||
          String(p.title).length > 160 ||
          !spec.startsWith("emit\n") ||
          !spec.slice(5).trim()
        ) {
          return fault("invalid_recipe", "Give this change a title and a file body.")
        }
        const rows = tx.rows("changes")
        if (
          rows.length >= 64 ||
          !pathPattern.test(output) ||
          output.length > 200 ||
          rows.some((row) => {
            const path = String(fields(row).output).toLowerCase()
            const next = output.toLowerCase()
            return path === next || path.startsWith(next + "/") || next.startsWith(path + "/")
          })
        ) {
          return fault("output_conflict", "Use a unique relative output path within the stack limit.")
        }
        const needs = [...new Set(Array.from(spec.matchAll(/\{\{([\w-]+)\}\}/g), (m) => m[1]!))]
        if (needs.some((key) => !tx.get("changes", key))) return fault("missing_input", "Reference an earlier change.")
        const row = { ...p, ...common, author: actor(tx), needs, rev: 1, order: rows.length }
        tx.put("changes", id, row)
        return row
      }
    },
    {
      tag: "factory/amend",
      title: "Amend the exact revision of an existing change",
      description:
        "Use the revision number as a string. Read changes for the current spec. Existing acceptance requirements stay fixed.",
      payload: payload(["id", "rev", "spec"]),
      run(p, tx) {
        const id = String(p.id)
        const row = fields(tx.get("changes", id))
        if (!row.id || String(row.rev) !== p.rev) return fault("stale", "This revision moved. Reload and compare.")
        const spec = String(p.spec)
        if (row.spec === spec) return fault("unchanged", "The specification has not changed.")
        const collects = String(row.spec).startsWith("collect ")
        if (
          !spec.trim() ||
          (collects && !["collect direct", "collect transitive", "collect citations"].includes(spec)) ||
          (!collects &&
            (String(row.spec).startsWith("emit\n")
              ? !spec.startsWith("emit\n") || !spec.slice(5).trim()
              : !["index by path", "index by target"].includes(spec)))
        )
          return fault("invalid_recipe", "Choose a valid recipe for this output.")
        const dependencies = Array.from(spec.matchAll(/\{\{([\w-]+)\}\}/g), (m) => m[1]!)
        if (dependencies.some((key) => !(Number(fields(tx.get("changes", key)).order) < Number(row.order)))) {
          return fault("cycle", "An output may depend only on earlier changes.")
        }
        const needs = spec.startsWith("emit\n") ? [...new Set(dependencies)] : (row.needs ?? [])
        const next = { ...row, ...common, needs, rev: Number(row.rev) + 1, author: actor(tx), spec }
        tx.put("changes", id, next)
        return next
      }
    },
    {
      tag: "factory/rebuild",
      title: "Rebuild the requested stack edition",
      description:
        "Use a unique request key and the edition from factory/repository. Read factory/runs with that key to check completion.",
      payload: payload(["request", "edition"]),
      run(p, tx) {
        const request = String(p.request)
        if (!/^[a-zA-Z0-9_-]{1,80}$/.test(request))
          return fault("invalid_key", "Choose a short alphanumeric request ID.")
        const prior = fields(tx.get("runs", request))
        if (prior.request)
          return prior.edition === p.edition ? prior : fault("conflict", "This key belongs to another edition.")
        if (!tx.rows("changes").length) return fault("empty", "Create a change first.")
        if (p.edition !== context.edition) return fault("stale", "The stack changed. Reopen the factory.")
        if (tx.rows("runs").some((run) => fields(run).state === "Running"))
          return fault("busy", "A build is already in progress.")
        const row = { ...common, request, edition: context.edition, state: "Running", author: actor(tx) }
        tx.put("runs", request, row)
        return row
      }
    },
    {
      tag: "factory/approve",
      title: "Accept a checked change",
      personOnly: "The reviewer must accept this exact output.",
      payload: payload(["id", "seal"]),
      run(p, tx) {
        const id = String(p.id)
        const artifact = fields(tx.get("artifacts", id))
        if (!artifact.seal || p.seal !== artifact.seal || artifact.state !== "Review") {
          return fault("stale", "Verify the current revision before accepting it.")
        }
        const row = { ...common, id, seal: artifact.seal, rev: artifact.rev!, author: tx.subject }
        tx.put("reviews", id, row)
        return row
      }
    }
  ]
}
