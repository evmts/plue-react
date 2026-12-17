/**
 * Conservative target graph selection and distance from declared inputs.
 *
 * @since 1.0.0
 */

import { compareText, matchesPattern, projectOfLabel } from "./Paths.ts"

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
/**
 * Memoize glob expansions and path segments for one snapshot.
 * @private
 * @since 1.0.0
 */
export const snapshotMatcher = () => {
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
