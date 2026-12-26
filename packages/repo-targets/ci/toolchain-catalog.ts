/**
 * Audited CI tool-requirement catalog for this repository's targets and
 * packages.
 *
 * Every package or split target whose runtime tool requirements are proven is
 * listed here. Any executable target omitted from both maps triggers the
 * fail-closed conservative fallback in `./toolchains.ts` so a newly added
 * package or target never silently loses a required CI tool.
 */
export type PlaywrightBrowser = "chromium" | "webkit"

export type AptPackage =
  | "bubblewrap"
  | "dbus"
  | "ffmpeg"
  | "gnome-keyring"
  | "libsecret-tools"
  | "openssh-server"
  | "strace"
  | "tmux"

export interface ToolCapabilities {
  readonly bun: boolean
  readonly nativeFilesystem: boolean
  readonly jj: boolean
  readonly ripgrep: boolean
  readonly go: boolean
  readonly zig: boolean
  readonly foundry: boolean
  readonly postgres: boolean
  readonly docker: boolean
  readonly rust: boolean
  readonly playwright: ReadonlyArray<PlaywrightBrowser>
  readonly apt: ReadonlyArray<AptPackage>
}

export interface PartialToolCapabilities {
  readonly bun?: boolean | undefined
  readonly nativeFilesystem?: boolean | undefined
  readonly jj?: boolean | undefined
  readonly ripgrep?: boolean | undefined
  readonly go?: boolean | undefined
  readonly zig?: boolean | undefined
  readonly foundry?: boolean | undefined
  readonly postgres?: boolean | undefined
  readonly docker?: boolean | undefined
  readonly rust?: boolean | undefined
  readonly playwright?: ReadonlyArray<PlaywrightBrowser> | undefined
  readonly apt?: ReadonlyArray<AptPackage> | undefined
}

export const PLAYWRIGHT_ORDER: ReadonlyArray<PlaywrightBrowser> = ["chromium", "webkit"]

export const APT_ORDER: ReadonlyArray<AptPackage> = [
  "bubblewrap",
  "dbus",
  "ffmpeg",
  "gnome-keyring",
  "libsecret-tools",
  "openssh-server",
  "strace",
  "tmux"
]

export const CONSERVATIVE_CAPABILITIES: ToolCapabilities = {
  bun: true,
  nativeFilesystem: true,
  jj: true,
  ripgrep: true,
  go: true,
  zig: true,
  foundry: true,
  postgres: true,
  docker: true,
  rust: false,
  playwright: ["chromium", "webkit"],
  apt: ["bubblewrap", "dbus", "ffmpeg", "gnome-keyring", "libsecret-tools", "openssh-server", "strace"]
}

/**
 * Target-level capability overrides take precedence over package profiles and
 * keep split packages (`packages/ci`, `.smithers/flows`, root `""`) fail-closed
 * whenever a new unaudited target is added.
 */
