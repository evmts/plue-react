/** Portable, data-only recipes. The host supplies the contents of pinned Git blobs. */
export interface Recipe {
  readonly id: string
  readonly spec: string
  readonly sources?: ReadonlyArray<string>
  readonly scope?: string
  readonly target?: string
  readonly needs?: ReadonlyArray<string>
}

export interface Packet {
  readonly recipe: Recipe
  readonly files: Readonly<Record<string, string>>
  readonly upstream: Readonly<Record<string, string>>
}

export interface Inputs {
  readonly target: string
  readonly paths: ReadonlyArray<string>
}

export function filePath(path: string): string {
  if (
    !path || path.length > 400 || !/^[a-zA-Z0-9_.@/-]+$/.test(path) ||
    path.split("/").some((part) => !part || part === "." || part === ".." || /^\.git$/i.test(part))
  ) throw new Error("Invalid repository path")
  return path
}

const relative = (from: string, path: string) => {
  const parts = from.split("/").slice(0, -1)
  for (const part of path.split("/")) {
    if (part === "..") {
      if (!parts.pop()) return undefined
    } else if (part !== ".") parts.push(part)
  }
  return parts.join("/")
}

/** Literal imports, URL reads and relative joins. Dynamic reads require a separate recipe. */
export function references(from: string, body: string): Array<string> {
  const pattern = /(?:\bfrom\s+|new URL\(\s*|join\(import.meta.dirname,\s*|\bimport(?:\(\s*|\s+))["'](\.[^"']+)["']/g
  return Array.from(body.matchAll(pattern), (match) => relative(from, match[1]!))
    .filter((p): p is string => p !== undefined && /^[\w.@/-]+$/.test(p))
}

const collect = (recipe: Recipe, files: Packet["files"]) => {
  const paths = new Set<string>()
  const queue = new Set(recipe.sources)
  for (const source of queue) {
    const text = files[source]
    if (typeof text !== "string") throw new Error("Missing source: " + source)
    if (recipe.spec === "collect citations") {
      const docs = source.slice(0, source.lastIndexOf("/") + 1) + "docs/"
      for (const match of text.matchAll(/\x60((?:[\w.-]+\/)+[\w.-]+\.[a-z]{2,4})\x60/g)) {
        const path = filePath(match[1]!)
        if (!(path.startsWith(docs) && path.endsWith(".md"))) paths.add(path)
      }
    } else {
      for (const path of references(source, text)) {
        if (!path.startsWith(recipe.scope ?? "") || !Object.hasOwn(files, path)) continue
        paths.add(path)
        if (recipe.spec === "collect transitive" && /\.(?:m?js|ts)$/.test(path)) queue.add(path)
      }
    }
  }
  return { target: recipe.target, paths: [...paths].sort() }
}

/** Build a module from earlier outputs. No recipe can execute code on the host. */
function index(packet: Packet, byPath: boolean) {
  const map = new Map<string, Set<string>>()
  for (const key of packet.recipe.needs ?? []) {
    const { target, paths } = JSON.parse(packet.upstream[key]!) as Inputs
    for (const path of paths) {
      const name = byPath ? path : target
      const group = map.get(name) ?? new Set<string>()
      group.add(byPath ? target : path)
      map.set(name, group)
    }
  }
  const rows = [...map.keys()].sort().map((key) => [key, [...map.get(key)!].sort()])
  return "export const " + (byPath ? "byPath" : "byTarget") + " = " +
    JSON.stringify(Object.fromEntries(rows), null, 2) + "\n"
}

/** A literal file can embed the named outputs of earlier changes with {{id}}. */
export function generate(packet: Packet): string {
  const spec = packet.recipe.spec
  if (spec === "index by path" || spec === "index by target") return index(packet, spec === "index by path")
  if (spec === "collect direct" || spec === "collect transitive" || spec === "collect citations") {
    return JSON.stringify(collect(packet.recipe, packet.files), null, 2) + "\n"
  }
  if (!spec.startsWith("emit\n")) throw new Error("Unknown recipe. Use emit followed by a newline and the file body.")
  let size = 0
  return spec.slice(5).replace(/\{\{([\w-]+)\}\}/g, (_, id: string) => {
    if (!Object.hasOwn(packet.upstream, id)) throw new Error("Undeclared dependency: " + id)
    size += packet.upstream[id]!.length
    if (size > 524288) throw new Error("Output over 512 KiB")
    return packet.upstream[id]!
  })
}
