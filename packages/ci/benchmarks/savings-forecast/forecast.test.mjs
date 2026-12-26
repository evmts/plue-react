import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { gitAdapter, jjAdapter, run, walk } from "./history.mjs"
import { decide, fitMean, fitRidge, forecast, leaveOneOut, median } from "./forecast.mjs"
import { applyChanges, blastRadius, buildGraph, digestFile, reusedAt } from "./reuse.mjs"
import { load, measure, protocol, render, scoreSealed, seal, sha256 } from "./run.mjs"

const { test } = process.env.VITEST ? await import("vitest") : await import("node:test")

const tree = (texts) => new Map(Object.entries(texts).map(([path, text]) => [path, digestFile(path, text)]))
const workspace = {
  "package.json": `{"name":"root"}`,
  "pnpm-lock.yaml": "",
  "README.md": "",
  "packages/a/package.json": `{"name":"@x/a"}`,
  "packages/a/src/index.ts": `export * from "./util.js"`,
  "packages/a/src/util.ts": "",
  "packages/a/src/lonely.ts": "",
  "packages/a/test/util.test.ts": `import { u } from "../src/util"`,
  "packages/a/test/data.txt.in": "",
  "packages/b/package.json": `{"name":"@x/b"}`,
  "packages/b/src/index.ts": `import "@x/a"\nimport "react"`,
  "packages/b/test/index.test.ts": `import "../src/index.ts"`,
  "packages/c/package.json": `{"name":"@x/c"}`,
  "packages/c/test/missing.test.ts": `import "./generated"`,
  "packages/c/src/other.ts": "",
  "packages/c/test/fixtures/app/package.json": `{"name":"app"}`,
  "packages/c/test/fixtures/app/main.ts": ""
}
const A = "packages/a/test/util.test.ts"
const B = "packages/b/test/index.test.ts"
const C = "packages/c/test/missing.test.ts"

test("a change reaches exactly the tests that can read it", () => {
  const graph = buildGraph(tree(workspace))
  assert.deepEqual(graph.tests, [A, B, C])
  const affected = (...paths) => [...graph.affected(paths)].sort()
  assert.deepEqual(affected("README.md"), [])
  assert.deepEqual(affected("packages/a/src/util.ts"), [A, B])
  assert.deepEqual(affected("packages/a/src/lonely.ts"), [])
  assert.deepEqual(affected("packages/a/package.json"), [A, B])
  assert.deepEqual(affected("packages/a/test/data.txt.in"), [A])
  assert.deepEqual(affected("pnpm-lock.yaml"), [A, B, C])
  assert.deepEqual(affected("packages/c/src/other.ts"), [C], "an unresolved import depends on its whole package")
  assert.deepEqual(affected("packages/c/test/fixtures/app/main.ts"), [C], "fixtures belong to every enclosing package")
})

test("a whole-package dependency includes what that package imports", () => {
  const graph = buildGraph(tree({
    "low/package.json": `{"name":"low"}`,
    "low/src/index.ts": "",
    "mid/package.json": `{"name":"mid"}`,
    "mid/src/main.ts": `import "low"`,
    "top/package.json": `{"name":"top"}`,
    "top/top.test.ts": `import "mid/built"`
  }))
  assert.deepEqual([...graph.affected(["low/src/index.ts"])], ["top/top.test.ts"])
})

test("vendored copies are neither tests nor import targets", () => {
  const graph = buildGraph(tree({
    ".repos/lib/package.json": `{"name":"lib"}`,
    ".repos/lib/src/index.ts": "",
    ".repos/lib/index.test.ts": "",
    "own.test.ts": `import "lib"`
  }))
  assert.deepEqual(graph.tests, ["own.test.ts"])
  assert.equal(graph.affected([".repos/lib/src/index.ts"]).size, 0)
})

test("tsconfig aliases resolve, with comments and trailing commas", () => {
  const graph = buildGraph(tree({
    "tsconfig.json": `{ // aliases\n "compilerOptions": { "paths": { "~/*": ["./src/*"], }, }, }`,
    "src/one.ts": "",
    "src/two.ts": "",
    "test/one.test.ts": `import "~/one"`
  }))
  assert.equal(graph.affected(["src/one.ts"]).size, 1)
  assert.equal(graph.affected(["src/two.ts"]).size, 0)
})

