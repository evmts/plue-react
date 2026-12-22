import { Action, Flow, Graph } from "@smthrs/flow"
import { Schema } from "effect"

// Keep both declarations at module scope. A helper returning a declaration
// can lose its frame to tail-call elimination in JavaScriptCore.
const Declared = Action.make("provenance/declared", {
  payload: { value: Schema.Number },
  success: Schema.Number
})

const Entry = Flow.make("provenance/entry", {
  payload: {},
  success: Schema.Number,
  body: () => Declared.call({ value: 1 })
})

const nodes = Graph.nodes(Graph.build(Entry, {}))
console.log(JSON.stringify({
  action: nodes.find((node) => node.ast._tag === "ActionCall")?.declaredAt,
  flow: nodes.find((node) => node.ast._tag === "FlowCall")?.declaredAt
}))
