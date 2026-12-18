/**
 * Pure graph compilation, SCC condensation, bitset reachability, canonical key
 * digesting, and reverse-DAG inverted selection over walked resolver rows.
 *
 * One iterative Tarjan pass collapses import cycles into strongly connected
 * components (SCCs) in reverse topological order, then propagates file,
 * package, open-import, and target-dependency closures in one linear pass over
 * the condensed DAG with flat 32-bit word bitsets. All universes are indexed in
 * UTF-16 code-unit order once, so materialized arrays and reverse-reachability
 * queries never re-walk shared subgraphs or re-sort per unit.
 *
 * @since 1.0.0
 * @private
 */

import * as Data from "effect/Data"
import { Minimatch } from "minimatch"
import { createHash } from "node:crypto"
import type * as Resolver from "../Resolver.ts"
import type * as ModuleEvidence from "./ModuleEvidence.ts"
import { byCodeUnit } from "./Text.ts"

class MissingResolverRow extends Data.TaggedError("smithers-build/MissingResolverRow")<{ readonly message: string }> {}

/**
 * Name a test file relative to its package, or from the workspace root
 * when it belongs to a different package. Both planners use the same key.
 *
 * @since 1.0.0
 * @private
 */
export const labelForFile = (target: string, packagePath: string, file: string): string => {
  const prefix = packagePath === "" ? "" : `${packagePath}/`
  return `${target}#${file.startsWith(prefix) ? file.slice(prefix.length) : `//${file}`}`
}

/**
 * One file in a unit closure, shared by reference across units that reach it.
 *
 * @since 1.0.0
 * @private
 */
export interface GraphClosureFile {
  readonly path: string
  readonly digest: string
}

/**
 * One open (unresolved or dynamic) import site, shared across units that reach it.
 *
 * @since 1.0.0
 * @private
 */
export interface GraphOpenImport {
  readonly from: string
  readonly specifier: string
}

/**
 * Materialized closure of one SCC, cached once per queried component.
 *
 * @since 1.0.0
 * @private
 */
export interface MaterializedReach {
  readonly sccId: number
  readonly files: ReadonlyArray<GraphClosureFile>
  readonly packages: ReadonlyArray<string>
  readonly unresolved: ReadonlyArray<GraphOpenImport>
  readonly dynamic: ReadonlyArray<GraphOpenImport>
  readonly diagnostics: ReadonlyArray<ModuleEvidence.DiagnosticFact>
  readonly globs: ReadonlyArray<ModuleEvidence.GlobFact>
  readonly filesJson: string
  readonly packagesJson: string
  readonly unresolvedItemsJson: ReadonlyArray<string>
  readonly dynamicItemsJson: ReadonlyArray<string>
  readonly diagnosticsItemsJson: ReadonlyArray<string>
  readonly globsJson: string
}

/**
 * One precompiled glob matcher anchored at its owning SCC.
 *
 * @since 1.0.0
 * @private
 */
export interface CompiledGlob {
  readonly fact: ModuleEvidence.GlobFact
  readonly sccId: number
  readonly positive: ReadonlyArray<Minimatch>
  readonly negative: ReadonlyArray<Minimatch>
}

/**
 * Compiled SCC condensation DAG and bitset reachability tables over one walked
 * resolver graph.
 *
 * @since 1.0.0
 * @private
 */
export interface CompiledUnitGraph {
  readonly paths: ReadonlyArray<string>
  readonly pathToId: ReadonlyMap<string, number>
  readonly closureFiles: ReadonlyArray<GraphClosureFile>
  readonly closureFileJson: ReadonlyArray<string>
  readonly packages: ReadonlyArray<string>
  readonly packageJson: ReadonlyArray<string>
  readonly builtPackages: ReadonlyArray<string>
  readonly unresolved: ReadonlyArray<GraphOpenImport>
  readonly unresolvedJson: ReadonlyArray<string>
  readonly dynamic: ReadonlyArray<GraphOpenImport>
  readonly dynamicJson: ReadonlyArray<string>
  readonly diagnostics: ReadonlyArray<ModuleEvidence.DiagnosticFact>
  readonly diagnosticJson: ReadonlyArray<string>
  readonly projectDiagnostics: ReadonlyArray<ModuleEvidence.DiagnosticFact>
  readonly projectDiagnosticJson: ReadonlyArray<string>
  readonly globs: ReadonlyArray<CompiledGlob>
  readonly globJson: ReadonlyArray<string>
  readonly sccOf: Int32Array
  readonly sccCount: number
  readonly sccNodes: ReadonlyArray<ReadonlyArray<number>>
  readonly dagEdges: ReadonlyArray<ReadonlyArray<number>>
  readonly reverseDagEdges: ReadonlyArray<ReadonlyArray<number>>
  readonly fileWords: number
  readonly packageWords: number
  readonly builtWords: number
  readonly unresolvedWords: number
  readonly dynamicWords: number
  readonly diagnosticWords: number
  readonly globWords: number
  readonly sparse?: {
    readonly packages: ReadonlyArray<ReadonlyArray<number>>
    readonly unresolved: ReadonlyArray<ReadonlyArray<number>>
    readonly dynamic: ReadonlyArray<ReadonlyArray<number>>
    readonly diagnostics: ReadonlyArray<ReadonlyArray<number>>
    readonly globs: ReadonlyArray<ReadonlyArray<number>>
  } | undefined
  readonly sccFiles: Uint32Array
  readonly sccPackages: Uint32Array
  readonly sccBuilt: Uint32Array
  readonly sccUnresolved: Uint32Array
  readonly sccDynamic: Uint32Array
  readonly sccDiagnostics: Uint32Array
  readonly sccGlobs: Uint32Array
  readonly directBuiltByNode: ReadonlyArray<ReadonlyArray<number>>
  readonly reachCache: Map<number, MaterializedReach>
}

