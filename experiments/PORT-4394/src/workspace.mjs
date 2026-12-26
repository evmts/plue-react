// Facts about modules that need more than one file: which file an import names
// and which functions stay pure across imports.

export const code = /\.[cm]?[jt]sx?$/
export const extensions = [".mjs", ".js", ".mts", ".ts", ".jsx", ".tsx", ".json"]

// A function is pure only when everything it uses is, across every import.
// `read` returns { analysis, edges } for a workspace module or undefined.
export function purity(read) {
  const settled = new Map()
  function closure(module, name) {
    const out = new Map()
    const todo = [[module, name]]
    while (todo.length) {
      const [m, n] = todo.pop()
      const key = m + "\0" + n
      if (out.has(key)) continue
      const file = read(m)
      const d = file?.analysis.decls?.[n]
      if (!d) return undefined
      if (d.kind === "import") {
        const target = resolveExport(read, file.edges[d.spec], d.imported)
        if (!target || target.name === "*") return undefined
        out.set(key, { module: m, name: n, import: target })
        todo.push([target.module, target.name])
        continue
      }
      if (!d.pure || file.analysis.coarse) return undefined
      out.set(key, { module: m, name: n })
      for (const dep of d.pure.deps) todo.push([m, dep])
    }
    return out
  }
  return (module, name) => {
    const key = module + "\0" + name
    if (!settled.has(key)) settled.set(key, closure(module, name))
    return settled.get(key)
  }
}

// Follow re-exports to the declaration, or to a whole namespace ("*").
export function resolveExport(read, module, name, seen = new Set()) {
  if (!module) return undefined
  if (name === "*") return { module, name: "*" }
  const key = module + "\0" + name
  if (seen.has(key)) return undefined
  seen.add(key)
  const file = read(module)
  const a = file?.analysis
  if (!a || a.opaque) return undefined
  const e = a.exports[name]
  if (e?.local !== undefined) {
    const d = a.decls[e.local]
    return d?.kind === "import" ? resolveExport(read, file.edges[d.spec], d.imported, seen) : { module, name: e.local }
  }
  if (e) return resolveExport(read, file.edges[e.spec], e.imported, seen)
  for (const spec of a.stars) {
    const found = resolveExport(read, file.edges[spec], name, seen)
    if (found) return found
  }
  return undefined
}
