import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import { FlowEngine } from "@smthrs/engine"
import { Action, Flow, Graph, Interpreter } from "@smthrs/flow"
import * as Node from "@smthrs/plan/Node"
import { Effect, Exit, Layer, Schema } from "effect"
import { expect, it } from "vitest"
import { expectGated } from "../src/PlanAssertions.ts"

const rev = { rev: Schema.String }
const Review = Action.make("demo/Review", {
  payload: rev,
  success: Schema.Struct({ ok: Schema.Boolean }),
  error: Schema.String
})
const Publish = Action.make("demo/Publish", { payload: rev, success: Schema.String })
type Body = Node.Node<string, string, any>
const review = (rev: any) => Review.call({ rev })
const publish = (rev: any): Body => Publish.call({ rev })
const stop = () => Node.succeed("stopped") as Body
const reject = () => Node.fail("rejected") as Body
const when = (asked: Node.Node<any, string, any>, yes: () => Body, no: () => Body): Body =>
  asked.pipe(Node.branch({ if: (a) => a.ok, then: yes, else: no }))
const flows: Record<string, (r: any) => Body> = {
  "gated two rounds": (r) =>
    when(
      stop().pipe(Node.bindPlanned(() => review(r))),
      () => publish(r),
      () => when(review("r2"), () => publish("r2"), stop)
    ),
  "gated mapped answer": (r) =>
    review(r).pipe(Node.map((a) => !a.ok), Node.branch({ if: (no) => no, then: stop, else: () => publish(r) })),
  "gated failing guard": (r) =>
    when(review(r), stop, () => stop().pipe(Node.bindPlanned(reject))).pipe(Node.andThen(publish(r))),
  "missing_node never called": stop,
  "ungated_step no review": publish,
  "ungated_step inverted": (r) => when(review(r), stop, () => publish(r)),
  "ungated_step recovered": (r) =>
    when(review(r).pipe(Node.catch({ onFailure: () => Node.succeed({ ok: true }) })), () => publish(r), stop),
  "ungated_step ignored": (r) => when(review(r), () => review("r2").pipe(Node.andThen(publish(r))), stop),
  "ungated_step recovery": (r) =>
    when(review(r), () => publish(r), reject).pipe(Node.catch({ onFailure: () => publish(r) }))
}
const run = async (body: (r: any) => Body, ...answers: Array<Exit.Exit<any, string>>) => {
  const flow = Flow.make("demo/Release", {
    payload: rev,
    success: Schema.String,
    error: Schema.String,
    body: ({ rev }) => body(rev)
  })
  const gate = expectGated(Graph.build(flow, { rev: "r1" }), { step: Publish, by: Review, denies: [{ ok: false }] })
  const code = await Effect.runPromise(
    Effect.match(gate, { onFailure: (error) => error.code, onSuccess: () => "gated" })
  )
  let at = 0
  let ok = false
  let leaked = false
  const layers = Layer.mergeAll(
    Review.toLayer(() =>
      Effect.suspend(() => {
        const answer = answers[at++] ?? answers.at(-1)!
        ok = Exit.isSuccess(answer) && answer.value.ok
        return answer
      })
    ),
    Publish.toLayer(() =>
      Effect.sync(() => {
        leaked ||= !ok
        return "published"
      })
    ),
    Interpreter.layer(flow)
  ).pipe(Layer.provideMerge(Layer.mergeAll(Action.layerImplementations, FlowEngine.layerMemory, NodeCrypto.layer)))
  const exit = await Effect.runPromiseExit<any, any>(
    flow.execute({ rev: "r1" }, { executionId: "run" }).pipe(Effect.provide(layers), Effect.scoped) as any
  )
  return { code, leaked, value: Exit.isSuccess(exit) && exit.value }
}
const yes = Exit.succeed({ ok: true })
const no = Exit.succeed({ ok: false })
it.each(Object.entries(flows))("%s", async (name, body) => {
  const runs = [await run(body, no), await run(body, Exit.fail("down")), await run(body, yes, no), await run(body, yes)]
  expect(runs[0]!.code).toBe(name.split(" ")[0])
  expect(runs.some((one) => one.leaked)).toBe(name.startsWith("ungated"))
  expect(runs[3]!.value).toBe(/inverted|never/.test(name) ? "stopped" : "published")
})
