import { describe, expect, it } from "vitest"
import type { Job, Step } from "../../src/contract/Inventory.vibe"
import { checkPostInstall, inspectInstallStep, priorStepsOf } from "../../src/decompose/index.ts"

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
})
