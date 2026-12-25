/**
 * Is the exact analysis right? The judge is always the package's own published
 * `FileSet.matchesPattern`, never this experiment's matcher.
 */
import * as FileSet from "@smthrs/plan/FileSet"
import * as KeyMaterial from "@smthrs/plan/KeyMaterial"
import * as Plan from "@smthrs/plan/Plan"
import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import * as Effect from "effect/Effect"
import assert from "node:assert/strict"
import { test } from "node:test"
import { explain, withExactAnalysis } from "../src/exactPlan.ts"
import * as PathIndex from "../src/pathIndex.ts"
import { overlaps, witness } from "../src/pathLanguage.ts"
import { random } from "./random.ts"

const glob = (...include: [string, ...Array<string>]): FileSet.Glob => ({ _tag: "Glob", include })
const tree = (path: string): FileSet.TreeArtifact => ({ _tag: "TreeArtifact", path })

/** Every path of up to `depth` segments over `names`. */
const paths = (names: ReadonlyArray<string>, depth: number): Array<string> => {
  let level = [...names]
  const all = [...level]
  for (let at = 1; at < depth; at++) {
    level = level.flatMap((path) => names.map((name) => `${path}/${name}`))
    all.push(...level)
  }
  return all
}

const segments = ["A", "B", "*", "A*", "*A", "A*B", "*B*", "**"]
const patterns = paths(segments, 3)
const universe = paths(["A", "B", "AA", "AB", "BA", "BB", "AAB", "ABB"], 4)

/** For each pattern, the universe paths the published matcher says it selects. */
const selected = patterns.map((pattern) => {
  const bits = new Uint32Array(Math.ceil(universe.length / 32))
  universe.forEach((path, at) => {
    if (FileSet.matchesPattern(pattern, path)) bits[at >>> 5]! |= 1 << (at & 31)
  })
  return bits
})

type Predicate = (left: FileSet.Entry, right: FileSet.Entry) => boolean

/** Counts pattern pairs the published matcher proves share a path while `predicate` calls them disjoint. */
const missed = (predicate: Predicate): number => {
  const entries = patterns.map((pattern) => glob(pattern))
  let count = 0
  for (let left = 0; left < patterns.length; left++) {
    for (let right = left; right < patterns.length; right++) {
      const shared = selected[left]!.some((word, at) => (word & selected[right]![at]!) !== 0)
      if (shared && !predicate(entries[left]!, entries[right]!)) count++
    }
  }
  return count
}

test(`never calls two of ${patterns.length} patterns disjoint when a path matches both`, () => {
  assert.equal(missed(overlaps), 0)
})

test("the check above catches predicates that are wrong", () => {
  const head = (entry: FileSet.Entry) => (entry as FileSet.Glob).include[0].split("/")[0]!
  // Comparing only first segments as text, and forgetting that `**` may match nothing.
  assert.ok(missed((left, right) => head(left) === head(right)) > 1_000)
  assert.ok(missed((left, right) => overlaps(left, right) && !(left as FileSet.Glob).include[0].startsWith("**/")) > 1_000)
})

test("every overlap it reports comes with a path the published matcher accepts for both", () => {
  let disjoint = 0
  let shared = 0
  for (let left = 0; left < patterns.length; left++) {
    for (let right = left; right < patterns.length; right++) {
      const path = witness(glob(patterns[left]!), glob(patterns[right]!))
      if (path === undefined) {
        disjoint++
        continue
      }
      shared++
      assert.ok(FileSet.workspaceRelative(path), path)
      assert.ok(FileSet.matchesPattern(patterns[left]!, path), `${patterns[left]} should match ${path}`)
      assert.ok(FileSet.matchesPattern(patterns[right]!, path), `${patterns[right]} should match ${path}`)
    }
  }
  assert.ok(disjoint > 10_000 && shared > 10_000, `${disjoint} disjoint, ${shared} shared`)
})

