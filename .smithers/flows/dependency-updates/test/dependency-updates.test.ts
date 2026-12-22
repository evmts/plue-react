import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import {
  applyGroupWithChecks,
  boundedFetch,
  bumpWithinPolicy,
  classifyBump,
  type ContainerRunner,
  defaultConfig,
  dependabotBranchForDep,
  type DependencyUpdate,
  type DownstreamCheckSeam,
  type ExistingPr,
  type FetchFn,
  type GitWriteAdapter,
  groupBranchName,
  groupUpdates,
  isAcceptableVersionPin,
  isBreaking,
  listOpenPrs,
  listOpenPrsFromHtml,
  nodeLatestStable,
  npmLatestStable,
  parseActionRefs,
  parseSemver,
  prCoversDependency,
  prCoversGroup,
  processGroups,
  prTitleCoversDependency,
  type RepoTarget,
  rewriteManifest,
  scanManifests,
  summarizeResults,
  type UpdateConfig,
  type UpdateGroup,
  type UpdateResult,
  type WriteAuthorization
} from "../updates.ts"

// ---------------------------------------------------------------------------
// Semver
// ---------------------------------------------------------------------------

test("parseSemver extracts major.minor.patch", () => {
  assert.deepEqual(parseSemver("1.2.3"), { major: 1, minor: 2, patch: 3 })
  assert.deepEqual(parseSemver("^4.1.1"), { major: 4, minor: 1, patch: 1 })
  assert.deepEqual(parseSemver("~0.6.16"), { major: 0, minor: 6, patch: 16 })
  assert.equal(parseSemver("not-a-version"), undefined)
})

test("classifyBump returns patch, minor or major", () => {
  assert.equal(classifyBump("1.0.0", "1.0.1"), "patch")
  assert.equal(classifyBump("1.0.0", "1.1.0"), "minor")
  assert.equal(classifyBump("1.0.0", "2.0.0"), "major")
  assert.equal(classifyBump("invalid", "also-invalid"), "major")
})

test("isBreaking treats major and 0.x minor as breaking", () => {
  assert.equal(isBreaking("1.0.0", "2.0.0"), true)
  assert.equal(isBreaking("0.6.0", "0.7.0"), true)
  assert.equal(isBreaking("0.6.0", "0.6.1"), false)
  assert.equal(isBreaking("1.0.0", "1.1.0"), false)
  assert.equal(isBreaking("1.0.0", "1.0.1"), false)
})

test("bumpWithinPolicy respects maxBump", () => {
  assert.equal(bumpWithinPolicy("patch", "patch"), true)
  assert.equal(bumpWithinPolicy("minor", "patch"), false)
  assert.equal(bumpWithinPolicy("major", "minor"), false)
  assert.equal(bumpWithinPolicy("minor", "minor"), true)
  assert.equal(bumpWithinPolicy("major", undefined), true)
})

test("isAcceptableVersionPin accepts exact and simple range pins", () => {
  assert.equal(isAcceptableVersionPin("5.9.3"), true)
  assert.equal(isAcceptableVersionPin("^4.1.1"), true)
  assert.equal(isAcceptableVersionPin("~0.6.16"), true)
  assert.equal(isAcceptableVersionPin(">=1.0.0"), false)
  assert.equal(isAcceptableVersionPin("1.0.0 || 2.0.0"), false)
  assert.equal(isAcceptableVersionPin("*"), false)
  assert.equal(isAcceptableVersionPin("latest"), false)
})

// ---------------------------------------------------------------------------
// Grouping: breaking always isolated
// ---------------------------------------------------------------------------

const patchUpdate: DependencyUpdate = {
  packageName: "foo",
  currentVersion: "1.0.0",
  targetVersion: "1.0.1",
  bump: "patch",
  breaking: false,
  manifestPath: "package.json",
  manifestKind: "npm"
}
const minorUpdate: DependencyUpdate = {
  packageName: "bar",
  currentVersion: "2.0.0",
  targetVersion: "2.1.0",
  bump: "minor",
  breaking: false,
  manifestPath: "package.json",
  manifestKind: "npm"
}
const majorUpdate: DependencyUpdate = {
  packageName: "baz",
  currentVersion: "3.0.0",
  targetVersion: "4.0.0",
  bump: "major",
  breaking: true,
  manifestPath: "package.json",
  manifestKind: "npm"
}
const zeroMinorUpdate: DependencyUpdate = {
  packageName: "qux",
  currentVersion: "0.6.0",
  targetVersion: "0.7.0",
  bump: "minor",
  breaking: true,
  manifestPath: "package.json",
  manifestKind: "npm"
}

test("groupUpdates groups compatible, isolates each breaking", () => {
  const groups = groupUpdates([patchUpdate, minorUpdate, majorUpdate, zeroMinorUpdate], true)
  const compat = groups.filter((g) => !g.breaking)
  const breaking = groups.filter((g) => g.breaking)
  assert.equal(compat.length, 1)
  assert.equal(compat[0]!.updates.length, 2)
  assert.equal(breaking.length, 2)
  for (const b of breaking) assert.equal(b.updates.length, 1)
})

test("groupUpdates handles empty", () => {
  assert.deepEqual(groupUpdates([], true), [])
})

test("groupUpdates compatible-only batch is patch when all patch", () => {
  const groups = groupUpdates([patchUpdate, { ...patchUpdate, packageName: "foo2" }], true)
  assert.equal(groups.length, 1)
  assert.equal(groups[0]!.bump, "patch")
})

test("groupUpdates ungrouped mode", () => {
  const groups = groupUpdates([patchUpdate, minorUpdate], false)
  assert.equal(groups.length, 2)
  for (const g of groups) assert.equal(g.updates.length, 1)
})

// ---------------------------------------------------------------------------
// Branch naming
// ---------------------------------------------------------------------------

test("groupBranchName joins prefix and group id", () => {
  const group: UpdateGroup = { id: "compatible-updates", title: "t", bump: "patch", breaking: false, updates: [] }
  assert.equal(groupBranchName("smithers/dep", group), "smithers/dep/compatible-updates")
})

// ---------------------------------------------------------------------------
// PR matching: exact per-dependency, no prefix false positives
// ---------------------------------------------------------------------------

test("prCoversDependency matches exact Dependabot branch with version", () => {
  const pr: ExistingPr = {
    number: 2,
    title: "Bump foo",
    headBranch: "dependabot/npm_and_yarn/foo-1.0.1",
    state: "open",
    labels: []
  }
  assert.equal(prCoversDependency(pr, patchUpdate, "smithers/dep"), true)
})

