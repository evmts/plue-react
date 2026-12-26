// Which test files still hold for the files on disk now? A test is proven when
// everything it ran and read is the same, or when every recorded call of the
// code that changed still gives the same result. Everything else must run.
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { baseName, digest } from "./regions.mjs"
import { hostKeys, inventory, look, matching } from "./inputs.mjs"
import { code, purity, resolveExport } from "./workspace.mjs"
import { replay } from "./replay.mjs"

const plain = r => !/[!~]$/.test(r)
const bare = r => !r.includes(".")
const isData = path => !code.test(path) && !/\.(?:vibe|vue|svelte|astro|mdx|coffee|civet)$/.test(path)

export async function decide({ root, state, analyze, replays = true, transpile }) {
  const s = state.data
  const cache = new Map()
  const tests = s.vitest ? inventory(root, s.vitest.settings) : undefined
  if (!tests) return { tests: undefined, note: state.note ?? "Nothing is recorded yet." }

  const everything = globalReasons(root, s, cache)
  const recorded = Object.entries(s.modules).map(([id, m]) => ({ id, ...m }))
  const current = new Map()
  const now = path => {
    if (!current.has(path)) {
      let text
      try { text = readFileSync(join(root, path), "utf8") } catch { /* deleted */ }
      current.set(path, text === undefined ? undefined : { text, hash: digest(text) })
    }
    return current.get(path)
  }
  const parsed = path => {
    const file = now(path)
    if (!file) return undefined
    if (!file.analysis) {
      const old = recorded.find(m => m.path === path && m.hash === file.hash)
      file.analysis = old ? old.analysis : code.test(path) ? analyze(path, file.text) : { opaque: true }
    }
    return file
  }

  // 1. What changed in each recorded version of each module.
  const diffs = new Map()
  for (const m of recorded) {
    const file = now(m.path)
    const moved = Object.entries(m.siblings ?? {}).find(([p, was]) => (look(join(root, p), "E", cache) === "file") !== was)
    const listed = (m.globs ?? []).find(([g, was]) => g !== null && matching(root, m.path, g) !== was)
    if (file?.hash === m.hash && !moved && !listed) continue
    const d = compare(m, file && parsed(m.path))
    if (moved) d.residual = moved[0] + " changes what an import names"
    if (listed) d.residual = "imports a different set of files for " + listed[0]
    if (d.residual || d.regions.size || d.decls.size || d.exports.size) diffs.set(m.id, d)
  }

  // 2. Which code mentions a declaration that changed.
  const touched = spread(recorded, diffs)

  // 3. Which functions may be replayed, before and after the change.
  const byPath = new Map(recorded.map(m => [m.path, m]))
  const latest = path => byPath.get(path)
  const versions = new Map()
  const newRead = path => {
    const file = parsed(path)
    const old = latest(path)
    if (!file || !old) return undefined
    if (!versions.has(path)) versions.set(path, { path, analysis: file.analysis, edges: old.edges, text: file.text })
    return versions.get(path)
  }
  const newPure = purity(newRead)
  const steady = constants(recorded, latest)
  const usable = closure => Boolean(closure) && [...closure.values()].every(c => c.import || steady(c.module, c.name))

  // 4. Reasons per test.
  const rows = []
  const coverage = new Map()
  for (const test of tests) {
    const t = s.tests[test]
    const reasons = []
    const add = (text, more) => reasons.push({ text, ...more })
    for (const e of everything) add(e)
    if (!t) { add("has no record"); rows.push({ test, reasons, ms: 0 }); continue }
    for (const [id, seen] of t.modules ?? []) {
      if (!coverage.has(id)) coverage.set(id, new Set())
      for (const i of seen) coverage.get(id).add(i)
    }
    if (t.unproven) { add(t.unproven); rows.push({ test, reasons, ms: t.ms }); continue }
    for (const f of t.flags) add(f)
    if (t.modules.some(([id]) => s.modules[id].globs?.some(([g]) => g === null))) add("imports a pattern that is not written out")
    const self = diffs.get(t.self)
    if (self) add("the test file changed")
    const coarse = t.mocks || t.modules.some(([id]) => (s.modules[id].whole || s.modules[id].analysis.opaque) && !isData(s.modules[id].path))
    const own = touched.get(t.self)
    if (own) for (const r of [own.residual, ...own.regions.values()].filter(Boolean)) add(r.text, { change: r.change, call: !coarse && !t.timed && r.call })
    for (const [id, seen, outside] of t.modules) {
      const m = s.modules[id]
      const d = diffs.get(id)
      if (d?.residual) { add(m.path + " " + d.residual, { change: m.path }); continue }
      const o = touched.get(id)
      if (o?.residual) add(o.residual.text, { change: o.residual.change })
      if (coarse && d && (d.decls.size || d.exports.size)) add(m.path + " changed a declaration", { change: m.path })
      if (!d && !o) continue
      const out = new Set(outside)
      for (const i of seen) {
        const r = m.analysis.regions[i - 1]
        const inside = !t.mocks && !t.timed && r.owner && !out.has(i) && m.analysis.decls[r.owner]?.pure?.fn ? { path: m.path, name: r.owner } : undefined
        if (d?.regions.has(i)) add("runs " + where(m, r), { change: m.path + "#" + (r.owner ?? r.key), inside })
        const hit = o?.regions.get(i)
        if (hit) add(hit.text, { change: hit.change, inside, call: !coarse && !t.timed && hit.call })
      }
    }
    for (const path of t.sources) if (now(path)?.hash !== t.modules.map(([id]) => s.modules[id]).find(m => m.path === path)?.hash) add("reads the source text of " + path)
    for (const path of t.positions) {
      const m = path === test ? s.modules[t.self] : t.modules.map(([id]) => s.modules[id]).find(m => m.path === path)
      if (!m || now(path)?.hash !== m.hash && moved(m.analysis, parsed(path)?.analysis)) add("reads line numbers of " + path)
    }
    for (const [path, [kind, was]] of Object.entries(t.inputs)) {
      if (look(path.startsWith("/") ? path : join(root, path), kind, cache) !== was) add((was === "absent" ? "looked for " : kind.includes("L") ? "lists " : "reads ") + path)
    }
    for (const [name, was] of Object.entries(t.env)) if (state.secret(process.env[name]) !== was) add("reads the variable " + name)
    rows.push({ test, reasons, ms: t.ms })
  }

  // 5. Replay recorded calls of the changed functions.
  const behaviour = new Map()
  if (replays && diffs.size) {
    const wanted = new Map()
    const plans = new Map()
    for (const row of rows) {
      const t = s.tests[row.test]
      if (!row.reasons.length || !t?.calls || t.unproven) continue
      const version = new Map(t.modules.map(([id, , outside]) => [s.modules[id].path, { ...s.modules[id], outside: new Set(outside) }]))
      const pure = purity(path => version.get(path))
      const ready = (path, name) => usable(pure(path, name)) && Boolean(newPure(path, name))
      const changed = new Set()
      for (const [id] of t.modules) {
        const d = diffs.get(id)
        if (!d) continue
        const m = s.modules[id]
        for (const i of d.regions) if (m.analysis.regions[i - 1].owner) changed.add(m.path + "\0" + m.analysis.regions[i - 1].owner)
        for (const name of d.decls.keys()) changed.add(m.path + "\0" + name)
      }
      const keys = []
      let complete = true
      for (const key of Object.keys(t.calls)) {
        const cut = key.lastIndexOf("#")
        const [path, name] = [s.modules[key.slice(0, cut)].path, key.slice(cut + 1)]
        const reach = pure(path, name)
        if (reach && ![...reach.keys()].some(k => changed.has(k))) continue
        if (!ready(path, name)) { complete = false; continue }
        keys.push(key)
        wanted.set(key, { path, name, table: s.calls[key] })
      }
      // Every reason must be code that ran only inside recorded calls.
      const answered = r => {
        const target = r.inside ?? r.call
        const m = target && version.get(target.path)
        if (!target || !ready(target.path, target.name)) return false
        return !m || !m.analysis.regions.some(x => x.owner === target.name && m.outside.has(x.index))
      }
      if (complete && row.reasons.every(answered)) plans.set(row, keys)
    }
    if (wanted.size) for (const [key, result] of await replay(wanted, newRead, newPure, transpile)) behaviour.set(key, { ...wanted.get(key), key, ...result })
    for (const [row, keys] of plans) {
      const { calls } = s.tests[row.test]
      if (!keys.every(key => !behaviour.get(key).failed && calls[key].rows.every(r => behaviour.get(key).same.has(r)))) continue
      row.replayed = keys.reduce((n, key) => n + calls[key].rows.length, 0)
      row.answered = row.reasons
      row.reasons = []
    }
  }

  const silent = []
  for (const [id, d] of diffs) {
    const m = s.modules[id]
    if (d.residual || m.whole || tests.includes(m.path)) continue
    for (const i of d.regions) if (!coverage.get(id)?.has(i)) {
      const r = m.analysis.regions[i - 1]
      const fresh = parsed(m.path)?.analysis.regions?.find(x => x.key === r.key)
      if (fresh) silent.push({ path: m.path, name: r.name, lines: fresh.lines })
    }
  }
  return { tests: rows, note: state.note, changed: [...new Set([...diffs.keys()].map(id => s.modules[id].path))], everything, behaviour: [...behaviour.values()], silent }
}