export const AUDITED_TARGET_PROFILES: Readonly<Record<string, PartialToolCapabilities>> = {
  "//:docsDrift": { bun: true, nativeFilesystem: true },
  "//:jsdocRules": {},
  "//:nativeFfi": { rust: true, jj: true },
  "//:nativeFfiLib": { rust: true },
  "//:referenceHostHooks": {},
  "//:verifyLean": {},
  "//.smithers/flows:apiBaseline": {},
  "//.smithers/flows:benchmarkGate": {},
  "//.smithers/flows:campaignVerifiers": {},
  "//.smithers/flows:changelog": {},
  "//.smithers/flows:checkRunner": {},
  "//.smithers/flows:codingHostSize": {},
  "//.smithers/flows:egress": {},
  "//.smithers/flows:evidenceBindings": {},
  "//.smithers/flows:fixtures": { bun: true, nativeFilesystem: true, jj: true },
  "//.smithers/flows:issueClaim": { jj: true },
  "//.smithers/flows:land": { bun: true, jj: true },
  "//.smithers/flows:landCommit": { jj: true },
  "//.smithers/flows:mutationGate": {},
  "//.smithers/flows:npmDedupe": {},
  "//.smithers/flows:npmDedupeUnit": {},
  "//.smithers/flows:pack": { nativeFilesystem: true, jj: true },
  "//.smithers/flows:packManifest": { jj: true },
  "//.smithers/flows:packageDocs": {},
  "//.smithers/flows:releaseCut": { bun: true },
  "//.smithers/flows:releaseIntegrity": {},
  "//.smithers/flows:releasePack": { zig: true, jj: true },
  "//.smithers/flows:releaseRehearsal": {},
  "//.smithers/flows:releaseSmoke": { bun: true, nativeFilesystem: true, jj: true },
  "//.smithers/flows:releaseSteps": {},
  "//.smithers/flows:releaseSuite": { bun: true, nativeFilesystem: true, jj: true },
  "//.smithers/flows:releaseTools": {},
  "//.smithers/flows:releaseVersion": {},
  "//.smithers/flows:repository": { nativeFilesystem: true, jj: true },
  "//.smithers/flows:signalCampaign": {},
  "//.smithers/flows:testCoverage": {},
  "//.smithers/flows:triagePublish": {},
  "//packages/ci:bench": {},
  "//packages/ci:benchHeavy": { bun: true, apt: ["bubblewrap", "strace"] },
  "//packages/ci:circular": {},
  "//packages/ci:launcherBuild": {},
  "//packages/ci:test": { bun: true, nativeFilesystem: true, go: true, zig: true, apt: ["bubblewrap", "strace"] },
  "//packages/ci:testCli": { bun: true, go: true, zig: true, apt: ["bubblewrap", "strace"] },
  "//packages/ci:testNative": { bun: true, zig: true, apt: ["bubblewrap", "strace"] },
  "//packages/ci:testReplay": { bun: true, zig: true, apt: ["bubblewrap", "strace"] },
  "//packages/ci:testRest": {
    postgres: true,
    bun: true,
    nativeFilesystem: true,
    zig: true,
    apt: ["bubblewrap", "strace"]
  },
  "//packages/ci:toolCaches": {},
  "//apps/debugger:test": { playwright: ["chromium"] },
  "//apps/sh:canaryTest": {},
  "//packages/repo-targets:bunCoverage": { bun: true },
  "//packages/repo-targets:test": {},
  "//packages/repo-targets:webBundleContract": {},
  "//packages/smithers/agent/harness:test": { jj: true },
  "//packages/smithers/build/build-cli:observe": { zig: true },
  "//packages/smithers/build/build-cli:testObserve": { zig: true },
  "//packages/smithers/flows/jj-wasm:buildScript": {},
  "//packages/smithers/flows/jj-wasm:wasmReproducibility": { rust: true },
  "//packages/smithers/flows/jj:thirdPartyNotices": {}
}

/**
 * Audited package-level tool profiles for workspace members whose targets
 * share one runtime environment. Any package omitted here falls back
 * conservatively until audited.
 */