test("prCoversDependency does NOT match foo-bar when looking for foo", () => {
  const pr: ExistingPr = {
    number: 3,
    title: "Bump foo-bar",
    headBranch: "dependabot/npm_and_yarn/foo-bar-1.0.1",
    state: "open",
    labels: []
  }
  assert.equal(prCoversDependency(pr, patchUpdate, "smithers/dep"), false)
})

test("prCoversDependency matches exact smithers branch", () => {
  const pr: ExistingPr = {
    number: 4,
    title: "t",
    headBranch: "smithers/dep/npm/foo-1.0.1",
    state: "open",
    labels: []
  }
  assert.equal(prCoversDependency(pr, patchUpdate, "smithers/dep"), true)
})

test("prCoversDependency handles scoped packages", () => {
  const scopedUpdate: DependencyUpdate = {
    packageName: "@scope/pkg",
    currentVersion: "1.0.0",
    targetVersion: "1.0.1",
    bump: "patch",
    breaking: false,
    manifestPath: "package.json",
    manifestKind: "npm"
  }
  const pr: ExistingPr = {
    number: 5,
    title: "Bump @scope/pkg",
    headBranch: "dependabot/npm_and_yarn/@scope-pkg-1.0.1",
    state: "open",
    labels: []
  }
  assert.equal(prCoversDependency(pr, scopedUpdate, "smithers/dep"), true)
})

test("prCoversGroup checks each dependency individually", () => {
  const pr: ExistingPr = {
    number: 6,
    title: "Bump foo",
    headBranch: "dependabot/npm_and_yarn/foo-1.0.1",
    state: "open",
    labels: []
  }
  const group: UpdateGroup = {
    id: "compat",
    title: "t",
    bump: "patch",
    breaking: false,
    updates: [patchUpdate, minorUpdate]
  }
  assert.equal(prCoversGroup(pr, group, "smithers/dep"), true)
})

test("prCoversGroup returns false for unrelated", () => {
  const pr: ExistingPr = {
    number: 7,
    title: "unrelated",
    headBranch: "feature/x",
    state: "open",
    labels: []
  }
  const group: UpdateGroup = { id: "compat", title: "t", bump: "patch", breaking: false, updates: [patchUpdate] }
  assert.equal(prCoversGroup(pr, group, "smithers/dep"), false)
})

test("dependabotBranchForDep has trailing dash for exact match", () => {
  assert.equal(dependabotBranchForDep("foo"), "dependabot/npm_and_yarn/foo-")
  assert.equal(dependabotBranchForDep("@scope/pkg"), "dependabot/npm_and_yarn/@scope-pkg-")
})

// ---------------------------------------------------------------------------
// Title-based PR matching (cloud mode, no branch info)
// ---------------------------------------------------------------------------

test("prTitleCoversDependency matches Dependabot bump titles", () => {
  assert.equal(prTitleCoversDependency("Bump foo from 1.0.0 to 1.0.1", patchUpdate), true)
  assert.equal(prTitleCoversDependency("Bump bar from 2.0.0 to 2.1.0", minorUpdate), true)
  assert.equal(prTitleCoversDependency("Bump foo from 1.0.0 to 2.0.0", patchUpdate), false)
  assert.equal(prTitleCoversDependency("unrelated PR", patchUpdate), false)
})

test("prTitleCoversDependency matches Node.js update titles", () => {
  const nodeUpdate: DependencyUpdate = {
    packageName: "node",
    currentVersion: "26.15.1",
    targetVersion: "26.15.2",
    bump: "patch",
    breaking: false,
    manifestPath: ".node-version",
    manifestKind: "runtime-pin"
  }
  assert.equal(prTitleCoversDependency("Update Node.js to 26.15.2", nodeUpdate), true)
  assert.equal(prTitleCoversDependency("Update Node.js to 28.0.0", nodeUpdate), false)
})

// ---------------------------------------------------------------------------
// Injected fetch: npm registry
// ---------------------------------------------------------------------------

function makeFetchFn(responses: Record<string, { status: number; body: unknown }>): FetchFn {
  return async (url: string) => {
    const entry = responses[url]
    if (!entry) return new Response("not found", { status: 404 })
    return new Response(JSON.stringify(entry.body), { status: entry.status })
  }
}

test("npmLatestStable returns highest stable within policy from injected fetch", async () => {
  const fetchFn = makeFetchFn({
    "https://registry.npmjs.org/typescript": {
      status: 200,
      body: {
        versions: { "5.9.3": {}, "5.9.4": {}, "5.9.5": {}, "6.0.0": {}, "5.10.0-beta.1": {} }
      }
    }
  })
  assert.equal(await npmLatestStable("typescript", "5.9.3", "minor", fetchFn), "5.9.5")
  assert.equal(await npmLatestStable("typescript", "5.9.3", "patch", fetchFn), "5.9.5")
})

test("npmLatestStable respects maxBump and skips prereleases", async () => {
  const fetchFn = makeFetchFn({
    "https://registry.npmjs.org/typescript": {
      status: 200,
      body: {
        versions: { "5.9.3": {}, "6.0.0": {}, "5.10.0-beta.1": {} }
      }
    }
  })
  assert.equal(await npmLatestStable("typescript", "5.9.3", "minor", fetchFn), undefined)
  assert.equal(await npmLatestStable("typescript", "5.9.3", "major", fetchFn), "6.0.0")
})

test("npmLatestStable does not propose stale dist-tag version", async () => {
  const fetchFn = makeFetchFn({
    "https://registry.npmjs.org/stale-pkg": {
      status: 200,
      body: {
        "dist-tags": { latest: "1.0.0" },
        versions: { "1.0.0": {}, "2.0.0": {} }
      }
    }
  })
  assert.equal(await npmLatestStable("stale-pkg", "2.0.0", "major", fetchFn), undefined)
})

test("npmLatestStable throws on HTTP 404", async () => {
  const fetchFn = makeFetchFn({
    "https://registry.npmjs.org/nonexistent": { status: 404, body: {} }
  })
  await assert.rejects(
    () => npmLatestStable("nonexistent", "1.0.0", undefined, fetchFn),
    /npm registry error.*HTTP 404/
  )
})

test("npmLatestStable throws on network error", async () => {
  const fetchFn: FetchFn = async () => {
    throw new Error("offline")
  }
  await assert.rejects(
    () => npmLatestStable("whatever", "1.0.0", undefined, fetchFn),
    /offline/
  )
})

