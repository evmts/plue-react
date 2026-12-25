/**
 * The orders one recorded program can be given with what ships today, next to
 * the one Weave gives it. Every arm lowers to the same kind of graph and runs on
 * the same interpreter; only the waits differ.
 */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import { Graph } from "@smthrs/core"
import { FileSet, Plan } from "@smthrs/plan"
import { Effect } from "effect"
import type { Order, Wait } from "../src/Regions.ts"
import * as Weave from "../src/Weave.ts"

const wait = (on: number): Wait => ({ on, why: "reads what it wrote", at: "", gated: false })
const only = (waits: ReadonlyArray<ReadonlyArray<number>>): Order => ({
  steps: waits.length,
  waits: waits.map((each) => each.map(wait)),
  joins: []
})

/** `Node.all`: a step waits for the values it is given and nothing else. */
export const together: Weave.Arrange = ({ steps }) => only(steps.map(() => []))

/** `Node.andThen` all the way down: a step waits for the one before it. */
export const oneByOne: Weave.Arrange = ({ steps }) => only(steps.map((_, index) => index === 0 ? [] : [index - 1]))

/** The most exact spelling `Plan` has for a pattern. It takes any two globs to overlap, but not two trees. */
const read = (pattern: string) => pattern.endsWith("*") ? FileSet.Glob.make({ include: [pattern] }) : pattern
const write = (pattern: string) =>
  pattern.endsWith("/**") ? FileSet.TreeArtifact.make({ path: pattern.slice(0, -3) }) : read(pattern)

/**
 * `Plan.compile` over the graph's own drafts, with the effects put on them that
 * `Graph.build` leaves out, and its `dependsOn` honored at run time.
 *
 * `perCall: false` is what a declaration can say today: one list for every call.
 * `perCall: true` is the smallest useful change to the shipped design.
 */
export const compiled = (perCall: boolean): Weave.Arrange => (program) => {
  const { at, steps } = program
  // Rooted where the flow puts it, so the steps' references to each other resolve.
  const root = at.slice(0, -".map.all.".length)
  const drafts = Graph.drafts(Graph.build(Weave.lower(program, together(program)), undefined, { root }))
  const byId = new Map(steps.map((step, index) => [at + step.name, index]))
  const nodes = drafts.map((draft): Plan.NodeDraft => {
    const index = byId.get(draft.id)
    if (index === undefined) return draft
    const { effects, tool } = steps[index]!
    const { reads, writes } = perCall ? effects : tool.ceiling.effects
    return { ...draft, effects: { reads: reads.map(read), writes: writes.map(write), boundaryMode: "hard" } }
  })
  const plan = Effect.runSync(
    Plan.compile({ planId: "arm", flow: "arm", nodes }).pipe(Effect.provide(NodeCrypto.layerDigest))
  )
  return only(steps.map((step) => {
    const node = plan.nodes.find(({ id }) => id === at + step.name)!
    return node.dependsOn.flatMap((id) => byId.get(id) ?? [])
  }))
}

export const arms = {
  "all at once (today)": together,
  "one by one (today)": oneByOne,
  "Plan.compile, declared effects": compiled(false),
  "Plan.compile, per-call effects": compiled(true),
  "Weave": Weave.inOrder
} satisfies Record<string, Weave.Arrange>
