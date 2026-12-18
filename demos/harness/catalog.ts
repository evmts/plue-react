import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import type { DemoAdapter, DemoCatalog, DemoCategory, DemoManifest } from "./schema.ts"

const resolveRepoRoot = (): string => resolve(import.meta.dirname, "../..")

const readGitSha = (repoRoot: string): string => {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim()
  } catch {
    return "unknown"
  }
}

const parseRequestedIds = (argv: ReadonlyArray<string>): ReadonlyArray<string> | undefined => {
  const idx = argv.indexOf("--demos")
  const raw = idx >= 0 ? argv[idx + 1] : undefined
  if (!raw || raw.trim().length === 0) return undefined
  return raw.split(",").map((item) => item.trim()).filter((item) => item.length > 0)
}

/**
 * Compiles one or more per-demo `manifest.json` files into a single
 * `catalog.json` document consumed by the Company Brain Release Review App.
 *
 * @since 1.0.0
 */
export const buildDemoCatalog = (manifests: ReadonlyArray<DemoManifest>, gitSha: string): DemoCatalog => {
  const sorted = [...manifests].sort((left, right) => left.id.localeCompare(right.id))
  const byCategory: Record<DemoCategory, number> = {
    funnel: 0,
    "code-walkthrough": 0,
    cli: 0,
    ui: 0,
    api: 0
  }
  const byAdapter: Record<DemoAdapter, number> = {
    vhs: 0,
    ui: 0,
    api: 0,
    "code-walkthrough": 0
  }
  for (const manifest of sorted) {
    byCategory[manifest.category] += 1
    byAdapter[manifest.adapter] += 1
  }
  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    gitSha,
    totalDemos: sorted.length,
    byCategory,
    byAdapter,
    demos: sorted
  }
}

const isEntrypoint = process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename)

if (isEntrypoint) {
  const repoRoot = resolveRepoRoot()
  const outRoot = resolve(repoRoot, "demos/out")
  mkdirSync(outRoot, { recursive: true })
  const requested = parseRequestedIds(process.argv.slice(2))

  const demoIds = requested ?? readdirSync(outRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(outRoot, entry.name, "manifest.json")))
    .map((entry) => entry.name)
    .sort()

  const manifests: Array<DemoManifest> = demoIds.map((id) => {
    const manifestPath = join(outRoot, id, "manifest.json")
    if (!existsSync(manifestPath)) {
      throw new Error(`Missing demo manifest: ${manifestPath}`)
    }
    return JSON.parse(readFileSync(manifestPath, "utf8")) as DemoManifest
  })

  const catalog = buildDemoCatalog(manifests, readGitSha(repoRoot))
  const catalogPath = join(outRoot, "catalog.json")
  writeFileSync(catalogPath, `${JSON.stringify(catalog, null, 2)}\n`, "utf8")
  process.stdout.write(`[smithers-demo] wrote catalog (${catalog.totalDemos} demos) -> demos/out/catalog.json\n`)
}
