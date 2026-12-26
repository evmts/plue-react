/** What someone who writes a flow with `@smthrs/flow` meets today, end to end, on the published packages. */
import { Action, Flow, Graph } from "@smthrs/flow"
import * as Node from "@smthrs/plan/Node"
import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import * as Plan from "@smthrs/plan/Plan"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import assert from "node:assert/strict"
import { test } from "node:test"
import { withExactAnalysis } from "../src/exactPlan.ts"

const build = (name: string) =>
  Action.make(`build/${name}`, { payload: {}, success: Schema.Number }).annotate(Flow.EffectsDeclaration, {
    reads: [{ _tag: "Glob", include: [`packages/${name}/src/**`] }],
    writes: [{ _tag: "TreeArtifact", path: `packages/${name}/dist` }],
    boundaryMode: "hard"
  })

const Site = build("site")
const Api = build("api")
const BuildBoth = Flow.make("build/both", {
  payload: {},
  success: Schema.Struct({ site: Schema.Number, api: Schema.Number }),
  body: () => Node.all({ site: Site.call({}), api: Api.call({}) })
})

const compile = () =>
  Plan.compile({ planId: "p", flow: "build/both", nodes: Graph.drafts(Graph.build(BuildBoth, {})) }).pipe(Effect.provide(NodeCrypto.layer)) as unknown as Effect.Effect<Plan.Plan>

test("a flow that builds two unrelated packages side by side does not compile today", async () => {
  await assert.rejects(Effect.runPromise(compile()), (error: { code: string; message: string }) => {
    assert.equal(error.code, "cycle")
    assert.match(error.message, /packages\/api\/src/)
    return true
  })
})

test("the same flow compiles under the exact analysis, and the two builds are unordered", async () => {
  const plan = await Effect.runPromise(withExactAnalysis(compile()))
  const builds = plan.nodes.filter((node) => node.effects.writes.length > 0)
  assert.equal(builds.length, 2)
  for (const node of builds) assert.deepEqual(node.dependsOn.filter((id) => builds.some((other) => other.id === id)), [])
})
