import type { CiResult } from "../protocol/CiRun.ts"

export function duration(ms: number) {
  if (ms < 1_000) return Math.round(ms) + "ms"
  if (ms < 60_000) return (ms / 1_000).toFixed(1) + "s"
  return Math.floor(ms / 60_000) + "m " + Math.floor(ms / 1_000 % 60) + "s"
}

export function selectedResult(results: readonly CiResult[], selected: string | null) {
  return results.find(r => r.label === selected) ?? results.find(r => r.status === "failed")
    ?? results.find(r => r.status === "running") ?? results.find(r => r.status === "waiting") ?? results.at(-1)
}

export function previousWork(results: readonly CiResult[]) {
  let total: number | undefined
  for (const result of results) {
    if (result.status === "hit" && result.savedMs !== undefined) total = (total ?? 0) + result.savedMs
  }
  return total
}

// Longest path ranks keep prerequisites ahead of dependants even if a plan arrives
// out of order. Missing prerequisites remain inspectable by name. No implicit edges.
function ranks(results: readonly CiResult[]) {
  const byLabel = new Map(results.map(r => [r.label, r]))
  const successors = new Map<string, CiResult[]>()
  const pending = new Map<string, number>()
  for (const r of results) {
    const needs = Array.from(new Set(r.needs)).filter(label => byLabel.has(label))
    pending.set(r.label, needs.length)
    for (const label of needs) {
      const list = successors.get(label) ?? []
      list.push(r)
      successors.set(label, list)
    }
  }
  const rank = new Map<string, number>()
  let ready = results.filter(r => pending.get(r.label) === 0)
  for (let depth = 0; ready.length; depth++) {
    const next: CiResult[] = []
    for (const r of ready) {
      rank.set(r.label, depth)
      for (const child of successors.get(r.label) ?? []) {
        const n = pending.get(child.label)! - 1
        pending.set(child.label, n)
        if (!n) next.push(child)
      }
    }
    ready = next
  }
  return { rank, successors }
}

export function layout(results: readonly CiResult[], vertical: boolean) {
  const { rank, successors } = ranks(results)
  const layers: CiResult[][] = []
  for (const r of results) (layers[rank.get(r.label) ?? 0] ??= []).push(r)
  const rows = layers.reduce((max, layer) => Math.max(max, layer.length), 1)
  const width = vertical ? 124 : 220
  const height = vertical ? 82 : 88
  const dx = vertical ? 140 : 308
  const dy = vertical ? 122 : 136
  const xMax = width + ((vertical ? rows : layers.length) - 1) * dx
  const yMax = height + ((vertical ? layers.length : rows) - 1) * dy
  const nodes = layers.flatMap((layer, depth) => layer.map((r, index) => {
    const lane = index + (rows - layer.length) / 2
    const x = (vertical ? lane : depth) * dx
    const y = (vertical ? depth : lane) * dy
    return {
      r, depth, x, y, hasOutput: successors.has(r.label),
      style: { left: x / xMax * 100 + "%", top: y + "px", width: width / xMax * 100 + "%", height: height + "px" },
    }
  }))
  const byLabel = new Map(nodes.map(n => [n.r.label, n]))
  const edges = nodes.flatMap(to => Array.from(new Set(to.r.needs)).flatMap(label => {
    const from = byLabel.get(label)
    if (!from || from.depth >= to.depth) return []
    const x = from.x + (vertical ? width / 2 : width)
    const y = from.y + (vertical ? height : height / 2)
    const u = to.x + (vertical ? width / 2 : 0)
    const v = to.y + (vertical ? 0 : height / 2)
    const path = to.depth > from.depth + 1
      // Route longer dependencies around intermediate cards.
      ? vertical ? `M${x} ${y} v8 q0 12 12 12 H${xMax + 4} q12 0 12 12 V${v - 32} q0 12 -12 12 H${u + 12} q-12 0 -12 12 v8`
      : `M${x} ${y} h12 q16 0 16 -16 V-4 q0 -16 16 -16 H${u - 44} q16 0 16 16 V${v - 16} q0 16 16 16 h12`
      : vertical ? `M${x} ${y} C${x} ${y + 26} ${u} ${v - 26} ${u} ${v}`
      : `M${x} ${y} C${x + 52} ${y} ${u - 52} ${v} ${u} ${v}`
    return [{ from: from.r, to: to.r, path }]
  }))
  return { nodes, edges, xMax, yMax }
}

export function adjacent(nodes: ReturnType<typeof layout>["nodes"], index: number, key: string) {
  if (key === "Home") return nodes[0]
  if (key === "End") return nodes.at(-1)
  const start = nodes[index]!
  const horizontal = key === "ArrowRight" || key === "ArrowLeft"
  const sign = key === "ArrowRight" || key === "ArrowDown" ? 1 : -1
  let nearest, distance = Infinity
  for (const node of nodes) {
    const dx = node.x - start.x
    const dy = node.y - start.y
    const forward = (horizontal ? dx : dy) * sign
    const across = Math.abs(horizontal ? dy : dx)
    if (forward > 0 && forward + 2 * across < distance) {
      distance = forward + 2 * across
      nearest = node
    }
  }
  return nearest
}
