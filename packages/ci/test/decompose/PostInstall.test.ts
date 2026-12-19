import { describe, expect, it } from "vitest"
import type { Job, Step } from "../../src/contract/Inventory.vibe"
import {
  checkPostInstall,
  hasMatchingLockfile,
  inspectInstallStep,
  isBenignPrefixStep,
  isCacheSaveStep,
  isLockfileVerifiedInstall,
  isReadOnlyTask,
  isSafeAutoPostInstallPrior,
  priorStepsOf
} from "../../src/decompose/index.ts"

const step = (id: string, command: string, extra: Partial<Step> = {}): Step => ({
  id,
  command,
  cwd: "",
  env: {},
  secrets: [],
  ...extra
})

const job = (id: string, steps: ReadonlyArray<Step>, extra: Partial<Job> = {}): Job => ({
  id,
  source: "github-actions",
  file: ".github/workflows/ci.yml",
  name: id,
  needs: [],
  triggers: ["push"],
  matrix: [],
  steps,
  unsupported: [],
  ...extra
})

describe("inspectInstallStep", () => {
  it("requires every install to disable scripts when workspace membership must stay fixed", () => {
    expect(inspectInstallStep(step("i", "nub i --ignore-scripts"), true)).toEqual({ ok: true, managers: ["nub"] })
    expect(inspectInstallStep(step("i", "nub i --ignore-scripts && npm ci"), true)).toMatchObject({
      ok: false,
      reason: "unsupported-command",
      detail: "install hooks can change workspace membership"
    })
  })

  it("checks each line alongside an Actions output append", () => {
    const append = "echo \"store=$(pnpm store path)\" >> \"$GITHUB_OUTPUT\""
    expect(isBenignPrefixStep(step("p", "CI=1"))).toBe(true)
    expect(isBenignPrefixStep(step("p", "node --version\n" + append))).toBe(true)
    expect(isBenignPrefixStep(step("p", "node change.js\n" + append))).toBe(false)
    expect(isBenignPrefixStep(step("p", "# example > log"))).toBe(false)
    expect(isBenignPrefixStep(step("p", "pwd", { cwd: "nested" }))).toBe(false)
    expect(isBenignPrefixStep(step("p", "__store=$SMITHERS_CI_CACHE_STORE", {
      env: { SMITHERS_CI_CACHE_KEY: "deps" }
    }))).toBe(true)
  })

  it("accepts verified root package-manager install commands and inert setup lines", () => {
    const valid: ReadonlyArray<readonly [command: string, managers: ReadonlyArray<string>, cwd?: string]> = [
      ["pnpm install --frozen-lockfile", ["pnpm"]],
      ["pnpm i --prefer-offline --store-dir=.pnpm-store --reporter silent", ["pnpm"], "."],
      ["set -euo pipefail\ncorepack enable pnpm yarn\npnpm fetch && pnpm install --offline", ["pnpm"], "./"],
      ["FOO=1\n:\ntrue\necho installing\nprintf '%s\\n' ok\nexport CI=1\nnpm ci --no-audit --omit dev", ["npm"]],
      ["npm install --ignore-scripts --loglevel=error", ["npm"]],
      ["npm i --legacy-peer-deps", ["npm"]],
      ["bun install --frozen-lockfile --backend=hardlink --cache-dir .bun", ["bun"]],
      ["bun i --no-save", ["bun"]],
      ["yarn", ["yarn"]],
      ["yarn --frozen-lockfile --non-interactive", ["yarn"]],
      ["yarn install --immutable --mode skip-build", ["yarn"]],
      ["set -o pipefail\nnpm ci && pnpm install --frozen-lockfile", ["npm", "pnpm"]]
    ]
    for (const [command, managers, cwd = ""] of valid) {
      expect(inspectInstallStep(step("i", command, { cwd })), command).toEqual({ ok: true, managers })
    }
  })

  it("rejects non-root cwd, redirections, bad syntax, extra commands, unknown flags, and positional args", () => {
    expect(inspectInstallStep(step("s", "pnpm install", { cwd: "packages/app" }))).toEqual({
      ok: false,
      reason: "cwd-not-root",
      detail: "packages/app"
    })
    expect(inspectInstallStep(step("s", "pnpm install", { cwd: "/tmp" }))).toMatchObject({
      ok: false,
      reason: "cwd-not-root"
    })
    expect(inspectInstallStep(step("s", "pnpm install", { cwd: "~/repo" }))).toMatchObject({
      ok: false,
      reason: "cwd-not-root"
    })
    expect(inspectInstallStep(step("s", "pnpm install", { cwd: "${{ matrix.dir }}" }))).toMatchObject({
      ok: false,
      reason: "cwd-not-root"
    })
    expect(inspectInstallStep(step("s", "pnpm install > install.log"))).toEqual({
      ok: false,
      reason: "shell-redirection",
      detail: "redirects output"
    })
    for (
      const badSyntax of [
        "pnpm install || true",
        "pnpm install | cat",
        "pnpm install &",
        "if [ -n \"$CI\" ]; then pnpm install; fi",
        "pnpm install \"$FLAG\"",
        "CI=\"$VAL\" pnpm install",
        "echo $("
      ]
    ) {
      expect(inspectInstallStep(step("s", badSyntax)), badSyntax).toMatchObject({
        ok: false,
        reason: "shell-syntax"
      })
    }
    for (
      const unsupported of [
        "node scripts/check.mjs",
        "corepack prepare pnpm@10 --activate",
        "corepack enable npm",
        "set foo",
        "export 1BAD=1",
        "yarn test",
        "pnpm run build"
      ]
    ) {
      expect(inspectInstallStep(step("s", unsupported)), unsupported).toMatchObject({
        ok: false,
        reason: "unsupported-command"
      })
    }
    expect(inspectInstallStep(step("s", "pnpm install --fix-lockfile"))).toEqual({
      ok: false,
      reason: "unknown-flag",
      detail: "--fix-lockfile"
    })
    expect(inspectInstallStep(step("s", "pnpm install --store-dir"))).toEqual({
      ok: false,
      reason: "unknown-flag",
      detail: "--store-dir"
    })
    expect(inspectInstallStep(step("s", "npm install lodash"))).toEqual({
      ok: false,
      reason: "positional-argument",
      detail: "lodash"
    })
    expect(inspectInstallStep(step("s", "set -e\necho ready"))).toEqual({
      ok: false,
      reason: "no-install-command",
      detail: "runs no package-manager install command"
    })
  })
})

