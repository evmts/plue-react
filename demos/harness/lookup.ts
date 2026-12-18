import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import type { R2PublishManifest, R2UploadObject } from "./r2-sync.ts"
import {
  generateVerificationMatrix,
  PILLAR_KEYS,
  PILLAR_LABELS,
  type PillarKey,
  type VerificationFlowRow,
  type VerificationMatrix
} from "./verification-matrix.ts"

/**
 * Resolved demo artifact links (both local repo paths and R2 public/immutable URLs).
 *
 * @since 1.0.0
 */
export interface LookupDemoEntry {
  readonly id: string
  readonly title: string
  readonly category: string
  readonly adapter: string
  readonly freshness: string
  readonly freshnessReason: string
  readonly durationSeconds: number | null
  readonly gitSha: string | null
  readonly localArtifacts: {
    readonly mp4: string
    readonly gif: string
    readonly vtt: string
    readonly posterPng: string
  } | null
  readonly r2Urls: {
    readonly mp4?: string
    readonly gif?: string
    readonly vtt?: string
    readonly posterPng?: string
    readonly manifest?: string
  }
  readonly codeHighlights: VerificationFlowRow["linkedDemos"][number]["codeHighlights"]
  readonly transcript: ReadonlyArray<{
    readonly id: string
    readonly startSeconds: number
    readonly endSeconds: number
    readonly text: string
  }>
}

/**
 * Single matched flow returned by {@link lookupFlows}.
 *
 * @since 1.0.0
 */
export interface LookupFlowResult {
  readonly flowId: string
  readonly name: string
  readonly lane: string
  readonly category: string
  readonly ownerSurface: string
  readonly description: string
  readonly matchScore: number
  readonly pillars: Readonly<
    Record<
      PillarKey,
      {
        readonly code: string
        readonly label: string
        readonly status: string
        readonly summary: string
        readonly verifiedPaths: ReadonlyArray<string>
      }
    >
  >
  readonly gaps: VerificationFlowRow["gaps"]
  readonly benchmarks: VerificationFlowRow["benchmarks"]
  readonly demos: ReadonlyArray<LookupDemoEntry>
  readonly plannedDemoIds: ReadonlyArray<string>
}

/**
 * Structured JSON envelope returned by the fast agent/human lookup CLI.
 *
 * @since 1.0.0
 */
export interface LookupResponse {
  readonly query: string
  readonly gitSha: string
  readonly releaseGate: VerificationMatrix["summary"]["releaseGate"]
  readonly totalMatches: number
  readonly r2IndexUrls?: R2PublishManifest["indexUrls"]
  readonly corpusBenchmarks: VerificationMatrix["benchmarks"]["highlights"]
  readonly matches: ReadonlyArray<LookupFlowResult>
}

const scoreFlowMatch = (flow: VerificationFlowRow, rawQuery: string): number => {
  const q = rawQuery.trim().toLowerCase()
  if (q === "" || q === "*" || q === "all") return 1
  if (flow.id.toLowerCase() === q) return 100
  if (flow.linkedDemos.some((d) => d.id.toLowerCase() === q)) return 95
  if (flow.plannedDemoIds.some((d) => d.toLowerCase() === q)) return 90
  if (flow.lane.toLowerCase() === q) return 80
  if (flow.category.toLowerCase() === q) return 75

  const tokens = q.split(/\s+/).filter((t) => t.length > 0)
  const haystack = [
    flow.id,
    flow.name,
    flow.lane,
    flow.category,
    flow.ownerSurface,
    flow.description,
    ...flow.plannedDemoIds,
    ...flow.gaps.map((g) => `${g.severity} ${g.pillar} ${g.title} ${g.detail}`),
    ...flow.benchmarks.map((b) => `${b.label} ${b.value} ${b.note}`),
    ...PILLAR_KEYS.map((k) => `${k} ${flow.pillars[k].status} ${flow.pillars[k].summary}`),
    ...flow.linkedDemos.flatMap((d) => [
      d.id,
      d.title,
      ...d.codeHighlights.map((h) => `${h.file} ${h.title} ${h.what ?? ""} ${h.why ?? ""}`),
      ...d.narrationCues.map((c) => c.text)
    ])
  ]
    .join(" ")
    .toLowerCase()

  let matchedTokens = 0
  for (const token of tokens) {
    if (haystack.includes(token)) matchedTokens += 1
  }
  if (matchedTokens === 0) return 0
  let score = Math.round((matchedTokens / tokens.length) * 60)
  if (flow.id.toLowerCase().includes(q) || flow.name.toLowerCase().includes(q)) {
    score += 20
  }
  return score
}

