import * as Yaml from "yaml"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, it } from "node:test"
import { readWorkspaceInventory } from "./readWorkspaceInventory.ts"

/** The workflow fields whose values form the CI contract. */
interface CiStep {
  readonly id?: string
  readonly name?: string
  readonly run?: string
  readonly uses?: string
  readonly if?: string
  readonly env?: Readonly<Record<string, string>>
  readonly with?: Readonly<Record<string, string>>
}
interface CiJob {
  readonly name?: string
  readonly if?: string
  readonly environment?: string
  readonly steps: ReadonlyArray<CiStep>
  readonly needs?: ReadonlyArray<string> | string
  readonly strategy?: unknown
  readonly "runs-on"?: string
  readonly "timeout-minutes"?: number
  readonly "continue-on-error"?: boolean | string
}
const readCi = (): { readonly on: Readonly<Record<string, unknown>>; readonly jobs: Readonly<Record<string, CiJob>> } => {
  const ci = Yaml.parse(readFileSync(new URL("../../../.github/workflows/ci.yml", import.meta.url), "utf8"))
  const platform = Yaml.parse(readFileSync(new URL("../../../.github/workflows/platform.yml", import.meta.url), "utf8"))
  assert.deepEqual(platform.on, ci.on)
  Object.assign(ci.jobs, platform.jobs)
  for (const job of Object.values(ci.jobs) as Array<{ steps: Array<{ run?: string }> }>) {
    for (const step of job.steps) if (step.run) step.run = step.run.replace(/ --results-file "[^"]+"/g, "")
  }
  return ci
}

