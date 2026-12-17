// Per-declaration dependencies for the side-effect-free sources of Effect.
// A use of A.x from a namespace import subscribes to x. Passing A itself,
// computed lookups and dynamic imports subscribe to the whole namespace.
import { createHash } from "node:crypto"

const digest = text => createHash("sha256").update(text).digest("hex")
const broad = "*"
const surface = name => name !== undefined && name !== broad

export function declarations(ts, file) {
  const bindings = new Map()
  const forwards = []
  const imports = new Set()
  const units = []
  const header = []
  for (const s of file.statements) {
    if (ts.isImportDeclaration(s)) {
      const spec = s.moduleSpecifier.text
      const clause = s.importClause
      if (!clause) { header.push(s.getText(file)); continue }
      if (clause.isTypeOnly) continue
      imports.add(spec)
      if (clause.name) bindings.set(clause.name.text, [spec, "default"])
      const named = clause.namedBindings
      if (named && ts.isNamespaceImport(named)) bindings.set(named.name.text, [spec, broad])
      if (named && ts.isNamedImports(named)) {
        for (const e of named.elements) {
          if (!e.isTypeOnly) bindings.set(e.name.text, [spec, (e.propertyName ?? e.name).text])
        }
      }
      header.push(s.getText(file))
      continue
    }
    if (ts.isExportDeclaration(s)) {
      if (s.isTypeOnly) continue
      const spec = s.moduleSpecifier?.text
      const names = s.exportClause
      if (spec) imports.add(spec)
      if (!names) forwards.push([spec, broad, broad])
      else if (ts.isNamespaceExport(names)) forwards.push([spec, broad, names.name.text])
      else for (const e of names.elements) {
        if (!e.isTypeOnly) forwards.push([spec, (e.propertyName ?? e.name).text, e.name.text])
      }
      header.push(s.getText(file))
      continue
    }
    if (ts.isTypeAliasDeclaration(s) || ts.isInterfaceDeclaration(s)) continue
    const exported = s.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)
    const isDefault = s.modifiers?.some(m => m.kind === ts.SyntaxKind.DefaultKeyword)
    function unit(n) {
      const name = n.name && ts.isIdentifier(n.name) ? n.name.text : broad
      const output = isDefault ? "default" : exported ? name : null
      if (name !== broad) bindings.set(name, [null, name])
      units.push([name, output, n, ts.isVariableStatement(s) ? s.declarationList.flags : 0])
    }
    if (ts.isVariableStatement(s)) {
      for (const d of s.declarationList.declarations) unit(d)
    }
    else unit(s)
  }

  const records = []
  for (const [name, output, n, flags] of units) {
    const refs = new Set()
    function visit(node, parent) {
      if (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)) return
      if (ts.isIdentifier(node)) {
        if (!bindings.has(node.text) || node === n.name) return
        if ((ts.isPropertyAccessExpression(parent) || ts.isPropertyAssignment(parent)) && node === parent.name) return
        if (ts.isPropertyAccessExpression(parent) && parent.expression === node)
          refs.add(node.text + "." + parent.name.text)
        else if (ts.isElementAccessExpression(parent) && parent.expression === node && ts.isStringLiteralLike(parent.argumentExpression))
          refs.add(node.text + "." + parent.argumentExpression.text)
        else refs.add(node.text)
      }
      ts.forEachChild(node, child => visit(child, node))
    }
    visit(n, file)
    records.push([name, output, digest(flags + ":" + n.getText(file)), [...refs]])
  }
  return { bindings: [...bindings], forwards, imports: [...imports], records, header: digest(JSON.stringify(header)) }
}

function index(records) {
  const byName = new Map()
  for (const [name, output, hash] of records) {
    byName.set(name, (byName.get(name) ?? "") + hash + "/" + output)
  }
  return byName
}

