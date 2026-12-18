import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { basename, join, resolve } from "node:path"
import type { R2PublishManifest } from "../harness/r2-sync.ts"
import type { DemoCatalog } from "../harness/schema.ts"
import { generateVerificationMatrix, type VerificationMatrix } from "../harness/verification-matrix.ts"
import { renderReviewAppHtml, type ReviewAppBundleData } from "./src/template.ts"

/**
 * Result returned by {@link buildReviewAppBundle}.
 *
 * @since 1.0.0
 */
export interface ReviewAppBuildResult {
  readonly outDir: string
  readonly indexHtmlPath: string
  readonly demoCount: number
  readonly copiedMediaFiles: number
  readonly flowCount: number
}

const emptyCatalog = (gitSha: string): DemoCatalog => ({
  schemaVersion: 1,
  generatedAt: new Date().toISOString(),
  gitSha,
  totalDemos: 0,
  byCategory: { funnel: 0, "code-walkthrough": 0, cli: 0, ui: 0, api: 0 },
  byAdapter: { vhs: 0, ui: 0, api: 0, "code-walkthrough": 0 },
  demos: []
})

/**
 * Builds the self-contained Smithers Release Review App bundle (`index.html`,
 * `catalog.json`, `verification-matrix.json`, optional `r2-manifest.json`, and
 * `media/<demoId>/{mp4,gif,vtt,poster.png,manifest.json}`).
 *
 * @since 1.0.0
 */
export const buildReviewAppBundle = (options: {
  readonly repoRoot: string
  readonly outDir: string
  readonly catalogPath?: string
  readonly matrixPath?: string
  readonly r2ManifestPath?: string
}): ReviewAppBuildResult => {
  const { repoRoot, outDir } = options
  const resolvedCatalogPath = options.catalogPath ?? resolve(repoRoot, "demos/out/catalog.json")
  const resolvedMatrixPath = options.matrixPath ?? resolve(repoRoot, "demos/verification-matrix.json")
  const resolvedR2Path = options.r2ManifestPath ?? resolve(repoRoot, "demos/out/r2-manifest.json")

  const matrix: VerificationMatrix = existsSync(resolvedMatrixPath)
    ? (JSON.parse(readFileSync(resolvedMatrixPath, "utf8")) as VerificationMatrix)
    : generateVerificationMatrix({ repoRoot, catalogPath: resolvedCatalogPath })

  const catalog: DemoCatalog = existsSync(resolvedCatalogPath)
    ? (JSON.parse(readFileSync(resolvedCatalogPath, "utf8")) as DemoCatalog)
    : emptyCatalog(matrix.gitSha)

  const r2Manifest: R2PublishManifest | null = existsSync(resolvedR2Path)
    ? (JSON.parse(readFileSync(resolvedR2Path, "utf8")) as R2PublishManifest)
    : null

  mkdirSync(outDir, { recursive: true })
  const mediaRoot = join(outDir, "media")
  mkdirSync(mediaRoot, { recursive: true })

  let copiedMediaFiles = 0
  const vttByDemoId: Record<string, string> = {}

  for (const demo of catalog.demos) {
    const demoMediaDir = join(mediaRoot, demo.id)
    mkdirSync(demoMediaDir, { recursive: true })
    const artifactFiles: ReadonlyArray<string> = [
      demo.artifacts.mp4,
      demo.artifacts.gif,
      demo.artifacts.vtt,
      demo.artifacts.posterPng,
      `demos/out/${demo.id}/manifest.json`
    ]
    for (const relPath of artifactFiles) {
      const srcAbs = resolve(repoRoot, relPath)
      if (!existsSync(srcAbs)) continue
      const dstAbs = join(demoMediaDir, basename(srcAbs))
      copyFileSync(srcAbs, dstAbs)
      copiedMediaFiles += 1
      if (srcAbs.endsWith(".vtt")) {
        vttByDemoId[demo.id] = readFileSync(srcAbs, "utf8")
      }
    }
  }

  writeFileSync(join(outDir, "catalog.json"), `${JSON.stringify(catalog, null, 2)}\n`, "utf8")
  writeFileSync(join(outDir, "verification-matrix.json"), `${JSON.stringify(matrix, null, 2)}\n`, "utf8")
  if (r2Manifest) {
    writeFileSync(join(outDir, "r2-manifest.json"), `${JSON.stringify(r2Manifest, null, 2)}\n`, "utf8")
  }

  const bundleData: ReviewAppBundleData = {
    builtAt: new Date().toISOString(),
    catalog,
    matrix,
    r2Manifest,
    vttByDemoId,
    mediaBasePath: "media"
  }

  const indexHtmlPath = join(outDir, "index.html")
  writeFileSync(indexHtmlPath, renderReviewAppHtml(bundleData), "utf8")

  return {
    outDir,
    indexHtmlPath,
    demoCount: catalog.demos.length,
    copiedMediaFiles,
    flowCount: matrix.flows.length
  }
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
  const outArg = parseFlagValue(argv, "--out")
  const outDir = outArg ? resolve(repoRoot, outArg) : resolve(repoRoot, "demos/out/review-app")
  const catalogArg = parseFlagValue(argv, "--catalog")
  const matrixArg = parseFlagValue(argv, "--matrix")
  const r2Arg = parseFlagValue(argv, "--r2-manifest")

  const result = buildReviewAppBundle({
    repoRoot,
    outDir,
    ...(catalogArg ? { catalogPath: resolve(repoRoot, catalogArg) } : {}),
    ...(matrixArg ? { matrixPath: resolve(repoRoot, matrixArg) } : {}),
    ...(r2Arg ? { r2ManifestPath: resolve(repoRoot, r2Arg) } : {})
  })

  process.stdout.write(
    `[smithers-review-app] built ${result.flowCount} flows, ${result.demoCount} demos (${result.copiedMediaFiles} media files) -> ${result.indexHtmlPath}\n`
  )
}