const emptyStrings: ReadonlyArray<string> = []
const emptyOpenImports: ReadonlyArray<GraphOpenImport> = []
const emptyDiagnostics: ReadonlyArray<ModuleEvidence.DiagnosticFact> = []
const emptyGlobs: ReadonlyArray<ModuleEvidence.GlobFact> = []
const emptyNumbers: ReadonlyArray<number> = []

// Keep the transitive index bounded even at Resolver.maximumClosureFiles.
// A 200k-file acyclic project would need 5 GB just for file membership.
const maxIndexWords = (64 * 1024 * 1024) / Uint32Array.BYTES_PER_ELEMENT

const wordCountOf = (length: number): number => (length + 31) >>> 5

const setBit = (words: Uint32Array, offset: number, bit: number): void => {
  words[offset + (bit >>> 5)] = words[offset + (bit >>> 5)]! | (1 << (bit & 31))
}

const orSlice = (
  target: Uint32Array,
  targetOffset: number,
  source: Uint32Array,
  sourceOffset: number,
  words: number
) => {
  for (let i = 0; i < words; i += 1) {
    target[targetOffset + i] = target[targetOffset + i]! | source[sourceOffset + i]!
  }
}

/**
 * Decodes every set bit in `[offset, offset + wordCount)` in ascending index
 * order without sorting.
 *
 * @since 1.0.0
 * @private
 */
export const decodeBitset = <T>(
  words: Uint32Array,
  offset: number,
  wordCount: number,
  items: ReadonlyArray<T>
): ReadonlyArray<T> => {
  const out: Array<T> = []
  for (let w = 0; w < wordCount; w += 1) {
    let word = words[offset + w]! | 0
    const base = w << 5
    while (word !== 0) {
      const low = word & -word
      out.push(items[base + (31 - Math.clz32(low))]!)
      word ^= low
    }
  }
  return out
}

const decodeBitsetJsonArray = (
  words: Uint32Array,
  offset: number,
  wordCount: number,
  encodedItems: ReadonlyArray<string>
): string => {
  const parts = decodeBitset(words, offset, wordCount, encodedItems)
  return parts.length === 0 ? "[]" : `[${parts.join(",")}]`
}

/**
 * Compiles walked resolver rows into a condensed SCC DAG with pre-propagated
 * bitset reachability and reverse-DAG edges.
 *
 * @since 1.0.0
 * @private
 */
