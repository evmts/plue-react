import { Smithers } from "@smthrs/targets"

/**
 * Package-scoped glob declaration so cross-package feature dependencies stay
 * anchored inside the feature's owning package (matching Smithers' workspace
 * package boundary rules).
 *
 * @since 1.0.0
 */
export interface PackageScopedFeatureGlob {
  readonly cwd: string
  readonly globs: ReadonlyArray<string>
  readonly exclude?: ReadonlyArray<string>
}

/**
 * Accepted granular feature source inputs for {@link SmithersDemo}.
 *
 * - A repo-relative file path string (e.g. `"packages/ci/bin/smithers-ci.mjs"`)
 *   is lowered to `Smithers.file("//...")`.
 * - A {@link PackageScopedFeatureGlob} is lowered to a package-scoped
 *   `Smithers.Filegroup({ cwd, srcs: [...] })`.
 * - Any existing `Smithers.File` / `Smithers.Glob` / `Smithers.Filegroup` /
 *   build target can also be passed directly.
 *
 * @since 1.0.0
 */
export type FeatureSourceInput =
  | string
  | PackageScopedFeatureGlob
  | ReturnType<typeof Smithers.file>
  | ReturnType<typeof Smithers.glob>
  | ReturnType<typeof Smithers.Filegroup>

/**
 * Options for declaring one dependency-tracked, automatically re-recorded
 * narrated demo target in `demos/PACKAGE.ts`.
 *
 * @since 1.0.0
 */
export interface SmithersDemoOptions {
  /** Kebab-case demo id matching `demos/features/<id>/demo.json`. */
  readonly id: string
  /** Human-readable target summary shown in `smthrs` plans. */
  readonly summary: string
  /** Exact granular feature source files/globs that invalidate this demo. */
  readonly featureSrcs: ReadonlyArray<FeatureSourceInput>
  /** Optional build targets that must be built before recording this demo. */
  readonly featureDeps?: ReadonlyArray<ReturnType<typeof Smithers.Shell.Build>>
  /** Optional extra demo-local inputs beyond `features/<id>/**`. */
  readonly extraDemoFiles?: ReadonlyArray<FeatureSourceInput>
  /** Execution timeout (default `"5m"`). */
  readonly timeout?: string
  /**
   * Keeps heavy video rendering out of wildcard `smthrs ci "//..."` runs
   * while remaining directly addressable via `smthrs build //demos:<id>`
   * and `smthrs build //demos:catalog`. Defaults to `true`.
   */
  readonly exclusive?: boolean
}

const isPackageScopedGlob = (input: FeatureSourceInput): input is PackageScopedFeatureGlob =>
  typeof input === "object" && input !== null && "cwd" in input && "globs" in input

/**
 * Lowers a {@link FeatureSourceInput} into a Smithers target input node.
 *
 * @since 1.0.0
 */
export const resolveFeatureInput = (input: FeatureSourceInput) => {
  if (typeof input === "string") {
    const normalized = input.startsWith("//") ? input : `//${input.replace(/^\.\//, "")}`
    return Smithers.file(normalized)
  }
  if (isPackageScopedGlob(input)) {
    return Smithers.Filegroup({
      cwd: input.cwd,
      srcs: input.globs.map((pattern) =>
        input.exclude !== undefined && input.exclude.length > 0
          ? Smithers.glob(pattern, { exclude: [...input.exclude] })
          : Smithers.glob(pattern)
      )
    })
  }
  return input
}

/**
 * Shared harness sources hashed into every demo target so improvements to
 * recording, TTS, captioning, or code-walkthrough rendering automatically
 * re-record affected demos.
 *
 * @since 1.0.0
 */
export const demoHarnessSources = Smithers.Filegroup({
  cwd: "demos",
  srcs: [Smithers.glob("harness/**/*.ts")]
})

/**
 * Computes the canonical output file paths (relative to `demos/`) produced
 * by a {@link SmithersDemo} target.
 *
 * @since 1.0.0
 */
export const demoOutputFiles = (id: string): ReadonlyArray<string> => [
  `out/${id}/${id}.mp4`,
  `out/${id}/${id}.gif`,
  `out/${id}/${id}.vtt`,
  `out/${id}/${id}.poster.png`,
  `out/${id}/manifest.json`
]

const defaultDemoEnv = {
  DEMO_TTS_CACHE_DIR: "{smthrs:cache-directory}/tools/demo-tts",
  PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
} as const

/**
 * Declares a cached, dependency-tracked narrated feature demo target.
 *
 * - Editing an unrelated file in the monorepo produces a **100% cache hit**.
 * - Editing ANY declared file in `featureSrcs` (or the demo's own tape,
 *   walkthrough, narration, or harness) automatically invalidates and
 *   re-records ONLY this demo.
 *
 * @since 1.0.0
 */
