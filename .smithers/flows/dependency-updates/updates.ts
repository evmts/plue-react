/**
 * Dependency update engine: discovers outdated packages across npm manifests,
 * Node runtime pins and GitHub Actions, groups compatible updates, separates
 * major/0.x breaking bumps, discovers existing PRs (including Dependabot) per
 * dependency to avoid duplicates, and provides a concrete isolated check+write
 * path for scoped PRs.
 *
 * No blind latest: every candidate is resolved from a public registry with
 * bounded fetch (timeout, retries, no credentials). No laptop state.
 *
 * @since 1.0.0
 */

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

export interface RepoTarget {
  readonly owner: string
  readonly name: string
}

export type ManifestKind = "npm" | "github-actions" | "runtime-pin"

export interface ManifestConfig {
  readonly kind: ManifestKind
  readonly path: string
  readonly only?: ReadonlyArray<string>
  readonly ignore?: ReadonlyArray<string>
  readonly maxBump?: SemverBump
}

export interface UpdateConfig {
  readonly repo: RepoTarget
  readonly manifests: ReadonlyArray<ManifestConfig>
  readonly branchPrefix?: string
  readonly prLabels?: ReadonlyArray<string>
  readonly maxConcurrentUpdates?: number
  readonly maxRetries?: number
  readonly groupPatchMinor?: boolean
}

export const defaultConfig = {
  branchPrefix: "smithers/dependency-updates",
  prLabels: ["dependencies", "automated"] as ReadonlyArray<string>,
  maxConcurrentUpdates: 5,
  maxRetries: 2,
  groupPatchMinor: true
} as const

// ---------------------------------------------------------------------------
// Semver
// ---------------------------------------------------------------------------

export type SemverBump = "patch" | "minor" | "major"

const semverPattern = /^(\d+)\.(\d+)\.(\d+)/

export function parseSemver(v: string): { major: number; minor: number; patch: number } | undefined {
  const clean = v.replace(/^[~^>=<\s]+/, "")
  const m = semverPattern.exec(clean)
  if (!m) return undefined
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) }
}

export function classifyBump(current: string, target: string): SemverBump {
  const c = parseSemver(current)
  const t = parseSemver(target)
  if (!c || !t) return "major"
  if (t.major !== c.major) return "major"
  if (t.minor !== c.minor) return "minor"
  return "patch"
}

export function isBreaking(current: string, target: string): boolean {
  const bump = classifyBump(current, target)
  if (bump === "major") return true
  const c = parseSemver(current)
  if (c && c.major === 0) return bump === "minor"
  return false
}

export function bumpWithinPolicy(bump: SemverBump, maxBump: SemverBump | undefined): boolean {
  if (maxBump === undefined) return true
  const order: Record<SemverBump, number> = { patch: 0, minor: 1, major: 2 }
  return order[bump] <= order[maxBump]
}

const REPO_PATTERN = /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/

const EXACT_OR_SIMPLE_RANGE = /^[~^]?\d+\.\d+\.\d+$/

export function isAcceptableVersionPin(version: string): boolean {
  return EXACT_OR_SIMPLE_RANGE.test(version)
}

// ---------------------------------------------------------------------------
// Update types
// ---------------------------------------------------------------------------

export interface DependencyUpdate {
  readonly packageName: string
  readonly currentVersion: string
  readonly targetVersion: string
  readonly bump: SemverBump
  readonly breaking: boolean
  readonly manifestPath: string
  readonly manifestKind: ManifestKind
}

export interface UpdateGroup {
  readonly id: string
  readonly title: string
  readonly bump: SemverBump
  readonly breaking: boolean
  readonly updates: ReadonlyArray<DependencyUpdate>
}

export type UpdateStatus =
  | "updated"
  | "pr-exists"
  | "skipped"
  | "unsupported"
  | "error"

export interface UpdateResult {
  readonly group: UpdateGroup
  readonly status: UpdateStatus
  readonly detail: string
  readonly prUrl?: string | undefined
}

// ---------------------------------------------------------------------------
// Existing PR discovery (per dependency, not per group)
// ---------------------------------------------------------------------------

