/**
 * Pure compiler-syntax, import-closure, target-graph and test-file granularity
 * impact analyzer for Smithers Predictive CI.
 *
 * Portable across Node, Bun, browsers and Cloudflare Workers (zero host I/O).
 * Extracts strictly causal pre-dispatch evidence from historical or live file
 * snapshots and target graphs with zero future-commit visibility.
 *
 * @throws {never}
 * @since 1.0.0
 */

import type { CandidateTarget, TargetImpact } from "./Contract.ts"
import { compareText, matchesPattern } from "./Rules.ts"
import { CONFIG_FILE_PATTERN, isDocsFile, projectOfLabel, TEST_PATH_PATTERN } from "./Signals.ts"

/**
 * A parsed unit label naming one test file inside a test target
 * (`//pkg:test#test/Foo.test.ts`).
 *
 * @category models
 * @since 1.0.0
 */
export interface ParsedUnitLabel {
  readonly target: string
  readonly packagePath: string
  readonly file: string
}

/**
 * Parse a `TestUnits` label (`//pkg:test#test/Foo.test.ts`) into its owning
 * target and workspace-relative test file path, or `undefined` for a whole target.
 *
 * @category impact
 * @since 1.0.0
 * @throws {never}
 */
export const parseUnitLabel = (label: string): ParsedUnitLabel | undefined => {
  const hash = label.indexOf("#")
  if (hash <= 0 || hash === label.length - 1) return undefined
  const target = label.slice(0, hash)
  if (!/^\/\/[^\s:*]*:[^\s:*]+$/.test(target)) return undefined
  const rawPath = label.slice(hash + 1)
  const packagePath = projectOfLabel(target)
  const file = rawPath.startsWith("//")
    ? rawPath.slice(2)
    : packagePath === "."
    ? rawPath
    : `${packagePath}/${rawPath}`
  return file === "" ? undefined : { target, packagePath, file }
}

/**
 * One declared input on a graph target (file or glob).
 *
 * @category models
 * @since 1.0.0
 */
export interface GraphInput {
  readonly kind: "file" | "glob"
  readonly path?: string | undefined
  readonly pattern?: string | undefined
  readonly exclude?: ReadonlyArray<string> | undefined
}

/**
 * Normalized node inside a target dependency graph parsed from
 * `.smithers/target-index.json`, `smthrs ci --plan` or `smthrs affected --list`.
 *
 * @category models
 * @since 1.0.0
 */
export interface GraphTargetNode {
  readonly label: string
  readonly project: string
  readonly rule?: string | undefined
  readonly cacheable: boolean
  readonly mandatory?: boolean | undefined
  readonly tags?: ReadonlyArray<string> | undefined
  readonly dependencies: ReadonlyArray<string>
  readonly inputs: ReadonlyArray<GraphInput>
}

/**
 * Normalized target graph plus optional explained affected-selection payload.
 *
 * @category models
 * @since 1.0.0
 */
export interface TargetGraph {
  readonly targets: ReadonlyMap<string, GraphTargetNode>
  readonly dependents: ReadonlyMap<string, ReadonlyArray<string>>
  readonly conservative: boolean
  readonly globalInputs: ReadonlyArray<string>
  readonly directSources: ReadonlySet<string>
  readonly directInputSources: ReadonlySet<string>
  readonly conservativeOnlySources: ReadonlySet<string>
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

const stringList = (value: unknown): ReadonlyArray<string> =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item !== "") : []

/**
 * Expand brace alternatives like `src/**\/*.{ts,vibe}` into plain glob patterns
 * so our linear-time `matchesPattern` handles every declaration glob accurately.
 *
 * @category matching
 * @since 1.0.0
 * @throws {never}
 */
export const expandGlobBraces = (pattern: string): ReadonlyArray<string> => {
  const open = pattern.indexOf("{")
  if (open === -1) return [pattern]
  const close = pattern.indexOf("}", open + 1)
  if (close === -1) return [pattern]
  const prefix = pattern.slice(0, open)
  const suffix = pattern.slice(close + 1)
  const parts = pattern.slice(open + 1, close).split(",")
  const out: Array<string> = []
  for (const part of parts) {
    for (const tail of expandGlobBraces(suffix)) out.push(`${prefix}${part}${tail}`)
  }
  return out
}

const matchSegments = (patSegs: ReadonlyArray<string>, pathSegs: ReadonlyArray<string>): boolean => {
  let pi = 0
  let si = 0
  let starPi = -1
  let starSi = -1
  while (si < pathSegs.length) {
    if (pi < patSegs.length && patSegs[pi] === "**") {
      starPi = pi
      starSi = si
      pi += 1
    } else if (
      pi < patSegs.length &&
      (patSegs[pi] === pathSegs[si] || (patSegs[pi]!.includes("*") && matchesPattern(patSegs[pi]!, pathSegs[si]!)))
    ) {
      pi += 1
      si += 1
    } else if (starPi !== -1) {
      starSi += 1
      si = starSi
      pi = starPi + 1
    } else {
      return false
    }
  }
  while (pi < patSegs.length && patSegs[pi] === "**") pi += 1
  return pi === patSegs.length
}

/**
 * Match a workspace-relative path against a declaration glob supporting `*`,
 * `**`, and `{a,b}` brace groups.
 *
 * @category matching
 * @since 1.0.0
 * @throws {never}
 */
export const matchesGlob = (pattern: string, path: string): boolean => {
  const pathSegs = path.split("/")
  for (const expanded of expandGlobBraces(pattern)) {
    if (matchSegments(expanded.split("/"), pathSegs)) return true
  }
  return false
}

// A project can have hundreds of targets matching the same tests against
// the same globs. Compile and split once per analysis, never across checkouts.
const snapshotMatcher = () => {
  const patterns = new Map<string, ReadonlyArray<ReadonlyArray<string>>>()
  const paths = new Map<string, ReadonlyArray<string>>()
  const match = (pattern: string, path: string): boolean => {
    let alternatives = patterns.get(pattern)
    if (alternatives === undefined) {
      alternatives = expandGlobBraces(pattern).map((expanded) => expanded.split("/"))
      patterns.set(pattern, alternatives)
    }
    let parts = paths.get(path)
    if (parts === undefined) {
      parts = path.split("/")
      paths.set(path, parts)
    }
    for (const segments of alternatives) if (matchSegments(segments, parts)) return true
    return false
  }
  return (input: GraphInput, path: string) => matchesGraphInput(input, path, match)
}

const matchesGraphInput = (input: GraphInput, path: string, match = matchesGlob): boolean => {
  if (input.kind === "file") return input.path === path
  if (input.pattern === undefined) return false
  if (!match(input.pattern, path)) return false
  if (input.exclude !== undefined && input.exclude.some((ex) => match(ex, path))) return false
  return true
}

const parseInputs = (raw: unknown): ReadonlyArray<GraphInput> => {
  if (!Array.isArray(raw)) return []
  const out: Array<GraphInput> = []
  for (const item of raw) {
    if (!isRecord(item)) continue
    const kind = item["kind"] ?? item["_tag"]
    if (kind === "file" || kind === "File") {
      if (typeof item["path"] === "string" && item["path"] !== "") out.push({ kind: "file", path: item["path"] })
    } else if (kind === "glob" || kind === "Glob") {
      if (typeof item["pattern"] === "string" && item["pattern"] !== "") {
        const exclude = stringList(item["exclude"])
        out.push({ kind: "glob", pattern: item["pattern"], ...(exclude.length > 0 ? { exclude } : {}) })
      }
    }
  }
  return out
}

const addTargetNode = (
  map: Map<string, GraphTargetNode>,
  node: GraphTargetNode
): void => {
  const existing = map.get(node.label)
  if (existing === undefined) {
    map.set(node.label, node)
    return
  }
  const deps = [...new Set([...existing.dependencies, ...node.dependencies])]
  const inputs = existing.inputs.length >= node.inputs.length ? existing.inputs : node.inputs
  map.set(node.label, {
    label: node.label,
    project: existing.project !== "." ? existing.project : node.project,
    rule: node.rule ?? existing.rule,
    cacheable: existing.cacheable && node.cacheable,
    ...(existing.mandatory === true || node.mandatory === true ? { mandatory: true } : {}),
    ...(node.tags !== undefined ? { tags: node.tags } : existing.tags !== undefined ? { tags: existing.tags } : {}),
    dependencies: deps,
    inputs
  })
}

/**
 * Parse and optionally merge target graph documents from `.smithers/target-index.json`,
 * `smthrs ci --plan --format json`, and `smthrs affected --list --format json`.
 *
 * @category impact
 * @since 1.0.0
 * @throws {never}
 */
