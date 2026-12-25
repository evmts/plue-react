/**
 * The dependency closure of one flow: every package its approved code can load
 * from the installed tree, and nothing else.
 *
 * Pure: the caller supplies the graph and the hash.
 */

import { absent, type LockGraph, type LockNode, Unsupported } from "./lockGraph.ts"

/** What an approved flow loads, all of it already measured by the registry. */
export interface Query {
  /** Lockfile-relative directories of the entry and of every project module it reaches. */
  readonly directories: ReadonlyArray<string>
  /** The specifiers those modules import from the host. */
  readonly specifiers: ReadonlyArray<string>
  /** Packages that run the flow, resolved from the project's own directory. */
  readonly host: ReadonlyArray<string>
  readonly project: string
}

/** A package as the closure recorded it, enough to explain a later change. */
export interface Entry {
  readonly name: string
  readonly version: string
  /** The package itself, apart from what it loads. */
  readonly content: string
  /** The package and which instance each of its dependencies resolves to. */
  readonly digest: string
  readonly edges: ReadonlyArray<string>
}

export interface Closure {
  readonly digest: string
  readonly roots: ReadonlyArray<string>
  /** Imports the lockfile knows nothing about, such as `bun:sqlite` or a globally installed host. */
  readonly external: ReadonlyArray<string>
  readonly entries: Readonly<Record<string, Entry>>
}

const packageName = (specifier: string): string => specifier.split("/", specifier.startsWith("@") ? 2 : 1).join("/")

const compare = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0)

/**
 * Measures closures over one graph.
 *
 * `fallback` is the committed lockfile beside an installed record. It only
 * supplies packages the installer skipped on this platform, so a Mac and a
 * Linux host agree on one identity.
 */