export const SmithersDemo = (options: SmithersDemoOptions) => {
  const demoDirFiles = Smithers.Filegroup({
    cwd: "demos",
    srcs: [Smithers.glob(`features/${options.id}/**`)]
  })
  const featureInputs = options.featureSrcs.map(resolveFeatureInput)
  const extraInputs = (options.extraDemoFiles ?? []).map(resolveFeatureInput)
  const depTargets = options.featureDeps ?? []

  return Smithers.Shell.Build({
    summary: options.summary,
    shell: `node --experimental-strip-types demos/harness/record.ts --demo ${options.id}`,
    data: [demoHarnessSources, demoDirFiles, ...featureInputs, ...extraInputs, ...depTargets],
    outFiles: [...demoOutputFiles(options.id)],
    env: defaultDemoEnv,
    inheritEnv: ["OPENAI_API_KEY", "DEMO_TTS_PROVIDER", "DEMO_TTS_VOICE", "DEMO_TTS_MODEL"],
    sandbox: "none",
    timeout: options.timeout ?? "5m",
    exclusive: options.exclusive ?? true
  })
}

/**
 * Declares the catalog aggregator target that compiles every demo's
 * `manifest.json` into `demos/out/catalog.json` for the Company Brain
 * Release Review App.
 *
 * @since 1.0.0
 */
export const SmithersDemoCatalog = (options: {
  readonly demos: ReadonlyArray<{
    readonly id: string
    readonly target: ReturnType<typeof Smithers.Shell.Build>
  }>
  readonly exclusive?: boolean
}) => {
  const ids = options.demos.map((entry) => entry.id).join(",")
  return Smithers.Shell.Build({
    summary: "Compile all demo manifests into demos/out/catalog.json for the Company Brain Release Review App.",
    shell: `node --experimental-strip-types demos/harness/catalog.ts --demos ${ids}`,
    data: [demoHarnessSources, ...options.demos.map((entry) => entry.target)],
    outFiles: ["out/catalog.json"],
    sandbox: "none",
    timeout: "1m",
    exclusive: options.exclusive ?? true
  })
}

/**
 * Shared Review App sources hashed into `//demos:reviewApp`.
 *
 * @since 1.0.0
 */
export const reviewAppSources = Smithers.Filegroup({
  cwd: "demos",
  srcs: [Smithers.glob("review-app/**/*.ts")]
})

/**
 * Declares the 6-Pillar Verification Matrix generator target
 * (`//demos:verificationMatrix`), emitting `demos/verification-matrix.json`.
 *
 * @since 1.0.0
 */
export const SmithersVerificationMatrix = (options?: {
  readonly catalog?: ReturnType<typeof Smithers.Shell.Build>
  readonly exclusive?: boolean
}) => {
  const extraDeps = options?.catalog ? [options.catalog] : []
  return Smithers.Shell.Build({
    summary:
      "Generate 6-pillar (A-F) verification matrix and 18-repo benchmark summary into demos/verification-matrix.json.",
    shell: "node --experimental-strip-types demos/harness/verification-matrix.ts --out demos/verification-matrix.json",
    data: [
      demoHarnessSources,
      Smithers.file("//packages/ci/benchmarks/predictive-repos.json"),
      ...extraDeps
    ],
    outFiles: ["verification-matrix.json"],
    sandbox: "none",
    timeout: "1m",
    exclusive: options?.exclusive ?? false
  })
}

/**
 * Declares the deterministic Cloudflare R2 dry-run publisher manifest target
 * (`//demos:r2Manifest`), emitting `demos/out/r2-manifest.json`.
 *
 * @since 1.0.0
 */
export const SmithersR2Manifest = (options: {
  readonly verificationMatrix: ReturnType<typeof Smithers.Shell.Build>
  readonly exclusive?: boolean
}) =>
  Smithers.Shell.Build({
    summary: "Emit content-addressed Cloudflare R2 upload plan & URL index (demos/out/r2-manifest.json).",
    shell:
      "node --experimental-strip-types demos/harness/r2-sync.ts --dry-run --no-review-app --out demos/out/r2-manifest.json",
    data: [demoHarnessSources, options.verificationMatrix],
    outFiles: ["out/r2-manifest.json"],
    sandbox: "none",
    timeout: "1m",
    exclusive: options.exclusive ?? false
  })

/**
 * Declares the self-contained Smithers Release Review Studio SPA bundle target
 * (`//demos:reviewApp`), emitting `demos/out/review-app/index.html` plus
 * `catalog.json`, `verification-matrix.json`, and demo media assets.
 *
 * @since 1.0.0
 */
export const SmithersReviewApp = (options: {
  readonly verificationMatrix: ReturnType<typeof Smithers.Shell.Build>
  readonly r2Manifest?: ReturnType<typeof Smithers.Shell.Build>
  readonly catalog?: ReturnType<typeof Smithers.Shell.Build>
  readonly exclusive?: boolean
}) => {
  const extraDeps = [
    ...(options.r2Manifest ? [options.r2Manifest] : []),
    ...(options.catalog ? [options.catalog] : [])
  ]
  return Smithers.Shell.Build({
    summary: "Build self-contained Smithers Release Review Studio app (demos/out/review-app/index.html).",
    shell: "node --experimental-strip-types demos/review-app/build.ts --out demos/out/review-app",
    data: [demoHarnessSources, reviewAppSources, options.verificationMatrix, ...extraDeps],
    outFiles: [
      "out/review-app/index.html",
      "out/review-app/catalog.json",
      "out/review-app/verification-matrix.json"
    ],
    sandbox: "none",
    timeout: "2m",
    exclusive: options.exclusive ?? false
  })
}