const moved = (a, b) => !a?.regions || !b?.regions || JSON.stringify([a.regions.map(r => r.lines), a.tops]) !== JSON.stringify([b.regions.map(r => r.lines), b.tops])
const where = (m, r) => (r.name === "function" ? "a function" : r.name) + " in " + m.path + ":" + r.lines[0]

function globalReasons(root, s, cache) {
  const out = []
  for (const [k, v] of Object.entries(hostKeys(s.vitest.entry))) if (s.host[k] !== v) out.push("the " + k + " changed")
  for (const [path, [kind, was]] of Object.entries(s.global)) if (look(path.startsWith("/") ? path : join(root, path), kind, cache) !== was) out.push(path + " changed")
  return out
}

function compare(m, file) {
  const d = { residual: undefined, regions: new Set(), decls: new Map(), exports: new Set() }
  if (!file) return { ...d, residual: "was deleted" }
  const [a, b] = [m.analysis, file.analysis]
  if (m.whole || a.opaque || b.opaque || a.coarse || b.coarse) return { ...d, residual: "changed" }
  if (a.residual.hash !== b.residual.hash || JSON.stringify(a.stars) !== JSON.stringify(b.stars)) return { ...d, residual: "changed code that runs when it loads" }
  const common = (x, y) => x.sequence.filter(n => y.decls[n] && y.sequence.includes(n)).join("\0")
  if (common(a, b) !== common(b, a)) return { ...d, residual: "changed the order of its constants" }
  const next = new Map(b.regions.map(r => [r.key, r.hash]))
  for (const r of a.regions) if (next.get(r.key) !== r.hash) d.regions.add(r.index)
  for (const name of new Set([...Object.keys(a.decls), ...Object.keys(b.decls)])) {
    const [x, y] = [a.decls[name], b.decls[name]]
    if (x?.hash === y?.hash && x?.kind === y?.kind) continue
    d.decls.set(name, x && y && x.kind === "function" && y.kind === "function" && x.modifiers === y.modifiers ? "signature" : "value")
  }
  for (const name of new Set([...Object.keys(a.exports), ...Object.keys(b.exports)])) if (JSON.stringify(a.exports[name]) !== JSON.stringify(b.exports[name])) d.exports.add(name)
  return d
}