const indexR2ObjectsByLocalPath = (r2Manifest?: R2PublishManifest): ReadonlyMap<string, R2UploadObject> => {
  const map = new Map<string, R2UploadObject>()
  if (!r2Manifest) return map
  for (const obj of r2Manifest.objects) {
    map.set(obj.localPath, obj)
  }
  return map
}

/**
 * Queries the verification matrix + catalog + R2 manifest for any flow ID,
 * demo ID, subsystem name, pillar gap, or transcript keyword.
 *
 * @since 1.0.0
 */
export const lookupFlows = (options: {
  readonly query: string
  readonly matrix: VerificationMatrix
  readonly r2Manifest?: R2PublishManifest
}): LookupResponse => {
  const r2ByLocal = indexR2ObjectsByLocalPath(options.r2Manifest)
  const scored = options.matrix.flows
    .map((flow) => ({ flow, score: scoreFlowMatch(flow, options.query) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.flow.id.localeCompare(b.flow.id))

  const matches: Array<LookupFlowResult> = scored.map(({ flow, score }) => {
    const pillars = {} as Record<PillarKey, LookupFlowResult["pillars"][PillarKey]>
    for (const key of PILLAR_KEYS) {
      const p = flow.pillars[key]
      pillars[key] = {
        code: PILLAR_LABELS[key].code,
        label: PILLAR_LABELS[key].name,
        status: p.status,
        summary: p.summary,
        verifiedPaths: p.evidencePaths.filter((e) => e.exists).map((e) => e.path)
      }
    }

    const demos: Array<LookupDemoEntry> = flow.linkedDemos.map((demo) => {
      const mp4Obj = demo.artifacts ? r2ByLocal.get(demo.artifacts.mp4) : undefined
      const gifObj = demo.artifacts ? r2ByLocal.get(demo.artifacts.gif) : undefined
      const vttObj = demo.artifacts ? r2ByLocal.get(demo.artifacts.vtt) : undefined
      const posterObj = demo.artifacts ? r2ByLocal.get(demo.artifacts.posterPng) : undefined
      const manifestObj = r2ByLocal.get(`demos/out/${demo.id}/manifest.json`)
      return {
        id: demo.id,
        title: demo.title,
        category: demo.category,
        adapter: demo.adapter,
        freshness: demo.freshness,
        freshnessReason: demo.freshnessReason,
        durationSeconds: demo.durationSeconds,
        gitSha: demo.gitSha,
        localArtifacts: demo.artifacts,
        r2Urls: {
          ...(mp4Obj ? { mp4: mp4Obj.publicLatestUrl } : {}),
          ...(gifObj ? { gif: gifObj.publicLatestUrl } : {}),
          ...(vttObj ? { vtt: vttObj.publicLatestUrl } : {}),
          ...(posterObj ? { posterPng: posterObj.publicLatestUrl } : {}),
          ...(manifestObj ? { manifest: manifestObj.publicLatestUrl } : {})
        },
        codeHighlights: demo.codeHighlights,
        transcript: demo.narrationCues
      }
    })

    return {
      flowId: flow.id,
      name: flow.name,
      lane: flow.lane,
      category: flow.category,
      ownerSurface: flow.ownerSurface,
      description: flow.description,
      matchScore: score,
      pillars,
      gaps: flow.gaps,
      benchmarks: flow.benchmarks,
      demos,
      plannedDemoIds: flow.plannedDemoIds
    }
  })

  return {
    query: options.query,
    gitSha: options.matrix.gitSha,
    releaseGate: options.matrix.summary.releaseGate,
    totalMatches: matches.length,
    ...(options.r2Manifest ? { r2IndexUrls: options.r2Manifest.indexUrls } : {}),
    corpusBenchmarks: options.matrix.benchmarks.highlights,
    matches
  }
}

/**
 * Formats a compact human-readable CLI summary alongside exact URLs and pillar badges.
 *
 * @since 1.0.0
 */
export const formatLookupText = (response: LookupResponse): string => {
  const lines: Array<string> = [
    `Smithers Flow Lookup — query=${JSON.stringify(response.query)} (${response.totalMatches} matches)`,
    `Release Gate: [${response.releaseGate.status.toUpperCase()}] ${response.releaseGate.headline}`
  ]
  if (response.r2IndexUrls) {
    lines.push(`R2 Review App: ${response.r2IndexUrls.reviewAppLatest}`)
  }
  lines.push("")

  for (const match of response.matches) {
    const badges = PILLAR_KEYS.map((k) => {
      const p = match.pillars[k]
      const icon = p.status === "pass" ? "PASS" : p.status === "partial" ? "PART" : "GAP "
      return `${p.code}:${icon}`
    }).join(" | ")
    lines.push(`## ${match.flowId} — ${match.name}`)
    lines.push(`   Surface: ${match.ownerSurface} | Category: ${match.category} | Score: ${match.matchScore}`)
    lines.push(`   Pillars: ${badges}`)
    if (match.demos.length > 0) {
      for (const demo of match.demos) {
        lines.push(
          `   Video:   ${demo.id} [${demo.freshness}] (${demo.durationSeconds ?? 0}s) -> ${
            demo.r2Urls.mp4 ?? demo.localArtifacts?.mp4 ?? "unrecorded"
          }`
        )
        if (demo.codeHighlights.length > 0) {
          for (const hl of demo.codeHighlights) {
            lines.push(`     Code:  ${hl.file}:${hl.startLine}-${hl.endLine} — ${hl.title}`)
          }
        }
      }
    } else if (match.plannedDemoIds.length > 0) {
      lines.push(`   Planned: ${match.plannedDemoIds.join(", ")}`)
    }
    if (match.gaps.length > 0) {
      for (const gap of match.gaps) {
        lines.push(`   Gap [${gap.severity}/${gap.pillar}]: ${gap.title}`)
      }
    }
    if (match.benchmarks.length > 0) {
      for (const bench of match.benchmarks) {
        lines.push(`   Bench:   ${bench.label}: ${bench.value}`)
      }
    }
    lines.push("")
  }
  return lines.join("\n")
}

const resolveRepoRoot = (): string => resolve(import.meta.dirname, "../..")

const parseFlagValue = (argv: ReadonlyArray<string>, flag: string): string | undefined => {
  const idx = argv.indexOf(flag)
  return idx >= 0 ? argv[idx + 1] : undefined
}

const isEntrypoint = process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename)

if (isEntrypoint) {
  const argv = process.argv.slice(2)
  const repoRoot = resolveRepoRoot()
  const jsonMode = argv.includes("--json")
  const matrixPath = resolve(repoRoot, parseFlagValue(argv, "--matrix") ?? "demos/verification-matrix.json")
  const r2Path = resolve(repoRoot, parseFlagValue(argv, "--r2-manifest") ?? "demos/out/r2-manifest.json")

  const flagsWithValues = new Set(["--matrix", "--r2-manifest"])
  const queryParts: Array<string> = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? ""
    if (arg === "--json") continue
    if (flagsWithValues.has(arg)) {
      i += 1
      continue
    }
    queryParts.push(arg)
  }
  const query = queryParts.join(" ").trim() || "all"

  const matrix = existsSync(matrixPath)
    ? (JSON.parse(readFileSync(matrixPath, "utf8")) as VerificationMatrix)
    : generateVerificationMatrix({ repoRoot })
  const r2Manifest = existsSync(r2Path) ? (JSON.parse(readFileSync(r2Path, "utf8")) as R2PublishManifest) : undefined

  const result = lookupFlows({ query, matrix, r2Manifest })
  if (jsonMode) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  } else {
    process.stdout.write(`${formatLookupText(result)}\n`)
  }
}