test("additions, deletions and edited tests are never counted as reused", () => {
  const files = tree(workspace)
  const before = buildGraph(files)
  const step = (changes) => reusedAt(before, buildGraph(applyChanges(files, changes)), changes.map((c) => c.path))
  assert.deepEqual(step([{ path: "packages/a/src/util.ts", digest: undefined }]), [C])
  assert.deepEqual(step([{ path: B, digest: { imports: [] } }]), [A, C])
  assert.deepEqual(step([{ path: "packages/b/test/new.test.ts", digest: { imports: [] } }]), [A, B, C])
})

test("compiler cases depend on the compiler source and their own baselines", () => {
  const graph = buildGraph(
    tree({
      "tsc/internal/checker.go": "",
      "tsc/internal/checker_test.go": "",
      "tsc/testdata/tests/cases/compiler/one.ts": "",
      "tsc/testdata/tests/cases/compiler/two.ts": ""
    }),
    true
  )
  assert.equal(graph.affected(["tsc/internal/checker.go"]).size, 2)
  assert.equal(graph.affected(["tsc/internal/checker_test.go"]).size, 0)
  assert.deepEqual(
    [...graph.affected(["tsc/testdata/baselines/reference/one(target=es5).js"])],
    ["tsc/testdata/tests/cases/compiler/one.ts"]
  )
  assert.equal(blastRadius(graph, 10), 1)
})

test("both history adapters parse changes and file bodies", () => {
  const replies = {
    diff: "D\0old.ts\0M\0a b.ts\0",
    "cat-file": "abc blob 3\nx\ny\nr:gone missing\ndef commit 2\nzz\nabc blob 2\nok\n"
  }
  const git = gitAdapter((args) => Buffer.from(replies[args[0]]))
  assert.deepEqual(git.changes("p", "c"), [{ deleted: true, path: "old.ts" }, { deleted: false, path: "a b.ts" }])
  assert.deepEqual(git.read("r", ["one", "gone", "module", "two"]), ["x\ny", "", "", "ok"])
  const mark = "\0@@smithers-forecast@@\0"
  const jj = jjAdapter((args) =>
    Buffer.from(args[0] === "diff" ? "R\0old.ts\0new.ts\0C\0kept.ts\0copy.ts\0" : `${mark}b\0B${mark}a\0A`)
  )
  assert.deepEqual(jj.changes("p", "c"), [
    { deleted: true, path: "old.ts" },
    { deleted: false, path: "new.ts" },
    { deleted: false, path: "copy.ts" }
  ])
  assert.deepEqual(jj.read("r", ["a", "b", "none"]), ["A", "B", ""])
})

test("remembered import targets never outlive a moved file", () => {
  const texts = { "0": { "a.ts": "", "a.test.ts": `import "./a"` }, "1": { "a.ts": "// edit" }, "2": { "a.tsx": "" } }
  const history = {
    files: () => ["a.ts", "a.test.ts"],
    changes: (_, commit) =>
      commit === "1"
        ? [{ deleted: false, path: "a.ts" }]
        : [{ deleted: true, path: "a.ts" }, { deleted: false, path: "a.tsx" }],
    read: (revision, paths) => paths.map((path) => texts[revision][path] ?? "")
  }
  const steps = [...walk(history, ["0", "1", "2"], false)]
  assert.equal(steps[1].graph.resolved, steps[0].graph.resolved)
  assert.notEqual(steps[2].graph.resolved, steps[1].graph.resolved)
  assert.equal(steps[2].graph.affected(["a.tsx"]).size, 1)
})