export const compileWalkedGraph = (
  rows: ReadonlyMap<string, Resolver.FileRow>,
  options?: { readonly evidence?: ModuleEvidence.ModuleEvidence | undefined }
): CompiledUnitGraph => {
  const paths = [...rows.keys()].sort(byCodeUnit)
  const nodeCount = paths.length
  const pathToId = new Map<string, number>()
  const closureFiles: Array<GraphClosureFile> = new Array(nodeCount)
  const closureFileJson: Array<string> = new Array(nodeCount)
  for (let i = 0; i < nodeCount; i += 1) {
    const path = paths[i]!
    const row = rows.get(path)!
    pathToId.set(path, i)
    const entry: GraphClosureFile = { path, digest: row.digest }
    closureFiles[i] = entry
    closureFileJson[i] = JSON.stringify(entry)
  }

  const packageSet = new Set<string>()
  const builtSet = new Set<string>()
  const unresolvedMap = new Map<string, GraphOpenImport>()
  const dynamicMap = new Map<string, GraphOpenImport>()

  for (let i = 0; i < nodeCount; i += 1) {
    const row = rows.get(paths[i]!)!
    for (const edge of row.edges) {
      if (edge.status === "package") {
        const name = edge.packageName!
        packageSet.add(name)
        if (edge.specifier !== `${name}/package.json`) builtSet.add(name)
      } else if (edge.status !== "resolved-file" && edge.status !== "builtin") {
        const key = `${row.path}\u0000${edge.specifier}`
        const targetMap = edge.status === "unresolved" ? unresolvedMap : dynamicMap
        if (!targetMap.has(key)) targetMap.set(key, { from: row.path, specifier: edge.specifier })
      }
    }
  }

  const packages = [...packageSet].sort(byCodeUnit)
  const packageToId = new Map(packages.map((name, i) => [name, i]))
  const packageJson = packages.map((name) => JSON.stringify(name))

  const builtPackages = [...builtSet].sort(byCodeUnit)
  const builtToId = new Map(builtPackages.map((name, i) => [name, i]))

  const unresolvedKeys = [...unresolvedMap.keys()].sort(byCodeUnit)
  const unresolvedToId = new Map(unresolvedKeys.map((key, i) => [key, i]))
  const unresolved = unresolvedKeys.map((key) => unresolvedMap.get(key)!)
  const unresolvedJson = unresolved.map((issue) => JSON.stringify(issue))

  const dynamicKeys = [...dynamicMap.keys()].sort(byCodeUnit)
  const dynamicToId = new Map(dynamicKeys.map((key, i) => [key, i]))
  const dynamic = dynamicKeys.map((key) => dynamicMap.get(key)!)
  const dynamicJson = dynamic.map((issue) => JSON.stringify(issue))

  const fileDiagnostics: Array<ModuleEvidence.DiagnosticFact> = []
  const projectDiagnostics: Array<ModuleEvidence.DiagnosticFact> = []
  for (const diag of options?.evidence?.diagnostics ?? []) {
    if (diag.category !== "error") continue
    if (diag.file === null) projectDiagnostics.push(diag)
    else if (pathToId.has(diag.file)) fileDiagnostics.push(diag)
  }
  const diagnosticJson = fileDiagnostics.map((diag) => JSON.stringify(diag))
  const projectDiagnosticJson = projectDiagnostics.map((diag) => JSON.stringify(diag))

  const rawGlobs = (options?.evidence?.globs ?? []).filter((glob) => pathToId.has(glob.from))
  const globJson = rawGlobs.map((glob) => JSON.stringify(glob))

  const outgoing: Array<Array<number>> = new Array(nodeCount)
  const directPackages: Array<Array<number>> = new Array(nodeCount)
  const directBuiltByNode: Array<Array<number>> = new Array(nodeCount)
  const directUnresolved: Array<Array<number>> = new Array(nodeCount)
  const directDynamic: Array<Array<number>> = new Array(nodeCount)
  const directDiagnostics: Array<Array<number>> = Array.from({ length: nodeCount }, () => [])
  const directGlobs: Array<Array<number>> = Array.from({ length: nodeCount }, () => [])

  for (let i = 0; i < fileDiagnostics.length; i += 1) {
    const nodeId = pathToId.get(fileDiagnostics[i]!.file!)!
    directDiagnostics[nodeId]!.push(i)
  }
  for (let i = 0; i < rawGlobs.length; i += 1) {
    const nodeId = pathToId.get(rawGlobs[i]!.from)!
    directGlobs[nodeId]!.push(i)
  }

  for (let i = 0; i < nodeCount; i += 1) {
    const row = rows.get(paths[i]!)!
    const out: Array<number> = []
    const pkgs: Array<number> = []
    const built: Array<number> = []
    const unres: Array<number> = []
    const dyn: Array<number> = []
    for (const edge of row.edges) {
      if (edge.status === "resolved-file") {
        const targetId = pathToId.get(edge.resolved!)
        if (targetId === undefined) {
          throw new MissingResolverRow({
            message: `resolver graph references missing row ${edge.resolved!} from ${row.path}`
          })
        }
        out.push(targetId)
      } else if (edge.status === "package") {
        const name = edge.packageName!
        pkgs.push(packageToId.get(name)!)
        if (edge.specifier !== `${name}/package.json`) built.push(builtToId.get(name)!)
      } else if (edge.status !== "builtin") {
        const key = `${row.path}\u0000${edge.specifier}`
        if (edge.status === "unresolved") unres.push(unresolvedToId.get(key)!)
        else dyn.push(dynamicToId.get(key)!)
      }
    }
    outgoing[i] = out
    directPackages[i] = pkgs
    directBuiltByNode[i] = built
    directUnresolved[i] = unres
    directDynamic[i] = dyn
  }

  // Iterative Tarjan's strongly connected components algorithm.
  // Components are emitted in strict reverse topological order: every
  // inter-SCC edge `(u -> v)` satisfies `sccOf[v] < sccOf[u]`.
  const index = new Int32Array(nodeCount).fill(-1)
  const lowlink = new Int32Array(nodeCount)
  const onStack = new Uint8Array(nodeCount)
  const tarjanStack: Array<number> = []
  const callNode: Array<number> = []
  const callEdge: Array<number> = []
  const sccOf = new Int32Array(nodeCount).fill(-1)
  const sccNodes: Array<Array<number>> = []
  let nextIndex = 0

  for (let root = 0; root < nodeCount; root += 1) {
    if (index[root] !== -1) continue
    index[root] = nextIndex
    lowlink[root] = nextIndex
    nextIndex += 1
    tarjanStack.push(root)
    onStack[root] = 1
    callNode.push(root)
    callEdge.push(0)

    while (callNode.length > 0) {
      const depth = callNode.length - 1
      const u = callNode[depth]!
      const edges = outgoing[u]!
      const edgePos = callEdge[depth]!
      if (edgePos < edges.length) {
        callEdge[depth] = edgePos + 1
        const v = edges[edgePos]!
        if (index[v] === -1) {
          index[v] = nextIndex
          lowlink[v] = nextIndex
          nextIndex += 1
          tarjanStack.push(v)
          onStack[v] = 1
          callNode.push(v)
          callEdge.push(0)
        } else if (onStack[v] === 1 && index[v]! < lowlink[u]!) {
          lowlink[u] = index[v]!
        }
      } else {
        callNode.pop()
        callEdge.pop()
        if (lowlink[u] === index[u]) {
          const id = sccNodes.length
          const members: Array<number> = []
          for (;;) {
            const member = tarjanStack.pop()!
            onStack[member] = 0
            sccOf[member] = id
            members.push(member)
            if (member === u) break
          }
          sccNodes.push(members)
        }
        if (callNode.length > 0) {
          const parent = callNode[callNode.length - 1]!
          if (lowlink[u]! < lowlink[parent]!) lowlink[parent] = lowlink[u]!
        }
      }
    }
  }

  const sccCount = sccNodes.length
  const fileWords = wordCountOf(nodeCount)
  const packageWords = wordCountOf(packages.length)
  const builtWords = wordCountOf(builtPackages.length)
  const unresolvedWords = wordCountOf(unresolved.length)
  const dynamicWords = wordCountOf(dynamic.length)
  const diagnosticWords = wordCountOf(fileDiagnostics.length)
  const globWords = wordCountOf(rawGlobs.length)

  const dense = sccCount *
      (fileWords + packageWords + builtWords + unresolvedWords + dynamicWords + diagnosticWords + globWords) <=
    maxIndexWords
  const rowsToIndex = dense ? sccCount : 0
  const sccFiles = new Uint32Array(rowsToIndex * fileWords)
  const sccPackages = new Uint32Array(rowsToIndex * packageWords)
  const sccBuilt = new Uint32Array(rowsToIndex * builtWords)
  const sccUnresolved = new Uint32Array(rowsToIndex * unresolvedWords)
  const sccDynamic = new Uint32Array(rowsToIndex * dynamicWords)
  const sccDiagnostics = new Uint32Array(rowsToIndex * diagnosticWords)
  const sccGlobs = new Uint32Array(rowsToIndex * globWords)

  const dagEdges: Array<Array<number>> = new Array(sccCount)
  const reverseDagEdges: Array<Array<number>> = Array.from({ length: sccCount }, () => [])
  const seenChild = new Int32Array(sccCount)

  for (let c = 0; c < sccCount; c += 1) {
    const fileOffset = c * fileWords
    const pkgOffset = c * packageWords
    const builtOffset = c * builtWords
    const unresOffset = c * unresolvedWords
    const dynOffset = c * dynamicWords
    const diagOffset = c * diagnosticWords
    const globOffset = c * globWords
    const children: Array<number> = []
    const stamp = c + 1

    for (const node of sccNodes[c]!) {
      if (dense) {
        setBit(sccFiles, fileOffset, node)
        for (const pkg of directPackages[node]!) setBit(sccPackages, pkgOffset, pkg)
        for (const built of directBuiltByNode[node]!) setBit(sccBuilt, builtOffset, built)
        for (const unres of directUnresolved[node]!) setBit(sccUnresolved, unresOffset, unres)
        for (const dyn of directDynamic[node]!) setBit(sccDynamic, dynOffset, dyn)
        for (const diag of directDiagnostics[node]!) setBit(sccDiagnostics, diagOffset, diag)
        for (const glob of directGlobs[node]!) setBit(sccGlobs, globOffset, glob)
      }
      for (const target of outgoing[node]!) {
        const targetScc = sccOf[target]!
        if (targetScc !== c && seenChild[targetScc] !== stamp) {
          seenChild[targetScc] = stamp
          children.push(targetScc)
          reverseDagEdges[targetScc]!.push(c)
        }
      }
    }

    dagEdges[c] = children
    if (!dense) continue
    for (const child of children) {
      orSlice(sccFiles, fileOffset, sccFiles, child * fileWords, fileWords)
      orSlice(sccPackages, pkgOffset, sccPackages, child * packageWords, packageWords)
      orSlice(sccBuilt, builtOffset, sccBuilt, child * builtWords, builtWords)
      orSlice(sccUnresolved, unresOffset, sccUnresolved, child * unresolvedWords, unresolvedWords)
      orSlice(sccDynamic, dynOffset, sccDynamic, child * dynamicWords, dynamicWords)
      orSlice(sccDiagnostics, diagOffset, sccDiagnostics, child * diagnosticWords, diagnosticWords)
      orSlice(sccGlobs, globOffset, sccGlobs, child * globWords, globWords)
    }
  }

  const compiledGlobs: Array<CompiledGlob> = rawGlobs.map((fact) => {
    const hasDot = (pattern: string): boolean =>
      pattern.split("/").some((segment) => segment.startsWith(".") && segment !== "." && segment !== "..")
    return {
      fact,
      sccId: sccOf[pathToId.get(fact.from)!]!,
      positive: fact.patterns.map((pattern) => new Minimatch(pattern, { dot: hasDot(pattern) })),
      negative: fact.excludes.map((pattern) => new Minimatch(pattern, { dot: hasDot(pattern) }))
    }
  })

  return {
    paths,
    pathToId,
    closureFiles,
    closureFileJson,
    packages,
    packageJson,
    builtPackages,
    unresolved,
    unresolvedJson,
    dynamic,
    dynamicJson,
    diagnostics: fileDiagnostics,
    diagnosticJson,
    projectDiagnostics,
    projectDiagnosticJson,
    globs: compiledGlobs,
    globJson,
    sccOf,
    sccCount,
    sccNodes,
    dagEdges,
    reverseDagEdges,
    fileWords,
    packageWords,
    builtWords,
    unresolvedWords,
    dynamicWords,
    diagnosticWords,
    globWords,
    sparse: dense ? undefined : {
      packages: directPackages,
      unresolved: directUnresolved,
      dynamic: directDynamic,
      diagnostics: directDiagnostics,
      globs: directGlobs
    },
    sccFiles,
    sccPackages,
    sccBuilt,
    sccUnresolved,
    sccDynamic,
    sccDiagnostics,
    sccGlobs,
    directBuiltByNode,
    reachCache: new Map()
  }
}

