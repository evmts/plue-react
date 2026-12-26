// Text form of a small object graph, including shared references, holes,
// key order and frozen objects. Anything that is not plain data returns
// undefined, and the caller must then treat the call as unobservable.
//
// makeCodec is self-contained: replay evaluates its source in a fresh realm,
// so revived values have that realm's prototypes.
export function makeCodec(isProxy, shared) {
  const limit = { nodes: 500, depth: 60, text: 32768 }
  const kinds = new Map([[Object.prototype, "O"], [null, "N"], [Array.prototype, "A"], [Map.prototype, "M"], [Set.prototype, "S"], [RegExp.prototype, "R"],
    ...[Error, TypeError, RangeError, SyntaxError, URIError].map(e => [e.prototype, "E" + e.name])])
  const errors = { Error, TypeError, RangeError, SyntaxError, URIError }
  const fail = {}

  function encode(roots) {
    const ids = new Map()
    const nodes = []
    let text = 0
    function value(v, depth) {
      switch (typeof v) {
        case "string":
          if ((text += v.length) > limit.text) throw fail
          return v
        case "boolean": return v
        case "number": return Number.isFinite(v) && !Object.is(v, -0) ? v : ["n", Object.is(v, -0) ? "-0" : String(v)]
        case "undefined": return ["u"]
        case "bigint": return ["b", String(v)]
        case "object": break
        default: throw fail
      }
      if (v === null) return null
      const known = ids.get(v)
      if (known !== undefined) return ["o", known]
      if (nodes.length >= limit.nodes || depth > limit.depth || isProxy(v) || shared.has(v)) throw fail
      const kind = kinds.get(Object.getPrototypeOf(v))
      if (!kind) throw fail
      const id = nodes.length
      ids.set(v, id)
      const node = [kind]
      nodes.push(node)
      const keys = Reflect.ownKeys(v)
      const frozen = !Object.isExtensible(v)
      const hidden = kind === "A" ? "length" : kind === "R" ? "lastIndex" : undefined
      const props = []
      for (const key of keys) {
        if (typeof key === "symbol") throw fail
        const d = Object.getOwnPropertyDescriptor(v, key)
        if (key === hidden) { if (d.writable === frozen) throw fail; continue }
        // An error's stack names a source position, which every edit moves.
        if (kind[0] === "E" && key === "stack") continue
        if (!("value" in d) || d.writable === frozen || d.configurable === frozen) throw fail
        if (!d.enumerable && !(kind[0] === "E" && (key === "message" || key === "cause"))) throw fail
        if (kind === "A" && !(String(key >>> 0) === key)) throw fail
        if (kind === "M" || kind === "S" || kind === "R") throw fail
        if ((text += key.length) > limit.text) throw fail
        props.push([key, value(d.value, depth + 1)])
      }
      node.push(frozen ? 1 : 0, props)
      if (kind === "A") node.push(v.length)
      if (kind === "R") node.push(v.source, v.flags, v.lastIndex)
      if (kind === "M") { const list = []; Map.prototype.forEach.call(v, (x, k) => { list.push([value(k, depth + 1), value(x, depth + 1)]) }); node.push(list) }
      if (kind === "S") { const list = []; Set.prototype.forEach.call(v, x => { list.push(value(x, depth + 1)) }); node.push(list) }
      return ["o", id]
    }
    try {
      const top = roots.map(r => value(r, 0))
      return JSON.stringify([top, nodes])
    } catch (error) {
      if (error !== fail) throw error
      return undefined
    }
  }

  function decode(text) {
    const [top, nodes] = JSON.parse(text)
    const made = nodes.map(n => {
      const kind = n[0]
      if (kind === "O") return {}
      if (kind === "N") return Object.create(null)
      if (kind === "A") return new Array(n[3])
      if (kind === "M") return new Map()
      if (kind === "S") return new Set()
      if (kind === "R") { const r = new RegExp(n[3], n[4]); r.lastIndex = n[5]; return r }
      const e = new errors[kind.slice(1)]()
      delete e.message
      return e
    })
    const value = v => {
      if (!Array.isArray(v)) return v
      if (v[0] === "o") return made[v[1]]
      if (v[0] === "u") return undefined
      if (v[0] === "b") return BigInt(v[1])
      return Number(v[1])
    }
    nodes.forEach((n, i) => {
      const target = made[i]
      for (const [key, v] of n[2]) Object.defineProperty(target, key, { value: value(v), writable: true, configurable: true,
        enumerable: !(n[0][0] === "E" && (key === "message" || key === "cause")) })
      if (n[0] === "M") for (const [k, v] of n[3]) target.set(value(k), value(v))
      if (n[0] === "S") for (const v of n[3]) target.add(value(v))
    })
    nodes.forEach((n, i) => { if (n[1]) Object.freeze(made[i]) })
    return top.map(value)
  }

  // One observed call: what went in, and what the caller could see after it.
  function outcome(args, run) {
    let result
    let threw = false
    try { result = run() } catch (error) { threw = true; result = error }
    return { result, threw, text: encode([args, threw, result]) }
  }
  return { encode, decode, outcome }
}
