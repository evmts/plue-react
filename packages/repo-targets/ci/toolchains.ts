/**
 * Target-derived CI tool provisioning for this repository.
 *
 * Each CI job or package shard declares the target steps it runs. This module
 * resolves those patterns and their transitive dependency closure against
 * `.smithers/target-index.json` and emits only the `CiToolchain.Needs(...)`
 * tools the selected targets actually require.
 *
 * Fail-closed policy: whenever evidence is missing, unrecognized, or
 * incomplete (empty steps, unsupported verb or label pattern, unmatched
 * pattern, missing transitive dependency, unknown rule, or an unaudited
 * executable target), resolution merges the full conservative toolchain so a
 * required tool is never silently skipped.
 */
import * as CiToolchain from "@smthrs/targets/CiToolchain"
import inventory from "../../../.smithers/target-index.json" with { type: "json" }
import {
  APT_ORDER,
  type AptPackage,
  AUDITED_PACKAGE_PROFILES,
  AUDITED_TARGET_PROFILES,
  CONSERVATIVE_CAPABILITIES,
  type PartialToolCapabilities,
  PLAYWRIGHT_ORDER,
  type PlaywrightBrowser,
  type ToolCapabilities
} from "./toolchain-catalog.ts"

export {
  type AptPackage,
  CONSERVATIVE_CAPABILITIES,
  type PartialToolCapabilities,
  type PlaywrightBrowser,
  type ToolCapabilities
} from "./toolchain-catalog.ts"

export interface TargetIndexInput {
  readonly kind: string
  readonly path?: string | undefined
  readonly pattern?: string | undefined
}

export interface TargetIndexRow {
  readonly label: string
  readonly package: string
  readonly name: string
  readonly rule: string
  readonly kinds: ReadonlyArray<string>
  readonly exclusive?: boolean | undefined
  readonly inputs?: ReadonlyArray<TargetIndexInput> | undefined
  readonly dependencies?: ReadonlyArray<string> | undefined
}

export interface ToolchainStep {
  readonly verb: { readonly name: string }
  readonly pattern: string
  readonly additionalPatterns?: ReadonlyArray<string> | undefined
}

export interface ToolchainCatalog {
  readonly node: CiToolchain.RuntimeSetup
  readonly bun: CiToolchain.RuntimeSetup
  readonly jj: CiToolchain.JjSetup
  readonly ripgrep: CiToolchain.RipgrepSetup
  readonly go: CiToolchain.GoSetup
  readonly zig: CiToolchain.ZigSetup
  readonly foundry: CiToolchain.FoundrySetup
  readonly postgres: CiToolchain.PostgresSetup
  readonly docker: CiToolchain.DockerSetup
  readonly nativeFilesystem: ReadonlyArray<CiToolchain.CargoBinary>
  readonly playwrightCwd: string
}

export interface ResolveToolchainOptions {
  readonly rows?: ReadonlyArray<TargetIndexRow> | undefined
  /** The job runner itself needs native checkout export, independently of the selected targets. */
  readonly requireNativeFilesystem?: boolean | undefined
  readonly linuxConfinement?: boolean | undefined
  readonly omitApt?: ReadonlyArray<AptPackage> | undefined
}

export interface DeriveToolchainOptions extends ResolveToolchainOptions {
  readonly rustCache?: boolean | undefined
  readonly workflowLint?: CiToolchain.WorkflowLint | undefined
  readonly artifacts?: CiToolchain.ArtifactUpload | undefined
}

export interface ToolchainResolution {
  readonly capabilities: ToolCapabilities
  readonly selectedLabels: ReadonlyArray<string>
  readonly closedLabels: ReadonlyArray<string>
  readonly fallbackReasons: ReadonlyArray<string>
}

const VERB_KINDS: Readonly<Record<string, ReadonlySet<string>>> = {
  build: new Set(["build"]),
  test: new Set(["test"]),
  lint: new Set(["lint"]),
  docs: new Set(["docs"]),
  review: new Set(["review"]),
  ci: new Set(["build", "test", "lint", "docs"])
}

