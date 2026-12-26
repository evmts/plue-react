// Workflows of any size with the prototype's vocabulary: tiers, decisions,
// value links and order links. The same seed always gives the same workflow.
export function graph(size, seed = 1) {
  let state = seed * 2654435761 | 0
  const next = () => { state = state + 0x6d2b79f5 | 0; let t = Math.imul(state ^ state >>> 15, 1 | state); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296 }
  const names = ["github/list-issues", "triage/relevance", "coding/reproduce", "proc/spawn", "coding/edit-atom", "repository/jev-semantic-check", "github/open-pr", "slack/post"]
  const width = Math.max(1, Math.round(Math.sqrt(size) / 2)), steps = [], links = [], gates = []
  for (let i = 0; i < size; i++) {
    const roll = next(), tier = roll < .72 ? "sealed" : roll < .9 ? "compensable" : "irreversible"
    const ms = Math.round(Math.exp(6 + next() * 5)), row = Math.floor(i / width), off = row > 0 && next() < .06
    steps.push({ id: "n" + i, name: `${names[next() * names.length | 0]}-${i}`, tier, shared: tier === "sealed" && next() < .9, outcome: off ? "skipped" : "built",
      samples: off ? [] : Array.from({ length: 5 }, () => Math.round(ms * (.7 + next() * .8))), costs: off ? [] : [tier === "compensable" ? +(next() * 3).toFixed(2) : 0],
      moves: 1, began: off ? undefined : i * 2, ended: off ? undefined : i * 2 + 1 })
    if (!row) continue
    const seen = new Set()
    for (let k = 1 + (next() * 2.4 | 0); k; k--) {
      const near = (row - 1) * width + Math.max(0, Math.min(width - 1, i % width + Math.round((next() - .5) * 4)))
      const from = next() < .1 ? next() * row * width | 0 : near
      if (!seen.has(from)) { seen.add(from); links.push({ from: "n" + from, to: "n" + i, reads: next() < .8 }) }
    }
    if (off) gates.push({ step: "n" + i, by: links.at(-1).from, on: "value" })
  }
  return { title: `Generated ${size}`, id: `g${size}`, runs: 5, exact: true, shares: true, steps, links, gates }
}

// The same workflow in the prototype's own types, for its own canvas.
export const asPrototype = run => ({ id: run.id, title: run.title, klass: "Use case", summary: "", nodes: run.steps.map(step => ({ id: step.id, kind: "action", title: step.name, tag: step.name, tier: step.tier,
  summary: step.id, payload: [], success: "string", key: "", ms: step.samples.at(-1) ?? 0 })), edges: run.links.map((link, i) => ({ id: "e" + i, from: link.from, to: link.to, reason: link.reads ? "value" : "continuation" })) })