// ---------------------------------------------------------------------------
// Injected fetch: Node.js
// ---------------------------------------------------------------------------

test("nodeLatestStable returns highest within policy", async () => {
  const fetchFn = makeFetchFn({
    "https://nodejs.org/dist/index.json": {
      status: 200,
      body: [
        { version: "v28.0.0", lts: false },
        { version: "v26.15.2", lts: "Jod" },
        { version: "v26.15.1", lts: "Jod" },
        { version: "v26.14.0", lts: "Jod" }
      ]
    }
  })
  assert.equal(await nodeLatestStable("26.15.1", "patch", fetchFn), "26.15.2")
  assert.equal(await nodeLatestStable("26.15.1", "major", fetchFn), "28.0.0")
})

test("nodeLatestStable returns undefined when already latest within policy", async () => {
  const fetchFn = makeFetchFn({
    "https://nodejs.org/dist/index.json": {
      status: 200,
      body: [{ version: "v26.15.1", lts: "Jod" }]
    }
  })
  assert.equal(await nodeLatestStable("26.15.1", "patch", fetchFn), undefined)
})

test("nodeLatestStable throws on HTTP error", async () => {
  const fetchFn = makeFetchFn({
    "https://nodejs.org/dist/index.json": { status: 500, body: {} }
  })
  await assert.rejects(
    () => nodeLatestStable("26.15.1", "patch", fetchFn),
    /HTTP 500/
  )
})

// ---------------------------------------------------------------------------
// GitHub Actions parsing
// ---------------------------------------------------------------------------

test("parseActionRefs extracts action references from YAML", () => {
  const yaml = `
jobs:
  build:
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4.1.0
      - uses: 'custom/action@abc123'
`
  const refs = parseActionRefs(yaml)
  assert.equal(refs.length, 3)
  assert.equal(refs[0]!.action, "actions/checkout")
  assert.equal(refs[0]!.currentRef, "v4")
  assert.equal(refs[1]!.currentRef, "v4.1.0")
  assert.equal(refs[2]!.currentRef, "abc123")
})

// ---------------------------------------------------------------------------
// scanManifests with injected fetch
// ---------------------------------------------------------------------------

test("scanManifests discovers npm updates and reports errors/unsupported", async () => {
  const readFile = (path: string): string | undefined => {
    if (path === "package.json") {
      return JSON.stringify({
        devDependencies: { typescript: "5.9.3", "@smthrs/flow": "workspace:*" }
      })
    }
    return undefined
  }
  const fetchFn = makeFetchFn({
    "https://registry.npmjs.org/typescript": {
      status: 200,
      body: { versions: { "5.9.3": {}, "5.9.5": {} } }
    }
  })
  const result = await scanManifests(
    [
      { kind: "npm", path: "package.json" },
      { kind: "npm", path: "missing.json" },
      { kind: "github-actions", path: ".github/workflows/ci.yml" }
    ],
    readFile,
    fetchFn
  )
  assert.equal(result.updates.length, 1)
  assert.equal(result.updates[0]!.packageName, "typescript")
  assert.equal(result.errors.length, 1)
  assert.equal(result.errors[0]!.manifest, "missing.json")
  assert.equal(result.unsupported.length, 1)
  assert.equal(result.unsupported[0]!.kind, "github-actions")
})

test("scanManifests respects only allowlist", async () => {
  const readFile = (path: string): string | undefined => {
    if (path === "package.json") {
      return JSON.stringify({
        devDependencies: { typescript: "5.9.3", effect: "4.1.0" }
      })
    }
    return undefined
  }
  const fetchFn = makeFetchFn({
    "https://registry.npmjs.org/typescript": {
      status: 200,
      body: { versions: { "5.9.3": {}, "5.9.5": {} } }
    }
  })
  const result = await scanManifests(
    [{ kind: "npm", path: "package.json", only: ["typescript"] }],
    readFile,
    fetchFn
  )
  assert.equal(result.updates.length, 1)
  assert.equal(result.updates[0]!.packageName, "typescript")
})

test("scanManifests rejects unsupported version formats", async () => {
  const readFile = (path: string): string | undefined => {
    if (path === "package.json") {
      return JSON.stringify({
        dependencies: { "bad-range": ">=1.0.0 <2.0.0" }
      })
    }
    return undefined
  }
  const result = await scanManifests(
    [{ kind: "npm", path: "package.json" }],
    readFile,
    makeFetchFn({})
  )
  assert.equal(result.updates.length, 0)
  assert.equal(result.errors.length, 1)
  assert.ok(result.errors[0]!.error.includes("unsupported version format"))
})

test("scanManifests reads .node-version as runtime-pin", async () => {
  const fetchFn = makeFetchFn({
    "https://nodejs.org/dist/index.json": {
      status: 200,
      body: [{ version: "v26.15.2", lts: "Jod" }, { version: "v26.15.1", lts: "Jod" }]
    }
  })
  const result = await scanManifests(
    [{ kind: "runtime-pin", path: ".node-version", maxBump: "patch" }],
    (path) => path === ".node-version" ? "26.15.1\n" : undefined,
    fetchFn
  )
  assert.equal(result.updates.length, 1)
  assert.equal(result.updates[0]!.packageName, "node")
  assert.equal(result.updates[0]!.targetVersion, "26.15.2")
})

test("scanManifests cloudPreview uses npm registry for node", async () => {
  const fetchFn = makeFetchFn({
    "https://registry.npmjs.org/node": {
      status: 200,
      body: { versions: { "26.15.1": {}, "26.15.2": {} } }
    }
  })
  const result = await scanManifests(
    [{ kind: "runtime-pin", path: ".node-version", maxBump: "patch" }],
    (path) => path === ".node-version" ? "26.15.1\n" : undefined,
    fetchFn,
    true
  )
  assert.equal(result.updates.length, 1)
  assert.equal(result.updates[0]!.targetVersion, "26.15.2")
})

// ---------------------------------------------------------------------------
// GitHub PR listing with injected fetch
// ---------------------------------------------------------------------------

test("listOpenPrs parses GitHub response", async () => {
  const fetchFn = makeFetchFn({
    "https://api.github.com/repos/o/r/pulls?state=open&per_page=100&page=1": {
      status: 200,
      body: [
        { number: 1, title: "PR 1", head: { ref: "feature/a" }, state: "open", labels: [{ name: "bug" }] },
        { number: 2, title: "PR 2", head: { ref: "dependabot/npm_and_yarn/foo-1.0.1" }, state: "open", labels: [] }
      ]
    }
  })
  const prs = await listOpenPrs({ owner: "o", name: "r" }, fetchFn)
  assert.equal(prs.length, 2)
  assert.equal(prs[0]!.headBranch, "feature/a")
  assert.deepEqual(prs[0]!.labels, ["bug"])
})