test("keeps the published answer for every pair the published predicate decides exactly", () => {
  const next = random(11)
  const name = () => next.pick(["src", "Src", "a.ts", "é", "e\u0301", "ß", "SS", "*", "dist"])
  const path = () => Array.from({ length: 1 + next.below(3) }, name).join(next.pick(["/", "\\"]))
  for (let round = 0; round < 20_000; round++) {
    const entry = (): FileSet.Entry => next.pick([path(), tree(path())])
    const pairs: ReadonlyArray<readonly [FileSet.Entry, FileSet.Entry]> = [[entry(), entry()], [path(), glob(path(), path())]]
    for (const [left, right] of pairs) {
      const says = JSON.stringify([left, right])
      assert.equal(overlaps(left, right), FileSet.overlaps(left, right), says)
      assert.equal(overlaps(right, left), FileSet.overlaps(right, left), says)
    }
  }
})

test("an exclusion never rules a pair out, because another filesystem may alias the spelling", () => {
  const most: FileSet.Glob = { _tag: "Glob", include: ["src/**"], exclude: ["src/gen/**"] }
  assert.equal(overlaps(most, glob("src/gen/**")), true)
  assert.equal(overlaps(most, glob("SRC/Gen/*.ts")), true)
})

test("the index returns exactly the owners a comparison with everything returns", () => {
  const next = random(7)
  const entry = (): FileSet.Entry => {
    const path = () => next.pick(patterns)
    return next.pick([glob(path()), glob(path(), path()), tree(path()), path()])
  }
  for (let round = 0; round < 1_500; round++) {
    const produced = Array.from({ length: 1 + next.below(12) }, () => Array.from({ length: next.below(3) }, entry))
    const query = Array.from({ length: 1 + next.below(3) }, entry)
    const expected = produced.flatMap((entries, owner) =>
      entries.some((left) => query.some((right) => overlaps(left, right))) ? [owner] : []
    )
    assert.deepEqual(PathIndex.make(produced)(query), expected)
  }
})

const draft = (
  id: string,
  reads: ReadonlyArray<FileSet.ReadEntry>,
  writes: ReadonlyArray<FileSet.Entry>,
  more: Partial<Plan.NodeDraft> = {}
): Plan.NodeDraft => ({
  id,
  material: { version: KeyMaterial.version, kind: "sealed", body: { id }, inputs: [], layers: [], capabilities: [] },
  effects: { reads, writes, boundaryMode: "hard" },
  ...more
})
type Compiled = Effect.Effect<Plan.Plan, { readonly code?: string }, never>
const compile = (nodes: ReadonlyArray<Plan.NodeDraft>) =>
  Plan.compile({ planId: "p", flow: "f", nodes }).pipe(Effect.provide(NodeCrypto.layer)) as unknown as Compiled
const today = (nodes: ReadonlyArray<Plan.NodeDraft>) => Effect.runPromise(compile(nodes))
const exact = (nodes: ReadonlyArray<Plan.NodeDraft>) => Effect.runPromise(withExactAnalysis(compile(nodes)))
const build = (name: string, strategy: Plan.PairStrategy = "serialize") =>
  draft(name, [glob(`packages/${name}/src/**`)], [tree(`packages/${name}/dist`)], { conflictStrategy: strategy })

test("two independent package builds: refused today, unordered under the exact analysis", async () => {
  await assert.rejects(today([build("a"), build("b")]), { code: "cycle" })
  const plan = await exact([build("a"), build("b")])
  assert.deepEqual(plan.nodes.map((node) => node.dependsOn), [[], []])
})

test("a flow that promises disjoint globs can keep that promise", async () => {
  const writer = (name: string) => draft(name, [], [glob(`packages/${name}/dist/**`)], { conflictStrategy: "fail" })
  await assert.rejects(today([writer("a"), writer("b")]), { code: "overlap_forbidden" })
  assert.equal((await exact([writer("a"), writer("b")])).nodes.length, 2)
  await assert.rejects(exact([writer("a"), { ...writer("b"), effects: writer("a").effects }]), { code: "overlap_forbidden" })
})

