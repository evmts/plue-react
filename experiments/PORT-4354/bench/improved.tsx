// The best this stack can do with the same drawing library: a linear layout,
// only the visible steps mounted, a plain card when zoomed out, stable node
// objects so an answer redraws what changed, and the same forecast.
import { useCallback, useMemo, useState } from "react"
import { createRoot } from "react-dom/client"
import { flushSync } from "react-dom"
import { Handle, Position, ReactFlow, ReactFlowProvider, useStore } from "@xyflow/react"
import "@xyflow/react/dist/style.css"
import "prototype/styles/tokens.css"
import "prototype/styles/app.css"
import "prototype/styles/canvas.css"
import { FlowNode } from "prototype/components/FlowNode.tsx"
import { compile, edit, MAYBE, RUN } from "../src/forecast.mjs"
import { layout } from "../src/layout.mjs"

const near = state => state.transform[2] > 0.35
const Step = props => useStore(near) ? <FlowNode {...props} /> : <div style={{ width: 228, height: 88, background: props.data.state === "dirty" ? "var(--warning)" : "var(--border-strong)" }}>
  <Handle type="target" position={Position.Top} isConnectable={false} /><Handle type="source" position={Position.Bottom} isConnectable={false} /></div>
const nodeTypes = { flow: Step }
let choose, flow
const Page = ({ run, spec }) => {
  const [selected, set] = useState(null)
  choose = set
  const graph = useMemo(() => compile(run), [run])
  const base = useMemo(() => {
    const { x, y } = layout(graph)
    const make = (state, i, on) => ({ id: spec.nodes[i].id, type: "flow", position: { x: x[i] * 1.12, y: y[i] * 1.25 }, width: 228, height: 88, draggable: false, connectable: false, data: { spec: spec.nodes[i], state, selected: on, cursor: false } })
    return { make, still: spec.nodes.map((_, i) => make("built", i, false)), dirty: spec.nodes.map((_, i) => make("dirty", i, false)) }
  }, [graph, spec])
  const edges = useMemo(() => spec.edges.map(edge => ({ id: edge.id, source: edge.from, target: edge.to, type: "straight" })), [spec])
  const says = useMemo(() => selected ? edit(graph, [selected]) : undefined, [graph, selected])
  const nodes = useMemo(() => !says ? base.still : base.still.map((node, i) => {
    const live = says.state[i] === RUN || says.state[i] === MAYBE
    return node.id === selected ? base.make("dirty", i, true) : live ? base.dirty[i] : node
  }), [base, says, selected])
  window.answer = says
  const init = useCallback(instance => { flow = instance }, [])
  return <ReactFlow nodes={nodes} edges={edges} nodeTypes={nodeTypes} onInit={init} onlyRenderVisibleElements fitView minZoom={0.005} maxZoom={1.6}
    nodesDraggable={false} nodesConnectable={false} edgesFocusable={false} proOptions={{ hideAttribution: true }} onNodeClick={(_, node) => set(node.id)} />
}
let root
window.bench = {
  open: (run, spec) => { root = createRoot(document.getElementById("root")); flushSync(() => root.render(<ReactFlowProvider><Page run={run} spec={spec} /></ReactFlowProvider>)) },
  pick: id => flushSync(() => choose(id)),
  near: id => { const node = flow.getNode(id); flow.setCenter(node.position.x + 114, node.position.y + 44, { zoom: 1 }) },
  answered: () => window.answer.run + window.answer.maybe,
  shown: () => document.querySelectorAll(".react-flow__node").length
}