test("listOpenPrs throws on network error (fail-closed)", async () => {
  const fetchFn: FetchFn = async () => {
    throw new Error("offline")
  }
  await assert.rejects(() => listOpenPrs({ owner: "o", name: "r" }, fetchFn), /network error/)
})

test("listOpenPrs throws on HTTP error (fail-closed)", async () => {
  const fetchFn = makeFetchFn({
    "https://api.github.com/repos/o/r/pulls?state=open&per_page=100&page=1": {
      status: 403,
      body: { message: "rate limited" }
    }
  })
  await assert.rejects(() => listOpenPrs({ owner: "o", name: "r" }, fetchFn), /HTTP 403/)
})

// ---------------------------------------------------------------------------
// Cloud PR discovery from HTML
// ---------------------------------------------------------------------------

test("listOpenPrsFromHtml parses embedded JSON", async () => {
  const embedded = JSON.stringify({
    payload: {
      repoPullsDashboardContentRoute: {
        totalCount: 2,
        results: [
          { number: 1, title: "Bump foo from 1.0.0 to 1.0.1" },
          { number: 2, title: "Update Node.js to 26.15.2" }
        ]
      }
    }
  })
  const html = `<html><script type="application/json" data-target="react-app.embeddedData">${embedded}</script></html>`
  const fetchFn: FetchFn = async () => new Response(html, { status: 200 })
  const result = await listOpenPrsFromHtml({ owner: "o", name: "r" }, fetchFn)
  assert.equal(result.prs.length, 2)
  assert.equal(result.complete, true)
  assert.equal(result.warning, undefined)
  assert.equal(result.prs[0]!.title, "Bump foo from 1.0.0 to 1.0.1")
})

test("listOpenPrsFromHtml reports incomplete when totalCount exceeds results", async () => {
  const embedded = JSON.stringify({
    payload: {
      repoPullsDashboardContentRoute: {
        totalCount: 50,
        results: [{ number: 1, title: "PR 1" }]
      }
    }
  })
  const html = `<html><script type="application/json" data-target="react-app.embeddedData">${embedded}</script></html>`
  const fetchFn: FetchFn = async () => new Response(html, { status: 200 })
  const result = await listOpenPrsFromHtml({ owner: "o", name: "r" }, fetchFn)
  assert.equal(result.complete, false)
  assert.ok(result.warning?.includes("incomplete"))
})

test("listOpenPrsFromHtml returns warning on HTTP error", async () => {
  const fetchFn: FetchFn = async () => new Response("", { status: 403 })
  const result = await listOpenPrsFromHtml({ owner: "o", name: "r" }, fetchFn)
  assert.equal(result.prs.length, 0)
  assert.equal(result.complete, false)
  assert.ok(result.warning?.includes("403"))
})

// ---------------------------------------------------------------------------
// processGroups: idempotence, dedup, concurrency, retries
// ---------------------------------------------------------------------------

const repo: RepoTarget = { owner: "smithersai", name: "smithers" }
const baseConfig: UpdateConfig = { repo, manifests: [] }

test("processGroups skips when existing PR covers a group", async () => {
  const group: UpdateGroup = { id: "compat", title: "t", bump: "patch", breaking: false, updates: [patchUpdate] }
  const existingPrs: ExistingPr[] = [{
    number: 42,
    title: "existing",
    headBranch: "dependabot/npm_and_yarn/foo-1.0.1",
    state: "open",
    labels: []
  }]
  const applied: string[] = []
  const results = await processGroups([group], baseConfig, existingPrs, async (g) => {
    applied.push(g.id)
    return { group: g, status: "updated", detail: "ok" }
  })
  assert.equal(results.length, 1)
  assert.equal(results[0]!.status, "pr-exists")
  assert.deepEqual(applied, [])
})

test("processGroups is idempotent: repeated runs with same PR skip", async () => {
  const group: UpdateGroup = { id: "compat", title: "t", bump: "patch", breaking: false, updates: [patchUpdate] }
  const existingPrs: ExistingPr[] = [{
    number: 42,
    title: "existing",
    headBranch: "smithers/dependency-updates/compat",
    state: "open",
    labels: []
  }]
  for (let i = 0; i < 3; i++) {
    const results = await processGroups([group], baseConfig, existingPrs, async (g) => ({
      group: g,
      status: "updated" as const,
      detail: "ok"
    }))
    assert.equal(results[0]!.status, "pr-exists")
  }
})

test("processGroups applies a group that has no existing PR", async () => {
  const group: UpdateGroup = { id: "new", title: "new", bump: "minor", breaking: false, updates: [minorUpdate] }
  const applied: string[] = []
  const results = await processGroups([group], baseConfig, [], async (g) => {
    applied.push(g.id)
    return { group: g, status: "updated", detail: "ok" }
  })
  assert.equal(results.length, 1)
  assert.equal(results[0]!.status, "updated")
  assert.deepEqual(applied, ["new"])
})

test("processGroups retries on failure up to clamped maxRetries", async () => {
  const group: UpdateGroup = { id: "flaky", title: "flaky", bump: "patch", breaking: false, updates: [patchUpdate] }
  let attempts = 0
  const results = await processGroups([group], { ...baseConfig, maxRetries: 1 }, [], async () => {
    attempts++
    throw new Error("transient")
  })
  assert.equal(attempts, 2)
  assert.equal(results[0]!.status, "error")
  assert.ok(results[0]!.detail.includes("transient"))
})

test("processGroups clamps maxConcurrentUpdates to at least 1", async () => {
  const group: UpdateGroup = { id: "g", title: "g", bump: "patch", breaking: false, updates: [patchUpdate] }
  const results = await processGroups([group], { ...baseConfig, maxConcurrentUpdates: 0 }, [], async (g) => ({
    group: g,
    status: "updated" as const,
    detail: "ok"
  }))
  assert.equal(results.length, 1)
  assert.equal(results[0]!.status, "updated")
})