export const AUDITED_PACKAGE_PROFILES: Readonly<Record<string, PartialToolCapabilities>> = {
  ".smithers/flows/review": { bun: true, jj: true, playwright: ["chromium"] },
  ".smithers/flows/review/seeded-bugs": { bun: true },
  ".smithers/flows/wiki": {},
  "apps/bug-worker": { bun: true },
  "apps/maintainer-site": { jj: true },
  "apps/site": { bun: true },
  "apps/tui": { bun: true, nativeFilesystem: true, jj: true, ripgrep: true, apt: ["ffmpeg", "tmux"] },
  "evals/authoring": { bun: true },
  "packages/effect-code-storage": {},
  "packages/effect-electric": { docker: true },
  "packages/effect-tanstack-db": {},
  "packages/errors": {},
  "packages/fuzz": { bun: true },
  "packages/repo-targets": { bun: true, jj: true },
  "packages/rpc": {},
  "packages/smithers": {
    bun: true,
    nativeFilesystem: true,
    jj: true,
    docker: true,
    apt: ["dbus", "ffmpeg", "gnome-keyring", "libsecret-tools", "openssh-server"]
  },
  "packages/smithers/agent": { nativeFilesystem: true, jj: true, postgres: true },
  "packages/smithers/agent/chain": {},
  "packages/smithers/agent/evals": {},
  "packages/smithers/agent/fs": {},
  "packages/smithers/agent/harness": {},
  "packages/smithers/agent/harness-detect": {},
  "packages/smithers/agent/harness/benchmarks/ale": {},
  "packages/smithers/agent/harness/benchmarks/cell-comparison": {},
  "packages/smithers/agent/harness/benchmarks/harbor": {},
  "packages/smithers/agent/harness/benchmarks/swebench": { jj: true },
  "packages/smithers/agent/integrations": { nativeFilesystem: true, jj: true, postgres: true },
  "packages/smithers/agent/memory": { bun: true, postgres: true, docker: true },
  "packages/smithers/agent/model": {},
  "packages/smithers/agent/model-host": { nativeFilesystem: true },
  "packages/smithers/agent/plugin": {},
  "packages/smithers/agent/registry": { nativeFilesystem: true, jj: true },
  "packages/smithers/agent/regression": { bun: true },
  "packages/smithers/agent/scorers": { nativeFilesystem: true, postgres: true },
  "packages/smithers/agent/std": { ripgrep: true },
  "packages/smithers/agent/triggers": { postgres: true },
  "packages/smithers/app-core": {},
  "packages/smithers/app-state": {},
  "packages/smithers/build": { bun: true, docker: true },
  "packages/smithers/build/build-cli": {
    bun: true,
    nativeFilesystem: true,
    jj: true,
    go: true,
    zig: true,
    foundry: true,
    docker: true
  },
  "packages/smithers/build/infra": {},
  "packages/smithers/build/targets": { jj: true },
  "packages/smithers/control": { postgres: true },
  "packages/smithers/flows": { nativeFilesystem: true, jj: true },
  "packages/smithers/flows/artifacts": { bun: true },
  "packages/smithers/flows/canonical": { bun: true },
  "packages/smithers/flows/capability": { bun: true },
  "packages/smithers/flows/core": { bun: true },
  "packages/smithers/flows/crypto": { bun: true },
  "packages/smithers/flows/database": { bun: true, postgres: true, docker: true },
  "packages/smithers/flows/engine": { bun: true },
  "packages/smithers/flows/engine-store": { nativeFilesystem: true, postgres: true },
  "packages/smithers/flows/flow": { bun: true },
  "packages/smithers/flows/jj": { jj: true },
  "packages/smithers/flows/journal": { postgres: true },
  "packages/smithers/flows/kernel": { nativeFilesystem: true },
  "packages/smithers/flows/keys": { bun: true },
  "packages/smithers/flows/merge-queue": { nativeFilesystem: true, jj: true },
  "packages/smithers/flows/observability": {},
  "packages/smithers/flows/patterns": {},
  "packages/smithers/flows/plan": {},
  "packages/smithers/flows/plan-store": { postgres: true },
  "packages/smithers/flows/platform-browser": { bun: true, playwright: ["chromium", "webkit"] },
  "packages/smithers/flows/platform-bun": { bun: true, nativeFilesystem: true, jj: true },
  "packages/smithers/flows/platform-cloudflare": { docker: true },
  "packages/smithers/flows/platform-node": { bun: true, nativeFilesystem: true, jj: true, docker: true },
  "packages/smithers/flows/run-store": { postgres: true },
  "packages/smithers/flows/sandbox": { bun: true, nativeFilesystem: true, jj: true, docker: true },
  "packages/smithers/flows/secrets": {},
  "packages/smithers/flows/step-cache": { postgres: true },
  "packages/smithers/flows/sync": {},
  "packages/smithers/flows/time-travel": { jj: true, postgres: true },
  "packages/smithers/gateway": { bun: true, nativeFilesystem: true },
  "packages/smithers/mcp": { nativeFilesystem: true },
  "packages/smithers/migrate": { nativeFilesystem: true, jj: true },
  "packages/smithers/notifications": {},
  "packages/smithers/ui": { bun: true, playwright: ["chromium"] },
  "packages/smithers/ui/repo-view": { bun: true, playwright: ["chromium"] },
  "packages/smithers/ui/terminal-frame": { bun: true, playwright: ["chromium"] },
  "packages/smithers/ui/ui-css": { bun: true },
  "packages/smithers/ui/ui-styleguide": { bun: true, playwright: ["chromium"] },
  "packages/smithers/ui/views": {},
  "packages/smthrs-deprecation": {},
  "packages/testing": { nativeFilesystem: true, apt: ["ffmpeg"] }
}
