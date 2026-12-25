// Which top-level functions are closed over nothing but data and each other? Those can be replayed anywhere.
import { createHash } from "node:crypto"
import { posix } from "node:path"
import { parseSync } from "vite"

const sha = (s) => createHash("sha256").update(s).digest("hex").slice(0, 24)
const position = new Set(["start", "end", "loc", "range", "parent"])
/** Syntax only: comments, layout and quoting do not count as a change. */
export const shape = (node) => sha(JSON.stringify(node, function(k, v) {
  if (position.has(k) || (k === "raw" && this.type === "Literal")) return undefined
  return typeof v === "bigint" ? v + "n" : v
}))

// No clock, randomness, locale, I/O or realm-wide state.
const pureGlobals = new Set(`undefined NaN Infinity Object Array String Number Boolean Math JSON Map Set WeakMap WeakSet
RegExp BigInt Symbol Error TypeError RangeError SyntaxError parseInt parseFloat isNaN isFinite encodeURIComponent
decodeURIComponent encodeURI decodeURI Int8Array Uint8Array Uint8ClampedArray Int16Array Uint16Array Int32Array
Uint32Array Float32Array Float64Array BigInt64Array BigUint64Array ArrayBuffer DataView TextEncoder TextDecoder
structuredClone`.split(/\s+/))
const banned = new Set(["prototype", "__proto__", "constructor", "stack", "random", "captureStackTrace", "stackTraceLimit",
  "caller", "callee", "__defineGetter__", "__defineSetter__", "lastMatch"])
const bannedName = (name) => banned.has(name) || /^toLocale/.test(name)

function bindings(pattern, out) {
  switch (pattern?.type) {
    case "Identifier": out.add(pattern.name); break
    case "ObjectPattern": for (const p of pattern.properties) bindings(p.type === "RestElement" ? p.argument : p.value, out); break
    case "ArrayPattern": for (const p of pattern.elements) bindings(p, out); break
    case "AssignmentPattern": bindings(pattern.left, out); break
    case "RestElement": bindings(pattern.argument, out); break
  }
  return out
}
const isFunction = (n) => n?.type === "FunctionDeclaration" || n?.type === "FunctionExpression" || n?.type === "ArrowFunctionExpression"
const children = function*(node) {
  for (const k in node) {
    if (position.has(k)) continue
    const v = node[k]
    if (Array.isArray(v)) { for (const c of v) if (c && typeof c.type === "string") yield c }
    else if (v && typeof v.type === "string") yield v
  }
}
function hoistVars(node, out) {
  if (node.type === "VariableDeclaration" && node.kind === "var") for (const d of node.declarations) bindings(d.id, out)
  for (const c of children(node)) if (!isFunction(c) && !/^Class/.test(c.type)) hoistVars(c, out)
}
function hoistBlock(body, out) {
  for (const s of body) {
    if (s.type === "VariableDeclaration" && s.kind !== "var") for (const d of s.declarations) bindings(d.id, out)
    else if ((s.type === "FunctionDeclaration" || s.type === "ClassDeclaration") && s.id) out.add(s.id.name)
  }
}