test("processGroups filters covered deps and applies rest", async () => {
  const group: UpdateGroup = {
    id: "compat",
    title: "t",
    bump: "patch",
    breaking: false,
    updates: [patchUpdate, minorUpdate]
  }
  const existingPrs: ExistingPr[] = [{
    number: 10,
    title: "Bump foo from 1.0.0 to 1.0.1",
    headBranch: "dependabot/npm_and_yarn/foo-1.0.1",
    state: "open",
    labels: []
  }]
  let appliedUpdates: ReadonlyArray<DependencyUpdate> = []
  const results = await processGroups([group], baseConfig, existingPrs, async (g) => {
    appliedUpdates = g.updates
    return { group: g, status: "updated" as const, detail: "ok" }
  })
  assert.equal(results.length, 2)
  const covered = results.find((r) => r.status === "pr-exists")!
  assert.ok(covered.detail.includes("#10"))
  assert.equal(covered.group.updates.length, 1)
  assert.equal(covered.group.updates[0]!.packageName, "foo")
  const applied = results.find((r) => r.status === "updated")!
  assert.equal(applied.group.updates.length, 1)
  assert.equal(appliedUpdates.length, 1)
  assert.equal(appliedUpdates[0]!.packageName, "bar")
  assert.ok(applied.group.title.includes("1 remaining"))
})

test("processGroups marks group pr-exists when all deps covered", async () => {
  const group: UpdateGroup = {
    id: "compat",
    title: "t",
    bump: "patch",
    breaking: false,
    updates: [patchUpdate]
  }
  const existingPrs: ExistingPr[] = [{
    number: 10,
    title: "Bump foo from 1.0.0 to 1.0.1",
    headBranch: "dependabot/npm_and_yarn/foo-1.0.1",
    state: "open",
    labels: []
  }]
  const results = await processGroups([group], baseConfig, existingPrs, async (g) => ({
    group: g,
    status: "updated" as const,
    detail: "ok"
  }))
  assert.equal(results[0]!.status, "pr-exists")
})

test("processGroups respects bounded concurrency", async () => {
  const groups: UpdateGroup[] = Array.from({ length: 6 }, (_, i) => ({
    id: `g-${i}`,
    title: `g ${i}`,
    bump: "patch" as const,
    breaking: false,
    updates: [{ ...patchUpdate, packageName: `pkg-${i}` }]
  }))
  let peak = 0
  let inflight = 0
  const results = await processGroups(groups, { ...baseConfig, maxConcurrentUpdates: 2 }, [], async (g) => {
    inflight++
    if (inflight > peak) peak = inflight
    await new Promise((r) => setTimeout(r, 10))
    inflight--
    return { group: g, status: "updated" as const, detail: "ok" }
  })
  assert.equal(results.length, 6)
  assert.ok(peak <= 2, `peak concurrency was ${peak}, expected <= 2`)
})

// ---------------------------------------------------------------------------
// Manifest rewriting
// ---------------------------------------------------------------------------

test("rewriteManifest replaces exact version strings", () => {
  const original = JSON.stringify({ devDependencies: { typescript: "5.9.3", effect: "4.1.1" } }, null, 2)
  const rewritten = rewriteManifest(original, [{
    packageName: "typescript",
    currentVersion: "5.9.3",
    targetVersion: "5.9.5",
    bump: "patch",
    breaking: false,
    manifestPath: "package.json",
    manifestKind: "npm"
  }])
  assert.ok(rewritten.includes("\"5.9.5\""))
  assert.ok(rewritten.includes("\"4.1.1\""))
  assert.ok(!rewritten.includes("\"5.9.3\""))
})

test("rewriteManifest does not change unmatched packages", () => {
  const original = JSON.stringify({ dependencies: { foo: "1.0.0" } }, null, 2)
  const result = rewriteManifest(original, [])
  const parsed = JSON.parse(result) as { dependencies: { foo: string } }
  assert.equal(parsed.dependencies.foo, "1.0.0")
})

// ---------------------------------------------------------------------------
// Write path: isolated containers, fail-closed
// ---------------------------------------------------------------------------

const auth: WriteAuthorization = {
  repo,
  baseSha: "a".repeat(40),
  baseBranch: "main",
  token: "test-token",
  labels: ["dependencies"]
}

function makeRunner(calls: Array<{ exitCode: number; output: string }>): ContainerRunner {
  let idx = 0
  return {
    async runFromArchive() {
      const entry = calls[idx++]
      return entry ?? { exitCode: 1, output: "unexpected call" }
    }
  }
}

function makeGitAdapter(events: string[]): GitWriteAdapter {
  return {
    async getArchive() {
      events.push("getArchive")
      return new Uint8Array(0)
    },
    async branchExists() {
      events.push("branchExists")
      return false
    },
    async publishFiles() {
      events.push("publishFiles")
      return { number: 1, url: "https://github.com/o/r/pull/1" }
    }
  }
}

test("applyGroupWithChecks rejects non-npm manifests", async () => {
  const runtimeUpdate: DependencyUpdate = {
    packageName: "node",
    currentVersion: "26.15.1",
    targetVersion: "26.15.2",
    bump: "patch",
    breaking: false,
    manifestPath: ".node-version",
    manifestKind: "runtime-pin"
  }
  const group: UpdateGroup = { id: "rt", title: "rt", bump: "patch", breaking: false, updates: [runtimeUpdate] }
  const events: string[] = []
  const result = await applyGroupWithChecks(group, baseConfig, auth, makeRunner([]), makeGitAdapter(events))
  assert.equal(result.status, "error")
  assert.ok(result.detail.includes("only supports npm"))
})

test("applyGroupWithChecks blocks on failed baseline", async () => {
  const group: UpdateGroup = { id: "fail-base", title: "fail", bump: "patch", breaking: false, updates: [patchUpdate] }
  const events: string[] = []
  const runner = makeRunner([
    { exitCode: 1, output: "lint broken" }
  ])
  const result = await applyGroupWithChecks(group, baseConfig, auth, runner, makeGitAdapter(events))
  assert.equal(result.status, "error")
  assert.ok(result.detail.includes("Baseline checks failed"))
  assert.ok(!events.includes("publishFiles"))
})

test("applyGroupWithChecks blocks on failed candidate", async () => {
  const group: UpdateGroup = { id: "fail-cand", title: "fail", bump: "patch", breaking: false, updates: [patchUpdate] }
  const events: string[] = []
  const manifest = JSON.stringify({ dependencies: { foo: "1.0.0" } }, null, 2)
  const runner = makeRunner([
    { exitCode: 0, output: "baseline ok" },
    { exitCode: 0, output: manifest },
    { exitCode: 0, output: "{\"lockfileVersion\":3}" },
    { exitCode: 1, output: "tests fail" }
  ])
  const result = await applyGroupWithChecks(group, baseConfig, auth, runner, makeGitAdapter(events))
  assert.equal(result.status, "error")
  assert.ok(result.detail.includes("Candidate checks failed"))
  assert.ok(!events.includes("publishFiles"))
})

