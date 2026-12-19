// What a part of //packages/ci:test says besides the default reporter: when a source it holds is short of 100%, the
// file, the part that holds it, and where that part's cases are (a case another part runs does not count for it);
// and its slowest files, so a slow or cut job on a CI runner names its cause in its log.
import { dirname, relative } from "node:path"
import { fileURLToPath } from "node:url"
import type { Reporter, TestModule } from "vitest/node"

interface Summary {
  readonly lines: { readonly pct: number }
  readonly statements: { readonly pct: number }
  readonly functions: { readonly pct: number }
  readonly branches: { readonly pct: number }
}

interface Span {
  readonly start?: { readonly line?: number; readonly column?: number }
}

/** Only the location and hit data from the Istanbul file record. */
interface Counters {
  readonly f: Record<string, number>
  readonly fnMap: Record<string, { readonly decl?: Span; readonly loc: Span }>
  readonly b: Record<string, ReadonlyArray<number>>
  readonly branchMap: Record<string, { readonly locations: ReadonlyArray<Span>; readonly loc: Span }>
  readonly s: Record<string, number>
  readonly statementMap: Record<string, Span>
}

// The default table shows no line when a callback on an executed line is missed.
// Keep the first five distinct locations per measure within the CI log budget.
export const missedLocations = (data: Counters | undefined): string => {
  if (!data?.f || !data.b || !data.s || !data.fnMap || !data.branchMap || !data.statementMap) return ""
  const groups: Array<string> = []
  const add = (kind: string, spans: Array<Span | undefined>) => {
    const positions = spans.flatMap((span) => {
      const { line, column } = span?.start ?? {}
      if (!line || line < 1 || !Number.isSafeInteger(line)) return []
      const col = column !== undefined && Number.isSafeInteger(column) && column >= 0 ? column + 1 : undefined
      return [{ line, col }]
    }).sort((a, b) => a.line - b.line || (a.col ?? 0) - (b.col ?? 0))
    const sites = [...new Set(positions.map(({ line, col }) => col ? line + ":" + col : String(line)))]
    if (sites.length) {
      groups.push(
        kind + " " + sites.slice(0, 5).join(", ") + (sites.length > 5 ? " (+" + (sites.length - 5) + " more)" : "")
      )
    }
  }
  add(
    "functions",
    Object.entries(data.f).flatMap(([id, count]) => {
      const fn = data.fnMap[id]
      return count !== 0 ? [] : [fn?.decl?.start?.line ? fn.decl : fn?.loc]
    })
  )
  add(
    "branches",
    Object.entries(data.b).flatMap(([id, counts]) =>
      counts.flatMap((count, index) => {
        const branch = data.branchMap[id]
        const arm = branch?.locations?.[index]
        return count !== 0 ? [] : [arm?.start?.line ? arm : branch?.loc]
      })
    )
  )
  add("statements", Object.entries(data.s).flatMap(([id, count]) => count === 0 ? [data.statementMap[id]] : []))
  return groups.length ? " Missing " + groups.join(" | ") + "." : ""
}

interface CoverageMap {
  readonly files: () => ReadonlyArray<string>
  readonly fileCoverageFor: (file: string) => { readonly toSummary: () => Summary; readonly data?: Counters }
}

const root = dirname(fileURLToPath(new URL("./vitest.shortfall.ts", import.meta.url)))

/** A file of a part that takes longer than this is named as soon as it ends: a job cut later still shows it. */
const slowSeconds = 300

/** How long a test file took: importing it and running its cases, in whole seconds. */
const secondsOf = (module: TestModule): number => {
  const diagnostic = module.diagnostic()
  return Math.round((diagnostic.collectDuration + diagnostic.duration) / 1000)
}

/**
 * A reporter that names each file the part `name` holds and does not cover in full, and where its cases go; each file
 * over five minutes as it ends; and the ten slowest files when the run ends.
 */
export const shortfall = (name: string, cases: string): Reporter => ({
  onTestModuleEnd: (module) => {
    const seconds = secondsOf(module)
    if (seconds > slowSeconds) {
      console.error(`packages/ci: //packages/ci:${name}: ${relative(root, module.moduleId)} took ${seconds} s`)
    }
  },
  onTestRunEnd: (modules) => {
    const slowest = [...modules].map((module) => [secondsOf(module), relative(root, module.moduleId)] as const)
      .sort(([a], [b]) => b - a).slice(0, 10)
    console.error(
      `packages/ci: //packages/ci:${name}'s slowest files: ${
        slowest.map(([seconds, file]) => `${file} ${seconds} s`).join(", ")
      }`
    )
  },
  onCoverage: (coverage) => {
    const map = coverage as CoverageMap
    for (const file of map.files()) {
      const record = map.fileCoverageFor(file)
      const summary = record.toSummary()
      const short = [summary.lines, summary.statements, summary.functions, summary.branches]
        .some((measure) => measure.pct < 100)
      if (!short) continue
      console.error(
        `packages/ci: ${relative(root, file)} is held by //packages/ci:${name} and is short of 100% there.` +
          missedLocations(record.data) + ` Only cases in ${cases} count here. See held in packages/ci/vitest.config.ts.`
      )
    }
  }
})