/** Free names of a node, how each is used, and every construct that rules out a replay. */
export function inspect(root) {
  const refs = new Map()
  const issues = new Set()
  const free = (name, scope) => { for (let s = scope; s; s = s.up) if (s.names.has(name)) return false; return true }
  const ref = (name, scope, use) => {
    if (!free(name, scope)) return
    if (!refs.has(name)) refs.set(name, new Set())
    refs.get(name).add(use)
  }
  const root_ = (n) => { while (n.type === "MemberExpression" || n.type === "ParenthesizedExpression" || n.type === "ChainExpression") n = n.object ?? n.expression; return n }
  const write = (target, scope) => {
    if (target.type === "Identifier") {
      if (free(target.name, scope)) issues.add("writes " + target.name)
      ref(target.name, scope, "value")
    } else if (target.type === "MemberExpression") {
      const r = root_(target)
      if (r.type === "Identifier" && free(r.name, scope)) issues.add("mutates " + r.name)
      visit(target, scope)
    } else pattern(target, scope, true)
  }
  // Binding names are declarations; defaults and computed keys are expressions. `assign` marks destructuring writes.
  const pattern = (p, scope, assign) => {
    if (!p) return
    switch (p.type) {
      case "Identifier": if (assign) write(p, scope); break
      case "MemberExpression": write(p, scope); break
      case "ObjectPattern":
        for (const q of p.properties) {
          if (q.type === "RestElement") { pattern(q.argument, scope, assign); continue }
          if (q.computed) visit(q.key, scope)
          else if (bannedName(q.key.name ?? q.key.value)) issues.add("reads " + (q.key.name ?? q.key.value))
          pattern(q.value, scope, assign)
        }
        break
      case "ArrayPattern": for (const q of p.elements) pattern(q, scope, assign); break
      case "AssignmentPattern": pattern(p.left, scope, assign); visit(p.right, scope); break
      case "RestElement": pattern(p.argument, scope, assign); break
      default: visit(p, scope)
    }
  }
  const fn = (n, up) => {
    if (n.async) issues.add("async")
    const names = new Set()
    if (n.type === "FunctionExpression" && n.id) names.add(n.id.name)
    for (const p of n.params) bindings(p, names)
    if (n.type !== "ArrowFunctionExpression") names.add("arguments")
    const scope = { names, up }
    for (const p of n.params) pattern(p, scope)
    if (n.body.type === "BlockStatement") {
      const inner = block(new Set(), scope)
      hoistVars(n.body, inner.names)
      hoistBlock(n.body.body, inner.names)
      for (const s of n.body.body) visit(s, inner)
    } else visit(n.body, scope)
  }
  const block = (names, up) => ({ names, up })
  function visit(n, scope) {
    if (!n) return
    switch (n.type) {
      case "Identifier": ref(n.name, scope, "value"); return
      case "ThisExpression": issues.add("this"); return
      case "MemberExpression":
        if (n.computed) {
          visit(n.object, scope)
          visit(n.property, scope)
          if (n.property.type === "Literal" && bannedName(String(n.property.value))) issues.add("reads " + n.property.value)
          return
        }
        if (bannedName(n.property.name)) issues.add("reads " + n.property.name)
        if (n.object.type === "Identifier") ref(n.object.name, scope, "." + n.property.name)
        else visit(n.object, scope)
        return
      case "CallExpression":
      case "NewExpression": {
        const c = n.callee
        if (c.type === "Identifier") ref(c.name, scope, "call")
        else visit(c, scope)
        const onObject = c.type === "MemberExpression" && c.object.type === "Identifier" && c.object.name === "Object"
        for (const a of n.arguments) {
          if (a.type === "Identifier" && !onObject) ref(a.name, scope, "arg")
          else visit(a, scope)
        }
        return
      }
      case "BinaryExpression":
        visit(n.left, scope)
        if (n.operator === "instanceof" && n.right.type === "Identifier") ref(n.right.name, scope, "call")
        else visit(n.right, scope)
        return
      case "Property": if (n.computed) visit(n.key, scope); visit(n.value, scope); return
      case "AssignmentExpression": write(n.left, scope); visit(n.right, scope); return
      case "UpdateExpression": write(n.argument, scope); return
      case "UnaryExpression": if (n.operator === "delete") write(n.argument, scope); else visit(n.argument, scope); return
      case "FunctionDeclaration":
      case "FunctionExpression":
      case "ArrowFunctionExpression": fn(n, scope); return
      case "ClassDeclaration":
      case "ClassExpression": {
        issues.add("class")
        const inner = block(new Set(n.id ? [n.id.name] : []), scope)
        visit(n.superClass, inner)
        for (const m of n.body.body) {
          if (m.computed) visit(m.key, inner)
          if (m.type === "StaticBlock") { const b = block(new Set(), inner); hoistBlock(m.body, b.names); for (const s of m.body) visit(s, b) }
          else visit(m.value, inner)
        }
        return
      }
      case "BlockStatement": {
        const inner = block(new Set(), scope)
        hoistBlock(n.body, inner.names)
        for (const s of n.body) visit(s, inner)
        return
      }
      case "SwitchStatement": {
        visit(n.discriminant, scope)
        const inner = block(new Set(), scope)
        for (const c of n.cases) hoistBlock(c.consequent, inner.names)
        for (const c of n.cases) { visit(c.test, inner); for (const s of c.consequent) visit(s, inner) }
        return
      }
      case "ForStatement":
      case "ForInStatement":
      case "ForOfStatement": {
        if (n.await) issues.add("async")
        const inner = block(new Set(), scope)
        const head = n.init ?? n.left
        if (head) hoistBlock([head], inner.names)
        if (n.type === "ForStatement") { visit(n.init, inner); visit(n.test, inner); visit(n.update, inner) }
        else {
          if (head.type === "VariableDeclaration") visit(head, inner)
          else write(head, inner)
          visit(n.right, inner)
        }
        visit(n.body, inner)
        return
      }
      case "CatchClause": {
        const inner = block(bindings(n.param, new Set()), scope)
        pattern(n.param, inner)
        visit(n.body, inner)
        return
      }
      case "VariableDeclaration":
        for (const d of n.declarations) { pattern(d.id, scope); visit(d.init, scope) }
        return
      case "LabeledStatement": visit(n.body, scope); return
      case "BreakStatement":
      case "ContinueStatement": return
      case "AwaitExpression":
      case "ImportExpression":
      case "MetaProperty":
      case "Super": issues.add(n.type); for (const c of children(n)) if (n.type !== "MetaProperty") visit(c, scope); return
      default: for (const c of children(n)) visit(c, scope)
    }
  }
  if (isFunction(root)) fn(root, undefined)
  else visit(root, undefined)
  return { refs, issues }
}