test("applyGroupWithChecks opens PR when baseline and candidate pass", async () => {
  const group: UpdateGroup = { id: "good", title: "good", bump: "patch", breaking: false, updates: [patchUpdate] }
  const events: string[] = []
  const manifest = JSON.stringify({ dependencies: { foo: "1.0.0" } }, null, 2)
  const runner = makeRunner([
    { exitCode: 0, output: "baseline ok" },
    { exitCode: 0, output: manifest },
    { exitCode: 0, output: "{\"lockfileVersion\":3}" },
    { exitCode: 0, output: "candidate ok" }
  ])
  const publishedFiles: Array<{ path: string; content: string }> = []
  const gitAdapter: GitWriteAdapter = {
    async getArchive() {
      return new Uint8Array(0)
    },
    async branchExists() {
      return false
    },
    async publishFiles(_auth, opts) {
      publishedFiles.push(...opts.files)
      return { number: 1, url: "https://github.com/o/r/pull/1" }
    }
  }
  const result = await applyGroupWithChecks(group, baseConfig, auth, runner, gitAdapter)
  assert.equal(result.status, "updated")
  assert.ok(result.prUrl?.includes("pull/1"))
  const paths = publishedFiles.map((f) => f.path)
  assert.ok(paths.includes("package.json"), "should publish package.json")
  assert.ok(paths.includes("package-lock.json"), "should publish lockfile")
})

test("applyGroupWithChecks skips if branch already exists", async () => {
  const group: UpdateGroup = { id: "exists", title: "exists", bump: "patch", breaking: false, updates: [patchUpdate] }
  const gitAdapter: GitWriteAdapter = {
    async getArchive() {
      return new Uint8Array(0)
    },
    async branchExists() {
      return true
    },
    async publishFiles() {
      return { number: 1, url: "" }
    }
  }
  const result = await applyGroupWithChecks(group, baseConfig, auth, makeRunner([]), gitAdapter)
  assert.equal(result.status, "skipped")
  assert.ok(result.detail.includes("orphan branch"))
})

test("applyGroupWithChecks invokes downstream check and blocks on incompatible", async () => {
  const group: UpdateGroup = { id: "ds", title: "ds", bump: "patch", breaking: false, updates: [patchUpdate] }
  const manifest = JSON.stringify({ dependencies: { foo: "1.0.0" } }, null, 2)
  const runner = makeRunner([
    { exitCode: 0, output: "ok" },
    { exitCode: 0, output: manifest },
    { exitCode: 0, output: "{\"lockfileVersion\":3}" },
    { exitCode: 0, output: "ok" }
  ])
  const downstream: DownstreamCheckSeam = {
    async check(req) {
      return { compatible: false, consumers: ["app-a"], detail: `${req.packageName} breaks app-a` }
    }
  }
  const events: string[] = []
  const result = await applyGroupWithChecks(group, baseConfig, auth, runner, makeGitAdapter(events), downstream)
  assert.equal(result.status, "error")
  assert.ok(result.detail.includes("breaks app-a"))
  assert.ok(!events.includes("publishFiles"))
})

test("applyGroupWithChecks rejects auth repo mismatch", async () => {
  const group: UpdateGroup = {
    id: "mismatch",
    title: "mismatch",
    bump: "patch",
    breaking: false,
    updates: [patchUpdate]
  }
  const badAuth: WriteAuthorization = {
    repo: { owner: "other", name: "repo" },
    baseSha: "b".repeat(40),
    baseBranch: "main",
    token: "test-token",
    labels: []
  }
  const events: string[] = []
  const result = await applyGroupWithChecks(group, baseConfig, badAuth, makeRunner([]), makeGitAdapter(events))
  assert.equal(result.status, "error")
  assert.ok(result.detail.includes("does not match"))
  assert.deepEqual(events, [])
})

test("applyGroupWithChecks rejects invalid baseSha", async () => {
  const group: UpdateGroup = { id: "badsha", title: "badsha", bump: "patch", breaking: false, updates: [patchUpdate] }
  const badAuth: WriteAuthorization = {
    repo,
    baseSha: "short",
    baseBranch: "main",
    token: "test-token",
    labels: []
  }
  const events: string[] = []
  const result = await applyGroupWithChecks(group, baseConfig, badAuth, makeRunner([]), makeGitAdapter(events))
  assert.equal(result.status, "error")
  assert.ok(result.detail.includes("baseSha"))
  assert.deepEqual(events, [])
})

test("applyGroupWithChecks rejects empty token", async () => {
  const group: UpdateGroup = { id: "notoken", title: "notoken", bump: "patch", breaking: false, updates: [patchUpdate] }
  const badAuth: WriteAuthorization = {
    repo,
    baseSha: "c".repeat(40),
    baseBranch: "main",
    token: "",
    labels: []
  }
  const events: string[] = []
  const result = await applyGroupWithChecks(group, baseConfig, badAuth, makeRunner([]), makeGitAdapter(events))
  assert.equal(result.status, "error")
  assert.ok(result.detail.includes("token"))
  assert.deepEqual(events, [])
})

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

test("summarizeResults counts each status", () => {
  const results: UpdateResult[] = [
    { group: { id: "a", title: "", bump: "patch", breaking: false, updates: [] }, status: "updated", detail: "" },
    { group: { id: "b", title: "", bump: "patch", breaking: false, updates: [] }, status: "pr-exists", detail: "" },
    { group: { id: "c", title: "", bump: "patch", breaking: false, updates: [] }, status: "pr-exists", detail: "" },
    { group: { id: "d", title: "", bump: "major", breaking: true, updates: [] }, status: "error", detail: "" },
    { group: { id: "e", title: "", bump: "minor", breaking: false, updates: [] }, status: "skipped", detail: "" },
    { group: { id: "f", title: "", bump: "minor", breaking: false, updates: [] }, status: "unsupported", detail: "" }
  ]
  assert.deepEqual(summarizeResults(results), { updated: 1, prExists: 2, skipped: 1, unsupported: 1, errors: 1 })
})

test("summarizeResults handles empty", () => {
  assert.deepEqual(summarizeResults([]), { updated: 0, prExists: 0, skipped: 0, unsupported: 0, errors: 0 })
})