// For large sparse projects traverse only the requested roots. The component
// numbers retain the same order as the dense index after sorting node IDs.
const visitNodes = (graph: CompiledUnitGraph, roots: ReadonlyArray<number>, visit: (node: number) => void): void => {
  const pending = [...roots]
  const seen = new Set<number>()
  while (pending.length > 0) {
    const c = pending.pop()!
    if (seen.has(c)) continue
    seen.add(c)
    for (const node of graph.sccNodes[c]!) visit(node)
    for (const child of graph.dagEdges[c]!) pending.push(child)
  }
}

const ordered = <A>(set: Set<number>, values: ReadonlyArray<A>): Array<A> =>
  [...set].sort((a, b) => a - b).map((id) => values[id]!)

const entryScc = (graph: CompiledUnitGraph, entry: string): number => {
  const node = graph.pathToId.get(entry)
  if (node === undefined) {
    throw new MissingResolverRow({ message: `entry ${entry} is absent from walked resolver rows` })
  }
  return graph.sccOf[node]!
}

/**
 * Returns the materialized closure reachable from `start`, memoized per SCC.
 *
 * @since 1.0.0
 * @private
 */
export const reachFrom = (graph: CompiledUnitGraph, start: string): MaterializedReach => {
  const sccId = entryScc(graph, start)
  const cached = graph.reachCache.get(sccId)
  if (cached !== undefined) return cached

  const sparse = graph.sparse
  if (sparse !== undefined) {
    const nodes = new Set<number>()
    const names = new Set<number>()
    const missing = new Set<number>()
    const dynamicIds = new Set<number>()
    const diagIds = new Set<number>()
    const globIds = new Set<number>()
    visitNodes(graph, [sccId], (node) => {
      nodes.add(node)
      for (const p of sparse.packages[node]!) names.add(p)
      for (const u of sparse.unresolved[node]!) missing.add(u)
      for (const d of sparse.dynamic[node]!) dynamicIds.add(d)
      for (const diag of sparse.diagnostics[node]!) diagIds.add(diag)
      for (const g of sparse.globs[node]!) globIds.add(g)
    })
    const files = ordered(nodes, graph.closureFiles)
    const packages = ordered(names, graph.packages)
    const globs = ordered(globIds, graph.globs).map((entry) => entry.fact)
    const reached: MaterializedReach = {
      sccId,
      files,
      packages,
      unresolved: ordered(missing, graph.unresolved),
      dynamic: ordered(dynamicIds, graph.dynamic),
      diagnostics: ordered(diagIds, graph.diagnostics),
      globs,
      filesJson: JSON.stringify(files),
      packagesJson: JSON.stringify(packages),
      unresolvedItemsJson: ordered(missing, graph.unresolvedJson),
      dynamicItemsJson: ordered(dynamicIds, graph.dynamicJson),
      diagnosticsItemsJson: ordered(diagIds, graph.diagnosticJson),
      globsJson: JSON.stringify(globs)
    }
    graph.reachCache.set(sccId, reached)
    return reached
  }
  const fileOffset = sccId * graph.fileWords
  const pkgOffset = sccId * graph.packageWords
  const unresOffset = sccId * graph.unresolvedWords
  const dynOffset = sccId * graph.dynamicWords
  const diagOffset = sccId * graph.diagnosticWords
  const globOffset = sccId * graph.globWords

  const files = decodeBitset(graph.sccFiles, fileOffset, graph.fileWords, graph.closureFiles)
  const packages = graph.packageWords === 0
    ? emptyStrings
    : decodeBitset(graph.sccPackages, pkgOffset, graph.packageWords, graph.packages)
  const unresolved = graph.unresolvedWords === 0
    ? emptyOpenImports
    : decodeBitset(graph.sccUnresolved, unresOffset, graph.unresolvedWords, graph.unresolved)
  const dynamic = graph.dynamicWords === 0
    ? emptyOpenImports
    : decodeBitset(graph.sccDynamic, dynOffset, graph.dynamicWords, graph.dynamic)
  const diagnostics = graph.diagnosticWords === 0
    ? emptyDiagnostics
    : decodeBitset(graph.sccDiagnostics, diagOffset, graph.diagnosticWords, graph.diagnostics)
  const globs = graph.globWords === 0
    ? emptyGlobs
    : decodeBitset(graph.sccGlobs, globOffset, graph.globWords, graph.globs).map((entry) => entry.fact)

  const reached: MaterializedReach = {
    sccId,
    files,
    packages,
    unresolved,
    dynamic,
    diagnostics,
    globs,
    filesJson: decodeBitsetJsonArray(graph.sccFiles, fileOffset, graph.fileWords, graph.closureFileJson),
    packagesJson: decodeBitsetJsonArray(graph.sccPackages, pkgOffset, graph.packageWords, graph.packageJson),
    unresolvedItemsJson: graph.unresolvedWords === 0
      ? emptyStrings
      : decodeBitset(graph.sccUnresolved, unresOffset, graph.unresolvedWords, graph.unresolvedJson),
    dynamicItemsJson: graph.dynamicWords === 0
      ? emptyStrings
      : decodeBitset(graph.sccDynamic, dynOffset, graph.dynamicWords, graph.dynamicJson),
    diagnosticsItemsJson: graph.diagnosticWords === 0
      ? emptyStrings
      : decodeBitset(graph.sccDiagnostics, diagOffset, graph.diagnosticWords, graph.diagnosticJson),
    globsJson: graph.globWords === 0
      ? "[]"
      : decodeBitsetJsonArray(graph.sccGlobs, globOffset, graph.globWords, graph.globJson)
  }
  graph.reachCache.set(sccId, reached)
  return reached
}