/** One module as named declarations plus everything else, in a form that can be compared with a later version. */
export function analyzeModule(path, code) {
  const { program, errors } = parseSync(path + ".js", code)
  if (errors.length) throw new SyntaxError(path + ": " + errors[0].message)
  const m = { path, code, imports: new Map(), exports: new Map(), stars: [], decls: new Map(), rest: [], order: [] }
  const from = (s) => /^\.\.?\//.test(s) ? posix.join(posix.dirname(path), s) : null
  const rest = (node) => {
    const { refs, issues } = inspect(node)
    m.rest.push({ hash: shape(node), refs, issues })
    m.order.push(shape(node))
  }
  const declare = (name, kind, node, whole, exported) => {
    // Skip the declared name, which would otherwise look like a use of itself.
    const { refs, issues } = node.type === "VariableDeclarator" ? node.init ? inspect(node.init) : { refs: new Map(), issues: new Set() } : inspect(node)
    m.decls.set(name, { name, kind, node, whole, exported, hash: shape(node), refs, issues })
    if (exported) m.exports.set(name, name)
    // A function definition runs nothing, so only the relative order of the rest can matter.
    if (kind !== "fn") m.order.push(kind + " " + name)
  }
  const statement = (s, exported, outer) => {
    if (s.type === "FunctionDeclaration" && s.id) return declare(s.id.name, "fn", s, outer, exported)
    if (s.type === "VariableDeclaration" && s.declarations.every((d) => d.id.type === "Identifier")) {
      for (const d of s.declarations) {
        const isFn = s.kind === "const" && isFunction(d.init)
        declare(d.id.name, isFn ? "fn" : s.kind === "const" ? "const" : "other", isFn ? d.init : d, outer, exported)
      }
      return
    }
    if (s.type === "ClassDeclaration" && s.id) return declare(s.id.name, "other", s, outer, exported)
    const names = new Set()
    if (s.type === "VariableDeclaration") for (const d of s.declarations) bindings(d.id, names)
    for (const n of names) { m.decls.set(n, { name: n, kind: "other", node: s, exported, hash: shape(s), refs: new Map(), issues: new Set() }); if (exported) m.exports.set(n, n) }
    rest(s)
  }
  for (const s of program.body) {
    if (s.type === "ImportDeclaration") {
      const spec = s.source.value
      if (!s.specifiers.length) { m.order.push("import " + spec); continue }
      for (const i of s.specifiers) {
        m.imports.set(i.local.name, {
          spec, file: from(spec),
          name: i.type === "ImportNamespaceSpecifier" ? "*" : i.type === "ImportDefaultSpecifier" ? "default" : i.imported.name ?? i.imported.value
        })
      }
    } else if (s.type === "ExportNamedDeclaration") {
      if (s.declaration) statement(s.declaration, true, s)
      else for (const e of s.specifiers) {
        const local = e.local.name ?? e.local.value
        const name = e.exported.name ?? e.exported.value
        if (s.source) m.exports.set(name, { spec: s.source.value, file: from(s.source.value), name: local })
        else m.exports.set(name, local)
      }
    } else if (s.type === "ExportAllDeclaration") {
      const target = { spec: s.source.value, file: from(s.source.value) }
      if (s.exported) m.exports.set(s.exported.name ?? s.exported.value, { ...target, name: "*" })
      else m.stars.push(target)
    } else if (s.type === "ExportDefaultDeclaration") {
      m.exports.set("default", "*default*")
      m.decls.set("*default*", { name: "*default*", kind: "other", node: s, exported: true, hash: shape(s), refs: new Map(), issues: new Set() })
      rest(s.declaration)
    } else statement(s, false, s)
  }
  return m
}

