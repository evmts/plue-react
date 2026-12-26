/**
 * An independent answer to "what can this flow load, and did it change?".
 *
 * Slow and literal on purpose: a full YAML or JSON parse, a plain search, and
 * no hashing. It shares no code with `src/`.
 */

import { createRequire } from "node:module"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

const base = process.env.SMITHERS_BASE ?? join(import.meta.dirname, "..", "..", "..")
const require = createRequire(join(base, "packages/smithers/agent/registry/package.json"))
const { parse } = await import(pathToFileURL(require.resolve("yaml")).href)

type Json = Record<string, any>
export interface Ask {
  readonly directory: string
  readonly names: ReadonlyArray<string>
}

const without = (entry: Json, noise: ReadonlyArray<string>) =>
  Object.fromEntries(
    Object.entries(entry)
      .filter(([key]) => !noise.includes(key))
      .sort()
  )

/** Everything reachable, as one comparable string, and the instances it holds. */
export const pnpmReach = (document: Json, { directory, names }: Ask) => {
  const reached: Json = {}
  const visit = (name: string, version: string, from: string): void => {
    if (version.startsWith("link:")) {
      const target = join("/", from, version.slice(5)).slice(1) || "."
      if (`project ${target}` in reached) return
      const project = document.importers[target] ?? {}
      const wanted = { ...project.dependencies, ...project.optionalDependencies }
      reached[`project ${target}`] = Object.entries(wanted)
        .map(([key, found]: any) => [key, found.version])
        .sort()
      for (const [key, found] of Object.entries<Json>(wanted)) visit(key, found.version, target)
      return
    }
    const id = `${name}@${version}` in document.snapshots ? `${name}@${version}` : version
    if (id in reached) return
    const { dependencies = {}, optionalDependencies = {} } = document.snapshots[id] ?? {}
    const entry = document.packages[id] ?? document.packages[id.replace(/\(.*$/, "")] ?? {}
    reached[id] = [without(entry, ["deprecated", "transitivePeerDependencies"]), dependencies, optionalDependencies]
    for (const [key, value] of Object.entries<string>({ ...dependencies, ...optionalDependencies }))
      visit(key, value, ".")
  }
  for (const name of names) {
    for (let at = directory; ; at = at.includes("/") ? at.slice(0, at.lastIndexOf("/")) : ".") {
      const project = document.importers[at]
      const found =
        project?.dependencies?.[name] ?? project?.optionalDependencies?.[name] ?? project?.devDependencies?.[name]
      if (found !== undefined) {
        visit(name, found.version, at)
        break
      }
      if (at === ".") break
    }
  }
  return { ids: new Set(Object.keys(reached)), text: JSON.stringify(Object.entries(reached).sort()) }
}

export const parseYaml = (text: string): Json => parse(text, { maxAliasCount: -1 })

/** npm: try every enclosing `node_modules`, longest path first. */
export const npmReach = (document: Json, { directory, names }: Ask) => {
  const paths = Object.keys(document.packages)
  const reached: Json = {}
  const find = (from: string, name: string): string | undefined =>
    paths
      .filter((path) => path.endsWith(`node_modules/${name}`))
      .filter((path) => {
        const holder = path.slice(0, -`node_modules/${name}`.length)
        return holder === "" || `${from}/`.startsWith(holder)
      })
      .sort((left, right) => right.length - left.length)[0]
  const visit = (path: string | undefined, from: string, name: string): void => {
    if (path === undefined) {
      reached[`missing ${name} from ${from}`] = true
      return
    }
    const entry = document.packages[path]
    if (entry.link === true) return visit(entry.resolved, from, name)
    if (path in reached) return
    const wanted = Object.keys({
      ...entry.dependencies,
      ...entry.optionalDependencies,
      ...entry.peerDependencies
    }).sort()
    reached[path] = [
      without(entry, ["dev", "devOptional", "optional", "peer", "resolved", "deprecated", "devDependencies"]),
      wanted.map((key) => [key, find(path, key)])
    ]
    for (const key of wanted) visit(find(path, key), path, key)
  }
  for (const name of names) visit(find(directory, name), directory, name)
  return { ids: new Set(Object.keys(reached)), text: JSON.stringify(Object.entries(reached).sort()) }
}