/**
 * Computes the union of reached file paths and built packages across `entries`
 * in one bitset reduction over their distinct SCCs.
 *
 * @since 1.0.0
 * @private
 */
export const universeOfEntries = (
  graph: CompiledUnitGraph,
  entries: ReadonlyArray<string>
): {
  readonly filePaths: ReadonlySet<string>
  readonly builtPackages: ReadonlyArray<string>
} => {
  if (entries.length === 0 || graph.sccCount === 0) {
    return { filePaths: new Set(), builtPackages: emptyStrings }
  }
  if (graph.sparse !== undefined) {
    const paths = new Set<string>()
    const ids = new Set<number>()
    visitNodes(
      graph,
      entries.map((entry) => entryScc(graph, entry)),
      (node) => {
        paths.add(graph.paths[node]!)
        for (const id of graph.directBuiltByNode[node]!) ids.add(id)
      }
    )
    return { filePaths: paths, builtPackages: ordered(ids, graph.builtPackages) }
  }
  const filesAcc = new Uint32Array(graph.fileWords)
  const builtAcc = new Uint32Array(graph.builtWords)
  const seen = new Uint8Array(graph.sccCount)
  for (const entry of entries) {
    const sccId = entryScc(graph, entry)
    if (seen[sccId] === 1) continue
    seen[sccId] = 1
    orSlice(filesAcc, 0, graph.sccFiles, sccId * graph.fileWords, graph.fileWords)
    orSlice(builtAcc, 0, graph.sccBuilt, sccId * graph.builtWords, graph.builtWords)
  }
  const filePaths = new Set(decodeBitset(filesAcc, 0, graph.fileWords, graph.paths))
  const builtPackages = graph.builtWords === 0
    ? emptyStrings
    : decodeBitset(builtAcc, 0, graph.builtWords, graph.builtPackages)
  return { filePaths, builtPackages }
}