const STRUCTURAL_RULES = new Set([
  "Agent.Diff",
  "DepsLint",
  "DocsParity",
  "Dprint",
  "Environment.Toolchain",
  "EsLint",
  "FactoryProjection",
  "Filegroup",
  "Generate",
  "GithubCiGen",
  "Install",
  "JevLint",
  "LlmLint",
  "Lockfile",
  "Markdown.CodeBlocks",
  "NewPackage",
  "TargetIndex",
  "TsBuild",
  "Tsconfig",
  "Typecheck"
])

const CARGO_RULES = new Set(["Cargo.Clippy", "Cargo.Fmt", "Cargo.Test"])

const DOCKER_SERVICE_RULES = new Set(["Docker.Service"])

const EXECUTABLE_RULES = new Set([
  "BunSuite",
  "NodeBench",
  "NodeBinary",
  "NodeTest",
  "Shell.Build",
  "Shell.Diff",
  "Shell.Run",
  "Shell.Test",
  "Suite",
  "ToolBuild",
  "ToolRun",
  "Vitest",
  "VitestBench"
])

type ParsedPattern =
  | { readonly kind: "exact"; readonly label: string }
  | { readonly kind: "package-all"; readonly pkg: string }
  | { readonly kind: "recursive-all"; readonly prefix: string }
  | { readonly kind: "recursive-target"; readonly prefix: string; readonly target: string }

interface MutableCapabilities {
  bun: boolean
  nativeFilesystem: boolean
  jj: boolean
  ripgrep: boolean
  go: boolean
  zig: boolean
  foundry: boolean
  postgres: boolean
  docker: boolean
  rust: boolean
  readonly playwright: Set<PlaywrightBrowser>
  readonly apt: Set<AptPackage>
}

const emptyState = (): MutableCapabilities => ({
  bun: false,
  nativeFilesystem: false,
  jj: false,
  ripgrep: false,
  go: false,
  zig: false,
  foundry: false,
  postgres: false,
  docker: false,
  rust: false,
  playwright: new Set(),
  apt: new Set()
})

const parsePattern = (raw: string): ParsedPattern | null => {
  if (!raw.startsWith("//") || /\s/.test(raw)) return null
  const body = raw.slice(2)
  const colon = body.indexOf(":")
  if (colon !== -1) {
    const pkgPart = body.slice(0, colon)
    const targetPart = body.slice(colon + 1)
    if (targetPart.length === 0 || targetPart.includes(":")) return null
    if (pkgPart === "...") {
      return targetPart === "*" ? null : { kind: "recursive-target", prefix: "", target: targetPart }
    }
    if (pkgPart.endsWith("/...")) {
      const prefix = pkgPart.slice(0, -4)
      if (prefix.length === 0 || prefix.includes("...") || targetPart === "*") return null
      return { kind: "recursive-target", prefix, target: targetPart }
    }
    if (pkgPart.includes("...")) return null
    return targetPart === "*" ? { kind: "package-all", pkg: pkgPart } : { kind: "exact", label: raw }
  }
  if (body === "...") return { kind: "recursive-all", prefix: "" }
  if (body.endsWith("/...")) {
    const prefix = body.slice(0, -4)
    return prefix.length === 0 || prefix.includes("...") ? null : { kind: "recursive-all", prefix }
  }
  return body.length === 0 || body.includes("...") ? null : { kind: "package-all", pkg: body }
}

const packageMatchesPrefix = (pkg: string, prefix: string): boolean =>
  prefix === "" || pkg === prefix || pkg.startsWith(`${prefix}/`)

const matchesPattern = (parsed: ParsedPattern, row: TargetIndexRow, kinds: ReadonlySet<string>): boolean => {
  if (!row.kinds.some((kind) => kinds.has(kind))) return false
  switch (parsed.kind) {
    case "exact":
      return row.label === parsed.label
    case "package-all":
      return row.exclusive !== true && row.package === parsed.pkg
    case "recursive-all":
      return row.exclusive !== true && packageMatchesPrefix(row.package, parsed.prefix)
    case "recursive-target":
      return row.name === parsed.target && packageMatchesPrefix(row.package, parsed.prefix)
  }
}

