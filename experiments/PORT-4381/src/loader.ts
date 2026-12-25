/**
 * Runs the exact bytes the catalog hashed.
 *
 * Node caches a module by URL for the life of the process, so the same path imported twice is the first version twice.
 * Here a file's URL carries the digest of the file and of everything it reaches (`flow.ts?v=1f0c…`), and a resolve hook
 * links one version's relative imports to the versions it was hashed with. An edit to a helper therefore gives new URLs
 * to the helper and to every module above it, while untouched modules keep the instance they have. Nothing is written
 * to the user's tree.
 */
import * as fs from "node:fs"
import { registerHooks } from "node:module"
import * as path from "node:path"
import { pathToFileURL } from "node:url"
import { sha256 } from "./files.ts"

export interface Node {
  readonly file: string
  readonly digest: string
  readonly version: string
  /** Specifier to file, for the relative imports that resolved. */
  readonly edges: ReadonlyMap<string, string>
}

interface Held {
  /** Absent when Node or VibeLang decides the format, and then reads the file itself. */
  readonly format: "module-typescript" | "module" | "json" | undefined
  readonly links: ReadonlyMap<string, string>
  /** Dropped once Node has taken it. */
  source: Uint8Array | undefined
}

const formats: Record<string, Held["format"]> = {
  ".ts": "module-typescript",
  ".mts": "module-typescript",
  ".mjs": "module",
  ".json": "json"
}

const held = new Map<string, Held>()

registerHooks({
  resolve(specifier, context, next) {
    const target = held.has(specifier) ? specifier : held.get(context.parentURL ?? "")?.links.get(specifier)
    if (target === undefined) return next(specifier, context)
    const format = held.get(target)?.format
    return { url: target, shortCircuit: true, ...format === undefined ? {} : { format } }
  },
  load(url, context, next) {
    const module = held.get(url)
    if (module?.source === undefined || module.format === undefined) return next(url, context)
    const { source } = module
    module.source = undefined
    return { format: module.format, source, shortCircuit: true }
  }
})

export const urlOf = (node: Node): string => `${pathToFileURL(node.file).href}?v=${node.version}`

/** Admits a closure's modules. Returns false when a file no longer holds the bytes that were hashed. */
export const admit = (nodes: ReadonlyMap<string, Node>): boolean => {
  const pending: Array<[string, Held]> = []
  for (const node of nodes.values()) {
    const url = urlOf(node)
    if (held.has(url)) continue
    const source = fs.readFileSync(node.file)
    if (sha256(source) !== node.digest) return false
    const links = new Map<string, string>()
    for (const [specifier, file] of node.edges) links.set(specifier, urlOf(nodes.get(file)!))
    pending.push([url, { format: formats[path.extname(node.file)], links, source }])
  }
  for (const [url, module] of pending) held.set(url, module)
  return true
}

/** How many module versions this process holds. Node never releases one. */
export const heldModules = (): number => held.size