export const key = (path, name) => path + "#" + name

export class Project {
  constructor(modules) { this.modules = modules }
  with(changed) { return new Project(new Map([...this.modules, ...changed])) }

  /** A compiled import may name `./Rules.js` for a source called Rules.ts or Rules.vibe. */
  find(file) {
    const stem = file.replace(/\.js$/, "")
    return this.modules.get(file) ?? (stem === file ? undefined : this.modules.get(stem + ".vibe") ?? this.modules.get(stem + ".ts"))
  }
  /** Follow an export through re-exports to the declaration behind it. */
  exported(file, name, seen = new Set()) {
    const m = this.find(file)
    if (!m || seen.has(file + "#" + name)) return
    seen.add(file + "#" + name)
    const e = m.exports.get(name)
    if (typeof e === "string") return m.imports.has(e) ? this.resolve(m, e) : { module: m, decl: m.decls.get(e) }
    if (e) return e.name === "*" ? { namespace: e.file } : e.file ? this.exported(e.file, e.name, seen) : undefined
    for (const s of m.stars) { const hit = s.file && this.exported(s.file, name, seen); if (hit) return hit }
  }
  /** What a free name means inside a module: a declaration, a namespace, or undefined for a global or a dependency. */
  resolve(m, name) {
    const own = m.decls.get(name)
    if (own) return { module: m, decl: own }
    const i = m.imports.get(name)
    if (!i?.file) return
    return i.name === "*" ? { namespace: i.file } : this.exported(i.file, i.name)
  }

  /** Every declaration a node refers to directly, or a reason the node cannot be replayed. */
  targets(m, refs) {
    const out = []
    for (const [name, uses] of refs) {
      const hit = this.resolve(m, name)
      if (hit?.decl) { out.push(hit); continue }
      if (hit?.namespace) {
        for (const use of uses) {
          const inner = use[0] === "." && this.exported(hit.namespace, use.slice(1))
          if (!inner?.decl) return { out, why: "uses namespace " + name }
          out.push(inner)
        }
        continue
      }
      if (m.imports.has(name)) return { out, why: "calls " + m.imports.get(name).spec }
      // Parsing a timestamp reads no clock.
      if (name === "Date" && [...uses].every((u) => u === ".parse" || u === ".UTC")) continue
      if (!pureGlobals.has(name)) return { out, why: "uses global " + name }
      if (uses.has("value") && name !== "undefined" && name !== "NaN" && name !== "Infinity") return { out, why: "passes global " + name }
    }
    return { out }
  }