const inspectInputs = (inputs: ReadonlyArray<TargetIndexInput>, state: MutableCapabilities): void => {
  for (const input of inputs) {
    const value = input.path ?? input.pattern
    if (value === undefined) continue
    if (value.endsWith("/test-matrix.mjs")) state.postgres = true
    if (value.endsWith("/build-observe.mjs") || value.endsWith("/fetch-zig.mjs") || value.includes("/closure-zig/")) {
      state.zig = true
    }
    if (value.endsWith("/vitest.browser.config.ts") || /\.browser\.test\.[cm]?[jt]sx?$/.test(value)) {
      state.playwright.add("chromium")
    }
    if (value.endsWith("/run-bun-tests.mjs") || value.startsWith("packages/repo-targets/bun-coverage/")) {
      state.bun = true
    }
  }
}

const applyProfile = (profile: PartialToolCapabilities, state: MutableCapabilities): void => {
  if (profile.bun) state.bun = true
  if (profile.nativeFilesystem) state.nativeFilesystem = true
  if (profile.jj) state.jj = true
  if (profile.ripgrep) state.ripgrep = true
  if (profile.go) state.go = true
  if (profile.zig) state.zig = true
  if (profile.foundry) state.foundry = true
  if (profile.postgres) state.postgres = true
  if (profile.docker) state.docker = true
  if (profile.rust) state.rust = true
  if (profile.playwright !== undefined) {
    for (const browser of profile.playwright) state.playwright.add(browser)
  }
  if (profile.apt !== undefined) {
    for (const pkg of profile.apt) state.apt.add(pkg)
  }
}

/**
 * Resolves a job's target steps against the target index (including transitive
 * dependencies) into deterministic tool capabilities plus any fallback reasons.
 */
export const resolveToolchainRequirements = (
  steps: ReadonlyArray<ToolchainStep>,
  options: ResolveToolchainOptions = {}
): ToolchainResolution => {
  const rows = options.rows ?? (inventory as ReadonlyArray<TargetIndexRow>)
  const linuxConfinement = options.linuxConfinement ?? true
  const byLabel = new Map<string, TargetIndexRow>(rows.map((row) => [row.label, row]))
  const selected = new Set<string>()
  const fallbackReasons = new Set<string>()

  if (steps.length === 0) fallbackReasons.add("empty_steps")

  for (const step of steps) {
    const kinds = VERB_KINDS[step.verb.name]
    if (kinds === undefined) {
      fallbackReasons.add(`unsupported_verb:${step.verb.name}`)
      continue
    }
    const patterns = [step.pattern, ...(step.additionalPatterns ?? [])]
    for (const pattern of patterns) {
      const parsed = parsePattern(pattern)
      if (parsed === null) {
        fallbackReasons.add(`unsupported_pattern:${pattern}`)
        continue
      }
      const matched = rows.filter((row) => matchesPattern(parsed, row, kinds))
      if (matched.length === 0) {
        fallbackReasons.add(`unmatched_pattern:${pattern}`)
        continue
      }
      for (const row of matched) selected.add(row.label)
    }
  }

  const closed = new Set<string>(selected)
  const queue = [...selected].sort()
  for (let index = 0; index < queue.length; index += 1) {
    const current = byLabel.get(queue[index]!)!
    for (const dep of current.dependencies ?? []) {
      if (!byLabel.has(dep)) {
        fallbackReasons.add(`missing_dependency:${dep}`)
        continue
      }
      if (!closed.has(dep)) {
        closed.add(dep)
        queue.push(dep)
      }
    }
  }

  const state = emptyState()
  for (const label of [...closed].sort()) {
    const row = byLabel.get(label)!
    if (CARGO_RULES.has(row.rule)) {
      state.rust = true
    } else if (DOCKER_SERVICE_RULES.has(row.rule)) {
      state.docker = true
    } else if (STRUCTURAL_RULES.has(row.rule)) {
      continue
    } else if (EXECUTABLE_RULES.has(row.rule)) {
      if (row.rule === "BunSuite" || row.name === "bunTest") state.bun = true
      inspectInputs(row.inputs ?? [], state)
      const profile = AUDITED_TARGET_PROFILES[row.label] ?? AUDITED_PACKAGE_PROFILES[row.package]
      if (profile === undefined) fallbackReasons.add(`uncatalogued_target:${row.label}`)
      else applyProfile(profile, state)
    } else {
      fallbackReasons.add(`unknown_rule:${row.rule}:${row.label}`)
    }
  }

  if (fallbackReasons.size > 0) applyProfile(CONSERVATIVE_CAPABILITIES, state)
  if (linuxConfinement) {
    state.apt.add("bubblewrap")
    state.apt.add("strace")
  }
  for (const omitted of options.omitApt ?? []) state.apt.delete(omitted)

  return {
    capabilities: {
      bun: state.bun,
      nativeFilesystem: options.requireNativeFilesystem === true || state.nativeFilesystem,
      jj: state.jj,
      ripgrep: state.ripgrep,
      go: state.go,
      zig: state.zig,
      foundry: state.foundry,
      postgres: state.postgres,
      docker: state.docker,
      rust: state.rust,
      playwright: PLAYWRIGHT_ORDER.filter((browser) => state.playwright.has(browser)),
      apt: APT_ORDER.filter((pkg) => state.apt.has(pkg))
    },
    selectedLabels: [...selected].sort(),
    closedLabels: [...closed].sort(),
    fallbackReasons: [...fallbackReasons].sort()
  }
}