/**
 * Computes per-SCC target dependency attribution in one bottom-up pass over the
 * condensed DAG using directory-prefix matching (equivalent to `under(path, dir)`
 * for every dependency, including root directory `""`).
 *
 * @since 1.0.0
 * @private
 */
export const computeSccDependencies = (
  graph: CompiledUnitGraph,
  options: {
    readonly dependencies: ReadonlyArray<string>
    readonly dependencyPaths: ReadonlyMap<string, string>
    readonly declared: ReadonlySet<string>
    readonly packageDirectories: ReadonlyMap<string, string | undefined>
  }
): (sccId: number) => ReadonlyArray<string> => {
  const { declared, dependencies, dependencyPaths, packageDirectories } = options
  if (dependencies.length === 0 || graph.sccCount === 0) return () => emptyStrings

  const depsByDirectory = new Map<string, Array<number>>()
  for (let i = 0; i < dependencies.length; i += 1) {
    const dir = dependencyPaths.get(dependencies[i]!)!
    const existing = depsByDirectory.get(dir)
    if (existing === undefined) depsByDirectory.set(dir, [i])
    else existing.push(i)
  }
  const rootDeps = depsByDirectory.get("")

  const depWords = wordCountOf(dependencies.length)
  const dense = graph.sccCount * depWords <= maxIndexWords
  const sccDeps = new Uint32Array(dense ? graph.sccCount * depWords : depWords)
  const builtPkgDeps: Array<ReadonlyArray<number>> = graph.builtPackages.map((name) => {
    const dir = packageDirectories.get(name)
    return dir === undefined ? emptyNumbers : (depsByDirectory.get(dir) ?? emptyNumbers)
  })

  const includeNode = (node: number, depOffset: number): void => {
    const path = graph.paths[node]!
    if (!declared.has(path)) {
      if (rootDeps !== undefined) {
        for (const depIndex of rootDeps) setBit(sccDeps, depOffset, depIndex)
      }
      if (path !== "") {
        const exact = depsByDirectory.get(path)
        if (exact !== undefined) {
          for (const depIndex of exact) setBit(sccDeps, depOffset, depIndex)
        }
        let slash = path.lastIndexOf("/")
        while (slash !== -1) {
          const prefix = path.slice(0, slash)
          const matched = depsByDirectory.get(prefix)
          if (matched !== undefined) {
            for (const depIndex of matched) setBit(sccDeps, depOffset, depIndex)
          }
          slash = path.lastIndexOf("/", slash - 1)
        }
      }
    }
    for (const builtId of graph.directBuiltByNode[node]!) {
      for (const depIndex of builtPkgDeps[builtId]!) setBit(sccDeps, depOffset, depIndex)
    }
  }
  if (!dense) {
    return (sccId) => {
      sccDeps.fill(0)
      visitNodes(graph, [sccId], (node) => includeNode(node, 0))
      return decodeBitset(sccDeps, 0, depWords, dependencies)
    }
  }
  for (let c = 0; c < graph.sccCount; c += 1) {
    const depOffset = c * depWords
    for (const node of graph.sccNodes[c]!) includeNode(node, depOffset)
    for (const child of graph.dagEdges[c]!) {
      orSlice(sccDeps, depOffset, sccDeps, child * depWords, depWords)
    }
  }

  const decodedCache = new Map<number, ReadonlyArray<string>>()
  return (sccId: number): ReadonlyArray<string> => {
    const cached = decodedCache.get(sccId)
    if (cached !== undefined) return cached
    const decoded = decodeBitset(sccDeps, sccId * depWords, depWords, dependencies)
    decodedCache.set(sccId, decoded)
    return decoded
  }
}

