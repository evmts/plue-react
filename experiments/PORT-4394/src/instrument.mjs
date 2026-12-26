// Add one probe per region without moving any line. Pure functions get a
// wrapper that also records what each outermost call received and returned.
export function instrument(text, a, base, pure) {
  const edits = []
  const put = (pos, insert) => edits.push([pos, edits.length, insert])
  put(a.first, "globalThis.__w(" + base + ");")
  const entry = new Map([...pure].map(name => [name + "/0", name]))
  for (const r of a.regions) {
    const id = base + r.index
    const name = entry.get(r.key)
    if (name !== undefined) {
      const { form } = a.decls[name].pure
      if (form === "declaration") {
        put(r.start, "return __wc(" + id + "," + base + ",arguments,()=>{")
        put(r.stop, "})")
      } else {
        const [start, end] = a.decls[name].range
        put(start, "__wf(" + id + "," + base + "," + JSON.stringify(name) + ",")
        put(end, ")")
      }
      continue
    }
    const probe = (pure.has(r.owner) ? "__wp(" : "__w(") + id + ")"
    if (r.block) put(r.start, ";" + probe + ";")
    else { put(r.start, "(" + probe + ","); put(r.stop, ")") }
  }
  edits.sort((x, y) => x[0] - y[0] || x[1] - y[1])
  let out = ""
  let at = 0
  for (const [pos, , insert] of edits) { out += text.slice(at, pos) + insert; at = pos }
  out += text.slice(at)
  const constants = Object.keys(a.decls).filter(n => a.decls[n].pure?.data && a.decls[n].pure.data !== "primitive")
  return out + "\n;globalThis.__wk(" + base + (constants.length ? ",()=>[" + constants.join(",") + "]" : "") + ");"
}