/**
 * Converts resolved capabilities into a `CiToolchain.Toolchain` declaration
 * using the repository's pinned tool catalog.
 */
export const buildCiToolchain = (
  capabilities: ToolCapabilities,
  tools: ToolchainCatalog,
  options: Pick<DeriveToolchainOptions, "rustCache" | "workflowLint" | "artifacts"> = {}
): CiToolchain.Toolchain => {
  const [firstBrowser, ...restBrowsers] = capabilities.playwright
  const rust = capabilities.rust && !capabilities.nativeFilesystem
    ? CiToolchain.Rust(options.rustCache === false ? { cache: false } : {})
    : undefined
  return CiToolchain.Needs({
    runtimes: capabilities.bun ? [tools.node, tools.bun] : [tools.node],
    rust,
    cargoBinaries: capabilities.nativeFilesystem ? tools.nativeFilesystem : undefined,
    jj: capabilities.jj ? tools.jj : undefined,
    ripgrep: capabilities.ripgrep ? tools.ripgrep : undefined,
    apt: capabilities.apt.length > 0 ? CiToolchain.Apt({ packages: capabilities.apt }) : undefined,
    playwright: firstBrowser === undefined
      ? undefined
      : CiToolchain.Playwright({ cwd: tools.playwrightCwd, browsers: [firstBrowser, ...restBrowsers] }),
    go: capabilities.go ? tools.go : undefined,
    zig: capabilities.zig ? tools.zig : undefined,
    foundry: capabilities.foundry ? tools.foundry : undefined,
    postgres: capabilities.postgres ? tools.postgres : undefined,
    docker: capabilities.docker ? tools.docker : undefined,
    workflowLint: options.workflowLint,
    artifacts: options.artifacts
  })
}

/**
 * Derives a `CiToolchain.Toolchain` directly from a CI job's target steps.
 */
export const deriveJobToolchain = (
  steps: ReadonlyArray<ToolchainStep>,
  tools: ToolchainCatalog,
  options: DeriveToolchainOptions = {}
): CiToolchain.Toolchain => buildCiToolchain(resolveToolchainRequirements(steps, options).capabilities, tools, options)
