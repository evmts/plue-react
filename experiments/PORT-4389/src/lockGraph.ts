/**
 * Reads a lockfile into the graph of packages a module loader can reach.
 *
 * Pure text in, plain data out: no file system, no Node API, no YAML library.
 * Anything the reader does not fully understand throws {@link Unsupported}, and
 * the caller then falls back to hashing the whole file, which is what
 * `@smthrs/registry` does today. An unknown construct therefore costs
 * precision, not a missed change.
 */

/** One package instance, workspace package or project directory. */
export interface LockNode {
  readonly name: string
  readonly version: string
  /** What decides the bytes and the behavior of this instance, noise removed. */
  readonly identity: string
  /**
   * The name each dependency is loaded under, `?` marking an optional one, and
   * the instance it resolves to. A target may be missing from `nodes`: a
   * partial install leaves packages out. The caller decides what that means.
   */
  readonly edges: ReadonlyArray<readonly [name: string, target: string]>
}

export interface LockGraph {
  readonly format: "pnpm" | "npm"
  readonly nodes: ReadonlyMap<string, LockNode>
  /** Every name the lockfile installs, whoever declared it. */
  readonly names: ReadonlySet<string>
  /** The instance `name` loads from a project-relative directory, as Node resolves it. */
  readonly resolve: (directory: string, name: string) => string | undefined
}

/** The lockfile uses a construct this reader does not model. */
export class Unsupported extends Error {}

const refuse = (message: string): never => {
  throw new Unsupported(message)
}

/** Marks an npm dependency for which every `node_modules` Node searches is empty. */
export const absent = "absent:"

const normalize = (base: string, relative: string): string => {
  const segments = base === "" || base === "." ? [] : base.split("/")
  for (const segment of relative.split("/")) {
    if (segment === "" || segment === ".") continue
    if (segment === ".." && segments.length > 0 && segments.at(-1) !== "..") segments.pop()
    else segments.push(segment)
  }
  return segments.join("/")
}

const parentOf = (directory: string): string | undefined =>
  directory === "" ? undefined : directory.includes("/") ? directory.slice(0, directory.lastIndexOf("/")) : ""

// ---------------------------------------------------------------- pnpm v9