export interface ExistingPr {
  readonly number: number
  readonly title: string
  readonly headBranch: string
  readonly state: "open" | "closed" | "merged"
  readonly labels: ReadonlyArray<string>
}

export function dependabotBranchForDep(dep: string): string {
  return `dependabot/npm_and_yarn/${dep.replace(/\//g, "-")}-`
}

export function prCoversDependency(pr: ExistingPr, dep: DependencyUpdate, branchPrefix: string): boolean {
  const exact = `${branchPrefix}/${dep.manifestKind}/${dep.packageName.replace(/\//g, "-")}-${dep.targetVersion}`
  if (pr.headBranch === exact) return true
  const depBranchPrefix = dependabotBranchForDep(dep.packageName)
  if (pr.headBranch.startsWith(depBranchPrefix)) {
    const rest = pr.headBranch.slice(depBranchPrefix.length)
    if (rest === dep.targetVersion) return true
  }
  return false
}

export function prCoversGroup(pr: ExistingPr, group: UpdateGroup, branchPrefix: string): boolean {
  const groupBranch = groupBranchName(branchPrefix, group)
  if (pr.headBranch === groupBranch) return true
  for (const dep of group.updates) {
    if (prCoversDependency(pr, dep, branchPrefix)) return true
  }
  return false
}

export function groupBranchName(prefix: string, group: UpdateGroup): string {
  return `${prefix}/${group.id}`
}

// ---------------------------------------------------------------------------
// Grouping: breaking always isolated, 0.x minor isolated
// ---------------------------------------------------------------------------

export function groupUpdates(
  updates: ReadonlyArray<DependencyUpdate>,
  groupPatchMinor: boolean
): ReadonlyArray<UpdateGroup> {
  const breaking: Array<DependencyUpdate> = []
  const compatible: Array<DependencyUpdate> = []

  for (const u of updates) {
    if (u.breaking) breaking.push(u)
    else compatible.push(u)
  }

  const groups: Array<UpdateGroup> = []

  if (groupPatchMinor && compatible.length > 0) {
    groups.push({
      id: "compatible-updates",
      title: `Update ${compatible.length} compatible dependenc${compatible.length === 1 ? "y" : "ies"}`,
      bump: compatible.some((u) => u.bump === "minor") ? "minor" : "patch",
      breaking: false,
      updates: compatible
    })
  } else {
    for (const u of compatible) {
      groups.push({
        id: `${u.manifestKind}/${u.packageName.replace(/\//g, "-")}-${u.targetVersion}`,
        title: `Update ${u.packageName} to ${u.targetVersion}`,
        bump: u.bump,
        breaking: false,
        updates: [u]
      })
    }
  }

  for (const u of breaking) {
    groups.push({
      id: `breaking/${u.manifestKind}/${u.packageName.replace(/\//g, "-")}-${u.targetVersion}`,
      title: `Update ${u.packageName} to ${u.targetVersion} (breaking)`,
      bump: u.bump,
      breaking: true,
      updates: [u]
    })
  }

  return groups
}

// ---------------------------------------------------------------------------
// Fetch with timeout and bounded retries (no credentials)
// ---------------------------------------------------------------------------

export type FetchFn = (url: string, init?: RequestInit) => Promise<Response>

const FETCH_TIMEOUT_MS = 30_000
const FETCH_MAX_RETRIES = 2