  /** key -> { ok, why, fns, consts }: the closed set of functions and constants each function can reach. */
  eligibility() {
    if (this.memo) return this.memo
    const nodes = new Map()
    for (const m of this.modules.values()) {
      for (const d of m.decls.values()) {
        if (d.kind !== "fn") continue
        const { out, why } = this.targets(m, d.refs)
        const other = out.find((t) => t.decl.kind === "other")
        const generator = d.node.generator ? "generator" : undefined
        nodes.set(key(m.path, d.name), {
          why: [...d.issues][0] ?? generator ?? why ?? (other && "uses " + other.decl.name),
          fns: new Set(out.filter((t) => t.decl.kind === "fn").map((t) => key(t.module.path, t.decl.name))),
          consts: new Set(out.filter((t) => t.decl.kind === "const").map((t) => key(t.module.path, t.decl.name)))
        })
      }
    }
    const callers = new Map()
    for (const [k, n] of nodes) for (const f of n.fns) { if (!callers.has(f)) callers.set(f, []); callers.get(f).push(k) }
    const bad = [...nodes].filter(([, n]) => n.why).map(([k]) => k)
    for (const k of bad) for (const c of callers.get(k) ?? []) { const n = nodes.get(c); if (!n.why) { n.why = "calls " + k; bad.push(c) } }
    return this.memo = nodes
  }
  closure(keys) {
    const nodes = this.eligibility()
    const fns = new Set(keys)
    const consts = new Set()
    for (const k of fns) { const n = nodes.get(k); n.fns.forEach((f) => fns.add(f)); n.consts.forEach((c) => consts.add(c)) }
    return { fns, consts }
  }
}

const source = (m, node) => m.code.slice(node.start, node.end)
/** A self-contained script holding just these functions. Constants come in as recorded data, so no module is loaded. */
export function slice(project, fns, consts, fresh) {
  const byModule = new Map()
  for (const k of [...fns, ...consts]) {
    const at = k.lastIndexOf("#")
    const p = k.slice(0, at)
    if (!byModule.has(p)) byModule.set(p, [])
    byModule.get(p).push(k.slice(at + 1))
  }
  let out = '(()=>{"use strict";const $f=Object.create(null),$k=Object.create(null),$l=[],$i=[];\n'
  for (const [path, names] of byModule) {
    const m = project.modules.get(path)
    const links = new Map()
    let body = ""
    for (const name of names) {
      const d = m.decls.get(name)
      const id = JSON.stringify(key(path, name))
      for (const [ref, uses] of d.refs) {
        if (d.kind === "const" && !fresh.has(key(path, name))) continue
        if (m.decls.has(ref) || !m.imports.get(ref)?.file) continue
        const hit = project.resolve(m, ref)
        const get = (t) => { const k = key(t.module.path, t.decl.name); return (t.decl.kind === "fn" ? "$f" : "$k") + "[" + JSON.stringify(k) + "]" }
        if (hit.decl) links.set(ref, get(hit))
        else {
          const members = links.get(ref) ?? new Map()
          for (const u of uses) members.set(u.slice(1), get(project.exported(hit.namespace, u.slice(1))))
          links.set(ref, members)
        }
      }
      if (d.kind === "fn") {
        body += d.node.type === "FunctionDeclaration" ? source(m, d.node) + "\n" : `const ${name}=${source(m, d.node)};\n`
        body += `$f[${id}]=${name};\n`
      } else {
        body += `let ${name};\n`
        if (fresh.has(key(path, name))) body += `$i.push([${id},()=>$k[${id}]=${name}=(${source(m, d.node.init)})]);\n`
        else body += `$l.push(()=>{${name}=$k[${id}]});\n`
      }
    }
    let head = ""
    for (const [ref, target] of links) {
      head += `let ${ref};\n`
      const value = typeof target === "string" ? target : "{" + [...target].map(([n, g]) => `get ${n}(){return ${g}}`).join(",") + "}"
      // Link again after fresh constants exist.
      head += `$l.push(()=>{${ref}=${value}});\n`
    }
    out += "{\n" + head + body + "}\n"
  }
  return out + "return{f:$f,k:$k,link(){for(const l of $l)l()},init(){for(const[,i]of $i){i();for(const l of $l)l()}}}})()"
}