export const parseTargetGraph = (
  ...documents: ReadonlyArray<unknown>
): TargetGraph => {
  const targets = new Map<string, GraphTargetNode>()
  let conservative = false
  const globalInputs = new Set<string>()
  const directSources = new Set<string>()
  const directInputSources = new Set<string>()
  const conservativeOnlySources = new Set<string>()

  const ingestArray = (items: ReadonlyArray<unknown>): void => {
    for (const entry of items) {
      if (!isRecord(entry)) continue
      const label = entry["label"]
      if (typeof label !== "string" || label === "") continue
      const pkg = typeof entry["package"] === "string" && entry["package"] !== ""
        ? entry["package"]
        : projectOfLabel(label)
      const rule = typeof entry["rule"] === "string" && entry["rule"] !== ""
        ? entry["rule"]
        : typeof entry["target"] === "string" && entry["target"] !== ""
        ? entry["target"]
        : undefined
      const tags = stringList(entry["tags"])
      const mandatory = typeof entry["mandatory"] === "boolean" ? entry["mandatory"] : undefined
      const cacheable = typeof entry["cacheable"] === "boolean" ? entry["cacheable"] : true
      const deps = stringList(entry["dependencies"])
      const inputs = parseInputs(entry["inputs"] ?? entry["declaredInputs"])
      addTargetNode(targets, {
        label,
        project: pkg,
        ...(rule === undefined ? {} : { rule }),
        cacheable,
        ...(mandatory === undefined ? {} : { mandatory }),
        ...(tags.length > 0 ? { tags } : {}),
        dependencies: deps,
        inputs
      })
    }
  }

  for (const doc of documents) {
    if (Array.isArray(doc)) {
      ingestArray(doc)
      continue
    }
    if (!isRecord(doc)) continue
    if (doc["conservative"] === true) conservative = true
    for (const file of stringList(doc["globalInputs"])) globalInputs.add(file)
    if (Array.isArray(doc["targets"])) ingestArray(doc["targets"])

    // ExplainedSelection edges map each upstream dependency -> direct dependents
    const rawEdges = doc["edges"]
    if (isRecord(rawEdges)) {
      for (const [upstream, rawDependents] of Object.entries(rawEdges)) {
        for (const dependent of stringList(rawDependents)) {
          addTargetNode(targets, {
            label: upstream,
            project: projectOfLabel(upstream),
            cacheable: true,
            dependencies: [],
            inputs: []
          })
          addTargetNode(targets, {
            label: dependent,
            project: projectOfLabel(dependent),
            cacheable: true,
            dependencies: [upstream],
            inputs: []
          })
        }
      }
    }

    const rawSources = doc["sources"]
    const rawChangeSets = Array.isArray(doc["changeSets"]) ? doc["changeSets"] : []
    const rawChanges = Array.isArray(doc["changes"]) ? doc["changes"] : []
    if (Array.isArray(rawSources)) {
      for (const src of rawSources) {
        if (!isRecord(src) || typeof src["label"] !== "string" || src["label"] === "") continue
        const label = src["label"]
        const rule = typeof src["rule"] === "string" && src["rule"] !== "" ? src["rule"] : undefined
        addTargetNode(targets, {
          label,
          project: projectOfLabel(label),
          ...(rule === undefined ? {} : { rule }),
          cacheable: true,
          dependencies: [],
          inputs: []
        })
        directSources.add(label)
        const setIds = Array.isArray(src["changes"]) ? src["changes"] : []
        let hasConcreteCause = false
        let hasAnyCause = false
        for (const setId of setIds) {
          const changeIds = typeof setId === "number" ? rawChangeSets[setId] : undefined
          if (!Array.isArray(changeIds)) continue
          for (const cid of changeIds) {
            const change = typeof cid === "number" ? rawChanges[cid] : undefined
            if (!isRecord(change) || typeof change["kind"] !== "string") continue
            hasAnyCause = true
            const kind = change["kind"]
            if (kind === "declared-input" || kind === "package" || kind === "sandbox-input") {
              hasConcreteCause = true
            }
          }
        }
        if (hasConcreteCause || !hasAnyCause) directInputSources.add(label)
        else conservativeOnlySources.add(label)
      }
    }
  }

  const dependentsMap = new Map<string, Array<string>>()
  for (const node of targets.values()) {
    for (const dep of node.dependencies) {
      let list = dependentsMap.get(dep)
      if (list === undefined) {
        list = []
        dependentsMap.set(dep, list)
      }
      list.push(node.label)
    }
  }
  for (const list of dependentsMap.values()) list.sort(compareText)

  return {
    targets,
    dependents: dependentsMap,
    conservative,
    globalInputs: [...globalInputs].sort(compareText),
    directSources,
    directInputSources,
    conservativeOnlySources
  }
}

/**
 * Per-target dependency graph analysis result.
 *
 * @category models
 * @since 1.0.0
 */
export interface TargetGraphSignal {
  readonly graphDistance: number
  readonly dependencyCount: number
  readonly dependentCount: number
  readonly dependencies: ReadonlyArray<string>
  readonly directInputMatch: boolean
  readonly affectedInputRatio: number
  readonly conservativeSelection: boolean
  readonly rule?: string | undefined
  readonly tags?: ReadonlyArray<string> | undefined
  readonly mandatory?: boolean | undefined
}

/**
 * Compute exact shortest reverse-dependency BFS distances, input match ratios,
 * fan-out and conservative-selection flags for `candidateLabels` over `graph`.
 *
 * @category impact
 * @since 1.0.0
 * @throws {never}
 */
export const analyzeGraphImpact = (
  graph: TargetGraph,
  changedFiles: ReadonlyArray<string>,
  candidateLabels: ReadonlyArray<string>
): ReadonlyMap<string, TargetGraphSignal> => {
  const allProjects = new Set<string>()
  for (const node of graph.targets.values()) allProjects.add(node.project)
  for (const label of candidateLabels) allProjects.add(projectOfLabel(parseUnitLabel(label)?.target ?? label))

  // Map each changed file to its deepest owning package directory in the graph.
  const touchedProjects = new Set<string>()
  for (const file of changedFiles) {
    let end = file.lastIndexOf("/")
    while (end > 0 && !allProjects.has(file.slice(0, end))) end = file.lastIndexOf("/", end - 1)
    const owner = end > 0 ? file.slice(0, end) : "."
    if (allProjects.has(owner)) touchedProjects.add(owner)
  }

  const directInputMatch = new Map<string, boolean>()
  const affectedInputRatio = new Map<string, number>()
  const concreteSeeds = new Set<string>()
  const packageSeeds = new Set<string>()
  const conservativeOnly = new Set<string>(graph.conservativeOnlySources)

  for (const node of graph.targets.values()) {
    let matchedInputs = 0
    if (node.inputs.length > 0 && changedFiles.length > 0) {
      for (const input of node.inputs) {
        if (changedFiles.some((file) => matchesGraphInput(input, file))) matchedInputs += 1
      }
    }
    const inPackage = node.project !== "."
      ? changedFiles.some((file) => file.startsWith(`${node.project}/`))
      : changedFiles.some((file) => !file.includes("/"))
    const explainedDirect = graph.directInputSources.has(node.label)
    const isDirect = explainedDirect || matchedInputs > 0 || (node.inputs.length === 0 && inPackage)
    if (isDirect) {
      directInputMatch.set(node.label, true)
      concreteSeeds.add(node.label)
      const denom = Math.max(1, node.inputs.length)
      affectedInputRatio.set(
        node.label,
        matchedInputs > 0 ? Math.min(1, matchedInputs / denom) : inPackage ? 0.5 : 1
      )
    } else if (inPackage) {
      directInputMatch.set(node.label, false)
      affectedInputRatio.set(node.label, 0)
      if (!graph.conservativeOnlySources.has(node.label) && touchedProjects.has(node.project)) {
        packageSeeds.add(node.label)
      }
    }
  }

  // Shortest-path BFS from concrete affected seeds over reverse target dependency edges.
  const distances = new Map<string, number>()
  // An explicit path beats a package-level guess. Complete the exact
  // search before filling in still-unexplained targets from package hints.
  for (const seeds of [concreteSeeds, packageSeeds]) {
    let frontier = [...seeds]
    for (let dist = 0; frontier.length > 0; dist += 1) {
      const next: Array<string> = []
      for (const label of frontier) {
        if (distances.has(label)) continue
        distances.set(label, dist)
        for (const dep of graph.dependents.get(label) ?? []) {
          if (!distances.has(dep)) next.push(dep)
        }
      }
      frontier = next
    }
  }

  const out = new Map<string, TargetGraphSignal>()
  for (const rawLabel of candidateLabels) {
    const unit = parseUnitLabel(rawLabel)
    const graphLabel = unit?.target ?? rawLabel
    const node = graph.targets.get(graphLabel)
    const project = node?.project ?? projectOfLabel(graphLabel)
    let dist = distances.get(graphLabel)
    let isDirect = directInputMatch.get(graphLabel) ?? false
    let ratio = affectedInputRatio.get(graphLabel) ?? 0

    if (unit !== undefined && changedFiles.includes(unit.file)) {
      dist = 0
      isDirect = true
      ratio = 1
    } else if (dist === undefined && touchedProjects.has(project) && node === undefined) {
      dist = 0
      isDirect = true
      ratio = 0.5
    }

    const reachedConcretely = dist !== undefined
    const isConservative = !reachedConcretely &&
      (graph.conservative || conservativeOnly.has(graphLabel) || (node !== undefined && !node.cacheable))

    out.set(rawLabel, {
      graphDistance: dist ?? -1,
      dependencyCount: node?.dependencies.length ?? 0,
      dependentCount: graph.dependents.get(graphLabel)?.length ?? 0,
      dependencies: node?.dependencies ?? [],
      directInputMatch: isDirect,
      affectedInputRatio: ratio,
      conservativeSelection: isConservative,
      ...(node?.rule === undefined ? {} : { rule: node.rule }),
      ...(node?.tags === undefined ? {} : { tags: node.tags }),
      ...(node?.mandatory === undefined ? {} : { mandatory: node.mandatory })
    })
  }
  return out
}

// ---------------------------------------------------------------------------
// Pure TypeScript / JavaScript / VibeLang syntax lexer & AST surface extractor
// ---------------------------------------------------------------------------

