// Static test-file reuse. A test counts as reused at a commit when no input it can reach changed since the parent.
// Reading history never runs code from the measured repository.
import { posix } from "node:path"

const SOURCE = /\.(?:[cm]?[jt]sx?|vibe|vue|svelte)$/
const TEST = /[._-](?:test|spec)(?:-d)?\.(?:[cm]?[jt]sx?|vibe)$/
const FIXTURE = /(?:^|\/)(?:__)?(?:fixtures?|snapshots?)(?:__)?\//
const IGNORED =
  /(?:^|\/)(?:\.changeset|\.github|\.repos|\.vscode|node_modules|third_party|vendor)\/|\.(?:mdx?|png|jpe?g|gif|svg|webp|ico)$|(?:^|\/)LICENSE[^/]*$/
const TOOL_CONFIG = /^(?:vite|vitest|jest|babel|playwright)[\w.-]*\.(?:[cm]?[jt]s|json)$/
const GLOBAL_FILE =
  /^(?:package\.json|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|pnpm-workspace\.yaml|tsconfig[^/]*\.json|\.npmrc|\.nvmrc|\.node-version|\.pnpmfile\.[cm]?js|bunfig\.toml)$/
const EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".vibe", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".svelte", ".json"]
const COMPILER_CASE = /^tsc\/testdata\/tests\/cases\/.*\.tsx?$/
const COMPILER_BASELINE = "tsc/testdata/baselines/"
const COMPILER_SOURCE = /^tsc\/(?!testdata\/)(?:.*(?<!_test)\.go|go\.(?:mod|sum))$/

export const isGlobal = (path) =>
  path.startsWith("patches/") || (!path.includes("/") && (GLOBAL_FILE.test(path) || TOOL_CONFIG.test(path)))

export const isIgnored = (path) => IGNORED.test(path)

/** The compiler repository keeps its tests as input files run by one harness, so every case depends on all the Go source. */
export const isTest = (path, compilerCases = false) =>
  !isIgnored(path) && ((TEST.test(path) && !FIXTURE.test(path)) || (compilerCases && COMPILER_CASE.test(path)))

export const needsText = (path, compilerCases = false) =>
  !isIgnored(path) && !(compilerCases && path.startsWith("tsc/testdata/")) &&
  (SOURCE.test(path) || /(?:^|\/)(?:package|tsconfig[^/]*)\.json$/.test(path))

