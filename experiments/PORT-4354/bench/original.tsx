// The prototype's canvas exactly as it ships, given a workflow of any size.
// Its one rule for an edit is the changed step and everything after it.
import { useState } from "react"
import { createRoot } from "react-dom/client"
import { flushSync } from "react-dom"
import "@xyflow/react/dist/style.css"
import "prototype/styles/tokens.css"
import "prototype/styles/app.css"
import "prototype/styles/canvas.css"
import { Canvas } from "prototype/components/Canvas.tsx"

const after = (spec, id) => {
  const found = new Set([id]), next = new Map()
  for (const edge of spec.edges) next.has(edge.from) ? next.get(edge.from).push(edge.to) : next.set(edge.from, [edge.to])
  for (const at of found) for (const to of next.get(at) ?? []) found.add(to)
  return found
}
let choose
const Page = ({ spec }) => {
  const [selected, set] = useState(null)
  choose = set
  const dirty = selected ? after(spec, selected) : new Set()
  const frame = { nodes: Object.fromEntries(spec.nodes.map(node => [node.id, dirty.has(node.id) ? "dirty" : "built"])), captions: {}, attempts: {}, settled: {}, activeEdges: [], zoom: 0.9 }
  return <Canvas spec={spec} frame={frame} selected={selected} onSelect={set} />
}
let root
window.bench = {
  open: (_run, spec) => { root = createRoot(document.getElementById("root")); flushSync(() => root.render(<Page spec={spec} />)) },
  pick: id => flushSync(() => choose(id)),
  answered: () => document.querySelectorAll('.fl-node[data-state="dirty"]').length,
  shown: () => document.querySelectorAll(".react-flow__node").length
}
