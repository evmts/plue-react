import assert from "node:assert/strict"
import { existsSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { digest } from "../src/observe.mjs"
import { compare, covers, preview, renderComparison, renderPreview } from "../src/receipt.mjs"
import { execute } from "../src/execute.mjs"
import { flowUrl, openWorld, situations } from "../study/situations.mjs"

const planned = { where: "local", path: "workspace/a", op: "create", digest: digest("a") }
const receipt = { flow: "f", writes: { local: ["workspace/a", "workspace/out/**"] }, effects: [planned], basis: [] }
const made = { where: "local", path: "workspace/a", op: "create", digest: digest("a"), kind: "file", mode: 0o644 }
const verdict = (effects, extra = {}) => compare(receipt, { effects, problems: [], failed: false, ...extra })

test("a declared folder covers what is below it and nothing beside it", () => {
  assert.ok(covers(["out/**"], "out/x/y"))
  assert.ok(!covers(["out/**"], "output"))
  assert.ok(!covers(["out"], "out/x"))
})

test("match needs every prediction, no extra change and no gap", () => {
  assert.equal(verdict([made]).verdict, "match")
  assert.equal(verdict([]).differences[0].kind, "did not happen")
  assert.equal(verdict([made], { problems: ["gap"] }).verdict, "incomplete")
  assert.equal(verdict([made], { failed: true }).verdict, "mismatch")
  assert.equal(verdict([], { problems: ["gap"] }).verdict, "mismatch")
})

test("a predicted path with other content, type or permissions is a difference", () => {
  assert.equal(verdict([{ ...made, digest: digest("b") }]).differences[0].kind, "different content")
  assert.equal(verdict([{ ...made, kind: "link" }]).differences[0].kind, "not a regular file")
  assert.equal(verdict([{ ...made, mode: 0o755 }]).differences[0].kind, "unexpected permissions")
})

test("an extra change says whether the flow had declared the place", () => {
  assert.equal(verdict([made, { ...made, path: "workspace/out/x" }]).differences[0].kind, "not predicted")
  assert.equal(verdict([made, { ...made, path: "workspace/b" }]).differences[0].kind, "not declared")
})

test("a second write to a predicted remote key is a difference", () => {
  const put = { where: "store", path: "k", op: "change", digest: digest("a"), accepted: true }
  const remote = { ...receipt, writes: { store: ["k"] }, effects: [{ where: "store", path: "k", op: "change", digest: digest("a") }] }
  assert.equal(compare(remote, { effects: [put], problems: [] }).verdict, "match")
  assert.equal(compare(remote, { effects: [put, put], problems: [] }).verdict, "mismatch")
})

test("a plan that reaches outside its declaration is refused", () => {
  const flow = { name: "f", writes: { local: ["workspace/a"] }, plan: () => [{ where: "local", path: "workspace/b", op: "create" }] }
  assert.throws(() => preview(flow, { root: "/", remotes: {} }), /does not declare: workspace\/b/)
})

test("the flow does not run when something it read has changed since the preview", async () => {
  const situation = situations.find(({ id }) => id === "release-1")
  const world = await openWorld(situation)
  const { default: flow } = await import(flowUrl(situation))
  const before = preview(flow, world)
  writeFileSync(join(world.root, "workspace/changes/c.md"), "bump: major\n\nNew\n")
  const local = await execute(before, world, { flowUrl: flowUrl(situation) })
  assert.equal(local.verdict, "stale")
  assert.deepEqual(local.moved, ["list workspace/changes"])
  const again = preview(flow, world)
  world.remotes.registry.state.set("releases/2.0.0", "taken")
  assert.equal((await execute(again, world, { flowUrl: flowUrl(situation) })).verdict, "stale")
  assert.deepEqual(world.remotes.registry.journal, [])
  await world.close()
})

// Documented blind spot. If this starts failing, the observer got better: update the README.
test("known blind spot: a write outside the observed folders still reads as a match", async () => {
  const situation = situations.find(({ id }) => id === "release-1")
  const world = await openWorld(situation)
  const { default: flow } = await import(flowUrl(situation))
  const seedUrl = new URL("./blind-spot-seeds.mjs", import.meta.url).href
  const result = await execute(preview(flow, world), world, { flowUrl: flowUrl(situation), seedUrl, seed: "outside" })
  assert.ok(existsSync(`${world.root}-outside.txt`))
  assert.equal(result.verdict, "match")
  await world.close()
})

test("the text names the changes and the differences", () => {
  assert.match(renderPreview({ ...receipt, onFailure: "It stops." }), /will make 1 change\.\n {2}create workspace\/a\n/)
  const text = renderComparison(verdict([made, { ...made, path: "workspace/b" }]))
  assert.match(text, /differs from the preview/)
  assert.match(text, /not declared: create workspace\/b/)
})
