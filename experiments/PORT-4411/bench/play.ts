import { Graph } from "@smthrs/flow"
import { type Played, play } from "../src/forecast.ts"
import { type Arm, declare } from "./harness.ts"
import type { Card, Input } from "./inputs.ts"

/** Reads a stand-in call's own length back off its planned payload. */
export const durationOf = (input: Input, ms: (card: Card, column: number) => number = (card, column) => card.ms[column]!) =>
(node: Graph.GraphNode): number => {
  const payload = node.payload as { readonly column: string; readonly item: Card }
  return ms(payload.item, input.columns.indexOf(payload.column))
}

export interface Forecast {
  readonly makespan: number
  readonly firstFinished: number
  readonly nodes: number
}

const firstFinished = (graph: Graph.Graph, seen: Played, last: string) =>
  Math.min(
    ...Graph.nodes(graph)
      .filter((node) => seen.calls.has(node.id) && (node.payload as { readonly column?: string } | undefined)?.column === last)
      .map((node) => seen.calls.get(node.id)!.end)
  )

/** Plays one arm on one input: what it would take if the engine cost nothing. */
export const forecast = (arm: Arm, input: Input): Forecast => {
  const graph = Graph.build(declare(arm, input), { input: null })
  const seen = play(graph, { duration: durationOf(input) })
  return {
    makespan: seen.makespan,
    firstFinished: firstFinished(graph, seen, input.columns.at(-1)!),
    nodes: Graph.nodes(graph).length
  }
}