describe("priorStepsOf and checkPostInstall", () => {
  it("tracks working-tree predecessors per source type", () => {
    const a1 = step("a:1", "pnpm install")
    const a2 = step("a:2", "pnpm -r run test")
    const b1 = step("b:1", "pnpm -r run lint")
    const hosted = priorStepsOf([
      job("a", [a1, a2]),
      job("b", [b1], { needs: ["a"] }),
      job("empty", [])
    ])
    expect(hosted.get(a1)).toEqual([])
    expect(hosted.get(a2)).toEqual([a1])
    expect(hosted.get(b1)).toEqual([])

    const j1 = step("just:install:1", "pnpm install")
    const j2 = step("just:test:1", "pnpm -r run test")
    const m1 = step("make:prep:1", "npm ci")
    const j3 = step("just:extra:1", "pnpm -r run check")
    const shared = priorStepsOf([
      job("just:install", [j1], { source: "justfile", file: "Justfile", triggers: [] }),
      job("just:test", [j2], { source: "justfile", file: "Justfile", needs: ["just:install"], triggers: [] }),
      job("make:prep", [m1], { source: "makefile", file: "Makefile", triggers: [] }),
      job("just:extra", [j3], {
        source: "justfile",
        file: "Justfile",
        needs: ["make:prep", "missing:job"],
        triggers: []
      }),
      job("just:ci", [], { source: "justfile", file: "Justfile", needs: ["just:test"], triggers: [] })
    ])
    // The independent extra recipe is the first root in Justfile tree order.
    expect(shared.get(j1)).toEqual([j3])
    expect(shared.get(j2)).toEqual([j3, j1])
    expect(shared.get(j3)).toEqual([m1])
  })

  it("counts a shared installer once when a recipe also names a missing dependency", () => {
    const install = step("setup:1", "npm ci")
    const test = step("test:1", "npm run test --workspaces")
    const shared = { source: "justfile", file: "Justfile" } as const
    const prior = priorStepsOf([
      job("test", [test], { ...shared, needs: ["missing", "prepare", "setup"] }),
      job("prepare", [], { ...shared, needs: ["setup"] }),
      job("setup", [install], shared)
    ])
    expect(prior.get(test)).toEqual([install])
    expect(checkPostInstall(test, prior.get(test)!, false)).toEqual({ eligible: true, installers: [install.id] })
  })

  it("reports actionable diagnostics for every post-install eligibility gate", () => {
    const install = step("ci:1", "pnpm install --frozen-lockfile")
    const build = step("ci:2", "node scripts/check.mjs")
    const test = step("ci:3", "pnpm -r run test")

    expect(checkPostInstall(test, [], false)).toMatchObject({ eligible: false, code: "not-preceded" })
    expect(checkPostInstall(test, [install], true)).toMatchObject({
      eligible: false,
      code: "followed-by-later-step"
    })
    expect(checkPostInstall(step("ci:3", "pnpm -r run test", { runner: "__limit=60" }), [install], false))
      .toMatchObject({ eligible: false, code: "step-has-time-limit" })
    expect(
      checkPostInstall(step("ci:3", "pnpm -r run test", { runner: "mkdir -p -- \"$__state\"" }), [install], false)
    ).toMatchObject({ eligible: false, code: "runner-starts-job-state" })
    expect(checkPostInstall(step("ci:3", "pnpm -r run test > test.log"), [install], false)).toMatchObject({
      eligible: false,
      code: "step-redirects-output"
    })
    expect(checkPostInstall(test, [install, build], false)).toEqual({
      eligible: false,
      code: "preceded-by-non-install",
      blockingStep: "ci:2",
      message: "preceding step ci:2 is not a verified install (unsupported-command: node scripts/check.mjs)"
    })
    expect(checkPostInstall(step("ci:3", "pnpm -r run test", { runner: "__ci_load ''" }), [install], false)).toEqual({
      eligible: true,
      installers: ["ci:1"]
    })
  })

  it("allows corepack enable, actions/cache restore, and read-only prefix steps alongside installs", () => {
    const corepack = step("ci:1", "corepack enable")
    const cacheRestore = step("ci:2", "__store=$SMITHERS_CI_CACHE_STORE\necho 'Cache restored'", {
      env: { SMITHERS_CI_CACHE_PATH: "~/.pnpm-store", SMITHERS_CI_CACHE_KEY: "pnpm-lock" }
    })
    const cacheSave = step("ci:save", "__store=$SMITHERS_CI_CACHE_STORE\necho 'Cache saved with key: k'", {
      env: { SMITHERS_CI_CACHE_PATH: "~/.pnpm-store", SMITHERS_CI_CACHE_KEY: "pnpm-lock" }
    })
    const inspectEnv = step("ci:3", "node -v && pnpm -v && pnpm store path && git rev-parse HEAD")
    const install = step("ci:4", "pnpm install --frozen-lockfile")
    const test = step("ci:5", "pnpm -r run test")

    expect(isBenignPrefixStep(corepack)).toBe(true)
    expect(isBenignPrefixStep(cacheRestore)).toBe(true)
    expect(isBenignPrefixStep(cacheSave)).toBe(false)
    expect(isBenignPrefixStep(inspectEnv)).toBe(true)
    expect(isBenignPrefixStep(step("bad", "node scripts/check.mjs"))).toBe(false)
    expect(isBenignPrefixStep(step("redir", "echo hi > out.txt"))).toBe(false)

    expect(checkPostInstall(test, [corepack, cacheRestore, inspectEnv, install], false)).toEqual({
      eligible: true,
      installers: ["ci:4"]
    })

    expect(isLockfileVerifiedInstall(install)).toBe(true)
    expect(isLockfileVerifiedInstall(step("i", "npm ci"))).toBe(true)
    expect(isLockfileVerifiedInstall(step("i", "bun install --frozen-lockfile"))).toBe(true)
    expect(isLockfileVerifiedInstall(step("i", "yarn install --immutable"))).toBe(true)
    expect(isLockfileVerifiedInstall(step("i", "pnpm install --ignore-scripts"))).toBe(true)
    expect(isLockfileVerifiedInstall(step("i", "pnpm fetch"))).toBe(true)
    expect(isLockfileVerifiedInstall(step("i", "set -e\npnpm install --frozen-lockfile"))).toBe(true)
    expect(isLockfileVerifiedInstall(step("i", "pnpm install"))).toBe(false)
    expect(isLockfileVerifiedInstall(step("i", "npm install"))).toBe(false)
    expect(isLockfileVerifiedInstall(step("i", "pnpm install --frozen-lockfile", { cwd: "sub" }))).toBe(false)
    expect(isLockfileVerifiedInstall(step("i", "pnpm install --unknown"))).toBe(false)
    expect(isLockfileVerifiedInstall(step("i", "node scripts/check.mjs"))).toBe(false)
    expect(isLockfileVerifiedInstall(step("i", "pnpm install || true"))).toBe(false)
    expect(isBenignPrefixStep(step("p", "command -v pnpm && pnpm config get store-dir && pwd && ls"))).toBe(true)

    expect(isSafeAutoPostInstallPrior(corepack)).toBe(true)
    expect(isSafeAutoPostInstallPrior(cacheRestore)).toBe(true)
    expect(isSafeAutoPostInstallPrior(inspectEnv)).toBe(true)
    expect(isSafeAutoPostInstallPrior(install)).toBe(true)
    expect(isSafeAutoPostInstallPrior(step("i", "pnpm install"))).toBe(false)

    // With a matching root lockfile, bare installs unlock automatic post-install splitting unless --no-frozen-lockfile is passed.
    const pnpmFiles = new Set(["pnpm-lock.yaml", "package.json"])
    expect(hasMatchingLockfile(step("i", "pnpm install"), pnpmFiles)).toBe(true)
    expect(hasMatchingLockfile(step("i", "pnpm install --no-frozen-lockfile"), pnpmFiles)).toBe(false)
    expect(hasMatchingLockfile(step("i", "pnpm install"), new Set(["package.json"]))).toBe(false)
    expect(isSafeAutoPostInstallPrior(step("i", "pnpm install"), pnpmFiles)).toBe(true)
    expect(isSafeAutoPostInstallPrior(step("i", "nub install --frozen-lockfile"))).toBe(true)
    expect(isSafeAutoPostInstallPrior(step("i", "nub install"), pnpmFiles)).toBe(true)

    // Benign $GITHUB_OUTPUT / $GITHUB_ENV setup exports, git --global config, and setup-node cache restores.
    expect(isBenignPrefixStep(step("gh1", "echo \"pnpm_cache_dir=$(pnpm store path)\" >> $GITHUB_OUTPUT"))).toBe(true)
    expect(
      isBenignPrefixStep(
        step("gh2", "echo \"TURBO_CACHE_DIR=${{ github.workspace }}/.turbo/cache\" >> \"$GITHUB_ENV\"")
      )
    ).toBe(true)
    expect(isBenignPrefixStep(step("gh3", "git config --global core.autocrlf false"))).toBe(true)
    expect(
      isBenignPrefixStep(
        step(
          "setupCache",
          "export SMITHERS_CI_CACHE_PATH=$(pnpm store path)\n__store=$SMITHERS_CI_CACHE_STORE\necho \"Cache restored from key: k\""
        )
      )
    ).toBe(true)
    expect(isCacheSaveStep(cacheSave)).toBe(true)
    expect(isCacheSaveStep(cacheRestore)).toBe(false)
  })

  it("classifies read-only verification tasks vs potentially mutating tasks", () => {
    for (
      const task of [
        "test",
        "test:lib",
        "test:types",
        "test:eslint",
        "lint",
        "typecheck",
        "type-check",
        "check",
        "format:check",
        "fmt:check",
        "check:format",
        "verify",
        "pkg#test"
      ]
    ) {
      expect(isReadOnlyTask(task), task).toBe(true)
    }
    for (const task of ["build", "compile", "codegen", "lint:fix", "format", "test:build", "e2e", "publish", "clean"]) {
      expect(isReadOnlyTask(task), task).toBe(false)
    }
  })
})