test("a child process receives text and returns bytes", () => {
  const out = run(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"], "caf\u00e9\n")
  assert.ok(Buffer.isBuffer(out))
  assert.equal(out.toString(), "caf\u00e9\n")
})

test("features stop where the scored window starts", () => {
  const { priorCommits, scoredCommits } = protocol.window
  const total = priorCommits + scoredCommits + 1
  const read = []
  const history = {
    commits: () => Array.from({ length: total }, (_, i) => String(i)),
    files: () => ["package.json", "a.ts", "a.test.ts"],
    changes: (_, commit) => {
      read.push(Number(commit))
      return [{ deleted: false, path: Number(commit) % 2 ? "a.ts" : "README.md" }]
    },
    read: (_, paths) => paths.map((path) => path === "a.test.ts" ? `import "./a"` : "")
  }
  const features = measure({ commit: "tip", history, part: "features", repo: "x/y" })
  assert.equal(Math.max(...read), priorCommits)
  read.length = 0
  const outcome = measure({ commit: "tip", history, part: "outcome", repo: "x/y" })
  assert.equal(Math.min(...read), priorCommits + 1)
  assert.equal(outcome.from, features.to)
  assert.equal(outcome.reuse, 0.5)
})

const line = Array.from({ length: 12 }, (_, i) => ({ repo: `r${i}`, x: [i, 1], y: 0.1 + i * 0.05 }))

test("ridge recovers a line, ignores constant features and clips to a share", () => {
  const model = fitRidge(line, 1e-9)
  assert.ok(Math.abs(model([4.5, 1]) - 0.325) < 1e-6)
  assert.equal(model([1000, 1]), 1)
  assert.equal(model([-1000, 1]), 0)
})

test("the held-out outcome cannot influence its own forecast", () => {
  const changed = line.map((row, i) => i === 3 ? { ...row, y: 0.99 } : row)
  const fit = (rows) => fitRidge(rows, 1)
  const { actual: _a, covered: _c, error: _e, ...before } = leaveOneOut(line, fit, 0.8)[3]
  const { actual: _x, covered: _y, error: _z, ...after } = leaveOneOut(changed, fit, 0.8)[3]
  assert.deepEqual(after, before)
})

test("jackknife+ takes the documented ranks and gives no range from too few rows", () => {
  const rows = [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8].map((y) => ({ x: [0], y }))
  const range = forecast(rows, [0], fitMean, 0.8)
  const low = rows.map((_, i) => {
    const others = rows.filter((_, j) => j !== i)
    const m = others.reduce((a, r) => a + r.y, 0) / 8
    return m - Math.abs(rows[i].y - m)
  }).sort((a, b) => a - b)
  assert.equal(range.lower, Math.max(0, low[1]))
  assert.deepEqual(forecast(rows.slice(0, 3), [0], fitMean, 0.8).lower, 0)
  assert.deepEqual(forecast(rows.slice(0, 3), [0], fitMean, 0.8).upper, 1)
  assert.equal(median([3, 1, 2, 10]), 2.5)
})

test("the decision follows the fixed thresholds", () => {
  const verdict = (covered, error, sealedCovered) =>
    decide(protocol.decision, { baseline: { medianError: 0.2 }, model: { covered, medianError: error }, sealedCovered })
      .verdict
  assert.equal(verdict(13, 0.16, 2), "go")
  assert.equal(verdict(13, 0.16, 1), "inconclusive")
  assert.equal(verdict(12, 0.1, 3), "inconclusive")
  assert.equal(verdict(11, 0.1, 3), "kill")
  assert.equal(verdict(18, 0.2, 3), "kill")
  assert.equal(verdict(18, 0.17, 3), "inconclusive")
})

test("sealing refuses known outcomes, and scoring refuses altered forecasts or training rows", () => {
  const features = new Map()
  const outcomes = new Map()
  line.forEach((row) => {
    features.set(row.repo, { repo: row.repo, to: "cut", x: row.x, priorReuse: row.y })
    outcomes.set(row.repo, { from: "cut", reuse: row.y })
  })
  for (const repo of protocol.sealed) features.set(repo, { repo, to: "cut", x: [5, 1], priorReuse: 0 })
  const bytes = Buffer.from(JSON.stringify(seal({ features, outcomes })))
  const later = new Map(outcomes)
  for (const repo of protocol.sealed) later.set(repo, { from: "cut", reuse: 0.35 })
  assert.throws(() => seal({ features, outcomes: later }), /already measured/)
  assert.equal(scoreSealed({ features, outcomes: later }, bytes, sha256(bytes)).sealed.model.covered, 3)
  assert.throws(() => scoreSealed({ features, outcomes: later }, bytes, "0"), /digest/)
  assert.throws(() => scoreSealed({ features, outcomes }, bytes, sha256(bytes)), /no measured outcome/)
  later.set("r1", { from: "cut", reuse: 0.9 })
  assert.throws(() => scoreSealed({ features, outcomes: later }, bytes, sha256(bytes)), /training rows changed/)
})

test("the recorded forecasts and scores reproduce from the recorded measurements", () => {
  const at = (name) => fileURLToPath(new URL(`results/${name}`, import.meta.url))
  const data = load(at("measurements.jsonl"))
  const sealedBytes = readFileSync(at("sealed.json"))
  const before = new Map([...data.outcomes].filter(([repo]) => !protocol.sealed.includes(repo)))
  assert.equal(before.size, 18)
  assert.equal(render(seal({ features: data.features, outcomes: before })), sealedBytes.toString())
  const digest = "79cf0d2c6b179ae88b7b8ffb74bb6e40033b1e546d1b479726adf8ab3128d153"
  assert.equal(render(scoreSealed(data, sealedBytes, digest)), readFileSync(at("score.json"), "utf8"))
})