/** Specifiers named by imports, exports, requires and `new URL(..., import.meta.url)`. Extra matches only add inputs. */
export const importsOf = (text) => {
  const found = new Set()
  for (
    const pattern of [
      /\bfrom\s*["']([^"'\n]+)["']/g,
      /\bimport\s*\(?\s*["']([^"'\n]+)["']/g,
      /\brequire\s*\(\s*["']([^"'\n]+)["']/g,
      /\bnew URL\(\s*["'](\.[^"'\n]+)["']/g,
      /<reference\s+path=["']([^"'\n]+)["']/g
    ]
  ) for (const match of text.matchAll(pattern)) found.add(match[1])
  return [...found]
}

const parseJsonc = (text) => {
  const plain = text.replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_, string) => string ?? "")
  try {
    return JSON.parse(plain.replace(/("(?:\\.|[^"\\])*")|,(\s*[}\]])/g, (_, string, end) => string ?? end))
  } catch {
    return {}
  }
}

/** What a file contributes to the graph. Keeping this in place of the text bounds memory on large repositories. */
export const digestFile = (path, text) => {
  if (posix.basename(path) === "package.json") {
    const value = parseJsonc(text)
    return { name: value?.name }
  }
  if (path.endsWith(".json")) {
    const options = parseJsonc(text)?.compilerOptions
    return { baseUrl: options?.baseUrl, paths: options?.paths }
  }
  return { imports: importsOf(text) }
}

const ancestors = (path) => {
  const out = []
  for (let dir = posix.dirname(path); dir !== "."; dir = posix.dirname(dir)) out.push(dir)
  return [...out, ""]
}

/**
 * Reverse dependency graph of one tree. `files` maps every tracked path to `digestFile` output or null.
 * `resolved` remembers import targets. Share it only between trees with the same paths, package names and aliases.
 */
export const buildGraph = (files, compilerCases = false, resolved = new Map()) => {
  const packages = new Set()
  const byName = new Map()
  const aliases = new Map()
  for (const [path, digest] of files) {
    if (isIgnored(path)) continue
    const dir = posix.dirname(path) === "." ? "" : posix.dirname(path)
    if (posix.basename(path) === "package.json") {
      packages.add(dir)
      if (typeof digest?.name === "string" && !byName.has(digest.name)) byName.set(digest.name, dir)
    } else if (digest?.paths) {
      const list = aliases.get(dir) ?? []
      for (const [pattern, targets] of Object.entries(digest.paths)) {
        if (Array.isArray(targets)) list.push([pattern, targets.map((t) => posix.join(dir, digest.baseUrl ?? ".", t))])
      }
      aliases.set(dir, list)
    }
  }
  const owners = new Map()
  const owner = (path) => {
    const dir = posix.dirname(path)
    if (!owners.has(dir)) owners.set(dir, ancestors(path).find((d) => packages.has(d)) ?? "")
    return owners.get(dir)
  }
  const reverse = new Map()
  const edge = (from, to) => {
    const list = reverse.get(to)
    if (list) list.push(from)
    else reverse.set(to, [from])
  }
  const locate = (base) => {
    const clean = posix.normalize(base).replace(/\/$/, "").replace(/^\.\/?/, "")
    const stem = clean.replace(/\.([cm]?)jsx?$/, "")
    for (
      const candidate of [
        clean,
        ...EXTENSIONS.map((e) => clean + e),
        ...(stem === clean ? [] : EXTENSIONS.map((e) => stem + e)),
        ...EXTENSIONS.map((e) => posix.join(clean, "index" + e))
      ]
    ) if (files.has(candidate)) return candidate
  }
  const resolve = (from, specifier) => {
    const bare = specifier.replace(/[?#].*$/, "") || specifier
    if (bare.startsWith(".")) return locate(posix.join(posix.dirname(from), bare)) ?? `source:${owner(from)}`
    if (bare.startsWith("#")) return `source:${owner(from)}`
    for (const dir of ancestors(from)) {
      for (const [pattern, targets] of aliases.get(dir) ?? []) {
        const [head, tail] = pattern.split("*")
        const hit = tail === undefined ? bare === pattern : bare.startsWith(head) && bare.endsWith(tail)
        if (!hit || pattern === "*") continue
        const middle = tail === undefined ? "" : bare.slice(head.length, bare.length - tail.length)
        for (const target of targets) {
          const found = locate(target.replace("*", middle))
          if (found) return found
        }
      }
    }
    const parts = bare.split("/")
    const name = bare.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]
    const dir = byName.get(name)
    if (dir !== undefined) {
      const rest = bare.slice(name.length + 1)
      const found = rest === ""
        ? locate(posix.join(dir, "src/index")) ?? locate(posix.join(dir, "index"))
        : locate(posix.join(dir, "src", rest)) ?? locate(posix.join(dir, rest))
      return found ?? `source:${dir}`
    }
    if (/^[~@]?\//.test(bare)) return `source:${owner(from)}`
    return undefined // an installed package, which the lockfile covers
  }
  const tests = []
  let sources = []
  for (const [path, digest] of files) {
    if (isTest(path, compilerCases)) tests.push(path)
    if (!SOURCE.test(path) || isIgnored(path)) continue
    if (compilerCases && COMPILER_CASE.test(path)) {
      edge(path, "compiler")
      continue
    }
    if (!isTest(path, compilerCases) && !FIXTURE.test(path)) {
      sources.push(path)
      edge(`source:${owner(path)}`, path)
    }
    edge(path, `meta:${owner(path)}`)
    for (const specifier of digest?.imports ?? []) {
      const key = `${posix.dirname(path)}\0${specifier}`
      if (!resolved.has(key)) resolved.set(key, resolve(path, specifier))
      const target = resolved.get(key)
      if (target !== undefined && target !== path) edge(path, target)
    }
  }
  for (const test of tests) edge(test, `data:${owner(test)}`)
  if (compilerCases) sources = [...files.keys()].filter((path) => COMPILER_SOURCE.test(path))
  const packageNodes = (path) => {
    if (compilerCases && path.startsWith("tsc/")) return COMPILER_SOURCE.test(path) ? [path, "compiler"] : [path]
    const own = owner(path)
    const name = posix.basename(path)
    const nodes = [path]
    if (name === "package.json" || /^tsconfig[^/]*\.json$/.test(name) || TOOL_CONFIG.test(name)) {
      nodes.push(`meta:${own}`)
    }
    if (FIXTURE.test(path)) { for (const dir of ancestors(path)) if (packages.has(dir)) nodes.push(`data:${dir}`) }
    else if (SOURCE.test(path)) {
      if (!isTest(path, compilerCases)) nodes.push(`source:${own}`)
    } else nodes.push(`data:${own}`)
    return nodes
  }
  const compilerStems = new Map()
  if (compilerCases) {
    for (const test of tests) {
      const stem = posix.basename(test).replace(/\..*$/, "")
      compilerStems.set(stem, [...(compilerStems.get(stem) ?? []), test])
    }
  }
  const testSet = new Set(tests)
  /** Tests that can reach any changed path. */
  const affected = (changed) => {
    const live = changed.filter((path) => !isIgnored(path))
    if (live.some(isGlobal)) return new Set(tests)
    const queue = []
    for (const path of live) {
      if (compilerCases && path.startsWith(COMPILER_BASELINE)) {
        queue.push(...(compilerStems.get(posix.basename(path).replace(/[(.].*$/, "")) ?? []))
      } else queue.push(...packageNodes(path))
    }
    const seen = new Set(queue)
    for (let i = 0; i < queue.length; i++) {
      for (const next of reverse.get(queue[i]) ?? []) {
        if (!seen.has(next)) {
          seen.add(next)
          queue.push(next)
        }
      }
    }
    return new Set([...seen].filter((node) => testSet.has(node)))
  }
  return { affected, resolved, sources: sources.sort(), tests }
}

/** Reused tests at a commit: present, and unaffected in both the parent graph and the commit graph. */
export const reusedAt = (before, after, changed) => {
  const old = before.affected(changed)
  const now = after.affected(changed)
  const touched = new Set(changed)
  return after.tests.filter((test) => !old.has(test) && !now.has(test) && !touched.has(test))
}

/** Mean share of tests reached from one source file, over an evenly spaced sample of the sorted sources. */
export const blastRadius = (graph, sample) => {
  const { sources, tests } = graph
  if (sources.length === 0 || tests.length === 0) return 0
  const count = Math.min(sample, sources.length)
  let total = 0
  for (let i = 0; i < count; i++) {
    total += graph.affected([sources[Math.floor(i * sources.length / count)]]).size / tests.length
  }
  return total / count
}

export const applyChanges = (files, changes) => {
  const next = new Map(files)
  for (const { digest, path } of changes) {
    if (digest === undefined) next.delete(path)
    else next.set(path, digest)
  }
  return next
}