export async function boundedFetch(
  url: string,
  fetchFn: FetchFn,
  retries: number = FETCH_MAX_RETRIES
): Promise<Response> {
  let lastError: unknown
  for (let i = 0; i <= retries; i++) {
    try {
      const resp = await fetchFn(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
      if (resp.ok) return resp
      if (resp.status >= 400 && resp.status < 500) return resp
      lastError = new Error(`HTTP ${resp.status}`)
    } catch (e) {
      lastError = e
    }
    if (i < retries) await new Promise((r) => setTimeout(r, 1000 * (i + 1)))
  }
  throw lastError
}

// ---------------------------------------------------------------------------
// npm registry: stable versions within policy (no prerelease, no downgrade)
// ---------------------------------------------------------------------------

export async function npmLatestStable(
  packageName: string,
  currentVersion: string,
  maxBump: SemverBump | undefined,
  fetchFn: FetchFn
): Promise<string | undefined> {
  const current = parseSemver(currentVersion)
  if (!current) return undefined
  const resp = await boundedFetch(
    `https://registry.npmjs.org/${encodeURIComponent(packageName)}`,
    fetchFn
  )
  if (!resp.ok) throw new Error(`npm registry error for ${packageName}: HTTP ${resp.status}`)
  const data = await resp.json() as { versions?: Record<string, unknown> }
  const versions = data.versions
  if (!versions) throw new Error(`npm registry returned no versions for ${packageName}`)

  let best: { major: number; minor: number; patch: number; raw: string } | undefined
  for (const v of Object.keys(versions)) {
    const p = parseSemver(v)
    if (!p) continue
    if (v.includes("-")) continue
    if (p.major < current.major) continue
    if (p.major === current.major && p.minor < current.minor) continue
    if (p.major === current.major && p.minor === current.minor && p.patch <= current.patch) continue
    const bump = classifyBump(currentVersion, v)
    if (!bumpWithinPolicy(bump, maxBump)) continue
    if (
      !best || p.major > best.major || (p.major === best.major && p.minor > best.minor) ||
      (p.major === best.major && p.minor === best.minor && p.patch > best.patch)
    ) {
      best = { ...p, raw: v }
    }
  }
  return best?.raw
}

// ---------------------------------------------------------------------------
// Node.js runtime version from nodejs.org/dist/index.json
// ---------------------------------------------------------------------------

export async function nodeLatestStable(
  currentVersion: string,
  maxBump: SemverBump | undefined,
  fetchFn: FetchFn
): Promise<string | undefined> {
  const current = parseSemver(currentVersion)
  if (!current) return undefined
  const resp = await boundedFetch("https://nodejs.org/dist/index.json", fetchFn)
  if (!resp.ok) throw new Error(`nodejs.org error: HTTP ${resp.status}`)
  const releases = await resp.json() as ReadonlyArray<{ version: string; lts: string | false }>
  let best: { major: number; minor: number; patch: number; raw: string } | undefined
  for (const r of releases) {
    const v = r.version.replace(/^v/, "")
    const p = parseSemver(v)
    if (!p) continue
    if (p.major < current.major) continue
    if (p.major === current.major && p.minor < current.minor) continue
    if (p.major === current.major && p.minor === current.minor && p.patch <= current.patch) continue
    const bump = classifyBump(currentVersion, v)
    if (!bumpWithinPolicy(bump, maxBump)) continue
    if (
      !best || (p.major === best.major && p.minor === best.minor && p.patch > best.patch) ||
      (p.major === best.major && p.minor > best.minor) || p.major > best.major
    ) {
      best = { ...p, raw: v }
    }
  }
  return best?.raw
}

// ---------------------------------------------------------------------------
// GitHub Actions: report unsupported (parse uses: tags)
// ---------------------------------------------------------------------------

export interface ActionRef {
  readonly action: string
  readonly currentRef: string
}

export function parseActionRefs(yamlContent: string): ReadonlyArray<ActionRef> {
  const refs: Array<ActionRef> = []
  const usesPattern = /uses:\s*['"]?([^@'"]+)@([^'"#\s]+)/g
  let match: RegExpExecArray | null
  while ((match = usesPattern.exec(yamlContent)) !== null) {
    if (match[1] && match[2]) {
      refs.push({ action: match[1], currentRef: match[2] })
    }
  }
  return refs
}

// ---------------------------------------------------------------------------
// Manifest scanning
// ---------------------------------------------------------------------------

export interface ManifestEntry {
  readonly packageName: string
  readonly currentVersion: string
}

export interface ScanResult {
  readonly updates: ReadonlyArray<DependencyUpdate>
  readonly errors: ReadonlyArray<{ manifest: string; error: string }>
  readonly unsupported: ReadonlyArray<{ manifest: string; kind: ManifestKind }>
}

export async function scanManifests(
  manifests: ReadonlyArray<ManifestConfig>,
  readFile: (path: string) => string | undefined,
  fetchFn: FetchFn,
  cloudPreview?: boolean
): Promise<ScanResult> {
  const updates: Array<DependencyUpdate> = []
  const errors: Array<{ manifest: string; error: string }> = []
  const unsupported: Array<{ manifest: string; kind: ManifestKind }> = []

  for (const manifest of manifests) {
    if (manifest.kind === "github-actions") {
      unsupported.push({ manifest: manifest.path, kind: manifest.kind })
      continue
    }

    const content = readFile(manifest.path)
    if (content === undefined) {
      errors.push({ manifest: manifest.path, error: "file not found" })
      continue
    }

    if (manifest.kind === "npm") {
      let pkg: Record<string, unknown>
      try {
        pkg = JSON.parse(content) as Record<string, unknown>
      } catch (e) {
        errors.push({ manifest: manifest.path, error: `parse error: ${e instanceof Error ? e.message : String(e)}` })
        continue
      }
      for (const field of ["dependencies", "devDependencies"] as const) {
        const deps = pkg[field]
        if (!deps || typeof deps !== "object") continue
        for (const [depName, ver] of Object.entries(deps as Record<string, string>)) {
          if (typeof ver !== "string") continue
          if (ver.startsWith("workspace:") || ver.startsWith("link:") || ver.startsWith("file:")) continue
          if (manifest.only && !manifest.only.includes(depName)) continue
          if (manifest.ignore?.includes(depName)) continue
          if (!isAcceptableVersionPin(ver)) {
            errors.push({
              manifest: manifest.path,
              error: `${depName}: unsupported version format "${ver}" (need exact or ^/~ pin)`
            })
            continue
          }
          let target: string | undefined
          try {
            target = await npmLatestStable(depName, ver, manifest.maxBump, fetchFn)
          } catch (e) {
            errors.push({ manifest: manifest.path, error: `${depName}: ${e instanceof Error ? e.message : String(e)}` })
            continue
          }
          if (target && target !== ver) {
            const bump = classifyBump(ver, target)
            updates.push({
              packageName: depName,
              currentVersion: ver,
              targetVersion: target,
              bump,
              breaking: isBreaking(ver, target),
              manifestPath: manifest.path,
              manifestKind: "npm"
            })
          }
        }
      }
    } else if (manifest.kind === "runtime-pin") {
      const version = content.trim()
      if (!parseSemver(version)) {
        errors.push({ manifest: manifest.path, error: `cannot parse version: ${version}` })
        continue
      }
      let target: string | undefined
      try {
        if (cloudPreview) {
          target = await npmLatestStable("node", version, manifest.maxBump, fetchFn)
        } else {
          target = await nodeLatestStable(version, manifest.maxBump, fetchFn)
        }
      } catch (e) {
        errors.push({ manifest: manifest.path, error: `node: ${e instanceof Error ? e.message : String(e)}` })
        continue
      }
      if (target && target !== version) {
        const bump = classifyBump(version, target)
        updates.push({
          packageName: "node",
          currentVersion: version,
          targetVersion: target,
          bump,
          breaking: isBreaking(version, target),
          manifestPath: manifest.path,
          manifestKind: "runtime-pin"
        })
      }
    }
  }

  return { updates, errors, unsupported }
}

// ---------------------------------------------------------------------------
// GitHub PR listing (paginated, capped, fail-closed)
// ---------------------------------------------------------------------------

const PR_PAGE_LIMIT = 5
const PR_PER_PAGE = 100

export async function listOpenPrs(
  repo: RepoTarget,
  fetchFn: FetchFn
): Promise<ReadonlyArray<ExistingPr>> {
  const prs: Array<ExistingPr> = []
  for (let page = 1; page <= PR_PAGE_LIMIT; page++) {
    let resp: Response
    try {
      resp = await boundedFetch(
        `https://api.github.com/repos/${repo.owner}/${repo.name}/pulls?state=open&per_page=${PR_PER_PAGE}&page=${page}`,
        fetchFn
      )
    } catch {
      throw new Error(`Failed to list PRs for ${repo.owner}/${repo.name}: network error`)
    }
    if (!resp.ok) {
      throw new Error(`Failed to list PRs for ${repo.owner}/${repo.name}: HTTP ${resp.status}`)
    }
    const items = await resp.json() as ReadonlyArray<{
      number: number
      title: string
      head: { ref: string }
      state: string
      labels: ReadonlyArray<{ name: string }>
    }>
    for (const item of items) {
      prs.push({
        number: item.number,
        title: item.title,
        headBranch: item.head.ref,
        state: item.state === "open" ? "open" : "closed",
        labels: item.labels.map((l) => l.name)
      })
    }
    if (items.length < PR_PER_PAGE) break
  }
  if (prs.length === PR_PAGE_LIMIT * PR_PER_PAGE) {
    throw new Error(`PR list truncated at ${prs.length} for ${repo.owner}/${repo.name}: may have more open PRs`)
  }
  return prs
}

// ---------------------------------------------------------------------------
// Cloud PR discovery: github.com HTML (registry egress only, no api.github.com)
// ---------------------------------------------------------------------------

export interface CloudPrInfo {
  readonly number: number
  readonly title: string
}

export interface CloudPrDiscoveryResult {
  readonly prs: ReadonlyArray<CloudPrInfo>
  readonly totalCount: number
  readonly complete: boolean
  readonly warning?: string | undefined
}

export async function listOpenPrsFromHtml(
  repo: RepoTarget,
  fetchFn: FetchFn
): Promise<CloudPrDiscoveryResult> {
  let resp: Response
  try {
    resp = await boundedFetch(`https://github.com/${repo.owner}/${repo.name}/pulls`, fetchFn)
  } catch {
    return { prs: [], totalCount: 0, complete: false, warning: "github.com network error" }
  }
  if (!resp.ok) {
    return { prs: [], totalCount: 0, complete: false, warning: `github.com/pulls returned HTTP ${resp.status}` }
  }
  const html = await resp.text()
  const scriptPattern = /<script type="application\/json" data-target="react-app\.embeddedData">([\s\S]*?)<\/script>/
  const match = scriptPattern.exec(html)
  if (!match?.[1]) {
    return { prs: [], totalCount: 0, complete: false, warning: "could not find embedded PR data in HTML" }
  }
  try {
    const data = JSON.parse(match[1]) as Record<string, unknown>
    const payload = data["payload"] as Record<string, unknown> | undefined
    const route = payload?.["repoPullsDashboardContentRoute"] as Record<string, unknown> | undefined
    const results = route?.["results"] as ReadonlyArray<{ title: string; number: number }> | undefined
    const totalCount = typeof route?.["totalCount"] === "number" ? route["totalCount"] : 0
    if (!results) {
      return { prs: [], totalCount: 0, complete: false, warning: "embedded data missing results array" }
    }
    const prs: Array<CloudPrInfo> = results.map((r) => ({ number: r.number, title: r.title }))
    const complete = prs.length >= totalCount
    return {
      prs,
      totalCount,
      complete,
      warning: complete ? undefined : `PR list incomplete: showing ${prs.length} of ${totalCount}`
    }
  } catch {
    return { prs: [], totalCount: 0, complete: false, warning: "failed to parse embedded PR data" }
  }
}

export function prTitleCoversDependency(title: string, dep: DependencyUpdate): boolean {
  const escaped = dep.packageName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const targetEsc = dep.targetVersion.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  if (new RegExp(`^Bump ${escaped} from \\S+ to ${targetEsc}$`).test(title)) return true
  if (dep.manifestKind === "runtime-pin" && new RegExp(`^Update Node\\.js to ${targetEsc}$`).test(title)) return true
  return false
}

// ---------------------------------------------------------------------------
// processGroups: bounded concurrency, clamped retries, dedup per dependency
// ---------------------------------------------------------------------------

export async function processGroups(
  groups: ReadonlyArray<UpdateGroup>,
  config: UpdateConfig,
  existingPrs: ReadonlyArray<ExistingPr>,
  applyGroup: (group: UpdateGroup) => Promise<UpdateResult>
): Promise<ReadonlyArray<UpdateResult>> {
  const prefix = config.branchPrefix ?? defaultConfig.branchPrefix
  const rawConcurrency = config.maxConcurrentUpdates ?? defaultConfig.maxConcurrentUpdates
  const concurrency = Math.min(8, Math.max(1, Number.isFinite(rawConcurrency) ? rawConcurrency : 1))
  const maxRetries = Math.max(0, Math.min(5, config.maxRetries ?? defaultConfig.maxRetries))

  const results: Array<UpdateResult> = []
  const pending = [...groups]
  const inflight: Array<Promise<void>> = []

  const processOne = async (group: UpdateGroup): Promise<void> => {
    const groupBranch = groupBranchName(prefix, group)
    const groupBranchPr = existingPrs.find((pr) => pr.headBranch === groupBranch)
    if (groupBranchPr) {
      results.push({
        group,
        status: "pr-exists",
        detail: `Covered by #${groupBranchPr.number} (${groupBranchPr.headBranch})`
      })
      return
    }
    const coveredNumbers: Array<number> = []
    const uncovered = group.updates.filter((dep) => {
      const covering = existingPrs.find((pr) =>
        prCoversDependency(pr, dep, prefix) || prTitleCoversDependency(pr.title, dep)
      )
      if (covering) {
        coveredNumbers.push(covering.number)
        return false
      }
      return true
    })
    if (uncovered.length === 0) {
      const unique = [...new Set(coveredNumbers)]
      results.push({
        group,
        status: "pr-exists",
        detail: `All dependencies covered by existing PRs (${unique.map((n) => `#${n}`).join(", ")})`
      })
      return
    }
    if (uncovered.length < group.updates.length) {
      const unique = [...new Set(coveredNumbers)]
      const covered = group.updates.filter((dep) => !uncovered.includes(dep))
      results.push({
        group: { ...group, updates: covered },
        status: "pr-exists",
        detail: `${covered.length} dep(s) covered by existing PRs (${unique.map((n) => `#${n}`).join(", ")})`
      })
    }

    const effectiveGroup: UpdateGroup = uncovered.length === group.updates.length
      ? group
      : {
        ...group,
        updates: uncovered,
        title: `Update ${uncovered.length} remaining dependenc${uncovered.length === 1 ? "y" : "ies"}`
      }

    let lastError = ""
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const result = await applyGroup(effectiveGroup)
        results.push(result)
        return
      } catch (e) {
        lastError = e instanceof Error ? e.message : String(e)
      }
    }
    results.push({
      group: effectiveGroup,
      status: "error",
      detail: `Failed after ${maxRetries + 1} attempts: ${lastError}`
    })
  }

  const drain = async () => {
    while (pending.length > 0 || inflight.length > 0) {
      while (inflight.length < concurrency && pending.length > 0) {
        const group = pending.shift()!
        const p = processOne(group).then(() => {
          inflight.splice(inflight.indexOf(p), 1)
        })
        inflight.push(p)
      }
      if (inflight.length > 0) await Promise.race(inflight)
    }
  }

  await drain()
  return results
}