const scalar = (text: string): string => {
  if (text.startsWith("'")) {
    if (text.length < 2 || !text.endsWith("'")) refuse(`unterminated scalar ${text.slice(0, 40)}`)
    return text.slice(1, -1).replaceAll("''", "'")
  }
  return /^["&*!|>?%@`{[]/.test(text) ? refuse(`unsupported scalar ${text.slice(0, 40)}`) : text
}

/** Splits `key: value`, where a quoted key may itself contain `: `. */
const pair = (text: string): readonly [string, string] => {
  let end: number
  if (text.startsWith("'")) {
    end = 1
    for (;;) {
      end = text.indexOf("'", end)
      if (end === -1) refuse(`unterminated key ${text.slice(0, 40)}`)
      if (text[end + 1] !== "'") break
      end += 2
    }
    end++
    if (text[end] !== ":") refuse(`malformed key ${text.slice(0, 40)}`)
  } else {
    end = text.indexOf(": ")
    if (end === -1) end = text.endsWith(":") ? text.length - 1 : refuse(`malformed line ${text.slice(0, 40)}`)
  }
  const value = text.slice(end + 1)
  if (value !== "" && !value.startsWith(" ")) refuse(`malformed line ${text.slice(0, 40)}`)
  return [scalar(text.slice(0, end)), value.trimStart()]
}

// Neither changes a byte that runs: a registry message, and which peers a
// parent left unresolved. Every other field of a package entry is identity.
const pnpmNoise = new Set(["deprecated", "transitivePeerDependencies"])
const sections = new Set([
  "lockfileVersion",
  "settings",
  "catalogs",
  "overrides",
  "packageExtensionsChecksum",
  "pnpmfileChecksum",
  "ignoredOptionalDependencies",
  "patchedDependencies",
  "importers",
  "packages",
  "snapshots",
  "time"
])

interface PnpmImporter {
  readonly runtime: Map<string, string>
  readonly development: Map<string, string>
}

/** `@scope/name@1.2.3(patch_hash=ab12..)(peer@4)` read back for a person. */
const display = (id: string): { readonly name: string; readonly version: string } => {
  const at = id.indexOf("@", 1)
  const suffix = id.indexOf("(")
  const patch = /\(patch_hash=([0-9a-z]{1,8})/.exec(id)
  const version = id.slice(at + 1, suffix === -1 ? undefined : suffix)
  return { name: id.slice(0, at), version: patch === null ? version : `${version} (patch ${patch[1]})` }
}

const readPnpm = (text: string): LockGraph => {
  if (!text.startsWith("lockfileVersion: '9.0'\n")) refuse("only pnpm lockfile version 9.0 is modeled")
  if (text.includes("\r") || text.includes("\t")) refuse("unexpected whitespace")
  const importers = new Map<string, PnpmImporter>()
  const packages = new Map<string, Array<string>>()
  const snapshots = new Map<string, Array<readonly [string, string, boolean]>>()
  let section = ""
  let importer: PnpmImporter | undefined
  let bucket: Map<string, string> | undefined
  let dependency = ""
  let fields: Array<string> | undefined
  let noisy = false
  let edges: Array<readonly [string, string, boolean]> | undefined
  let edgeKind: "required" | "optional" | "skip" = "skip"

  let start = 0
  while (start < text.length) {
    let stop = text.indexOf("\n", start)
    if (stop === -1) stop = text.length
    let indent = 0
    while (text.charCodeAt(start + indent) === 32) indent++
    if (start + indent >= stop) {
      start = stop + 1
      continue
    }
    const line = text.slice(start + indent, stop)
    start = stop + 1

    if (indent === 0) {
      const [key] = pair(line)
      // A second document or a new top-level key may carry resolution data.
      if (!sections.has(key)) refuse(`unknown section ${key}`)
      section = key
      continue
    }
    if (section === "importers") {
      if (indent === 2) {
        const [directory, value] = pair(line)
        importer = { runtime: new Map(), development: new Map() }
        if (value !== "" && value !== "{}") refuse(`unexpected importer value ${value}`)
        importers.set(directory === "." ? "" : normalize("", directory), importer)
        bucket = undefined
      } else if (indent === 4) {
        const [group] = pair(line)
        bucket =
          group === "dependencies" || group === "optionalDependencies"
            ? importer!.runtime
            : group === "devDependencies"
              ? importer!.development
              : group === "dependenciesMeta" || group === "publishDirectory"
                ? undefined
                : refuse(`unknown importer group ${group}`)
      } else if (indent === 6) {
        dependency = pair(line)[0]
      } else if (indent === 8 && bucket !== undefined) {
        // `specifier` is the range somebody typed. `version` is what installs.
        const [key, value] = pair(line)
        if (key === "version") bucket.set(dependency, scalar(value))
        else if (key !== "specifier") refuse(`unknown dependency field ${key}`)
      }
    } else if (section === "packages") {
      if (indent === 2) {
        const [id, value] = pair(line)
        if (value !== "") refuse(`unexpected package value ${value}`)
        packages.set(id, (fields = []))
      } else {
        if (indent === 4) noisy = pnpmNoise.has(pair(line)[0])
        if (!noisy) fields!.push(`${indent}${line}`)
      }
    } else if (section === "snapshots") {
      if (indent === 2) {
        const [id, value] = pair(line)
        if (value !== "" && value !== "{}") refuse(`unexpected snapshot value ${value}`)
        snapshots.set(id, (edges = []))
        edgeKind = "skip"
      } else if (indent === 4) {
        const [key] = pair(line)
        // `optional` only records that no required path reaches the package.
        edgeKind =
          key === "dependencies"
            ? "required"
            : key === "optionalDependencies"
              ? "optional"
              : key === "optional" || pnpmNoise.has(key)
                ? "skip"
                : refuse(`unknown snapshot field ${key}`)
      } else if (indent === 6 && edgeKind !== "skip") {
        const [name, version] = pair(line)
        edges!.push([name, scalar(version), edgeKind === "optional"])
      }
    }
  }
  if (importers.size === 0) refuse("the lockfile names no project")

  const nodes = new Map<string, LockNode>()
  const names = new Set<string>()
  const target = (name: string, version: string, from: string): string => {
    if (version.startsWith("link:")) return `project:${normalize(from, version.slice(5))}`
    const own = `${name}@${version}`
    // An alias such as `string-width-cjs: string-width@4.2.3` names its target whole.
    return !snapshots.has(own) && snapshots.has(version) ? version : own
  }
  for (const [id, found] of snapshots) {
    // The peer suffix names an instance; the bytes are listed without it.
    const suffix = id.indexOf("(")
    const entry =
      packages.get(id) ?? packages.get(suffix === -1 ? id : id.slice(0, suffix)) ?? refuse(`${id} has no package entry`)
    nodes.set(id, {
      ...display(id),
      identity: entry.join("\n"),
      edges: found.map(([name, version, optional]) => {
        names.add(name)
        return [optional ? `${name}?` : name, target(name, version, "")]
      })
    })
  }
  for (const [directory, { development, runtime }] of importers) {
    for (const name of [...runtime.keys(), ...development.keys()]) names.add(name)
    nodes.set(`project:${directory}`, {
      name: directory === "" ? "the project root" : directory,
      version: "workspace",
      // Project source is measured elsewhere; the lockfile knows only its links.
      identity: "project",
      edges: [...runtime].map(([name, version]) => [name, target(name, version, directory)])
    })
  }
  return {
    format: "pnpm",
    nodes,
    names,
    resolve: (directory, name) => {
      for (let at: string | undefined = normalize("", directory); at !== undefined; at = parentOf(at)) {
        const found = importers.get(at)
        const version = found?.runtime.get(name) ?? found?.development.get(name)
        if (version !== undefined) return target(name, version, at)
      }
      return undefined
    }
  }
}

// ---------------------------------------------------------------- npm v2, v3

type Json = { readonly [key: string]: unknown }
const isJson = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value)
const record = (value: unknown): Json => (value === undefined ? {} : isJson(value) ? value : refuse("malformed entry"))

// How the entry came to be installed, not what it is.
const npmNoise = new Set([
  "dev",
  "devOptional",
  "optional",
  "peer",
  "extraneous",
  "deprecated",
  "funding",
  "license",
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
  "peerDependenciesMeta"
])

const readNpm = (text: string): LockGraph => {
  let document: unknown
  try {
    document = JSON.parse(text)
  } catch {
    refuse("malformed JSON")
  }
  if (!isJson(document) || (document.lockfileVersion !== 2 && document.lockfileVersion !== 3)) {
    return refuse("only npm lockfile versions 2 and 3 are modeled")
  }
  const packages = record(document.packages)
  const real = (path: string): string => {
    const entry = packages[path]
    if (!isJson(entry) || entry.link !== true) return path
    return typeof entry.resolved === "string" ? normalize("", entry.resolved) : refuse(`malformed link ${path}`)
  }
  const resolve = (directory: string, name: string): string | undefined => {
    for (let at: string | undefined = directory; at !== undefined; at = parentOf(at)) {
      if (at === "node_modules" || at.endsWith("/node_modules")) continue
      const path = at === "" ? `node_modules/${name}` : `${at}/node_modules/${name}`
      if (path in packages) return real(path)
    }
    return undefined
  }
  const nodes = new Map<string, LockNode>()
  const names = new Set<string>()
  for (const [path, value] of Object.entries(packages)) {
    const entry = record(value)
    const marker = path.lastIndexOf("node_modules/")
    if (marker !== -1) names.add(path.slice(marker + "node_modules/".length))
    if (entry.link === true) continue
    const identity: Record<string, unknown> = {}
    for (const key of Object.keys(entry).sort()) {
      // Equal integrity is equal bytes, whichever mirror served them.
      if (npmNoise.has(key) || (key === "resolved" && typeof entry.integrity === "string")) continue
      identity[key] = entry[key]
    }
    const optional = record(entry.optionalDependencies)
    const meta = record(entry.peerDependenciesMeta)
    const wanted = new Map<string, string>()
    for (const name of Object.keys(record(entry.dependencies))) wanted.set(name, name)
    for (const name of Object.keys(record(entry.peerDependencies))) {
      wanted.set(name, record(meta[name]).optional === true ? `${name}?` : name)
    }
    for (const name of Object.keys(optional)) wanted.set(name, `${name}?`)
    nodes.set(path, {
      name: marker === -1 ? path || "the project root" : path.slice(marker + "node_modules/".length),
      version: typeof entry.version === "string" && marker !== -1 ? entry.version : "workspace",
      identity: marker === -1 ? "project" : JSON.stringify(identity),
      edges: [...wanted].map(([name, label]) => [label, resolve(path, name) ?? `${absent}${name}`])
    })
  }
  return { format: "npm", nodes, names, resolve: (directory, name) => resolve(normalize("", directory), name) }
}

/** Reads the lockfile `name`, or throws {@link Unsupported}. */
export const read = (name: string, text: string): LockGraph =>
  name.endsWith(".yaml")
    ? readPnpm(text)
    : name.endsWith("package-lock.json")
      ? readNpm(text)
      : refuse(`${name} is not a modeled lockfile format`)
