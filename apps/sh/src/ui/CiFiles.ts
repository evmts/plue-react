import { Schema } from "effect"

// File paths stay local to the viewer. Do not extend the Cloud progress journal.
const Input = Schema.Struct({
  path: Schema.String,
  pattern: Schema.optionalKey(Schema.String),
  exclude: Schema.optionalKey(Schema.Array(Schema.String)),
})
export const InputIndex = Schema.Array(Schema.Struct({
  label: Schema.String,
  dependencies: Schema.Array(Schema.String),
  inputs: Schema.Array(Input),
}))
export type InputIndex = typeof InputIndex.Type

export interface RunFiles {
  index: InputIndex
  /** A recorded view can shorten node labels without changing the index. */
  targets?: ReadonlyMap<string, string>
  source?: (path: string) => string
}

function relative(path: unknown): path is string {
  return typeof path === "string" && path.length <= 1024 && !/[\\:\x00-\x1f]/.test(path) &&
    path.split("/").every(segment => segment && segment !== "." && segment !== "..")
}

export function readIndex(text: string): InputIndex {
  const data: unknown = JSON.parse(text)
  if (!Array.isArray(data) || !data.length) throw new Error("Expected a target index")
  const labels = new Set<string>()
  return data.map(({ label, dependencies, inputs }) => {
    if (typeof label !== "string" || !label.startsWith("//") || labels.has(label) ||
      !Array.isArray(dependencies) || !dependencies.every(s => typeof s === "string") || !Array.isArray(inputs)) {
      throw new Error("Invalid target")
    }
    labels.add(label)
    const paths: Array<typeof Input.Type> = []
    for (const input of inputs) {
      if (input.kind === "file" && relative(input.path)) paths.push({ path: input.path })
      if (input.kind === "glob" && relative(input.pattern)) {
        const exclude = Array.isArray(input.exclude) ? input.exclude.filter(relative) : []
        paths.push({ path: input.pattern, pattern: input.pattern, exclude })
      }
    }
    return { label, dependencies, inputs: paths }
  })
}

export interface Entry {
  path: string
  owners: { label: string; input: typeof Input.Type }[]
}

export function inputsFor(index: InputIndex, target: string, includeDependencies: boolean) {
  const byName = new Map(index.map(t => [t.label, t]))
  const start = byName.get(target) ?? byName.get(target.split("#")[0]!)
  if (!start) return
  const paths = new Map<string, Entry>()
  const queue = new Set([start.label])
  for (const label of queue) {
    const item = byName.get(label)
    if (!item) continue
    for (const input of item.inputs) {
      const entry = paths.get(input.path) ?? { path: input.path, owners: [] }
      entry.owners.push({ label, input })
      paths.set(input.path, entry)
    }
    if (includeDependencies) for (const name of item.dependencies) queue.add(name)
  }
  return [...paths.values()].sort((a, b) => a.path.localeCompare(b.path))
}

export type Row = { path: string; name: string; depth: number; count: number; open: boolean }

// Group only visible branches. Merge single-directory chains and keep leaf
// names distinct even when the same basename occurs under multiple roots.
export function fileRows(entries: Entry[], expanded: readonly string[], searching: boolean) {
  const rows: Row[] = []
  function visit(items: Entry[], prefix: string, depth: number) {
    const groups = new Map<string, Entry[]>()
    const leaves: Entry[] = []
    for (const item of items) {
      const slash = item.path.indexOf("/", prefix.length)
      if (slash === -1) leaves.push(item)
      else {
        const path = item.path.slice(0, slash + 1)
        const group = groups.get(path) ?? []
        group.push(item)
        groups.set(path, group)
      }
    }
    for (const [first, group] of groups) {
      let path = first
      const file = group[0]!.path
      while (file.includes("/", path.length)) {
        const nested = file.slice(0, file.indexOf("/", path.length) + 1)
        if (!group.every(item => item.path.startsWith(nested))) break
        path = nested
      }
      const open = (searching || depth < 2) !== expanded.includes(path)
      rows.push({ path, name: path.slice(prefix.length, -1), depth, count: group.length, open })
      if (open) visit(group, path, depth + 1)
    }
    for (const { path } of leaves) rows.push({ path, name: path.slice(prefix.length), depth, count: 0, open: false })
  }
  visit(entries, "", 0)
  return rows
}