// ---------------------------------------------------------------------------
// Isolated check + scoped PR write path (concrete implementation)
// ---------------------------------------------------------------------------

export interface WriteAuthorization {
  readonly repo: RepoTarget
  readonly baseSha: string
  readonly baseBranch: string
  readonly token: string
  readonly labels: ReadonlyArray<string>
}

export interface ContainerRunner {
  runFromArchive(opts: {
    readonly archive: Uint8Array
    readonly command: string
    readonly timeoutMs: number
    readonly extraFiles?: ReadonlyArray<{ readonly path: string; readonly contentBase64: string }>
  }): Promise<{ readonly exitCode: number; readonly output: string }>
}

export interface GitWriteAdapter {
  getArchive(auth: WriteAuthorization): Promise<Uint8Array>
  branchExists(auth: WriteAuthorization, branch: string): Promise<boolean>
  publishFiles(auth: WriteAuthorization, opts: {
    readonly branch: string
    readonly title: string
    readonly body: string
    readonly files: ReadonlyArray<{ readonly path: string; readonly content: string }>
  }): Promise<{ readonly number: number; readonly url: string }>
}

export function rewriteManifest(
  content: string,
  updates: ReadonlyArray<DependencyUpdate>
): string {
  const pkg = JSON.parse(content) as Record<string, unknown>
  const updateMap = new Map(updates.map((u) => [u.packageName, u]))
  for (const field of ["dependencies", "devDependencies"] as const) {
    const deps = pkg[field]
    if (!deps || typeof deps !== "object") continue
    const record = deps as Record<string, string>
    for (const [name, ver] of Object.entries(record)) {
      const u = updateMap.get(name)
      if (u && ver === u.currentVersion) {
        record[name] = u.targetVersion
      }
    }
  }
  const indent = content.match(/^(\s+)/m)?.[1] ?? "  "
  return JSON.stringify(pkg, null, indent) + "\n"
}