// Follow each changed declaration to the code that mentions it, through
// imports, aliases, namespaces and re-exports.
function spread(recorded, diffs) {
  const touched = new Map()
  const importers = new Map()
  const link = (target, entry) => { if (!importers.has(target)) importers.set(target, []); importers.get(target).push(entry) }
  const versions = new Map()
  for (const m of recorded) {
    if (!versions.has(m.path)) versions.set(m.path, [])
    versions.get(m.path).push(m)
    const a = m.analysis
    if (a.opaque) continue
    for (const [name, d] of Object.entries(a.decls)) if (d.kind === "import" && m.edges[d.spec]) link(m.edges[d.spec], { m, local: name, imported: d.imported })
    for (const [name, e] of Object.entries(a.exports)) if (e.spec && m.edges[e.spec]) link(m.edges[e.spec], { m, out: name, imported: e.imported })
    for (const spec of a.stars) if (m.edges[spec]) link(m.edges[spec], { m, star: true })
    for (const [spec, target] of Object.entries(m.edges)) if (target) link(target, { m, dynamic: "import " + spec })
  }
  const done = new Set()
  const hit = (m, index, reason) => {
    if (!touched.has(m.id)) touched.set(m.id, { residual: undefined, regions: new Map() })
    const t = touched.get(m.id)
    if (index === 0) t.residual ??= reason
    else if (!t.regions.has(index) || t.regions.get(index).call && !reason.call) t.regions.set(index, reason)
  }
  // A changed signature matters to a call only through what the call returns.
  function local(m, name, prop, how, origin) {
    const id = ["l", m.id, name, prop, how].join("\0")
    if (done.has(id)) return
    done.add(id)
    const a = m.analysis
    const match = refs => refs.filter(r => plain(r) && baseName(r) === name && (prop === undefined || bare(r) || r.replace("()", "") === name + "." + prop))
    const reason = found => ({ text: "uses " + origin.name + " from " + origin.path, change: origin.path + "#" + origin.name,
      call: how === "signature" && found.every(r => r.endsWith("()") && (prop === undefined ? bare(r) : !bare(r))) ? { path: origin.path, name: origin.name } : undefined })
    for (const r of a.regions) { const found = match(r.refs); if (found.length) hit(m, r.index, reason(found)) }
    const top = match(a.residual.refs)
    if (top.length) hit(m, 0, { ...reason(top), call: undefined })
    for (const [other, d] of Object.entries(a.decls)) if (other !== name && d.kind !== "import" && match(d.refs).length) local(m, other, undefined, "value", { path: m.path, name: other })
    for (const [out, e] of Object.entries(a.exports)) if (e.local === name) exported(m.path, out, prop, how, origin)
  }
  function exported(path, name, prop, how, origin) {
    const id = ["e", path, name, prop, how].join("\0")
    if (done.has(id)) return
    done.add(id)
    for (const i of importers.get(path) ?? []) {
      if (i.star) { if (name !== "default") exported(i.m.path, name, prop, how, origin) }
      else if (i.dynamic) {
        const reason = { text: "loads " + path + " at run time", change: origin.path + "#" + origin.name }
        for (const r of i.m.analysis.regions) if (r.refs.includes(i.dynamic) || r.refs.includes("import *")) hit(i.m, r.index, reason)
        if (i.m.analysis.residual.refs.some(r => r === i.dynamic || r === "import *")) hit(i.m, 0, reason)
      } else if (i.imported === "*") i.local ? local(i.m, i.local, name, how, origin) : exported(i.m.path, i.out, name, how, origin)
      else if (i.imported === name) i.local ? local(i.m, i.local, prop, how, origin) : exported(i.m.path, i.out, prop, how, origin)
    }
  }
  for (const [id, d] of diffs) {
    const m = recorded.find(x => x.id === id)
    if (d.residual) continue
    for (const [name, how] of d.decls) local(m, name, undefined, how, { path: m.path, name })
    for (const name of d.exports) exported(m.path, name, undefined, "value", { path: m.path, name })
  }
  return touched
}