// The generator emits a single command with one or more quoted targets.
// Use the same grammar for gate ownership and the command allowlist below.
const targetCommand =
  /^pnpm exec smthrs (build|test|lint|docs|review|ci)((?: '\/\/[^']*')+)( --jobs \d+)?( --shard \$\{\{ matrix\.shard \}\}\/[1-9]\d*( --timings '[A-Za-z0-9._\/-]+')?)?( --known-red '\.github\/ci-known-red\.json')?( --skip-other-hosts)? --verbose$/

const testTargets = (run: string): ReadonlyArray<string> => {
  const match = targetCommand.exec(run)
  if (match?.[1] !== "test") return []
  // Keep duplicates so a target repeated in the same plan fails the ownership check.
  return Array.from(match[2]!.matchAll(/'([^']+)'/g), (label) => label[1]!)
}

describe("ci conformance", () => {
  it("counts each exact test target in a shared Smithers plan", () => {
    const pack = "//.smithers/flows:pack"
    const docs = "//.smithers/flows:packageDocs"
    const run = `pnpm exec smthrs test '${docs}' '${pack}' --jobs 2 --known-red '.github/ci-known-red.json' --verbose`
    assert.deepEqual(testTargets(run), [docs, pack])
    assert.deepEqual(testTargets(run.replace(docs, pack)), [pack, pack])
    assert.deepEqual(testTargets(run.replace(" test ", " build ")), [])
    assert.deepEqual(testTargets(`echo setup\n${run}`), [])
    assert.deepEqual(testTargets(`${run} || true`), [])
  })

  it("workspace, script, docs and repository gates can start independently", () => {
    const ci = readCi()
    const workspace = ci.jobs.test!.steps.find((step) => step.name === "Workspace targets")!.run!
    const commands = Object.entries(ci.jobs).flatMap(([id, job]) =>
      job.steps.flatMap((step) => {
        if (step.run === workspace) return [{ id, job, step, target: workspace }]
        return testTargets(step.run ?? "").map((target) => ({ id, job, step, target }))
      })
    )
    const gates = [workspace, "//.smithers/flows:issueClaim", "//.smithers/flows:packageDocs", "//.smithers/flows:pack"]
    const owners = gates.map((gate) => {
      const matches = commands.filter(({ target }) => target === gate)
      assert.equal(matches.length, 1, `${gate} must run exactly once`)
      const { id, job, step } = matches[0]!
      assert.equal(job["runs-on"], "ubuntu-latest")
      assert.equal(job.needs, undefined, `${id} must not wait behind another gate`)
      assert.equal(job.if, undefined, `${id} must run on pushes and pull requests`)
      assert.equal(job["continue-on-error"], undefined)
      assert.equal(step.if, "${{ !cancelled() && steps.setup.conclusion == 'success' }}")
      assert.equal((step as CiStep & { readonly "continue-on-error"?: boolean })["continue-on-error"], undefined)
      return id
    })
    assert.equal(new Set(owners).size, 4, `gates are serialized in ${owners.join(", ")}`)
    // Nothing queues behind the ~95-minute package graph in its own job (#2361).
    const workspaceGates = ci.jobs[owners[0]!]!.steps
      .filter((step) => /pnpm exec smthrs /.test(step.run ?? ""))
      .map((step) => step.name)
    assert.deepEqual(workspaceGates, ["Workspace targets"])
    const declaration = readFileSync(new URL("../../../PACKAGE.ts", import.meta.url), "utf8")
    const ciDeclaration = declaration.slice(declaration.indexOf("const ci = Smithers.GithubCiGen("))
    const required = [...(ciDeclaration.match(/requiredJobs: \[([^\]]+)\]/)?.[1] ?? "").matchAll(/"([^"]+)"/g)]
      .map((match) => match[1])
    for (const owner of owners) assert.ok(required.includes(owner), `${owner} must remain required`)
    const evidence = Object.entries(ci.jobs).filter(([, job]) =>
      job.steps
        .some((step) => step.name === "Upload ci-test-tier-evidence")
    )
    assert.deepEqual(evidence.map(([id]) => id), [owners[1]], "script receipts must be uploaded by their producer job")
  })

  it("keeps cache write credentials out of every pull-request job", () => {
    const ci = readCi()
    assert.doesNotMatch(JSON.stringify(ci), /secrets\.SMITHERS_CACHE_TOKEN\b/)
    // No job publishes: every build target runs unsandboxed, so no result is
    // shareable (#2254). Re-enabling needs a `publishesToCache` job.
    assert.doesNotMatch(JSON.stringify(ci), /SMITHERS_CACHE_WRITE_TOKEN/)
    assert.equal(Object.keys(ci.jobs).includes("cache-publish"), false)
    for (const job of Object.values(ci.jobs)) {
      for (const step of job.steps) {
        if (!step.run?.startsWith("pnpm exec smthrs")) continue
        assert.equal(step.env?.SMITHERS_CACHE_READ_TOKEN, "${{ secrets.SMITHERS_CACHE_READ_TOKEN }}")
        assert.equal(step.env?.SMITHERS_CACHE_NAMESPACE, "${{ github.event_name == 'pull_request' && format('pr-{0}', github.event.pull_request.number) || '' }}")
      }
    }
    const release = readFileSync(new URL("../../../.github/workflows/release.yml", import.meta.url), "utf8")
    assert.match(release, /secrets\.SMITHERS_CACHE_READ_TOKEN/)
    assert.doesNotMatch(release, /SMITHERS_CACHE_(?:WRITE_)?TOKEN/)
    const workspace = readFileSync(new URL("../../../.smithers/WORKSPACE.ts", import.meta.url), "utf8")
    assert.match(workspace, /read: S.Secret\("SMITHERS_CACHE_READ_TOKEN"\)/)
    assert.match(workspace, /write: S.Secret\("SMITHERS_CACHE_WRITE_TOKEN"\)/)
  })

  it("refreshes public install pins only by schedule or explicit dispatch on main", () => {
    const source = readFileSync(new URL("../../../.github/workflows/public-install.yml", import.meta.url), "utf8")
    const { on, jobs } = Yaml.parse(source) as { on: Record<string, unknown>; jobs: { refresh: CiJob } }
    assert.deepEqual(Object.keys(on).sort(), ["push", "schedule", "workflow_dispatch"])
    assert.equal(jobs.refresh.if, "github.repository == 'smithersai/smithers' && github.ref == 'refs/heads/main'")
    const refresh = jobs.refresh.steps.filter((step) => step.run?.includes("--refresh"))
    assert.equal(refresh.length, 1)
    assert.equal(refresh[0]?.if, "github.event_name == 'workflow_dispatch' || github.event_name == 'schedule'")
  })

  const assertSafeTriggers = (source: string, file: string) => {
    const { on } = Yaml.parse(source, { merge: true }) as { on: string | string[] | Record<string, unknown> }
    const triggers = typeof on === "string" ? [on] : Array.isArray(on) ? on : Object.keys(on)
    for (const event of triggers) {
      assert.doesNotMatch(event, /^(?:pull_request_target|workflow_run)$/i, file)
    }
  }

  it("checks event names in all trigger forms independently of script text", () => {
    for (const event of ["pull_request_target", "workflow_run"]) {
      for (const value of [event, `[push, ${event}]`, `{"${event}": {}}`]) {
        assert.throws(() => assertSafeTriggers(`on: ${value}`, "fixture.yml"), assert.AssertionError)
      }
    }
    assertSafeTriggers("on: schedule\njobs: {check: {steps: [{run: 'jq .workflow_runs[]'}]}}", "canary.yml")
  })

  it("runs no workflow with base-repository secrets on pull-request code", () => {
    // `pull_request_target` runs with the base repository's secrets and a
    // write token; checking out the pull request's head there hands both to
    // code nobody has reviewed. No workflow in this repository uses it.
    const workflows = new URL("../../../.github/workflows/", import.meta.url)
    for (const file of readdirSync(workflows).filter((name) => /\.ya?ml$/.test(name))) {
      assertSafeTriggers(readFileSync(new URL(file, workflows), "utf8"), file)
    }
  })

  const { packagesDir, packages } = readWorkspaceInventory()
  for (const entry of packages.map((name) => ({ name }))) {
    it(`${entry.name} retains a real Vitest test script (issue #158)`, () => {
      const { name } = entry

      // The recursive developer entry point must retain the package's own
      // config and coverage gate. CI selects PACKAGE.ts test targets; its
      // actual pattern and target runner are checked separately.
      const manifest = JSON.parse(readFileSync(join(packagesDir, name, "package.json"), "utf8")) as {
        readonly scripts?: Record<string, string>
      }
      assert.match((manifest.scripts?.test)!, /^vitest(?: run)?$/, `packages/${name}/package.json scripts.test`)
    })
  }

  it("pins the root workspaces globs to the conformance universe (issue #154)", () => {
    // The universe above is derived from `packages/`; that is complete only
    // while `packages/*` is the WHOLE workspace. A second glob (`apps/*`)
    // would ship its packages with no coverage gate at all while every cell
    // here stayed green — the #148 defect reinstated silently. Adding a
    // workspace root means widening this assertion AND the universe
    // derivation above, in review.
    //
    // Widened once, deliberately: `examples` is a private, unpublished
    // workspace of runnable documentation programs. It ships no `src` tree
    // and no coverage gate, and the universe derivation above still reads
    // `packages/` only, so it adds no ungated publishable surface. It is a
    // workspace so its end-to-end suite resolves the real `@smthrs/*`
    // packages and runs under the root `pnpm test` fan-out.
    // Widened a second time, deliberately (2026-08-15, smithers build absorption):
    // `packages/smithers/build/infra` is the hosted cache Cloudflare Worker that ships
    // inside the `smithers-build` package. It is private and unpublished, and it is a
    // workspace member only so its own vitest suite and `tsc --noEmit` run under
    // the root fan-out instead of being dead code. It is NESTED under
    // `packages/smithers/build`, so the `packages/` universe derivation above — which
    // reads top-level directories only — is unaffected and no top-level
    // publishable surface escapes the gate. `sharp` and `workerd` are its
    // wrangler toolchain's postinstall builds, denied like every other.
    // Narrowed again: `e2e` was the fault-injection matrix, widened into this
    // roster by release gate B6 because it was not a member, had no
    // `node_modules`, and `//e2e:faults` failed in 262 ms with
    // `Command "vitest" not found` — eighteen crash, restart, gateway,
    // time-travel, provider, and safety cases that had never run under any
    // gate. Membership is not what a case needs any more: every one of them
    // now lives in the package whose behaviour it asserts, under
    // `test/faults`, where the package's own `node_modules`, `check`, and
    // `faults` target already reach it. `//packages/...:faults` is the matrix.
    // Widened a third time for the deployable applications. `apps/*` contains
    // private entry points rather than published library packages; each app's
    // own test/build scripts participate in the root recursive gates, while
    // the package publication/coverage universe remains `packages/*`.
    // Widened a fifth time: `evals/*` are the evaluation suites. Each one now
    // carries its own private manifest and pins its own `typescript` and
    // `@types/node` instead of resolving whatever the root install hoisted.
    // They are private, unpublished, ship no `src` tree, and sit outside the
    // `packages/` universe derivation above, so they add no ungated
    // publishable surface.
    //
    // Widened a sixth time, and this one adds no surface: `packages/smithers/flows/canonical`
    // is `@smthrs/canonical` nested inside the product package it belongs to, so
    // the hierarchy is visible in the tree. It publishes the same name at the same
    // version to the same dist-tag, and the universe derivation above descends, so
    // it is still held to every assertion here. Membership is spelled out rather
    // than widened to `packages/*/*`: that glob names directories that are not
    // packages, and the gates that read this list one directory deep would stop
    // covering nested members without failing.
    //
    // Widened a seventh time (2026-09-06, release workflows restored): `flows`
    // is `@smithers/release-workflows`, the private, unpublished workspace of
    // the repository's own Smithers programs (release, review, triage, the
    // release flows). It ships no
    // `src` tree, is never published, and sits outside the `packages/`
    // universe derivation above, so it adds no ungated publishable surface. It
    // is a member so its `check` and `test` run under the root fan-out and so
    // it resolves the real `@smthrs/*` packages through workspace links.
    //
    // Moved, not widened (2026-10-16, #4089, #4090): `examples` is gone, its
    // programs colocated with the packages they teach, and the eval suites
    // live beside what they measure: the benchmark rigs under the agent
    // harness and the review seeded-bug suite under the review flow. All are
    // private and unpublished. The inventory names the agent regression
    // suite and SWE-bench as non-libraries and keeps both in the manifest list.
    //
    // Widened again (2026-11-11, a5af12ec5327): `.smithers/flows/review` is
    // `@smthrs/review`, the review flow whose package root exports its rounds
    // to a host without a checkout. It is private, unpublished and outside the
    // `packages/` universe derivation above, so it adds no ungated publishable
    // surface; its `scripts.test` runs its suite under the root fan-out.
    const workspace = readFileSync(join(packagesDir, "..", "pnpm-workspace.yaml"), "utf8")
    const packagesBlock = workspace.match(/^packages:\n(?:  - .+\n)+/m)?.[0]
    assert.equal(
      packagesBlock,
      [
        "packages:",
        "  - \"packages/*\"",
        "  - \"packages/smithers/*\"",
        "  - \"packages/smithers/agent/*\"",
        "  - \"packages/smithers/agent/harness/benchmarks/*\"",
        "  - \"packages/smithers/build/*\"",
        "  - \"packages/smithers/flows/*\"",
        "  - \"packages/smithers/ui/*\"",
        "  - \".smithers/flows\"",
        "  - \".smithers/flows/coding\"",
        "  - \".smithers/flows/review\"",
        "  - \".smithers/flows/review/seeded-bugs\"",
        "  - \"apps/*\"",
        "  - \"evals/*\"",
        ""
      ].join("\n")
    )

    // The allowBuilds roster is a supply-chain control, not formatting: each
    // entry denies a dependency's postinstall build, and `playwright` is the
    // clearest case — its postinstall downloads browsers, while the live-*
    // checks run against an already-installed one. Denying a build removes
    // ungated surface rather than adding it.
    //
    // This block is asserted on its own rather than as part of an exact match
    // over the whole file. Pinning the entire file made every unrelated
    // addition (`minimumReleaseAgeExclude`, for one) look like a failure here,
    // which is what pressured an earlier change into dropping the roster from
    // the assertion altogether. Flipping any entry to `true` must fail a gate.
    // `@mongodb-js/zstd` and `node-liblzma` (722a7fb83f94) are the native
    // builds just-bash's dependencies declare; platform-browser takes just-bash
    // as a development dependency and runs it without them.
    const allowBuilds = workspace.match(/^allowBuilds:\n(?:  .+\n)+/m)?.[0]
    assert.equal(
      allowBuilds,
      [
        "allowBuilds:",
        "  \"@journeyapps/wa-sqlite\": false",
        "  \"@mongodb-js/zstd\": false",
        "  \"@parcel/watcher\": false",
        "  core-js: false",
        "  dprint: false",
        "  es5-ext: false",
        "  esbuild: false",
        "  msgpackr-extract: false",
        "  node-liblzma: false",
        "  playwright: false",
        "  sharp: false",
        "  unrs-resolver: false",
        "  vue-demi: false",
        "  workerd: false",
        ""
      ].join("\n")
    )
    assert.match(workspace, /^linkWorkspacePackages: true$/m)
    assert.match(workspace, /^verifyDepsBeforeRun: false$/m)
  })

  it("pins the root aggregator scripts CI invokes (issue #166)", () => {
    // The per-package `scripts.test` pin (issue #158) covered the leaves but
    // not the root: CI runs `pnpm test`, and the root aggregator is what fans
    // that out across every workspace. Narrowing it — e.g. to
    // `--workspace packages/smithers/flows` — silently dropped siblings from CI while
    // every per-package cell and the workspaces-glob cell stayed green. The
    // exact aggregator bodies are pinned here; changing how CI fans out
    // means widening this assertion in review.
    //
    // `test:examples` is a named alias for the examples workspace only. The
    // root `test` fan-out already reaches it, so the alias is a documentation
    // entry point rather than a second enforcement path.
    //
    // `deploy:dry` is the same shape: a single-workspace alias for the server
    // app's deploy rehearsal. It is not a gate CI fans out, so it neither adds
    // nor removes enforcement — it is pinned only so the roster stays exact.
    //
    // `dev` is a developer entry point, not a gate: it forwards to the UI
    // workspace's `start` browser/headless entry point.
    // `checklist` forwards the UI acceptance checks. `dev` runs nothing in
    // CI and fans nothing out.
    //
    // `test:jsdoc` is the root-level contract for the repository's custom
    // JSDoc rule harness; pinning it here keeps that non-workspace gate from
    // appearing or disappearing without conformance review.
    //
    // `lint:jsdoc` is the operator alias for CI's `//:jsdocTree`: it enforces
    // public-export JSDoc across all three package depths with the root config.
    // Keep its source globs aligned with the target below.
    //
    // `test:e2e` forwards to the app's browser suite. The native desktop
    // distribution is outside the MVP.
    //
    // `target-index` is the operator alias for the write half of
    // `//:targetIndex`. `.smithers/target-index.json` is derived from every
    // PACKAGE.ts, so any lane that adds a target or changes a target's
    // declared inputs re-keys it; run 11763 (main 2722d0e5) failed `checks` on
    // the stale file alone, the third such run that day. The alias exists so
    // the repair is one word rather than a remembered label, and is pinned
    // here so it stays exactly the write half — a second spelling of the drift
    // check would let a stale commit pass.
    //
    // `check:npm-dedupe` is the operator alias for `//.smithers/flows:npmDedupe`, the
    // same shape as `browser` and `//packages/repo-targets:webBundleContract`. The resolution reads
    // registry metadata, so the target is uncacheable and re-runs regardless,
    // which is the only concession the network costs. The alias is pinned so
    // the roster stays exact, not because it is a second enforcement path.
    //
    // `commit` invokes the repository's checked commit helper. It is an
    // operator alias, outside the recursive check/test/lint fan-out pinned here.
    //
    // `docs:sync` regenerates, and `docs:check` holds,
    // apps/site/docs-redirect/src/docsRedirectMap.ts: the retired docs sites'
    // page map is built from the package docs/ folders (#3510).
    const root = JSON.parse(readFileSync(join(packagesDir, "..", "package.json"), "utf8")) as {
      readonly scripts?: Record<string, string>
    }
    assert.deepEqual(root.scripts, {
      browser: "node packages/repo-targets/browser/browser-check.mjs",
      check: "pnpm --recursive --if-present run check",
      "check:npm-dedupe": "node .smithers/flows/release/check-npm-dedupe.mjs",
      circular: "pnpm --recursive --if-present run circular",
      "docs:check": "smthrs flow start docs-sync --data '{\"mode\":\"check\"}' --wait",
      "docs:sync":
        "pnpm --filter @smithers/site run sync:docs && smthrs flow start docs-sync --data '{\"mode\":\"write\"}' --wait",
      commit: "node .smithers/flows/land/commit.mjs",
      "issue-claim": "node .smithers/flows/issue-claim/issue-claim.mjs",
      lint: "pnpm --recursive --if-present run lint",
      "target-index": "pnpm exec smthrs target '//:targetIndex' --write",
      "lint:jsdoc":
        "eslint --config eslint.config.js \"packages/*/src/**/*.ts\" \"packages/*/*/src/**/*.ts\" \"packages/*/*/*/src/**/*.ts\" --max-warnings=0",
      fuzz: "node packages/repo-targets/scripts/fuzz-repo.mjs",
      "fuzz:all": "node packages/repo-targets/scripts/fuzz-repo.mjs --all",
      "fuzz:coverage": "node packages/repo-targets/scripts/fuzz-repo.mjs --coverage",
      "fuzz:rust": "node packages/repo-targets/scripts/fuzz-repo.mjs --rust",
      "fuzz:rust:libfuzzer": "node packages/repo-targets/scripts/fuzz-repo.mjs --rust --libfuzzer-seconds=30",
      "fuzz:v8": "node packages/repo-targets/scripts/fuzz-repo.mjs --v8",
      "fuzz:zig": "node packages/repo-targets/scripts/fuzz-repo.mjs --zig",
      "fuzz:zig:campaign": "node packages/repo-targets/scripts/fuzz-repo.mjs --zig --zig-runs=10000",
      test: "pnpm --recursive --if-present run test",
      "verify:lean": "pnpm --recursive --if-present run verify:lean",
      tui: "bun apps/tui/src/main.tsx",
      "test:jsdoc": "node --test eslint.jsdoc.test.mjs",
      "test:design-mock": "node --test .specs/design/mock/player.test.mjs .specs/design/mock/src/sites/reporting.test.mjs"
    })
    const targets = readFileSync(join(packagesDir, "..", "PACKAGE.ts"), "utf8")
    const jsdocTree = targets.match(/const jsdocTree = Smithers\.EsLint\(\{([\s\S]*?)\n\}\)/)?.[1]
    assert.notEqual(jsdocTree, undefined)
    // Cross-package sources are declared as explicit files expanded from these
    // workspace patterns (8c28ce0886), since a root glob cannot cross packages.
    assert.match(jsdocTree!, /sources: \[\s*\.\.\.workspaceSources\s*\]/)
    const workspaceSources = targets.match(/const workspaceSources = await workspaceFiles\(\[([\s\S]*?)\]\)/)?.[1]
    assert.notEqual(workspaceSources, undefined)
    const targetGlobs = Array.from(workspaceSources!.matchAll(/"([^"]+)"/g), (match) => match[1])
    const scriptGlobs = Array.from(root.scripts!["lint:jsdoc"]!.matchAll(/"([^"]+)"/g), (match) => match[1])
    assert.deepEqual(targetGlobs, scriptGlobs)
  })

  it("pins the CI steps that reach the target graph and the jj install (issue #166)", () => {
    const ci = readCi()
    const steps = Object.values(ci.jobs).flatMap((job) => job.steps)
    const commands = steps.map((step) => step.run)
    assert.ok(steps.some((step) => step.uses === "pnpm/action-setup@0977fd99725f1db4007ccb2928dbb4e90d06cc86"))
    for (const command of [
      "pnpm install --frozen-lockfile --ignore-scripts",
      "pnpm exec smthrs test '//.smithers/flows:issueClaim' --known-red '.github/ci-known-red.json' --verbose",
      "pnpm exec smthrs test '//.smithers/flows:packageDocs' --known-red '.github/ci-known-red.json' --verbose",
      "pnpm exec smthrs test '//packages/repo-targets:webBundleContract' --known-red '.github/ci-known-red.json' --verbose",
      "jj git init --colocate"
    ]) assert.ok(commands.includes(command), command)
    assert.doesNotMatch(JSON.stringify(ci), /\/\/(?:ci\/|e2e:)/)
    for (const id of Object.keys(ci.jobs).filter((id) => /^(?:test|packages-platform)(?:-\d+)?$/.test(id))) {
      assert.ok(ci.jobs[id]!.steps.some((step) => step.uses === "oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6"))
    }
    // The serial fault matrix runs nightly in reliability.yml, not per push (009101820b, #3459).
    assert.equal(ci.jobs["e2e-faults"], undefined)
    const reliability = Yaml.parse(readFileSync(new URL("../../../.github/workflows/reliability.yml", import.meta.url), "utf8"))
    const faults = reliability.jobs["e2e-faults"] as CiJob
    assert.ok(faults.steps.some((step) => step.run?.includes("pnpm exec smthrs test '//packages/...:faults' --jobs 1 ")))
    assert.doesNotMatch(JSON.stringify(faults), /continue-on-error/)
    assert.ok(steps.some((step) => /^jj-cli@\d+\.\d+\.\d+$/.test(step.with?.tool ?? "")))
  })

  it("runs each package shard only on the two advisory hosts", () => {
    const ci = readCi()
    const shards = Object.entries(ci.jobs).filter(([id]) => /^packages-platform(?:-\d+)?$/.test(id))
    assert.equal(shards.length, 9)
    const slowTargets = ["//packages/ci:testReplay", "//packages/ci:testCli", "//packages/smithers/build/build-cli:*"]
    for (const [id, job] of shards) {
      assert.deepEqual(job.strategy, {
        "fail-fast": false,
        matrix: {
          os: ["macos-latest", "windows-latest"],
          include: [
            { os: "macos-latest", advisory: true },
            { os: "windows-latest", advisory: true }
          ]
        }
      })
      assert.equal(job["runs-on"], "${{ matrix.os }}")
      assert.equal(job["continue-on-error"], "${{ matrix.advisory }}")
      const steps = job.steps.filter((step) => step.name === "Package test targets")
      assert.equal(steps.length, 1, id)
      const command = steps[0]!.run
      assert.ok(command, id)
      const slow = slowTargets.some((target) => command.includes(`'${target}'`))
      assert.equal(job["timeout-minutes"], slow ? 90 : 60, id)
    }
    assert.ok(!Object.hasOwn(ci.jobs, "node-macos"))
    assert.ok(!Object.hasOwn(ci.jobs, "node-windows"))
  })

  const assertCiCommands = (steps: ReadonlyArray<CiStep>) => {
    const probe = "Prepare dprint executable"
    for (const step of steps) {
      // The generator resolves dprint before the graph fingerprints installed files.
      if (step.name === probe) assert.equal(step.run, "cd 'packages/ci' && ./node_modules/.bin/dprint --version")
      if (step.run?.includes("\n")) assert.doesNotMatch(step.run, /\bsmthrs\b|\bsmithers-build\b/)
    }
    const commands = steps
      .filter((step) => step.name !== probe)
      .flatMap((step) => step.run === undefined || step.run.includes("\n") ? [] : [step.run])
    assert.ok(commands.length > 0)
    const derived = [
      targetCommand,
      /^pnpm install --frozen-lockfile --ignore-scripts$/,
      /^rustup toolchain install$/,
      /^jj git init --colocate$/
    ]
    const resultsInit = "mkdir -p \"$RUNNER_TEMP/smthrs-results\" && printf '%s\\n' '{\"version\":1,\"results\":[]}' > \"$RUNNER_TEMP/smthrs-results/attempt.json\""
    assert.deepEqual(commands.filter((command) => command !== resultsInit && !derived.some((shape) => shape.test(command))), [])
  }

  it("keeps every CI step a target invocation, never a hand-written command", () => {
    assertCiCommands(Object.values(readCi().jobs).flatMap((job) => job.steps))
  })

  it("allows only the generated dprint version probe during setup", () => {
    const install = { run: "pnpm install --frozen-lockfile --ignore-scripts" }
    const name = "Prepare dprint executable"
    const run = "cd 'packages/ci' && ./node_modules/.bin/dprint --version"
    assertCiCommands([install, { name, run }])
    assert.throws(() => assertCiCommands([install, { run }]))
    assert.throws(() => assertCiCommands([install, { name, run: run.replace("--version", "check") }]))
    assert.throws(() => assertCiCommands([install, { name, run: run + " && echo extra" }]))
    assert.throws(() => assertCiCommands([install, { name, run: run + "\necho extra" }]))
  })

  it("rejects target commands hidden inside multi-line setup steps", () => {
    const setup: CiStep = { run: "pnpm install --frozen-lockfile --ignore-scripts" }
    assertCiCommands([setup, { run: "echo setup\nnode --version\n" }])
    for (const run of [
      "pnpm exec smthrs test '//packages/...' || true\n",
      "echo setup\npnpm exec smthrs test '//packages/...' --verbose\n",
      "echo setup\npnpm exec smithers-build test '//packages/...' --verbose\n",
      // Only the generator's matrix expression names a shard, and --timings requires --shard.
      "pnpm exec smthrs ci '//packages/...' --shard 0/9 --verbose",
      "pnpm exec smthrs ci '//packages/...' --timings 'packages/repo-targets/ci/timings.json' --verbose"
    ]) assert.throws(() => assertCiCommands([setup, { run }]), run)
  })

  it("loads repository declarations without a version-control executable", () => {
    const entry = new URL("../PACKAGE.ts", import.meta.url).href
    const child = spawnSync(process.execPath, [
      "--import", import.meta.resolve("vibelang/register"),
      "--input-type=module", "--eval",
      `const { Package } = await import(${JSON.stringify(entry)}); console.log(Object.keys(Package).includes("repositoryInputs"))`
    ], {
      env: { ...process.env, PATH: "" },
      encoding: "utf8",
      timeout: 60_000
    })
    assert.equal(child.status, 0, child.stderr || String(child.error))
    assert.equal(child.stdout.trim(), "true")
  })

  it("the Cloud download security review reads the bootstrap it protects", () => {
    const declaration = readFileSync(new URL("../../../PACKAGE.ts", import.meta.url), "utf8")
    const review = declaration.match(/id: "ci-bootstrap-downloads",[\s\S]*?paths: \[([^\]]+)\]/)?.[1]
    assert.ok(review?.includes('".github/scripts/ci/cloud.sh"'))
    const bootstrap = readFileSync(new URL("../../../.github/scripts/ci/cloud.sh", import.meta.url), "utf8")
    assert.match(bootstrap, /download_verified/)
    const local = readFileSync(new URL("../PACKAGE.ts", import.meta.url), "utf8")
    assert.doesNotMatch(local, /id: "ci-bootstrap-downloads"/)
  })

  it("pins the CI triggers and forbids step conditions on enforcement (issue #176)", () => {
    const ci = readCi()
    assert.deepEqual(ci.on.push, { branches: ["main"] })
    assert.ok(Object.hasOwn(ci.on, "pull_request"))
    for (const [id, job] of Object.entries(ci.jobs)) {
      assert.equal(job.if, undefined, `${id} must run on pushes and pull requests`)
      for (const step of job.steps) {
        const artifact = /^(?:Collect|Upload) (?:ci-test-tier-evidence|apps-e2e-artifacts|apps-browser-[123]-artifacts|smthrs results)$/.test(step.name ?? "")
        // A gate runs after an earlier red gate, never after failed setup (#2071).
        const gate = step.run?.startsWith("pnpm exec smthrs ") === true
        const attempt = id === "test" && /^(?:Restore|Apply|Collect|Save) attempt times$/.test(step.name ?? "")
        if (attempt) {
          const branch = "github.event_name == 'push' && github.ref == format('refs/heads/{0}', github.event.repository.default_branch)"
          const prerequisite = step.name === "Collect attempt times" ? "setup" :
            step.name === "Save attempt times" ? "collect_attempts" : undefined
          assert.equal(step.if, prerequisite
            ? `\${{ !cancelled() && steps.${prerequisite}.conclusion == 'success' && ${branch} }}`
            : `\${{ ${branch} }}`)
          if (step.name === "Collect attempt times") assert.equal(step.id, "collect_attempts")
          assert.equal(gate, false)
          assert.deepEqual(step.env, step.run ? { ATTEMPT_FORMAT: "smthrs-confined-attempt/1" } : undefined)
          assert.doesNotMatch(JSON.stringify(step), /secrets\./)
          continue
        }
        assert.equal(
          step.if,
          artifact ? "always()" : gate ? "${{ !cancelled() && steps.setup.conclusion == 'success' }}" : undefined
        )
      }
    }
  })
})