const BASELINE_CMD = "npm ci --ignore-scripts && npm run lint && npm test && npm run smoke"
const CHECK_TIMEOUT_MS = 300_000
const SHA_HEX_40 = /^[0-9a-f]{40}$/
const SAFE_BRANCH = /^[a-zA-Z0-9_./-]+$/

function toBase64(str: string): string {
  return Buffer.from(str, "utf-8").toString("base64")
}

export async function applyGroupWithChecks(
  group: UpdateGroup,
  config: UpdateConfig,
  auth: WriteAuthorization,
  runner: ContainerRunner,
  gitAdapter: GitWriteAdapter,
  downstreamCheck?: DownstreamCheckSeam
): Promise<UpdateResult> {
  for (const u of group.updates) {
    if (u.manifestKind !== "npm") {
      return { group, status: "error", detail: `Write path only supports npm manifests, got ${u.manifestKind}` }
    }
    if (u.manifestPath !== "package.json") {
      return { group, status: "error", detail: `Write path only supports root package.json, got ${u.manifestPath}` }
    }
  }

  if (auth.repo.owner !== config.repo.owner || auth.repo.name !== config.repo.name) {
    return { group, status: "error", detail: "Authorization repo does not match config repo" }
  }
  if (!SHA_HEX_40.test(auth.baseSha)) {
    return { group, status: "error", detail: "Invalid baseSha: must be 40 hex characters" }
  }
  if (!auth.token) {
    return { group, status: "error", detail: "Missing token in write authorization" }
  }
  if (!REPO_PATTERN.test(`${auth.repo.owner}/${auth.repo.name}`)) {
    return { group, status: "error", detail: "Invalid repo owner/name" }
  }

  const prefix = config.branchPrefix ?? defaultConfig.branchPrefix
  const branch = groupBranchName(prefix, group)
  if (!SAFE_BRANCH.test(branch)) {
    return { group, status: "error", detail: "Unsafe branch name" }
  }

  const exists = await gitAdapter.branchExists(auth, branch)
  if (exists) {
    return { group, status: "skipped", detail: `Branch ${branch} already exists (orphan branch; needs reconciliation)` }
  }

  const archive = await gitAdapter.getArchive(auth)

  const baseline = await runner.runFromArchive({
    archive,
    command: BASELINE_CMD,
    timeoutMs: CHECK_TIMEOUT_MS
  })
  if (baseline.exitCode !== 0) {
    return { group, status: "error", detail: "Baseline checks failed: will not publish on broken base" }
  }

  const catResult = await runner.runFromArchive({
    archive,
    command: "cat package.json",
    timeoutMs: 30_000
  })
  if (catResult.exitCode !== 0) {
    return { group, status: "error", detail: "Cannot read package.json from archive" }
  }
  const original = catResult.output.trimEnd()
  const rewritten = rewriteManifest(original, group.updates)
  const originalParsed = JSON.stringify(JSON.parse(original))
  const rewrittenParsed = JSON.stringify(JSON.parse(rewritten))
  if (originalParsed === rewrittenParsed) {
    return { group, status: "skipped", detail: "No manifest changes after rewrite" }
  }
  const updatedFiles = [{ path: "package.json", content: rewritten }]

  const extraFiles = updatedFiles.map((f) => ({
    path: f.path,
    contentBase64: toBase64(f.content)
  }))

  const lockRegen = await runner.runFromArchive({
    archive,
    command: "npm install --package-lock-only --ignore-scripts >/dev/null && cat package-lock.json",
    timeoutMs: CHECK_TIMEOUT_MS,
    extraFiles
  })
  if (lockRegen.exitCode !== 0) {
    return { group, status: "error", detail: "Lockfile regeneration failed" }
  }
  let lockContent: string
  try {
    JSON.parse(lockRegen.output)
    lockContent = lockRegen.output
  } catch {
    return { group, status: "error", detail: "Lock file output is not valid JSON" }
  }
  const allFiles = [...updatedFiles, { path: "package-lock.json", content: lockContent }]
  const allExtraFiles = allFiles.map((f) => ({
    path: f.path,
    contentBase64: toBase64(f.content)
  }))

  const candidate = await runner.runFromArchive({
    archive,
    command: BASELINE_CMD,
    timeoutMs: CHECK_TIMEOUT_MS,
    extraFiles: allExtraFiles
  })
  if (candidate.exitCode !== 0) {
    return { group, status: "error", detail: "Candidate checks failed: updated code does not pass" }
  }

  if (downstreamCheck) {
    for (const u of group.updates) {
      const downstream = await downstreamCheck.check({
        packageName: u.packageName,
        fromVersion: u.currentVersion,
        toVersion: u.targetVersion,
        repo: config.repo
      })
      if (!downstream.compatible) {
        return { group, status: "error", detail: `Downstream incompatible for ${u.packageName}: ${downstream.detail}` }
      }
    }
  }

  const pr = await gitAdapter.publishFiles(auth, {
    branch,
    title: group.title,
    body: formatPrBody(group, auth.baseSha),
    files: allFiles
  })

  return { group, status: "updated", detail: `Opened #${pr.number}`, prUrl: pr.url }
}