// ---------------------------------------------------------------------------
// Config defaults
// ---------------------------------------------------------------------------

test("defaultConfig has sensible values", () => {
  assert.equal(defaultConfig.branchPrefix, "smithers/dependency-updates")
  assert.equal(defaultConfig.maxConcurrentUpdates, 5)
  assert.equal(defaultConfig.maxRetries, 2)
  assert.equal(defaultConfig.groupPatchMinor, true)
  assert.deepEqual(defaultConfig.prLabels, ["dependencies", "automated"])
})

// ---------------------------------------------------------------------------
// Workflow and factory.json: file-based assertions (no SDK import)
// ---------------------------------------------------------------------------

test("dependency-updates workflow file declares correct flow tag", () => {
  const src = readFileSync(new URL("../../../workflows/dependency-updates.ts", import.meta.url), "utf8")
  assert.ok(src.includes("Flow.make(\"dependency-updates\""))
  assert.ok(src.includes("CiJob.make"))
  assert.ok(src.includes("scan.ts"))
  assert.ok(src.includes("--cloud-preview"))
  assert.ok(!src.includes("--experimental-strip-types"))
  assert.ok(!src.includes("vibelang"))
  assert.ok(!src.includes("pnpm install"))
})

test("factory.json includes dependency-updates flow and trigger entries", () => {
  const raw = readFileSync(new URL("../../../factory.json", import.meta.url), "utf8")
  const factory = JSON.parse(raw) as {
    flows: ReadonlyArray<{ id: string; path: string; kind: string; modelInvocable: boolean }>
    contributes: {
      triggers: ReadonlyArray<{ on: string; flow: string; cron?: string; overlap?: string; catchUp?: string }>
    }
  }
  const flow = factory.flows.find((f) => f.id === "dependency-updates")
  assert.ok(flow, "flow entry missing in factory.json")
  assert.equal(flow.path, ".smithers/workflows/dependency-updates.ts")
  assert.equal(flow.kind, "ts")
  assert.equal(flow.modelInvocable, true)

  const cronTrigger = factory.contributes.triggers.find((t) => t.flow === "dependency-updates" && t.on === "cron")
  assert.ok(cronTrigger, "cron trigger missing")
  assert.equal(cronTrigger.cron, "0 15 * * 1")
  assert.equal(cronTrigger.overlap, "skip")
  assert.equal(cronTrigger.catchUp, "none")

  const manualTrigger = factory.contributes.triggers.find((t) => t.flow === "dependency-updates" && t.on === "manual")
  assert.ok(manualTrigger, "manual trigger missing")

  const flowIds = factory.flows.map((f) => f.id)
  const depIdx = flowIds.indexOf("dependency-updates")
  const freshIdx = flowIds.indexOf("docs-freshness")
  const syncIdx = flowIds.indexOf("docs-sync")
  assert.ok(depIdx > -1 && freshIdx > -1 && syncIdx > -1)
  assert.ok(depIdx < freshIdx, `dependency-updates (${depIdx}) must come before docs-freshness (${freshIdx})`)
  assert.ok(depIdx < syncIdx, `dependency-updates (${depIdx}) must come before docs-sync (${syncIdx})`)
})

// ---------------------------------------------------------------------------
// boundedFetch retries and timeout
// ---------------------------------------------------------------------------

test("boundedFetch retries on 500 and succeeds", async () => {
  let calls = 0
  const fetchFn: FetchFn = async () => {
    calls++
    if (calls < 3) return new Response("error", { status: 500 })
    return new Response("ok", { status: 200 })
  }
  const resp = await boundedFetch("https://example.com", fetchFn, 2)
  assert.equal(resp.status, 200)
  assert.equal(calls, 3)
})

test("boundedFetch does not retry 4xx", async () => {
  let calls = 0
  const fetchFn: FetchFn = async () => {
    calls++
    return new Response("not found", { status: 404 })
  }
  const resp = await boundedFetch("https://example.com", fetchFn, 2)
  assert.equal(resp.status, 404)
  assert.equal(calls, 1)
})

// ---------------------------------------------------------------------------
// Adapters: minimal fake-fetch test
// ---------------------------------------------------------------------------

import { createContainerRunner, createGitWriteAdapter, type ExecFn } from "../adapters.ts"

test("createGitWriteAdapter getArchive fetches public tar archive", async () => {
  const fetched: string[] = []
  const fakeFetch: FetchFn = async (url: string) => {
    fetched.push(url)
    return new Response(new Uint8Array([0x1f, 0x8b]), { status: 200 })
  }
  const adapter = createGitWriteAdapter(fakeFetch)
  const sha = "d".repeat(40)
  const archive = await adapter.getArchive({
    repo: { owner: "o", name: "r" },
    baseSha: sha,
    baseBranch: "main",
    token: "t",
    labels: []
  })
  assert.ok(archive.length > 0)
  assert.ok(fetched[0]?.includes(sha))
})

test("createGitWriteAdapter getArchive rejects invalid sha", async () => {
  const adapter = createGitWriteAdapter(async () => new Response("", { status: 200 }))
  await assert.rejects(
    () =>
      adapter.getArchive({
        repo: { owner: "o", name: "r" },
        baseSha: "short",
        baseBranch: "main",
        token: "t",
        labels: []
      }),
    /Invalid baseSha/
  )
})