test("a real dependency through globs keeps its edge, with a path that explains it", async () => {
  const plan = await exact([draft("app", [glob("core/dist/**"), glob("app/src/**")], [tree("app/dist")]), draft("core", [glob("core/src/**")], [tree("core/dist")])])
  assert.deepEqual(plan.nodes.map((node) => [node.id, node.dependsOn]), [["app", ["core"]], ["core", []]])
  assert.deepEqual(explain(plan), [{ later: "app", earlier: "core", path: "core/dist/any" }])
})

test("a plan without a glob pair compiles to the same digest, so recorded approvals still match", async () => {
  const next = random(3)
  let compared = 0
  for (let round = 0; round < 300; round++) {
    const name = () => `${next.pick(["a", "b", "c"])}/${next.pick(["x", "y"])}`
    const nodes = Array.from({ length: 2 + next.below(6) }, (_, index) =>
      draft(`n${index}`, next.below(2) ? [name()] : [], [next.pick<FileSet.Entry>([name(), tree(next.pick(["a", "b/x"]))])]))
    const [left, right] = await Promise.all([Effect.runPromiseExit(compile(nodes)), Effect.runPromiseExit(withExactAnalysis(compile(nodes)))])
    assert.equal(left._tag, right._tag)
    if (left._tag === "Success" && right._tag === "Success") {
      assert.equal(left.value.digest, right.value.digest)
      compared++
    }
  }
  assert.ok(compared > 100, `${compared} plans compared`)
})

test("MIGRATION HAZARD: a recorded plan whose globs were serialized does not verify under the exact analysis", async () => {
  const writers = ["a", "b"].map((name) => draft(name, [], [glob(`${name}/**`)]))
  const recorded = JSON.parse(JSON.stringify(await today(writers)))
  const verify = Plan.verify(recorded).pipe(Effect.provide(NodeCrypto.layer)) as unknown as Compiled
  assert.equal((await Effect.runPromise(verify)).nodes.length, 2)
  await assert.rejects(Effect.runPromise(withExactAnalysis(verify)), { code: "invalid_plan" })
})

/** The published matcher as the judge of whole plans: unordered nodes must never share a path one of them writes. */
const unsafePairs = (plan: Plan.Plan, paths: ReadonlyArray<string>): number => {
  const after = new Map(plan.nodes.map((node) => [node.id, new Set(node.dependsOn)]))
  const reaches = (from: string, to: string, seen = new Set<string>()): boolean =>
    [...after.get(from)!].some((next) => next === to || (!seen.has(next) && (seen.add(next), reaches(next, to, seen))))
  const holds = (entries: ReadonlyArray<FileSet.Declaration>, path: string) =>
    FileSet.expand(entries).some((entry) => FileSet.contains(entry, path))
  let unsafe = 0
  for (const left of plan.nodes) {
    for (const right of plan.nodes) {
      if (left.id >= right.id || reaches(left.id, right.id) || reaches(right.id, left.id)) continue
      const shares = paths.some((path) =>
        (holds(left.effects.writes, path) && (holds(right.effects.writes, path) || holds(right.effects.reads, path))) ||
        (holds(right.effects.writes, path) && holds(left.effects.reads, path))
      )
      if (shares) unsafe++
    }
  }
  return unsafe
}

test("random plans: every pair that can touch one file is ordered", async () => {
  const next = random(29)
  const small = paths(["A", "B", "AB"], 3)
  let plans = 0
  let free = 0
  for (let round = 0; round < 600; round++) {
    const pattern = () => next.pick(patterns)
    const nodes = Array.from({ length: 2 + next.below(4) }, (_, index) =>
      draft(`n${index}`, next.below(2) ? [glob(pattern())] : [], next.below(4) ? [next.pick([glob(pattern()), tree(next.pick(["A", "B/A", "AB"]))])] : []))
    const exit = await Effect.runPromiseExit(withExactAnalysis(compile(nodes)))
    if (exit._tag === "Failure") continue
    plans++
    free += exit.value.nodes.filter((node) => node.dependsOn.length === 0).length
    assert.equal(unsafePairs(exit.value, small), 0, JSON.stringify(nodes.map((node) => node.effects)))
  }
  assert.ok(plans > 200 && free > plans, `${plans} plans, ${free} unordered nodes`)
})