const joinJsonItems = (first: ReadonlyArray<string>, second: ReadonlyArray<string>): string => {
  if (first.length === 0 && second.length === 0) return "[]"
  if (second.length === 0) return `[${first.join(",")}]`
  if (first.length === 0) return `[${second.join(",")}]`
  return `[${first.join(",")},${second.join(",")}]`
}

/**
 * Computes the exact SHA-256 hex digest of a unit's canonical JSON payload
 * using pre-serialized node/config fragments. Produces the bit-for-bit same key
 * as `sha256Hex(JSON.stringify({ format, label, settings, reached, packages, unresolved, dynamic, shared, dependencies }))`.
 *
 * @since 1.0.0
 * @private
 */
export const computeUnitKey = (parts: {
  readonly formatJson: string
  readonly unitLabel: string
  readonly settingsJson: string
  readonly reached: MaterializedReach
  readonly configuredUnresolvedJson: ReadonlyArray<string>
  readonly configuredDynamicJson: ReadonlyArray<string>
  readonly sharedDigestJson: string
  readonly dependencies: ReadonlyArray<string>
  readonly evidenceDigestJson?: string | undefined
  readonly diagnosticsItemsJson?: ReadonlyArray<string> | undefined
  readonly globsJson?: string | undefined
}): string => {
  const hash = createHash("sha256")
  hash.update(
    `{"format":${parts.formatJson},"label":${
      JSON.stringify(parts.unitLabel)
    },"settings":${parts.settingsJson},"reached":`
  )
  hash.update(parts.reached.filesJson)
  hash.update(`,"packages":`)
  hash.update(parts.reached.packagesJson)
  hash.update(`,"unresolved":`)
  hash.update(joinJsonItems(parts.reached.unresolvedItemsJson, parts.configuredUnresolvedJson))
  hash.update(`,"dynamic":`)
  hash.update(joinJsonItems(parts.reached.dynamicItemsJson, parts.configuredDynamicJson))
  hash.update(`,"shared":${parts.sharedDigestJson},"dependencies":${JSON.stringify(parts.dependencies)}`)
  if (parts.evidenceDigestJson !== undefined) {
    hash.update(`,"evidence":${parts.evidenceDigestJson}`)
  }
  if (parts.diagnosticsItemsJson !== undefined && parts.diagnosticsItemsJson.length > 0) {
    hash.update(`,"diagnostics":[${parts.diagnosticsItemsJson.join(",")}]`)
  }
  if (parts.globsJson !== undefined && parts.globsJson !== "[]") {
    hash.update(`,"globs":${parts.globsJson}`)
  }
  hash.update("}")
  return hash.digest("hex")
}

