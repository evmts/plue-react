// Put a recorder between every top-level function and its callers. Test files and node_modules stay untouched.
import { key } from "./analyze.mjs"

export function instrument(m, project) {
  const nodes = project.eligibility()
  const edits = []
  // First, so that a module which throws while loading still counts as loaded.
  const head = `globalThis.__behavior.loaded(${JSON.stringify(m.path)});`
  let tail = "\n"
  const consts = new Set()
  for (const d of m.decls.values()) {
    if (d.kind === "const") { consts.add(d.name); continue }
    if (d.kind !== "fn") continue
    const id = JSON.stringify(key(m.path, d.name))
    const n = nodes.get(key(m.path, d.name))
    const mode = n.why ? "hit" : "call"
    // `this`, `new` and generator objects depend on the function itself, so its module stands in for it.
    if (d.issues.has("this") || d.node.generator) continue
    let length = d.node.params.findIndex((p) => p.type === "AssignmentPattern" || p.type === "RestElement")
    if (length < 0) length = d.node.params.length
    const params = Array.from({ length }, (_, i) => "$" + i).join(",")
    if (d.node.type === "FunctionDeclaration") {
      // Renaming the original keeps hoisting: a call before this module has run still goes through the recorder.
      const inner = d.name + "$recorded"
      edits.push([d.node.id.start, d.node.id.end, inner])
      if (d.exported) edits.push([d.whole.start, d.node.start, ""])
      tail += `${d.exported ? "export " : ""}function ${d.name}(${params}){return globalThis.__behavior.${mode}(${id},${inner},arguments)}\n`
    } else {
      edits.push([d.node.start, d.node.start, `globalThis.__behavior.wrap(${id},${JSON.stringify(mode)},${JSON.stringify(d.name)},${length},`])
      edits.push([d.node.end, d.node.end, ")"])
    }
  }
  for (const c of consts) tail += `globalThis.__behavior.constant(${JSON.stringify(key(m.path, c))},()=>${c});\n`
  let code = m.code
  for (const [a, b, text] of edits.sort((x, y) => y[0] - x[0] || y[1] - x[1])) code = code.slice(0, a) + text + code.slice(b)
  return head + code + tail
}