export const measurer = (
  graph: LockGraph,
  hash: (text: string) => string,
  isBuiltin: (specifier: string) => boolean,
  fallback: () => LockGraph | undefined = () => undefined
): ((query: Query) => Closure) => {
  const recorded = new Map<string, Entry>()
  const measured = new Map<string, Closure>()
  const resolved = new Map<string, string | undefined>()

  const described = (id: string): LockNode | undefined => graph.nodes.get(id) ?? fallback()?.nodes.get(id)
  // A package nobody describes has unknown dependencies, so a change behind it
  // would be missed. Only an optional one may be left out. npm's `absent` is
  // different: every place Node looks is known to be empty, and filling one
  // changes the edge.
  const require = (id: string): void => {
    if (!id.startsWith(absent) && described(id) === undefined) {
      throw new Unsupported(`${id} is required but not described`)
    }
  }

  const entry = (id: string): Entry => {
    const known = recorded.get(id)
    if (known !== undefined) return known
    const node: LockNode = described(id) ?? {
      name: id.replace(absent, ""),
      version: "not installed",
      identity: "not installed",
      edges: []
    }
    const edges = node.edges.map(([name, target]): readonly [string, string] => {
      if (!target.startsWith(absent)) return [name, target]
      const elsewhere = fallback()
        ?.nodes.get(id)
        ?.edges.find(([other]) => other === name)?.[1]
      return [name, elsewhere ?? target]
    })
    for (const [name, target] of edges) if (!name.endsWith("?")) require(target)
    const content = hash(node.identity)
    const made = {
      name: node.name,
      version: node.version,
      content,
      digest: hash(JSON.stringify([id, content, edges.map((edge) => edge.join("\n")).sort(compare)])),
      edges: [...new Set(edges.map(([, target]) => target))]
    }
    recorded.set(id, made)
    return made
  }

  return (query) => {
    if ([query.project, ...query.directories].some((directory) => directory.split("/")[0] === "..")) {
      throw new Unsupported("a module lies outside the directory that holds the lockfile")
    }
    const roots = new Set<string>()
    const external = new Set<string>()
    const add = (specifier: string, directories: ReadonlyArray<string>): void => {
      if (isBuiltin(specifier)) return
      // A path, a scheme such as `bun:` or an alias is not a package. The
      // lockfile does not cover it today either; name it instead of hiding it.
      if (/^[./#]|:/.test(specifier)) {
        external.add(specifier)
        return
      }
      const name = packageName(specifier)
      const found = directories.flatMap((directory) => {
        const key = `${directory}\n${name}`
        if (!resolved.has(key)) {
          resolved.set(key, graph.resolve(directory, name) ?? fallback()?.resolve(directory, name))
        }
        return resolved.get(key) ?? []
      })
      for (const id of found) roots.add(id)
      if (found.length > 0) return
      // Present but undeclared can still load through hoisting, and nothing here
      // says which copy. Refuse precision rather than guess.
      if (graph.names.has(name)) throw new Unsupported(`"${name}" is imported but no enclosing package declares it`)
      external.add(specifier)
    }
    for (const specifier of query.specifiers) add(specifier, query.directories)
    for (const name of query.host) add(name, [query.project])

    const key = JSON.stringify([[...roots].sort(compare), [...external].sort(compare)])
    const known = measured.get(key)
    if (known !== undefined) return known
    const reached = new Map<string, Entry>()
    const pending = [...roots]
    pending.forEach(require)
    for (const id of pending) {
      if (reached.has(id)) continue
      const found = entry(id)
      reached.set(id, found)
      pending.push(...found.edges)
    }
    const ids = [...reached.keys()].sort(compare)
    const closure = {
      digest: hash(
        JSON.stringify(["dependency-closure/1", graph.format, key, ids.map((id) => reached.get(id)!.digest)])
      ),
      roots: [...roots].sort(compare),
      external: [...external].sort(compare),
      entries: Object.fromEntries(ids.map((id) => [id, reached.get(id)!]))
    }
    measured.set(key, closure)
    return closure
  }
}

/** One reason an approval no longer covers what would run. */
export interface Change {
  readonly name: string
  readonly before: ReadonlyArray<string>
  readonly after: ReadonlyArray<string>
  /** The shortest import path from the flow to the package. */
  readonly via: ReadonlyArray<string>
}

const paths = (closure: Closure): ReadonlyMap<string, ReadonlyArray<string>> => {
  const found = new Map<string, ReadonlyArray<string>>(closure.roots.map((id) => [id, [closure.entries[id]!.name]]))
  for (const [id, path] of found) {
    for (const target of closure.entries[id]!.edges) {
      if (!found.has(target)) found.set(target, [...path, closure.entries[target]!.name])
    }
  }
  return found
}

const byName = (closure: Closure): ReadonlyMap<string, ReadonlyArray<string>> => {
  const names = new Map<string, Array<string>>()
  for (const [id, { name }] of Object.entries(closure.entries)) {
    const ids = names.get(name)
    if (ids === undefined) names.set(name, [id])
    else ids.push(id)
  }
  return names
}

/**
 * Names the packages behind a changed closure.
 *
 * One bump renames every instance that peers on it, so packages whose own
 * content did not move are listed only when no content moved at all.
 */
export const explain = (before: Closure, after: Closure): ReadonlyArray<Change> => {
  if (before.digest === after.digest) return []
  const was = byName(before)
  const is = byName(after)
  const wasPaths = paths(before)
  const isPaths = paths(after)
  const distinct = (closure: Closure, ids: ReadonlyArray<string>, field: "version" | "content" | "digest") =>
    [...new Set(ids.map((id) => closure.entries[id]![field]))].sort(compare)
  const same = (field: "content" | "digest", old: ReadonlyArray<string>, now: ReadonlyArray<string>) =>
    distinct(before, old, field).join() === distinct(after, now, field).join()
  const moved: Array<Change> = []
  const rewired: Array<Change> = []
  for (const name of [...new Set([...was.keys(), ...is.keys()])].sort(compare)) {
    const old = was.get(name) ?? []
    const now = is.get(name) ?? []
    if (same("digest", old, now)) continue
    const via = [...now.map((id) => isPaths.get(id)!), ...old.map((id) => wasPaths.get(id)!)]
    const change = {
      name,
      before: distinct(before, old, "version"),
      after: distinct(after, now, "version"),
      via: via.reduce((best, path) => (path.length < best.length ? path : best))
    }
    if (same("content", old, now)) rewired.push(change)
    else moved.push(change)
  }
  for (const name of [...before.external, ...after.external]) {
    const had = before.external.includes(name)
    if (had !== after.external.includes(name)) {
      moved.push({
        name,
        before: [had ? "supplied by the host" : "installed"],
        after: [had ? "installed" : "supplied by the host"],
        via: [name]
      })
    }
  }
  const nearest = (left: Change, right: Change) => left.via.length - right.via.length || compare(left.name, right.name)
  return (moved.length > 0 ? moved : rewired).sort(nearest)
}