/**
 * Maps each SCC that holds at least one entry file to its ascending entry indices.
 *
 * @since 1.0.0
 * @private
 */
export const indexEntriesByScc = (
  graph: CompiledUnitGraph,
  entries: ReadonlyArray<string>
): ReadonlyMap<number, ReadonlyArray<number>> => {
  const map = new Map<number, Array<number>>()
  for (let i = 0; i < entries.length; i += 1) {
    const nodeId = graph.pathToId.get(entries[i]!)
    if (nodeId === undefined) continue
    const sccId = graph.sccOf[nodeId]!
    const existing = map.get(sccId)
    if (existing === undefined) map.set(sccId, [i])
    else existing.push(i)
  }
  return map
}

const reverseReachableFromSccs = (
  graph: CompiledUnitGraph,
  entriesByScc: ReadonlyMap<number, ReadonlyArray<number>>,
  startSccs: ReadonlyArray<number>
): ReadonlyArray<number> => {
  if (startSccs.length === 0) return emptyNumbers
  const visited = new Uint8Array(graph.sccCount)
  const stack: Array<number> = []
  for (const startScc of startSccs) {
    if (visited[startScc] === 0) {
      visited[startScc] = 1
      stack.push(startScc)
    }
  }
  const found: Array<number> = []
  while (stack.length > 0) {
    const scc = stack.pop()!
    const owners = entriesByScc.get(scc)
    if (owners !== undefined) {
      for (const owner of owners) found.push(owner)
    }
    for (const parent of graph.reverseDagEdges[scc]!) {
      if (visited[parent] === 0) {
        visited[parent] = 1
        stack.push(parent)
      }
    }
  }
  found.sort((left, right) => left - right)
  return found
}

/**
 * Finds every entry index reaching `file` by walking only the reverse
 * condensation DAG from `file`'s SCC, avoiding any full-graph scan.
 *
 * @since 1.0.0
 * @private
 */
export const reverseReachableEntries = (
  graph: CompiledUnitGraph,
  entriesByScc: ReadonlyMap<number, ReadonlyArray<number>>,
  file: string
): ReadonlyArray<number> => {
  const nodeId = graph.pathToId.get(file)
  if (nodeId === undefined) return emptyNumbers
  return reverseReachableFromSccs(graph, entriesByScc, [graph.sccOf[nodeId]!])
}

/**
 * Finds every entry index whose closure reaches an `import.meta.glob` pattern
 * matching `file` (respecting `!` exclusions).
 *
 * @since 1.0.0
 * @private
 */
export const globMatchingEntries = (
  graph: CompiledUnitGraph,
  entriesByScc: ReadonlyMap<number, ReadonlyArray<number>>,
  file: string
): ReadonlyArray<number> => {
  if (graph.globs.length === 0) return emptyNumbers
  const matchingSccs: Array<number> = []
  for (const glob of graph.globs) {
    if (
      glob.positive.some((matcher) => matcher.match(file)) &&
      !glob.negative.some((matcher) => matcher.match(file))
    ) {
      matchingSccs.push(glob.sccId)
    }
  }
  return reverseReachableFromSccs(graph, entriesByScc, matchingSccs)
}

/**
 * Computes reverse-reachable entry paths across the union of two graph
 * snapshots (previous and current), ensuring deleted, moved, or shadowed edges
 * from the previous snapshot still reach every entry that depended on them.
 *
 * @since 1.0.0
 * @private
 */
export const reverseReachableAcrossSnapshots = (options: {
  readonly current: CompiledUnitGraph
  readonly currentEntries: ReadonlyArray<string>
  readonly previous?: CompiledUnitGraph | undefined
  readonly previousEntries?: ReadonlyArray<string> | undefined
  readonly changedFiles: ReadonlyArray<string>
}): ReadonlyArray<string> => {
  const currentSet = new Set(options.currentEntries)
  const currentByScc = indexEntriesByScc(options.current, options.currentEntries)
  const prevEntries = options.previousEntries ?? []
  const prevByScc = options.previous === undefined ? undefined : indexEntriesByScc(options.previous, prevEntries)
  const selected = new Set<string>()
  for (const file of options.changedFiles) {
    for (const idx of reverseReachableEntries(options.current, currentByScc, file)) {
      selected.add(options.currentEntries[idx]!)
    }
    if (options.previous !== undefined && prevByScc !== undefined) {
      for (const idx of reverseReachableEntries(options.previous, prevByScc, file)) {
        const entry = prevEntries[idx]!
        if (currentSet.has(entry)) selected.add(entry)
      }
    }
  }
  return [...selected].sort(byCodeUnit)
}