// A constant's contents hold for a replay only if no recorded code could have
// changed them: it is primitive or frozen, or every use merely reads it.
function constants(recorded, read) {
  const memo = new Map()
  return (path, name) => {
    const key = path + "\0" + name
    if (!memo.has(key)) memo.set(key, check(path, name))
    return memo.get(key)
  }
  function check(path, name) {
    const d = read(path)?.analysis.decls?.[name]
    if (!d?.pure) return false
    if (d.pure.fn || d.pure.data === "primitive") return true
    const allowed = d.pure.data === "flat" ? /[^!]$/ : /[^!~]$/
    for (const m of recorded) {
      const a = m.analysis
      if (a.opaque) { if (!isData(m.path)) return false; continue }
      const pieces = [a.residual, ...a.regions, ...Object.values(a.decls)]
      if (m.path === path && !uses(pieces, a, name, allowed)) return false
      for (const [local, x] of Object.entries(a.decls)) {
        if (x.kind !== "import" || !m.edges[x.spec]) continue
        const target = resolveExport(read, m.edges[x.spec], x.imported)
        if (target?.module === path && target.name === name && !uses(pieces, a, local, allowed)) return false
        if (target?.name === "*" && target.module === path && pieces.some(p => p.refs.some(r => baseName(r) === local && (bare(r) && plain(r) || r.startsWith(local + "." + name))))) return false
      }
      if (m.path !== path && Object.values(m.edges).includes(path) && pieces.some(p => p.refs.some(r => r.startsWith("import ")))) return false
    }
    return true
  }
  function uses(pieces, a, name, allowed) {
    return pieces.every(p => {
      // Inside a pure function a nested read is safe: the recorder refuses a
      // result that hands out an object the module owns.
      const inPure = p.owner && a.decls[p.owner]?.pure?.fn
      return p.refs.every(r => plain(r) || baseName(r) !== name || (inPure ? /[^!]$/ : allowed).test(r))
    })
  }
}