function formatPrBody(group: UpdateGroup, baseSha: string): string {
  const lines = [
    `## ${group.title}`,
    "",
    "| Package | From | To | Bump | Breaking |",
    "| --- | --- | --- | --- | --- |"
  ]
  for (const u of group.updates) {
    lines.push(
      `| ${u.packageName} | ${u.currentVersion} | ${u.targetVersion} | ${u.bump} | ${u.breaking ? "yes" : "no"} |`
    )
  }
  lines.push("", `Base: \`${baseSha}\``, "", "_Automated by Smithers dependency-updates. No auto-merge._")
  return lines.join("\n")
}

// ---------------------------------------------------------------------------
// Downstream check interface (invoked by write path, implemented elsewhere)
// ---------------------------------------------------------------------------

export interface DownstreamCheckRequest {
  readonly packageName: string
  readonly fromVersion: string
  readonly toVersion: string
  readonly repo: RepoTarget
}

export interface DownstreamCheckResult {
  readonly compatible: boolean
  readonly consumers: ReadonlyArray<string>
  readonly detail: string
}

export interface DownstreamCheckSeam {
  check(request: DownstreamCheckRequest): Promise<DownstreamCheckResult>
}

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

export function summarizeResults(results: ReadonlyArray<UpdateResult>): {
  updated: number
  prExists: number
  skipped: number
  unsupported: number
  errors: number
} {
  let updated = 0, prExists = 0, skipped = 0, unsupported = 0, errors = 0
  for (const r of results) {
    switch (r.status) {
      case "updated":
        updated++
        break
      case "pr-exists":
        prExists++
        break
      case "skipped":
        skipped++
        break
      case "unsupported":
        unsupported++
        break
      case "error":
        errors++
        break
    }
  }
  return { updated, prExists, skipped, unsupported, errors }
}
