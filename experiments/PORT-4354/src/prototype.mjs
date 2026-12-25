// Turns the flow the historical prototype draws into a run the forecast reads,
// so both answer for the same steps, tiers, durations and prices.
// It is read the kindest way: the host shares results and every sealed step is saved.
// A payload field that names a node is a value it reads. Every other edge is order.
export function fromPrototype(flow, { skipped = [], shares = true } = {}) {
  const works = node => node.kind !== "trigger" && node.kind !== "branch" && node.kind !== "merge"
  const nodes = flow.nodes.filter(works), ids = new Set(nodes.map(node => node.id))
  const before = id => flow.edges.filter(edge => edge.to === id).flatMap(edge => ids.has(edge.from) ? [edge.from] : before(edge.from))
  const after = id => flow.edges.filter(edge => edge.from === id).flatMap(edge => [edge.to, ...after(edge.to)])
  const links = nodes.flatMap(node => {
    const reads = new Set(node.payload.map(field => field.from?.split(".")[0]).filter(from => ids.has(from) && from !== node.id))
    return [...new Set([...reads, ...before(node.id)])].map(from => ({ from, to: node.id, reads: reads.has(from) }))
  })
  const gates = flow.nodes.filter(node => node.kind === "branch").flatMap(node => before(node.id).flatMap(by =>
    [...new Set(after(node.id))].filter(id => ids.has(id)).map(step => ({ step, by, on: "value" }))))
  for (const edge of flow.edges) if (edge.reason === "failure" && ids.has(edge.to)) gates.push({ step: edge.to, by: edge.from, on: "failure" })
  const steps = nodes.map((node, i) => {
    const off = skipped.includes(node.id)
    return { id: node.id, name: node.title === node.tag ? node.tag : node.title, tier: node.tier, shared: node.tier === "sealed", person: node.kind === "human",
      outcome: off ? "skipped" : "built", samples: off ? [] : [node.ms], costs: off ? [] : [node.cost ?? 0], moves: 1,
      began: off ? undefined : i * 2, ended: off ? undefined : i * 2 + 1 }
  })
  return { title: flow.title, id: flow.id, runs: 1, exact: true, shares, steps, links, gates }
}