test("createGitWriteAdapter publishFiles reads tree SHA from base commit", async () => {
  const sha = "e".repeat(40)
  const treeSha = "f".repeat(40)
  const calls: Array<{ url: string; method: string }> = []
  const fakeFetch: FetchFn = async (url: string, init?: RequestInit) => {
    const method = (init?.method ?? "GET").toUpperCase()
    calls.push({ url, method })
    if (url.includes("/git/ref/heads/main")) {
      return new Response(JSON.stringify({ object: { sha } }), { status: 200 })
    }
    if (url.includes("/pulls?state=open")) {
      return new Response(JSON.stringify([]), { status: 200 })
    }
    if (url.includes(`/git/commits/${sha}`) && method === "GET") {
      return new Response(JSON.stringify({ tree: { sha: treeSha } }), { status: 200 })
    }
    if (url.includes("/git/blobs") && method === "POST") {
      return new Response(JSON.stringify({ sha: "blobsha1" }), { status: 201 })
    }
    if (url.includes("/git/trees") && method === "POST") {
      const body = JSON.parse((init?.body as string) ?? "{}") as { base_tree: string }
      assert.equal(body.base_tree, treeSha, "base_tree must be tree SHA, not commit SHA")
      return new Response(JSON.stringify({ sha: "newTree" }), { status: 201 })
    }
    if (url.includes("/git/commits") && method === "POST") {
      return new Response(JSON.stringify({ sha: "newCommit" }), { status: 201 })
    }
    if (url.includes("/git/refs") && method === "POST") {
      return new Response(JSON.stringify({}), { status: 201 })
    }
    if (url.includes("/pulls") && method === "POST") {
      return new Response(JSON.stringify({ number: 99, html_url: "https://github.com/o/r/pull/99" }), { status: 201 })
    }
    return new Response("{}", { status: 200 })
  }
  const adapter = createGitWriteAdapter(fakeFetch)
  const result = await adapter.publishFiles(
    { repo: { owner: "o", name: "r" }, baseSha: sha, baseBranch: "main", token: "t", labels: [] },
    {
      branch: "smithers/dep/test",
      title: "Test PR",
      body: "body",
      files: [{ path: "package.json", content: "{}" }]
    }
  )
  assert.equal(result.number, 99)
  assert.ok(calls.some((c) => c.url.includes(`/git/commits/${sha}`) && c.method === "GET"))
})

test("createGitWriteAdapter publishFiles rejects disallowed file paths", async () => {
  const adapter = createGitWriteAdapter(async () => new Response("{}", { status: 200 }))
  await assert.rejects(
    () =>
      adapter.publishFiles(
        { repo: { owner: "o", name: "r" }, baseSha: "e".repeat(40), baseBranch: "main", token: "t", labels: [] },
        { branch: "b", title: "t", body: "b", files: [{ path: "src/evil.js", content: "" }] }
      ),
    /restricted/
  )
})

test("createGitWriteAdapter publishFiles fails on non-ok PR check response", async () => {
  const sha = "e".repeat(40)
  const fakeFetch: FetchFn = async (url: string) => {
    if (url.includes("/git/ref/heads/main")) {
      return new Response(JSON.stringify({ object: { sha } }), { status: 200 })
    }
    if (url.includes("/pulls?state=open")) {
      return new Response("forbidden", { status: 403 })
    }
    return new Response("{}", { status: 200 })
  }
  const adapter = createGitWriteAdapter(fakeFetch)
  await assert.rejects(
    () =>
      adapter.publishFiles(
        { repo: { owner: "o", name: "r" }, baseSha: sha, baseBranch: "main", token: "t", labels: [] },
        { branch: "b", title: "t", body: "b", files: [{ path: "package.json", content: "{}" }] }
      ),
    /Failed to check existing PRs/
  )
})

test("createContainerRunner uses docker spawn with no network", async () => {
  const capturedArgv: string[][] = []
  const fakeExec: ExecFn = async (argv) => {
    capturedArgv.push([...argv])
    return { exitCode: 0, stdout: "ok", stderr: "" }
  }
  const runner = createContainerRunner({ enabled: true }, fakeExec)
  const result = await runner.runFromArchive({
    archive: new Uint8Array([1, 2, 3]),
    command: "npm test",
    timeoutMs: 60_000
  })
  assert.equal(result.exitCode, 0)
  assert.equal(result.output, "ok")
  const argv = capturedArgv[0]!
  assert.ok(argv.includes("--network=none"), "must use --network=none")
  assert.ok(argv.includes("--cap-drop=ALL"), "must drop capabilities")
  assert.ok(argv.includes("--security-opt=no-new-privileges"), "must prevent privilege escalation")
  assert.ok(argv.includes("--user=node"), "must run as node user")
  assert.ok(!argv.includes("--network=host"), "must NOT use host network")
  assert.ok(argv[0] === "docker", "must use docker")
})

test("createContainerRunner registryNetwork passes custom network to argv", async () => {
  const capturedArgv: string[][] = []
  const fakeExec: ExecFn = async (argv) => {
    capturedArgv.push([...argv])
    return { exitCode: 0, stdout: "ok", stderr: "" }
  }
  const runner = createContainerRunner({ enabled: true, registryNetwork: "npm-only" }, fakeExec)
  await runner.runFromArchive({
    archive: new Uint8Array([1, 2, 3]),
    command: "npm ci",
    timeoutMs: 60_000
  })
  const argv = capturedArgv[0]!
  assert.ok(argv.includes("--network=npm-only"), `expected --network=npm-only, got ${argv.join(" ")}`)
  assert.ok(!argv.includes("--network=none"), "must not use none when registryNetwork set")
})

test("createContainerRunner rejects host network", () => {
  const fakeExec: ExecFn = async () => ({ exitCode: 0, stdout: "", stderr: "" })
  assert.throws(
    () => createContainerRunner({ enabled: true, registryNetwork: "host" }, fakeExec),
    /Rejected Docker network/
  )
})

test("createContainerRunner rejects bridge network", () => {
  const fakeExec: ExecFn = async () => ({ exitCode: 0, stdout: "", stderr: "" })
  assert.throws(
    () => createContainerRunner({ enabled: true, registryNetwork: "bridge" }, fakeExec),
    /Rejected Docker network/
  )
})

test("createContainerRunner rejects default network", () => {
  const fakeExec: ExecFn = async () => ({ exitCode: 0, stdout: "", stderr: "" })
  assert.throws(
    () => createContainerRunner({ enabled: true, registryNetwork: "default" }, fakeExec),
    /Rejected Docker network/
  )
})

test("createContainerRunner defaults to none without registryNetwork", async () => {
  const capturedArgv: string[][] = []
  const fakeExec: ExecFn = async (argv) => {
    capturedArgv.push([...argv])
    return { exitCode: 0, stdout: "", stderr: "" }
  }
  const runner = createContainerRunner({ enabled: true }, fakeExec)
  await runner.runFromArchive({
    archive: new Uint8Array([1]),
    command: "echo ok",
    timeoutMs: 60_000
  })
  assert.ok(capturedArgv[0]!.includes("--network=none"))
})

test("createContainerRunner rejects disallowed extra file paths", async () => {
  const fakeExec: ExecFn = async () => ({ exitCode: 0, stdout: "", stderr: "" })
  const runner = createContainerRunner({ enabled: true }, fakeExec)
  await assert.rejects(
    () =>
      runner.runFromArchive({
        archive: new Uint8Array([1]),
        command: "npm test",
        timeoutMs: 60_000,
        extraFiles: [{ path: "../etc/passwd", contentBase64: "dGVzdA==" }]
      }),
    /restricted/
  )
})