const CODE_EXT = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".vibe", ".vibex"])

/**
 * Whether `path` is a TypeScript, JavaScript or VibeLang source module
 * supported by the syntax analyzer.
 *
 * @category impact
 * @since 1.0.0
 * @throws {never}
 */
export const isAnalyzableCodeFile = (path: string): boolean => {
  const dot = path.lastIndexOf(".")
  if (dot <= 0) return false
  return CODE_EXT.has(path.slice(dot).toLowerCase())
}

interface SyntaxToken {
  readonly kind: "ident" | "string" | "number" | "punct" | "template"
  readonly text: string
  readonly value: string
}

const REGEX_PRECEDERS = new Set([
  "return",
  "case",
  "throw",
  "typeof",
  "void",
  "delete",
  "in",
  "of",
  "instanceof",
  "new",
  "yield",
  "await",
  "(",
  "[",
  "{",
  ",",
  ";",
  ":",
  "?",
  "=",
  "+=",
  "-=",
  "*=",
  "/=",
  "&&",
  "||",
  "??",
  "!",
  "~",
  "==",
  "!=",
  "===",
  "!==",
  "<",
  ">",
  "<=",
  ">=",
  "+",
  "-",
  "*",
  "%",
  "=>",
  "|"
])

const isIdentStart = (code: number): boolean =>
  (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36

const isIdentPart = (code: number): boolean => isIdentStart(code) || (code >= 48 && code <= 57)

/**
 * Comment- and whitespace-free lexer for TypeScript, JavaScript and VibeLang.
 * Properly handles line/block comments, strings, nested template literals and
 * regex literals so imports and exports inside comments or strings never fire.
 */
const tokenizeSource = (source: string): ReadonlyArray<SyntaxToken> => {
  const tokens: Array<SyntaxToken> = []
  const len = source.length
  const templateBraceDepth: Array<number> = []
  let i = 0

  const readString = (quote: string): { readonly raw: string; readonly unescaped: string } => {
    const start = i
    i += 1
    let unescaped = ""
    while (i < len) {
      const ch = source[i]!
      if (ch === "\\") {
        if (i + 1 < len) unescaped += source[i + 1]!
        i += 2
        continue
      }
      if (ch === quote) {
        i += 1
        break
      }
      unescaped += ch
      i += 1
    }
    return { raw: source.slice(start, i), unescaped }
  }

  const readTemplateChunk = (): void => {
    const start = i
    i += 1
    let value = ""
    while (i < len) {
      const ch = source[i]!
      if (ch === "\\") {
        if (i + 1 < len) value += source[i + 1]!
        i += 2
        continue
      }
      if (ch === "`") {
        i += 1
        tokens.push({ kind: "template", text: source.slice(start, i), value })
        return
      }
      if (ch === "$" && source[i + 1] === "{") {
        tokens.push({ kind: "template", text: source.slice(start, i + 2), value })
        i += 2
        templateBraceDepth.push(0)
        return
      }
      value += ch
      i += 1
    }
    tokens.push({ kind: "template", text: source.slice(start, i), value })
  }

  while (i < len) {
    const ch = source[i]!
    const code = source.charCodeAt(i)
    if (code <= 32) {
      i += 1
      continue
    }
    if (ch === "/" && source[i + 1] === "/") {
      i += 2
      while (i < len && source[i] !== "\n") i += 1
      continue
    }
    if (ch === "/" && source[i + 1] === "*") {
      i += 2
      while (i + 1 < len && !(source[i] === "*" && source[i + 1] === "/")) i += 1
      i = Math.min(len, i + 2)
      continue
    }
    if (ch === "'" || ch === "\"") {
      const str = readString(ch)
      tokens.push({ kind: "string", text: str.raw, value: str.unescaped })
      continue
    }
    if (ch === "`") {
      readTemplateChunk()
      continue
    }
    if (ch === "}" && templateBraceDepth.length > 0 && templateBraceDepth[templateBraceDepth.length - 1] === 0) {
      templateBraceDepth.pop()
      readTemplateChunk()
      continue
    }
    if (ch === "/") {
      const prev = tokens[tokens.length - 1]
      const canBeRegex = prev === undefined || REGEX_PRECEDERS.has(prev.text)
      if (canBeRegex) {
        const start = i
        i += 1
        let inClass = false
        while (i < len) {
          const cur = source[i]!
          if (cur === "\\") {
            i += 2
            continue
          }
          if (cur === "[") inClass = true
          else if (cur === "]") inClass = false
          else if (cur === "/" && !inClass) {
            i += 1
            while (i < len && isIdentStart(source.charCodeAt(i))) i += 1
            break
          } else if (cur === "\n") {
            break
          }
          i += 1
        }
        const raw = source.slice(start, i)
        tokens.push({ kind: "string", text: raw, value: raw })
        continue
      }
    }
    if (isIdentStart(code)) {
      const start = i
      i += 1
      while (i < len && isIdentPart(source.charCodeAt(i))) i += 1
      const word = source.slice(start, i)
      tokens.push({ kind: "ident", text: word, value: word })
      continue
    }
    if (code >= 48 && code <= 57) {
      const start = i
      i += 1
      while (i < len && /[0-9a-zA-Z_.]/.test(source[i]!)) i += 1
      const num = source.slice(start, i)
      tokens.push({ kind: "number", text: num, value: num })
      continue
    }
    if (ch === "{" && templateBraceDepth.length > 0) {
      templateBraceDepth[templateBraceDepth.length - 1] = templateBraceDepth[templateBraceDepth.length - 1]! + 1
    } else if (ch === "}" && templateBraceDepth.length > 0) {
      templateBraceDepth[templateBraceDepth.length - 1] = templateBraceDepth[templateBraceDepth.length - 1]! - 1
    }
    const three = source.slice(i, i + 3)
    if (three === "===" || three === "!==" || three === "...") {
      tokens.push({ kind: "punct", text: three, value: three })
      i += 3
      continue
    }
    const two = source.slice(i, i + 2)
    if (
      two === "=>" || two === "?." || two === "&&" || two === "||" || two === "??" ||
      two === "==" || two === "!=" || two === "<=" || two === ">=" ||
      two === "+=" || two === "-=" || two === "*=" || two === "/="
    ) {
      tokens.push({ kind: "punct", text: two, value: two })
      i += 2
      continue
    }
    tokens.push({ kind: "punct", text: ch, value: ch })
    i += 1
  }
  return tokens
}

/**
 * One extracted module reference from syntax analysis.
 *
 * @category models
 * @since 1.0.0
 */
export interface SyntaxImport {
  readonly specifier: string
  readonly form: "import" | "export" | "require" | "dynamic-import" | "reference"
  readonly typeOnly: boolean
  readonly dynamic: boolean
  readonly names: ReadonlyArray<string>
  readonly namespaceOrDefault: boolean
}

/**
 * One extracted top-level exported symbol surface with separated signature and
 * implementation fingerprints.
 *
 * @category models
 * @since 1.0.0
 */
export interface SyntaxExport {
  readonly name: string
  readonly kind: "type" | "value" | "reexport"
  readonly signature: string
  readonly body: string
}

/**
 * Complete syntax summary of one source module.
 *
 * @category models
 * @since 1.0.0
 */
export interface ModuleSyntax {
  readonly normalizedCode: string
  readonly runtimeFingerprint: string
  readonly imports: ReadonlyArray<SyntaxImport>
  readonly exports: ReadonlyMap<string, SyntaxExport>
  readonly hasOpenImport: boolean
}

/**
 * Compact source-free dependency summary of one module containing only its
 * import/reference directives and open-import flag.
 *
 * @category models
 * @since 1.0.0
 */
export interface ModuleDependencySyntax {
  readonly imports: ReadonlyArray<SyntaxImport>
  readonly hasOpenImport: boolean
}

const skipBalanced = (tokens: ReadonlyArray<SyntaxToken>, start: number, open: string, close: string): number => {
  let depth = 0
  let i = start
  while (i < tokens.length) {
    const t = tokens[i]!.text
    if (t === open) depth += 1
    else if (t === close) {
      depth -= 1
      if (depth <= 0) return i + 1
    }
    i += 1
  }
  return i
}

const sliceText = (tokens: ReadonlyArray<SyntaxToken>, start: number, end: number): string => {
  const parts: Array<string> = []
  for (let i = start; i < end && i < tokens.length; i++) parts.push(tokens[i]!.text)
  return parts.join(" ")
}

const parseNamedSpecifiers = (
  tokens: ReadonlyArray<SyntaxToken>,
  braceStart: number
): { readonly names: ReadonlyArray<string>; readonly next: number; readonly allTypeOnly: boolean } => {
  const names: Array<string> = []
  let allTypeOnly = true
  let sawAny = false
  let i = braceStart + 1
  while (i < tokens.length && tokens[i]!.text !== "}") {
    if (tokens[i]!.text === ",") {
      i += 1
      continue
    }
    let itemTypeOnly = false
    if (tokens[i]!.text === "type" && tokens[i + 1]?.kind === "ident" && tokens[i + 1]!.text !== "as") {
      itemTypeOnly = true
      i += 1
    }
    const exportedName = tokens[i]
    if (exportedName !== undefined && (exportedName.kind === "ident" || exportedName.kind === "string")) {
      sawAny = true
      if (!itemTypeOnly) allTypeOnly = false
      names.push(exportedName.value)
      i += 1
      if (tokens[i]?.text === "as" && tokens[i + 1] !== undefined) i += 2
    } else {
      i += 1
    }
  }
  return { names, next: Math.min(tokens.length, i + 1), allTypeOnly: sawAny && allTypeOnly }
}

const fileReaders = new Set([
  "readFile",
  "readFileSync",
  "createReadStream",
  "readdir",
  "readdirSync",
  "existsSync",
  "stat",
  "statSync"
])

// Never evaluate source. Only accept a complete string argument, with no
// substitutions or escape sequences that would need runtime interpretation.
const literalPath = (tokens: ReadonlyArray<SyntaxToken>, at: number): string | undefined => {
  const token = tokens[at]
  if (token?.kind !== "string" && token?.kind !== "template") return undefined
  if (token.text.includes("\\") || !token.text.endsWith(token.text[0]!)) return undefined
  const next = tokens[at + 1]?.text
  return next === "," || next === ")" ? token.value : undefined
}

// Keep module-relative paths distinct from plain file reads. The latter
// depend on a test runner's working directory, unavailable in this snapshot.
const modulePath = (tokens: ReadonlyArray<SyntaxToken>, at: number): string | undefined => {
  if (tokens[at]?.text === "new" && tokens[at + 1]?.text === "URL" && tokens[at + 2]?.text === "(") {
    const part = literalPath(tokens, at + 3)
    if (!part || /^(?:\/|[a-z]+:)|[%?#]/i.test(part) || sliceText(tokens, at + 5, at + 10) !== "import . meta . url") {
      return undefined
    }
    return part.startsWith("./") || part.startsWith("../") ? part : "./" + part
  }
  let i = at
  if (tokens[i + 1]?.text === ".") i += 2
  if ((tokens[i]?.text !== "join" && tokens[i]?.text !== "resolve") || tokens[i + 1]?.text !== "(") return undefined
  i += 2
  if (tokens[i]?.text === "__dirname") i++
  else if (["import . meta . dir", "import . meta . dirname"].includes(sliceText(tokens, i, i + 5))) i += 5
  else return undefined
  const segments = ["."]
  while (tokens[i]?.text === ",") {
    const segment = literalPath(tokens, i + 1)
    if (!segment || segment.startsWith("/")) return undefined
    segments.push(segment)
    i += 2
  }
  return tokens[i]?.text === ")" ? segments.join("/") + (segments.length === 1 ? "/" : "") : undefined
}

/**
 * Analyze one TypeScript, JavaScript or VibeLang source file into normalized
 * code/runtime fingerprints, module imports (with imported symbol names and
 * namespace member reads) and exported API signatures vs implementation bodies.
 *
 * @category impact
 * @since 1.0.0
 * @throws {never}
 */
export const analyzeModuleSyntax = (source: string): ModuleSyntax => {
  const tokens = tokenizeSource(source)
  const normalizedCode = sliceText(tokens, 0, tokens.length)

  interface MutableImport {
    specifier: string
    form: SyntaxImport["form"]
    typeOnly: boolean
    dynamic: boolean
    names: Set<string>
    namespaceOrDefault: boolean
  }

  const imports: Array<MutableImport> = []
  const bindingToImport = new Map<string, MutableImport>()
  const readers = new Set(fileReaders)
  const exportsMap = new Map<string, SyntaxExport>()
  const runtimeParts: Array<string> = []
  let hasOpenImport = false

  let braceDepth = 0
  let parenDepth = 0
  let i = 0

  const findStatementEnd = (from: number): number => {
    let bd = 0
    let pd = 0
    let bkd = 0
    let k = from
    while (k < tokens.length) {
      const t = tokens[k]!.text
      if (t === "{") bd += 1
      else if (t === "}") {
        if (bd === 0) return k
        bd -= 1
        if (bd === 0 && pd === 0 && bkd === 0) return k + 1
      } else if (t === "(") pd += 1
      else if (t === ")") pd = Math.max(0, pd - 1)
      else if (t === "[") bkd += 1
      else if (t === "]") bkd = Math.max(0, bkd - 1)
      else if (t === ";" && bd === 0 && pd === 0 && bkd === 0) return k + 1
      else if (
        k > from && bd === 0 && pd === 0 && bkd === 0 &&
        (t === "export" || t === "import")
      ) {
        return k
      }
      k += 1
    }
    return k
  }

  while (i < tokens.length) {
    const tok = tokens[i]!

    // Top-level import declarations
    if (braceDepth === 0 && parenDepth === 0 && tok.text === "import" && tokens[i + 1]?.text !== "(") {
      let k = i + 1
      if (tokens[k]?.kind === "string") {
        imports.push({
          specifier: tokens[k]!.value,
          form: "import",
          typeOnly: false,
          dynamic: false,
          names: new Set(),
          namespaceOrDefault: false
        })
        runtimeParts.push("import", tokens[k]!.text)
        i = k + 1
        continue
      }
      let typeOnly = false
      if (tokens[k]?.text === "type" && tokens[k + 1]?.text !== "from") {
        typeOnly = true
        k += 1
      }
      const names = new Set<string>()
      const bindings: Array<string> = []
      let nsOrDef = false
      let allNamedTypeOnly = false
      if (tokens[k]?.kind === "ident" && tokens[k]!.text !== "from") {
        names.add("default")
        bindings.push(tokens[k]!.value)
        nsOrDef = true
        k += 1
        if (tokens[k]?.text === ",") k += 1
      }
      if (tokens[k]?.text === "*" && tokens[k + 1]?.text === "as" && tokens[k + 2]?.kind === "ident") {
        bindings.push(tokens[k + 2]!.value)
        nsOrDef = true
        k += 3
      } else if (tokens[k]?.text === "{") {
        const parsed = parseNamedSpecifiers(tokens, k)
        for (const name of parsed.names) names.add(name)
        allNamedTypeOnly = parsed.allTypeOnly && !nsOrDef
        k = parsed.next
      }
      if (tokens[k]?.text === "from" && tokens[k + 1]?.kind === "string") {
        const entry: MutableImport = {
          specifier: tokens[k + 1]!.value,
          form: "import",
          typeOnly: typeOnly || allNamedTypeOnly,
          dynamic: false,
          names,
          namespaceOrDefault: nsOrDef
        }
        imports.push(entry)
        for (const binding of bindings) bindingToImport.set(binding, entry)
        if (!entry.typeOnly && /^(?:node:)?fs(?:\/promises)?$/.test(entry.specifier)) {
          for (let m = i; m < k; m++) {
            if (fileReaders.has(tokens[m]!.text) && tokens[m + 1]?.text === "as") readers.add(tokens[m + 2]!.text)
          }
        }
        if (!entry.typeOnly) runtimeParts.push(sliceText(tokens, i, k + 2))
        i = k + 2
        continue
      }
    }

    // Top-level export declarations
    if (braceDepth === 0 && parenDepth === 0 && tok.text === "export") {
      let k = i + 1
      let isTypeDecl = false
      if (tokens[k]?.text === "declare") k += 1
      if (tokens[k]?.text === "type" && tokens[k + 1]?.text !== "=") {
        if (tokens[k + 1]?.text === "{" || tokens[k + 1]?.text === "*") {
          isTypeDecl = true
          k += 1
        }
      }

      // export [type] * [as ns] from "spec"
      if (tokens[k]?.text === "*") {
        let j = k + 1
        let alias: string | undefined
        if (tokens[j]?.text === "as" && tokens[j + 1]?.kind === "ident") {
          alias = tokens[j + 1]!.value
          j += 2
        }
        if (tokens[j]?.text === "from" && tokens[j + 1]?.kind === "string") {
          const spec = tokens[j + 1]!.value
          imports.push({
            specifier: spec,
            form: "export",
            typeOnly: isTypeDecl,
            dynamic: false,
            names: new Set(),
            namespaceOrDefault: true
          })
          const expName = alias ?? `*:${spec}`
          exportsMap.set(expName, {
            name: expName,
            kind: isTypeDecl ? "type" : "reexport",
            signature: sliceText(tokens, i, j + 2),
            body: ""
          })
          if (!isTypeDecl) runtimeParts.push(sliceText(tokens, i, j + 2))
          i = j + 2
          continue
        }
      }

      // export [type] { a, b as c } [from "spec"]
      if (tokens[k]?.text === "{") {
        const parsed = parseNamedSpecifiers(tokens, k)
        const effectiveTypeOnly = isTypeDecl || parsed.allTypeOnly
        let end = parsed.next
        if (tokens[end]?.text === "from" && tokens[end + 1]?.kind === "string") {
          const spec = tokens[end + 1]!.value
          imports.push({
            specifier: spec,
            form: "export",
            typeOnly: effectiveTypeOnly,
            dynamic: false,
            names: new Set(parsed.names),
            namespaceOrDefault: false
          })
          end += 2
        }
        const sig = sliceText(tokens, i, end)
        for (const name of parsed.names) {
          exportsMap.set(name, {
            name,
            kind: effectiveTypeOnly ? "type" : "reexport",
            signature: `${name}:${sig}`,
            body: ""
          })
        }
        if (!effectiveTypeOnly) runtimeParts.push(sig)
        i = end
        continue
      }

      // export type Name = ...  |  export interface Name { ... }
      if (tokens[k]?.text === "type" || tokens[k]?.text === "interface") {
        const name = tokens[k + 1]?.value ?? "(anon-type)"
        const end = findStatementEnd(i)
        const sig = sliceText(tokens, i, end)
        exportsMap.set(name, { name, kind: "type", signature: sig, body: "" })
        i = end
        continue
      }

      // export default ...
      if (tokens[k]?.text === "default") {
        const end = findStatementEnd(i)
        const openBrace = tokens.slice(k, end).findIndex((t) => t.text === "{")
        const splitAt = openBrace >= 0 ? k + openBrace : end
        exportsMap.set("default", {
          name: "default",
          kind: "value",
          signature: sliceText(tokens, i, splitAt),
          body: sliceText(tokens, splitAt, end)
        })
        runtimeParts.push(sliceText(tokens, i, end))
        i = end
        continue
      }

      // export [async] [effect] function name(...)[: Ret] { body }
      let fk = k
      while (
        tokens[fk]?.text === "async" || tokens[fk]?.text === "effect" || tokens[fk]?.text === "abstract"
      ) {
        fk += 1
      }
      const kw = tokens[fk]?.text
      if (kw === "function" || kw === "class" || kw === "service" || kw === "error" || kw === "enum") {
        const name = tokens[fk + 1]?.value ?? "(anon)"
        const end = findStatementEnd(i)
        let bodyStart = end
        for (let m = fk + 2; m < end; m++) {
          if (tokens[m]!.text === "{") {
            bodyStart = m
            break
          }
        }
        const sig = kw === "service" || kw === "error" || kw === "enum"
          ? sliceText(tokens, i, end)
          : sliceText(tokens, i, bodyStart)
        const body = sliceText(tokens, bodyStart, end)
        exportsMap.set(name, { name, kind: "value", signature: sig, body })
        runtimeParts.push(sliceText(tokens, i, end))
        i = end
        continue
      }

      // export const|let|var name [: Type] = expr
      if (kw === "const" || kw === "let" || kw === "var") {
        const name = tokens[fk + 1]?.value ?? "(anon)"
        const end = findStatementEnd(i)
        let eqIdx = -1
        let pd = 0
        let ad = 0
        for (let m = fk + 2; m < end; m++) {
          const t = tokens[m]!.text
          if (t === "(") pd += 1
          else if (t === ")") pd = Math.max(0, pd - 1)
          else if (t === "<") ad += 1
          else if (t === ">") ad = Math.max(0, ad - 1)
          else if (t === "=" && pd === 0 && ad === 0) {
            eqIdx = m
            break
          }
        }
        let sig: string
        let body: string
        if (eqIdx === -1) {
          sig = sliceText(tokens, i, end)
          body = ""
        } else if (eqIdx > fk + 2 && tokens[fk + 2]?.text === ":") {
          // Explicit exported type annotation: signature is name + type; body is initializer
          sig = sliceText(tokens, i, eqIdx)
          body = sliceText(tokens, eqIdx + 1, end)
        } else {
          // Check arrow function initializer: `export const fn = (a: number): string => ...`
          let arrowIdx = -1
          let innerPd = 0
          let innerBd = 0
          for (let m = eqIdx + 1; m < end; m++) {
            const t = tokens[m]!.text
            if (t === "(") innerPd += 1
            else if (t === ")") innerPd = Math.max(0, innerPd - 1)
            else if (t === "{") innerBd += 1
            else if (t === "}") innerBd = Math.max(0, innerBd - 1)
            else if (t === "=>" && innerPd === 0 && innerBd === 0) {
              arrowIdx = m
              break
            }
          }
          if (arrowIdx !== -1) {
            sig = sliceText(tokens, i, arrowIdx + 1)
            body = sliceText(tokens, arrowIdx + 1, end)
          } else {
            sig = `export ${kw} ${name}`
            body = sliceText(tokens, eqIdx + 1, end)
          }
        }
        exportsMap.set(name, { name, kind: "value", signature: sig, body })
        runtimeParts.push(sliceText(tokens, i, end))
        i = end
        continue
      }
    }

    // Non-exported top-level type / interface declarations are excluded from runtimeFingerprint
    if (braceDepth === 0 && parenDepth === 0 && (tok.text === "type" || tok.text === "interface")) {
      const nextTok = tokens[i + 1]
      if (
        nextTok?.kind === "ident" &&
        (tok.text === "interface" || tokens[i + 2]?.text === "=" || tokens[i + 2]?.text === "<")
      ) {
        i = findStatementEnd(i)
        continue
      }
    }

    if (tok.text === "{") braceDepth += 1
    else if (tok.text === "}") braceDepth = Math.max(0, braceDepth - 1)
    else if (tok.text === "(") parenDepth += 1
    else if (tok.text === ")") parenDepth = Math.max(0, parenDepth - 1)
    runtimeParts.push(tok.text)
    i += 1
  }

  const references = new Set<string>()
  // Pass 2: scan every token (including inside exported function/class/const
  // bodies) for dynamic imports, require(), new URL(..., import.meta.url) and
  // namespace/default member reads.
  for (let j = 0; j < tokens.length; j++) {
    const tok = tokens[j]!
    const resolves = tok.text === "resolve" && tokens[j - 1]?.text === "." &&
      (tokens[j - 2]?.text === "require" || (j >= 4 && sliceText(tokens, j - 4, j) === "import . meta ."))
    if ((tok.text === "import" || tok.text === "require" || resolves) && tokens[j + 1]?.text === "(") {
      const arg = literalPath(tokens, j + 2)
      if (arg === undefined) hasOpenImport = true
      // The syntax cache needs no expression text for an unknown module.
      imports.push({
        specifier: arg ?? "",
        form: tok.text === "require" || tokens[j - 2]?.text === "require" ? "require" : "dynamic-import",
        typeOnly: false,
        dynamic: arg === undefined,
        names: new Set(),
        namespaceOrDefault: true
      })
    } else if (
      (tok.text === "import" && sliceText(tokens, j, j + 5) === "import . meta . glob") ||
      (tok.text === "createRequire" && tokens[j + 1]?.text === "(")
    ) {
      hasOpenImport = true
    } else if (tok.text === "new" && tokens[j + 1]?.text === "URL" && tokens[j + 2]?.text === "(") {
      const endCall = skipBalanced(tokens, j + 2, "(", ")")
      if (sliceText(tokens, j + 2, endCall).includes("import . meta . url")) {
        const path = modulePath(tokens, j)
        if (path === undefined) hasOpenImport = true
        else references.add(path)
      }
    } else if (
      (readers.has(tok.value) || (tok.text === "file" && tokens[j - 2]?.text === "Bun")) &&
      (tokens[j + 1]?.text === "(" || (tokens[j + 1]?.text === "]" && tokens[j + 2]?.text === "("))
    ) {
      const at = j + (tokens[j + 1]!.text === "(" ? 2 : 3)
      const literal = literalPath(tokens, at)
      const path = literal === undefined ? modulePath(tokens, at) : normalizePosix(literal)
      if (!path || literal?.startsWith("/")) hasOpenImport = true
      else references.add(path)
    } else if (
      (readers.has(tok.value) && ([".", "?.", "[", "="].includes(tokens[j - 1]?.text ?? "") ||
        tokens[j + 1]?.text === ":")) ||
      ((tok.text === "fs" || tok.text === "promises") && tokens[j + 1]?.text === "[" &&
        tokens[j + 2]?.kind !== "string")
    ) {
      // A reader passed by value, renamed by destructuring, or chosen by
      // computed property can read arbitrary files through the new binding.
      hasOpenImport = true
    } else if (tok.text === "join" || tok.text === "resolve") {
      const path = modulePath(tokens, j)
      if (path !== undefined) references.add(path)
    } else if (tok.kind === "ident") {
      const bound = bindingToImport.get(tok.value)
      if (bound !== undefined) {
        if (tokens[j + 1]?.text === "." && tokens[j + 2]?.kind === "ident") {
          bound.names.add(tokens[j + 2]!.value)
        } else if (tokens[j + 1]?.text === "[" && tokens[j + 2]?.kind === "string" && tokens[j + 3]?.text === "]") {
          bound.names.add(tokens[j + 2]!.value)
        }
      }
    }
  }

  for (const specifier of references) {
    imports.push({
      specifier,
      form: "reference",
      typeOnly: false,
      dynamic: false,
      names: new Set(),
      namespaceOrDefault: false
    })
  }
  return {
    normalizedCode,
    runtimeFingerprint: runtimeParts.join(" "),
    imports: imports.map((entry) => ({
      specifier: entry.specifier,
      form: entry.form,
      typeOnly: entry.typeOnly,
      dynamic: entry.dynamic,
      names: [...entry.names].sort(compareText),
      namespaceOrDefault: entry.namespaceOrDefault
    })),
    exports: exportsMap,
    hasOpenImport
  }
}

/**
 * Semantic classification of one changed file obtained by diffing its `before`
 * and `after` syntax trees.
 *
 * @category models
 * @since 1.0.0
 */
export interface FileSemanticDiff {
  readonly path: string
  readonly changedLines: number
  readonly commentOrFormatOnly: boolean
  readonly typeOnlyChange: boolean
  readonly exportedSignatureChanged: boolean
  readonly runtimeBodyChanged: boolean
  readonly changedExportNames: ReadonlyArray<string>
  readonly isCode: boolean
  readonly isDocs: boolean
  readonly isConfig: boolean
}

/**
 * Compute approximate changed line count (added + deleted) using trimmed
 * common prefix/suffix and multiset line differences in O(lines) time.
 *
 * @category impact
 * @since 1.0.0
 * @throws {never}
 */
export const countChangedLines = (beforeText: string | undefined, afterText: string | undefined): number => {
  if (beforeText === afterText) return 0
  const a = beforeText === undefined || beforeText === "" ? [] : beforeText.split("\n")
  const b = afterText === undefined || afterText === "" ? [] : afterText.split("\n")
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1
  let endA = a.length - 1
  let endB = b.length - 1
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA -= 1
    endB -= 1
  }
  const counts = new Map<string, number>()
  for (let idx = start; idx <= endA; idx++) counts.set(a[idx]!, (counts.get(a[idx]!) ?? 0) + 1)
  let unchanged = 0
  for (let idx = start; idx <= endB; idx++) {
    const line = b[idx]!
    const prev = counts.get(line) ?? 0
    if (prev > 0) {
      unchanged += 1
      counts.set(line, prev - 1)
    }
  }
  const midA = Math.max(0, endA - start + 1)
  const midB = Math.max(0, endB - start + 1)
  return (midA - unchanged) + (midB - unchanged)
}

const diffModuleSyntaxInternal = (
  path: string,
  beforeText: string | undefined,
  afterText: string | undefined,
  explicitChangedLines?: number
): { readonly diff: FileSemanticDiff; readonly afterSyntax?: ModuleDependencySyntax | undefined } => {
  const changedLines = explicitChangedLines ?? countChangedLines(beforeText, afterText)
  const isCode = isAnalyzableCodeFile(path)
  const isDocs = isDocsFile(path)
  const isConfig = CONFIG_FILE_PATTERN.test(path)

  if (!isCode) {
    return {
      diff: {
        path,
        changedLines,
        commentOrFormatOnly: false,
        typeOnlyChange: false,
        exportedSignatureChanged: false,
        runtimeBodyChanged: !isDocs,
        changedExportNames: [],
        isCode: false,
        isDocs,
        isConfig
      }
    }
  }

  const before = beforeText === undefined ? undefined : analyzeModuleSyntax(beforeText)
  const after = afterText === undefined ? undefined : analyzeModuleSyntax(afterText)

  if (before !== undefined && after !== undefined && before.normalizedCode === after.normalizedCode) {
    return {
      diff: {
        path,
        changedLines,
        commentOrFormatOnly: true,
        typeOnlyChange: false,
        exportedSignatureChanged: false,
        runtimeBodyChanged: false,
        changedExportNames: [],
        isCode: true,
        isDocs: false,
        isConfig
      },
      afterSyntax: { imports: after.imports, hasOpenImport: after.hasOpenImport }
    }
  }

  const changedExports = new Set<string>()
  let exportedSignatureChanged = false
  const beforeExports = before?.exports ?? new Map<string, SyntaxExport>()
  const afterExports = after?.exports ?? new Map<string, SyntaxExport>()
  const allNames = new Set<string>([...beforeExports.keys(), ...afterExports.keys()])

  for (const name of allNames) {
    const prev = beforeExports.get(name)
    const next = afterExports.get(name)
    if (prev === undefined || next === undefined) {
      changedExports.add(name)
      exportedSignatureChanged = true
      continue
    }
    if (prev.kind !== next.kind || prev.signature !== next.signature) {
      changedExports.add(name)
      exportedSignatureChanged = true
    } else if (prev.body !== next.body) {
      changedExports.add(name)
    }
  }

  const typeOnlyChange = before !== undefined && after !== undefined &&
    before.runtimeFingerprint === after.runtimeFingerprint
  const runtimeBodyChanged = !typeOnlyChange

  return {
    diff: {
      path,
      changedLines,
      commentOrFormatOnly: false,
      typeOnlyChange,
      exportedSignatureChanged,
      runtimeBodyChanged,
      changedExportNames: [...changedExports].sort(compareText),
      isCode: true,
      isDocs: false,
      isConfig
    },
    ...(after === undefined ? {} : { afterSyntax: { imports: after.imports, hasOpenImport: after.hasOpenImport } })
  }
}

/**
 * Diff one file's `beforeText` and `afterText` into structured AST/syntax
 * change semantics.
 *
 * @category impact
 * @since 1.0.0
 * @throws {never}
 */
export const diffModuleSyntax = (
  path: string,
  beforeText: string | undefined,
  afterText: string | undefined,
  explicitChangedLines?: number
): FileSemanticDiff => diffModuleSyntaxInternal(path, beforeText, afterText, explicitChangedLines).diff

// ---------------------------------------------------------------------------
// Workspace import resolution & per-test-file closure impact analysis
// ---------------------------------------------------------------------------

/**
 * Workspace package manifest entry used to resolve bare workspace package
 * imports (such as `@smthrs/flow` or `@smthrs/targets/Vitest`).
 *
 * @category models
 * @since 1.0.0
 */
export interface WorkspacePackageEntry {
  readonly name: string
  readonly dir: string
  readonly mainEntry?: string | undefined
  readonly subpathEntries?: Readonly<Record<string, string>> | undefined
}

const PROBE_EXTS: ReadonlyArray<string> = [".ts", ".tsx", ".vibe", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]
const INDEX_FILES: ReadonlyArray<string> = ["index.ts", "index.tsx", "index.vibe", "index.js", "index.jsx"]

const posixDirname = (file: string): string => {
  const slash = file.lastIndexOf("/")
  return slash === -1 ? "" : file.slice(0, slash)
}

const normalizePosix = (raw: string): string | undefined => {
  const parts: Array<string> = []
  for (const seg of raw.split("/")) {
    if (seg === "" || seg === ".") continue
    if (seg === "..") {
      if (parts.length === 0) return undefined
      parts.pop()
    } else {
      parts.push(seg)
    }
  }
  return parts.join("/")
}

const probeFile = (candidate: string, fileSet: ReadonlySet<string>): string | undefined => {
  if (fileSet.has(candidate)) return candidate
  // Map ESM `.js`/`.mjs`/`.cjs` import specifiers to TypeScript/VibeLang siblings.
  const jsSibling = /^(.+)\.(m|c)?js$/.exec(candidate)
  if (jsSibling !== null) {
    const stem = jsSibling[1]!
    const prefix = jsSibling[2] ?? ""
    for (const ext of [`.${prefix}ts`, `.${prefix}tsx`, ".vibe"]) {
      if (fileSet.has(`${stem}${ext}`)) return `${stem}${ext}`
    }
  }
  for (const ext of PROBE_EXTS) {
    if (fileSet.has(`${candidate}${ext}`)) return `${candidate}${ext}`
  }
  for (const idx of INDEX_FILES) {
    const joined = candidate === "" ? idx : `${candidate}/${idx}`
    if (fileSet.has(joined)) return joined
  }
  return undefined
}

/**
 * Resolve one module specifier from `fromFile` strictly against `fileSet` and
 * `workspacePackages` at a single snapshot.
 *
 * @category impact
 * @since 1.0.0
 * @throws {never}
 */
export const resolveImportSpecifier = (
  fromFile: string,
  specifier: string,
  fileSet: ReadonlySet<string>,
  workspacePackages: ReadonlyMap<string, WorkspacePackageEntry>
): string | undefined => {
  if (specifier.startsWith("./") || specifier.startsWith("../")) {
    const dir = posixDirname(fromFile)
    const joined = normalizePosix(dir === "" ? specifier : `${dir}/${specifier}`)
    return joined === undefined ? undefined : probeFile(joined, fileSet)
  }
  const exact = workspacePackages.get(specifier)
  if (exact !== undefined && exact.mainEntry !== undefined) {
    return probeFile(exact.mainEntry, fileSet)
  }
  // Scoped or unscoped subpath imports: `@scope/pkg/Sub` or `pkg/Sub`
  const parts = specifier.split("/")
  const pkgName = specifier.startsWith("@") ? (parts.length >= 2 ? `${parts[0]}/${parts[1]}` : "") : parts[0]!
  const subpath = specifier.startsWith("@") ? parts.slice(2).join("/") : parts.slice(1).join("/")
  const pkg = workspacePackages.get(pkgName)
  if (pkg === undefined) return undefined
  if (subpath === "") return pkg.mainEntry === undefined ? undefined : probeFile(pkg.mainEntry, fileSet)
  const explicit = pkg.subpathEntries?.[`./${subpath}`]
  if (explicit !== undefined) return probeFile(explicit, fileSet)
  for (const base of [`${pkg.dir}/src/${subpath}`, `${pkg.dir}/${subpath}`]) {
    const resolved = probeFile(base, fileSet)
    if (resolved !== undefined) return resolved
  }
  return undefined
}

/**
 * One resolved static module or file reference edge from a source file.
 *
 * @category models
 * @since 1.0.0
 */
export interface ResolvedImportEdge {
  readonly target: string
  readonly anyExport: boolean
  readonly names: ReadonlyArray<string>
}

/**
 * Pre-resolved outgoing import and file-reference edges for one module under
 * a specific workspace file set and package manifest map.
 *
 * @category models
 * @since 1.0.0
 */
export interface ResolvedModuleEdges {
  readonly hasOpenImport: boolean
  readonly edges: ReadonlyArray<ResolvedImportEdge>
  readonly directoryRefs: ReadonlyArray<string>
  readonly cwdRefs: ReadonlyArray<string>
}

/**
 * Resolve a module's parsed imports and file references into concrete edges,
 * directory references, working-directory references and open-import status.
 *
 * @category impact
 * @since 1.0.0
 * @throws {never}
 */
export const resolveModuleEdges = (
  file: string,
  syntax: ModuleDependencySyntax,
  fileSet: ReadonlySet<string>,
  workspacePackages: ReadonlyMap<string, WorkspacePackageEntry>
): ResolvedModuleEdges => {
  let hasOpenImport = syntax.hasOpenImport
  const edgeByTarget = new Map<string, { anyExport: boolean; readonly names: Set<string> }>()
  const directoryRefs = new Set<string>()
  const cwdRefs = new Set<string>()

  for (const imp of syntax.imports) {
    if (imp.dynamic) {
      hasOpenImport = true
      continue
    }
    let resolved: string | undefined
    if (imp.form === "reference") {
      if (!imp.specifier.startsWith("./") && !imp.specifier.startsWith("../")) {
        cwdRefs.add(imp.specifier)
        continue
      }
      resolved = normalizePosix(posixDirname(file) + "/" + imp.specifier)
      if (resolved === undefined) {
        hasOpenImport = true
        continue
      }
      if (!fileSet.has(resolved)) {
        directoryRefs.add(resolved)
        continue
      }
    } else {
      const specifier = imp.specifier.split(/[?#]/, 1)[0]!
      resolved = resolveImportSpecifier(file, specifier, fileSet, workspacePackages)
      if (resolved === undefined) {
        if (specifier.startsWith(".") || imp.specifier.startsWith("#")) hasOpenImport = true
        continue
      }
    }
    const anyExport = imp.namespaceOrDefault && imp.names.length === 0
    const existing = edgeByTarget.get(resolved)
    if (existing === undefined) {
      edgeByTarget.set(resolved, {
        anyExport,
        names: new Set(anyExport ? [] : imp.names)
      })
    } else if (anyExport) {
      existing.anyExport = true
      existing.names.clear()
    } else if (!existing.anyExport) {
      for (const name of imp.names) existing.names.add(name)
    }
  }

  const edges: Array<ResolvedImportEdge> = []
  for (const [target, info] of edgeByTarget) {
    edges.push({
      target,
      anyExport: info.anyExport,
      names: [...info.names].sort(compareText)
    })
  }

  return {
    hasOpenImport,
    edges,
    directoryRefs: [...directoryRefs].sort(compareText),
    cwdRefs: [...cwdRefs].sort(compareText)
  }
}

/**
 * Incremental cache callbacks for reusing parsed module dependency syntax and
 * resolved import edges across snapshots.
 *
 * @category models
 * @since 1.0.0
 */
export interface SnapshotDependencyCache {
  readonly getResolvedEdges: (path: string) => ResolvedModuleEdges | undefined
  readonly setResolvedEdges: (path: string, edges: ResolvedModuleEdges) => void
  readonly getSyntax: (path: string) => ModuleDependencySyntax | undefined
  readonly setSyntax: (path: string, syntax: ModuleDependencySyntax) => void
}

/**
 * Load status of the persistent live dependency cache for one snapshot.
 *
 * @category models
 * @since 1.0.0
 */
export type LiveDependencyCacheStatus =
  | "hit"
  | "miss"
  | "stale-schema"
  | "corrupt"
  | "disabled"
  | "unavailable"

/**
 * Incremental reuse counts and persistence status for a live dependency
 * snapshot invocation.
 *
 * @category models
 * @since 1.0.0
 */
export interface LiveDependencyCacheStats {
  readonly status: LiveDependencyCacheStatus
  readonly edgeEpochReused: boolean
  readonly manifestHits: number
  readonly manifestParses: number
  readonly syntaxHits: number
  readonly filesParsed: number
  readonly edgeHits: number
  readonly edgeComputations: number
  readonly persisted: boolean
  readonly wroteCache: boolean
}

/**
 * Input snapshot passed to `analyzeSnapshotImpact` for both live checkouts and
 * historical git revisions.
 *
 * @category models
 * @since 1.0.0
 */
export interface SnapshotInput {
  readonly changedFiles: ReadonlyArray<string>
  readonly candidateLabels: ReadonlyArray<string>
  readonly graph: TargetGraph
  readonly allFiles: ReadonlyArray<string>
  readonly workspacePackages?: ReadonlyMap<string, WorkspacePackageEntry> | undefined
  readonly readBefore: (path: string) => string | undefined
  readonly readAfter: (path: string) => string | undefined
  readonly changedLinesByFile?: ReadonlyMap<string, number> | undefined
  readonly syntaxCache?: Map<string, ModuleSyntax> | undefined
  readonly dependencyCache?: SnapshotDependencyCache | undefined
  readonly maxFilesToParse?: number | undefined
}

/**
 * Complete pre-dispatch impact analysis for one change snapshot, providing
 * enriched `CandidateTarget` entries, per-file syntax diffs and estimated
 * affected test files.
 *
 * @category models
 * @since 1.0.0
 */
export interface SnapshotImpactResult {
  readonly changedFiles: ReadonlyArray<string>
  readonly totalChangedLines: number
  readonly fileDiffs: ReadonlyArray<FileSemanticDiff>
  readonly candidates: ReadonlyArray<CandidateTarget>
  readonly graphSignals: ReadonlyMap<string, TargetGraphSignal>
  readonly parsedFilesCount: number
  readonly syntaxCacheHits: number
  readonly edgeCacheHits: number
  readonly edgeComputations: number
  readonly liveCache?: LiveDependencyCacheStats | undefined
}

const isTestSourceFile = (path: string): boolean => isAnalyzableCodeFile(path) && TEST_PATH_PATTERN.test(path)

/**
 * Compute full causal pre-dispatch impact across target graph, AST/syntax
 * diffs, workspace import closures and test-file granularity.
 *
 * Shared identically by live verification (`Check.vibe`), `predict score`,
 * `predict impact`, and historical `predict enrich`.
 *
 * @category impact
 * @since 1.0.0
 * @throws {never}
 */
export const analyzeSnapshotImpact = (input: SnapshotInput): SnapshotImpactResult => {
  const changedFiles = [...new Set(input.changedFiles)].sort(compareText)
  const changedSet = new Set(changedFiles)
  // Deleted files are absent from the new tree, but still affect their importers.
  const fileSet = new Set([...input.allFiles, ...changedFiles])
  const workspacePackages = input.workspacePackages ?? new Map<string, WorkspacePackageEntry>()
  const syntaxCache = input.syntaxCache ?? new Map<string, ModuleSyntax>()
  const depCache = input.dependencyCache
  const maxFilesToParse = input.maxFilesToParse ?? 2500

  // 1. Semantic diff of each changed file
  const fileDiffs: Array<FileSemanticDiff> = []
  const diffByPath = new Map<string, FileSemanticDiff>()
  let totalChangedLines = 0
  for (const file of changedFiles) {
    // Git already counted changed lines. A binary or private fixture's contents
    // are unnecessary for following a file reference.
    const inspect = isAnalyzableCodeFile(file) || !input.changedLinesByFile?.has(file)
    const { afterSyntax, diff } = diffModuleSyntaxInternal(
      file,
      inspect ? input.readBefore(file) : undefined,
      inspect ? input.readAfter(file) : undefined,
      input.changedLinesByFile?.get(file)
    )
    if (afterSyntax !== undefined && depCache !== undefined) depCache.setSyntax(file, afterSyntax)
    fileDiffs.push(diff)
    diffByPath.set(file, diff)
    totalChangedLines += diff.changedLines
  }
  const allChangedCommentOnly = fileDiffs.length > 0 && fileDiffs.every((d) => d.commentOrFormatOnly)

  // 2. Target-graph BFS distances, fan-out and direct input causes
  const matchesInput = snapshotMatcher()
  const graphSignals = analyzeGraphImpact(input.graph, changedFiles, input.candidateLabels)

  // 3. Cached syntax and resolved-edge reader with bounded parse budget
  let parsedFilesCount = 0
  let syntaxCacheHits = 0
  let edgeCacheHits = 0
  let edgeComputations = 0
  const consulted = new Set<string>()
  const localEdges = new Map<string, ResolvedModuleEdges>()
  const resolvedEdgesOf = (path: string): ResolvedModuleEdges | undefined => {
    if (!fileSet.has(path) || !isAnalyzableCodeFile(path)) return undefined
    const memo = localEdges.get(path)
    if (memo !== undefined) return memo
    if (!consulted.has(path) && consulted.size >= maxFilesToParse) return undefined
    consulted.add(path)

    const cachedEdges = depCache?.getResolvedEdges(path)
    if (cachedEdges !== undefined) {
      edgeCacheHits += 1
      localEdges.set(path, cachedEdges)
      return cachedEdges
    }

    let syn: ModuleDependencySyntax | undefined = syntaxCache.get(path)
    if (syn !== undefined) {
      syntaxCacheHits += 1
    } else {
      syn = depCache?.getSyntax(path)
      if (syn !== undefined) {
        syntaxCacheHits += 1
      } else {
        const text = input.readAfter(path)
        if (text === undefined) return undefined
        parsedFilesCount += 1
        const parsed = analyzeModuleSyntax(text)
        syntaxCache.set(path, parsed)
        syn = { imports: parsed.imports, hasOpenImport: parsed.hasOpenImport }
        depCache?.setSyntax(path, syn)
      }
    }

    edgeComputations += 1
    const edges = resolveModuleEdges(path, syn, fileSet, workspacePackages)
    localEdges.set(path, edges)
    depCache?.setResolvedEdges(path, edges)
    return edges
  }

  // 4. Identify test files belonging to each candidate package/target
  const testsByProject = new Map<string, Array<string>>()
  const candidateProjects = new Set<string>()
  for (const label of input.candidateLabels) {
    const unit = parseUnitLabel(label)
    const proj = unit?.packagePath ?? input.graph.targets.get(label)?.project ?? projectOfLabel(label)
    candidateProjects.add(proj)
  }
  const nestedProjects = new Set(candidateProjects)
  for (const node of input.graph.targets.values()) nestedProjects.add(node.project)
  for (const entry of workspacePackages.values()) nestedProjects.add(entry.dir)
  const belongsToRoot = (file: string): boolean => {
    for (let i = file.indexOf("/"); i > 0; i = file.indexOf("/", i + 1)) {
      if (nestedProjects.has(file.slice(0, i))) return false
    }
    return true
  }
  for (const file of input.allFiles) {
    if (!isTestSourceFile(file)) continue
    for (const proj of candidateProjects) {
      if (proj === "." ? belongsToRoot(file) : file.startsWith(`${proj}/`)) {
        let list = testsByProject.get(proj)
        if (list === undefined) {
          list = []
          testsByProject.set(proj, list)
        }
        list.push(file)
      }
    }
  }

  // 5. Memoized import-closure impact per file (distance to any changed file + reached symbols)
  interface FileReach {
    readonly distance: number
    readonly open: boolean
    readonly reachedChanged: ReadonlySet<string>
    readonly matchedExports: ReadonlySet<string>
  }

  const fileReachCache = new Map<string, FileReach>()
  // A shared import can be reached by thousands of paths through barrel modules.
  // Cache every subproblem by remaining depth. Depth increases on every edge
  // (including cycles), so a truncated traversal cannot poison a shallower one.

  const reachOf = (file: string, depth: number): FileReach => {
    const key = `${depth}:${file}`
    const cached = fileReachCache.get(key)
    if (cached !== undefined) return cached
    if (changedSet.has(file)) {
      const selfDiff = diffByPath.get(file)!
      const direct: FileReach = {
        distance: 0,
        open: false,
        reachedChanged: new Set([file]),
        matchedExports: new Set(selfDiff.changedExportNames.map((exp) => `${file}:${exp}`))
      }
      fileReachCache.set(key, direct)
      return direct
    }
    if (depth >= 8) {
      return { distance: -1, open: true, reachedChanged: new Set(), matchedExports: new Set() }
    }
    const resolved = resolvedEdgesOf(file)
    let bestDist = -1
    let open = resolved?.hasOpenImport ?? true
    const reachedChanged = new Set<string>()
    const matchedExports = new Set<string>()

    if (resolved !== undefined) {
      for (const cwdRef of resolved.cwdRefs) {
        // A working-directory-relative read is possible, not a proven import.
        if (changedFiles.some((path) => ("/" + path + "/").includes("/" + cwdRef + "/"))) open = true
      }
      for (const dirRef of resolved.directoryRefs) {
        // A directory reference covers every changed path below it.
        for (const changed of changedFiles) {
          if (dirRef === "" || changed.startsWith(dirRef + "/")) {
            bestDist = 1
            reachedChanged.add(changed)
          }
        }
      }
      for (const edge of resolved.edges) {
        if (changedSet.has(edge.target)) {
          bestDist = 1
          reachedChanged.add(edge.target)
          const diff = diffByPath.get(edge.target)!
          for (const exp of diff.changedExportNames) {
            if (edge.anyExport || edge.names.includes(exp) || exp.startsWith("*:")) {
              matchedExports.add(`${edge.target}:${exp}`)
            }
          }
          continue
        }
        if (!isAnalyzableCodeFile(edge.target)) continue
        const child = reachOf(edge.target, depth + 1)
        if (child.open) open = true
        if (child.distance >= 0) {
          const d = child.distance + 1
          if (bestDist === -1 || d < bestDist) bestDist = d
          for (const c of child.reachedChanged) reachedChanged.add(c)
          for (const e of child.matchedExports) matchedExports.add(e)
        }
      }
    }
    const result: FileReach = { distance: bestDist, open, reachedChanged, matchedExports }
    fileReachCache.set(key, result)
    return result
  }

  // Non-code fixture edits also reach tests through their import closures.
  const changedCodeFiles = fileDiffs.filter((d) => d.isCode)
  const totalChangedExports = changedCodeFiles.reduce((sum, d) => sum + d.changedExportNames.length, 0)

  const candidates: Array<CandidateTarget> = []
  for (const label of input.candidateLabels) {
    const unit = parseUnitLabel(label)
    const graphLabel = unit?.target ?? label
    const node = input.graph.targets.get(graphLabel)
    const signal = graphSignals.get(label)!
    const project = unit?.packagePath ?? node?.project ?? projectOfLabel(graphLabel)

    // Determine the exact test files owned by this target (or single test file for a unit target)
    let targetTests: ReadonlyArray<string>
    if (unit !== undefined) {
      targetTests = [unit.file]
    } else if (node !== undefined && node.inputs.length > 0) {
      const projectTests = testsByProject.get(project) ?? []
      const matched = projectTests.filter((file) => node.inputs.some((inp) => matchesInput(inp, file)))
      targetTests = matched.length > 0 ? matched : projectTests
    } else {
      targetTests = testsByProject.get(project) ?? []
    }

    // A fixture or dynamic loader may cross project boundaries without a target edge.
    const sameProjectChanged = changedFiles.some((f) =>
      project === "." ? belongsToRoot(f) : f.startsWith(`${project}/`)
    )
    const shouldWalkImports = changedFiles.length > 0 && targetTests.length > 0

    let minImportDist = -1
    let openImport = false
    const reachedFiles = new Set<string>()
    const matchedExportKeys = new Set<string>()
    const hitTests: Array<{ readonly file: string; readonly dist: number; readonly symbols: number }> = []

    if (shouldWalkImports) {
      for (const testFile of targetTests) {
        if (!isAnalyzableCodeFile(testFile)) continue
        const r = reachOf(testFile, 0)
        if (r.open) openImport = true
        if (r.distance >= 0) {
          if (minImportDist === -1 || r.distance < minImportDist) minImportDist = r.distance
          for (const c of r.reachedChanged) reachedFiles.add(c)
          for (const e of r.matchedExports) matchedExportKeys.add(e)
          hitTests.push({ file: testFile, dist: r.distance, symbols: r.matchedExports.size })
        } else if (r.open) {
          // An incomplete closure is never evidence that the test is unaffected.
          hitTests.push({ file: testFile, dist: Number.POSITIVE_INFINITY, symbols: 0 })
        }
      }
    }

    hitTests.sort((a, b) => a.dist - b.dist || b.symbols - a.symbols || compareText(a.file, b.file))
    const affectedTestPaths = hitTests.map((t) => t.file)

    // Semantic change flags over reached files (or directly matching package files when no test files exist, e.g. typecheck/lint)
    const relevantDiffs = reachedFiles.size > 0
      ? [...reachedFiles].map((f) => diffByPath.get(f)!).filter((d) => d !== undefined)
      : sameProjectChanged
      ? fileDiffs.filter((d) => (project === "." ? belongsToRoot(d.path) : d.path.startsWith(`${project}/`)))
      : signal.directInputMatch && node !== undefined && node.inputs.length > 0
      ? fileDiffs.filter((d) => node.inputs.some((inp) => matchesInput(inp, d.path)))
      : []

    const exportedSignatureChange = relevantDiffs.some((d) => d.exportedSignatureChanged)
    const runtimeBodyChange = relevantDiffs.some((d) => d.runtimeBodyChanged)
    const typeOnlyChange = relevantDiffs.length > 0 && relevantDiffs.every((d) => d.typeOnlyChange)
    const symbolOverlapRatio = totalChangedExports > 0
      ? Math.min(1, matchedExportKeys.size / totalChangedExports)
      : 0

    // If import closure proves reachability when graph lacked edges, refine graphDistance causally
    const effectiveGraphDistance = signal.graphDistance >= 0
      ? signal.graphDistance
      : minImportDist >= 0
      ? minImportDist
      : -1

    const impact: TargetImpact = {
      directInputMatch: signal.directInputMatch,
      affectedInputRatio: signal.affectedInputRatio,
      conservativeSelection: signal.conservativeSelection && minImportDist < 0,
      importReachable: minImportDist >= 0,
      importDistance: minImportDist,
      symbolOverlapRatio,
      affectedTestFiles: hitTests.length,
      affectedTestFileRatio: targetTests.length === 0 ? 0 : hitTests.length / targetTests.length,
      exportedSignatureChange,
      runtimeBodyChange,
      typeOnlyChange,
      commentOnlyChange: allChangedCommentOnly,
      hasOpenImport: openImport,
      unitGranularity: unit !== undefined
    }

    candidates.push({
      target: label,
      project,
      graphDistance: effectiveGraphDistance,
      testCount: targetTests.length,
      ...(signal.rule === undefined ? {} : { rule: signal.rule }),
      ...(signal.tags === undefined ? {} : { tags: signal.tags }),
      ...(signal.mandatory === undefined ? {} : { mandatory: signal.mandatory }),
      dependencyCount: signal.dependencyCount,
      dependentCount: signal.dependentCount,
      ...(signal.dependencies.length > 0 ? { dependencies: signal.dependencies } : {}),
      impact,
      ...(affectedTestPaths.length > 0 ? { affectedTestPaths } : {})
    })
  }

  return {
    changedFiles,
    totalChangedLines,
    fileDiffs,
    candidates,
    graphSignals,
    parsedFilesCount,
    syntaxCacheHits,
    edgeCacheHits,
    edgeComputations
  }
}