// Local and public names are separate. Renamed exports and re-exported
// namespaces must carry their public name through the next import.
export function changedDeclarations(previous, current) {
  if (!previous || previous.header !== current.header) return [broad]
  const before = index(previous.records)
  const after = index(current.records)
  const changed = [...new Set([...before.keys(), ...after.keys()])].filter(k => before.get(k) !== after.get(k))
  if (changed.some(k => !after.has(k) || k === broad)) return [broad]
  const order = records => records.map(([name]) => name).filter(name => before.has(name)).join("\0")
  if (order(previous.records) !== order(current.records)) return [broad]
  return changed
}

export function selectSymbols({ tests, relevant, cache, lookup, loadBase, source, root }) {
  const modules = new Map()
  const pending = new Set(tests)
  const changed = new Set(relevant)
  const affected = new Set(tests.filter(t => changed.has(t)))
  const queued = new Set()
  const reverse = new Map()
  const key = (file, name) => file + "\0" + name
  const local = (file, name) => key(file, ":" + name)
  const mark = (file, name) => queued.add(key(file, name))
  const connect = (from, to) => {
    if (!reverse.has(from)) reverse.set(from, new Set())
    reverse.get(from).add(to)
  }
  for (const f of pending) {
    if (!source.test(f)) continue
    const info = cache.get(f)
    const deps = new Map()
    modules.set(f, { info, deps })
    if (info.open) mark(f, broad)
    for (const [spec] of info.edges) {
      const dep = lookup(f, spec)
      if (dep === null) continue
      if (!dep) { mark(f, broad); continue }
      deps.set(spec, dep)
      pending.add(dep)
    }
    if (!changed.has(f)) continue
    if (!f.startsWith(root + "/src/") || info.open) { mark(f, broad); continue }
    const previous = loadBase(f)
    for (const name of changedDeclarations(previous, info.symbols)) {
      if (name === broad) mark(f, broad)
      else queued.add(local(f, name))
    }
  }
  for (const [f, { info, deps }] of modules) {
    const { bindings, records, forwards, imports } = info.symbols
    const names = new Map(bindings)
    const wildcard = key(f, broad)
    function use(spec, name, property, target) {
      if (!spec) {
        connect(local(f, name), target)
        return
      }
      let dep = deps.get(spec)
      if (!dep) return
      // Follow `import { Api } from "pkg"; Api.run()` through
      // `export * as Api from "./api"` without widening it to every API.
      if (property && surface(name)) {
        const m = modules.get(dep)
        const link = m?.info.symbols.forwards.find(([, imported, out]) => imported === broad && out === name)
        if (link && m.deps.has(link[0])) {
          connect(key(dep, broad), target)
          dep = m.deps.get(link[0])
          name = broad
        }
      }
      const selected = name === broad && property ? property : name
      connect(key(dep, selected === broad ? "?" : selected), target)
      connect(key(dep, broad), target)
    }
    for (const [name, output, , refs] of records) {
      const id = name === broad ? wildcard : local(f, name)
      if (output) connect(id, key(f, output))
      for (const ref of refs) {
        const [base, property] = ref.split(".")
        const [spec, imported] = names.get(base)
        use(spec, imported, property, id)
      }
    }
    for (const [spec, imported, out] of forwards) {
      if (!spec && names.has(imported)) use(...names.get(imported), null, key(f, out))
      else use(spec, imported, null, key(f, out))
    }
    for (const [spec, dep] of deps) {
      if (!imports.includes(spec) || info.dynamic.includes(spec)) use(spec, broad, null, wildcard)
    }
  }
  const testSet = new Set(tests)
  for (const node of queued) {
    const [file, name] = node.split("\0")
    if (testSet.has(file)) affected.add(file)
    if (!name.startsWith(":") && name !== "?") mark(file, "?")
    for (const user of reverse.get(node) ?? []) queued.add(user)
  }
  const parsed = cache.save()
  return { selected: tests.filter(t => affected.has(t)), parsed, reason: "Changed declarations, runtime imports and dynamic reads" }
}
