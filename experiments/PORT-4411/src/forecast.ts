/**
 * Plays a built graph forward with known call durations.
 *
 * The graph is the one `Graph.build` returns, so the forecast sees whatever
 * shape a bound was drawn as: batches, lanes, gates, or an open capacity whose
 * seats go through the same `Pool` a real run uses.
 *
 * It plays the path on which every call succeeds. Recovery arms are skipped,
 * both arms of a branch are played, and engine time is not modelled.
 */
import { Graph } from "@smthrs/flow"
import { KeyMaterial } from "@smthrs/plan"
import { type Limits, Open, Pool, regions } from "./capacity.ts"

export interface Played {
  readonly makespan: number
  readonly calls: ReadonlyMap<string, { readonly start: number; readonly end: number }>
}

export interface Options {
  readonly duration: (node: Graph.GraphNode) => number
  /** Plays the same plan under another bound. Only a capacity plan has one to replace. */
  readonly limits?: Limits | undefined
}

export const play = (graph: Graph.Graph, options: Options): Played => {
  const nodes = Graph.nodes(graph)
  const edges = Graph.edges(graph)
  const recovery = new Set(edges.filter((edge) => edge.reason === "failure").map((edge) => edge.to))
  const readers = new Map<string, Array<string>>(nodes.map((node) => [node.id, []]))
  // What a node waits for in full, and how many of its members a join waits for.
  const needs = new Map<string, number>()
  const missing = new Map<string, number>()
  const members = new Map<string, Set<string>>()
  for (const node of nodes) {
    if (recovery.has(node.id)) continue
    if (node.ast._tag === "Race") {
      if (node.ast.mode !== "quorum") throw new Error(`"${node.id}" cancels its losers, which a forecast does not play.`)
      missing.set(node.id, node.ast.count)
      members.set(node.id, new Set(edges.filter((edge) => edge.to === node.id && edge.reason === "value").map((edge) => edge.from)))
    }
    // The set the interpreter settles before it runs the node.
    const reads = KeyMaterial.dependencies(node.draft.material).filter((id) => !recovery.has(id))
    for (const id of reads) readers.get(id)!.push(node.id)
    needs.set(node.id, reads.filter((id) => members.get(node.id)?.has(id) !== true).length)
  }

  const { limits, seats } = regions(graph)
  const pools = limits.map((declared) => new Pool(options.limits ?? declared))
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const calls = new Map<string, { start: number; end: number }>()
  const running = new Map<string, number>()
  const done = new Set<string>()
  let now = 0

  const begin = (id: string) => {
    const end = now + options.duration(byId.get(id)!)
    calls.set(id, { start: now, end })
    running.set(id, end)
  }
  const ready = (first: string) => {
    const queue = [first]
    while (queue.length > 0) {
      const id = queue.pop()!
      const node = byId.get(id)!
      if (node.ast._tag === "ActionCall" && node.ast.action !== Open.name) {
        const seat = seats.get(id)
        if (seat === undefined) begin(id)
        else pools[seat.pool]!.offer(seat)
      } else queue.push(...settle(id))
    }
  }
  const settle = (id: string): ReadonlyArray<string> => {
    if (done.has(id)) return []
    done.add(id)
    const freed: Array<string> = []
    for (const reader of readers.get(id)!) {
      if (members.get(reader)?.has(id) === true) missing.set(reader, missing.get(reader)! - 1)
      else needs.set(reader, needs.get(reader)! - 1)
      if (done.has(reader) || needs.get(reader)! > 0 || (missing.get(reader) ?? 0) > 0) continue
      freed.push(reader)
    }
    // Reversed onto a stack, so plan order is the order of admission.
    return freed.reverse()
  }
  const admit = () => {
    for (const pool of pools) for (const id of pool.admit()) begin(id)
  }

  // Listed before any is played: playing one can free another later in this list.
  const roots = nodes.filter((node) =>
    !recovery.has(node.id) && needs.get(node.id) === 0 && !missing.has(node.id)
  )
  for (const node of roots) ready(node.id)
  admit()
  while (running.size > 0) {
    now = Math.min(...running.values())
    // Everything that ends now ends before anything is admitted.
    const ended = [...running].filter(([, end]) => end === now).map(([id]) => id)
    for (const id of ended) {
      running.delete(id)
      const seat = seats.get(id)
      if (seat !== undefined) pools[seat.pool]!.release(seat)
    }
    for (const id of ended) for (const next of settle(id)) ready(next)
    admit()
  }
  const stuck = nodes.find((node) => !recovery.has(node.id) && !done.has(node.id) && !calls.has(node.id))
  if (stuck !== undefined) throw new Error(`The forecast never reached "${stuck.id}".`)
  return { makespan: now, calls }
}
