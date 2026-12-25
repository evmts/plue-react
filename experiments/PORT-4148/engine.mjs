// From an edit to a verdict: which test files can no longer be assumed to pass, and which call shows why.
import { readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Worker } from "node:worker_threads"
import { key, Project, slice } from "./analyze.mjs"

/** Merge what each test file recorded. The same call must have had the same outcome everywhere. */
export function mergeRecordings(root) {
  const dir = join(root, ".behavior/files")
  const { run } = JSON.parse(readFileSync(join(root, ".behavior/closures.json"), "utf8"))
  const files = {}
  const records = []
  const byInput = new Map()
  const constants = {}
  const bad = new Set()
  const opaqueRoot = {}
  const opaqueIn = {}
  const blobs = []
  const blobOf = new Map()
  const blob = (text) => {
    let n = blobOf.get(text)
    if (n === undefined) { n = blobs.push(text) - 1; blobOf.set(text, n) }
    return n
  }
  const add = (o, k, v) => { (o[k] ??= new Set()).add(v) }
  for (const name of readdirSync(dir).sort()) {
    const f = JSON.parse(readFileSync(join(dir, name), "utf8"))
    // Left by an earlier recording, and not replaced because the test did not pass this time.
    if (f.run !== run) continue
    files[f.file] = { modules: f.modules, hits: f.hits, reads: f.reads, spawned: f.spawned }
    for (const b of f.bad) bad.add(b)
    for (const [k, v] of Object.entries(f.constants)) { if (constants[k] !== undefined && constants[k] !== v) bad.add(k); constants[k] = v }
    for (const id of f.opaque) add(opaqueRoot, id, f.file)
    const local = f.blobs.map(blob)
    const at = f.records.map((r) => {
      const input = r.in.map((n) => local[n])
      const output = local[r.out]
      const k = r.id + "\n" + input.join()
      let m = byInput.get(k)
      if (!m) { m = { n: records.length, id: r.id, in: input, out: output, parents: new Set(), files: new Set() }; records.push(m); byInput.set(k, m) }
      else if (m.out !== output) m.unstable = true
      if (r.unstable) m.unstable = true
      if (r.root) m.files.add(f.file)
      return m
    })
    f.records.forEach((r, i) => {
      for (const p of r.parents) at[i].parents.add(at[p].n)
      for (const id of r.opaque) add(opaqueIn, id, at[i].n)
    })
  }
  for (const b of bad) delete constants[b]
  const list = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, [...v]]))
  return { files, constants, blobs, opaqueRoot: list(opaqueRoot), opaqueIn: list(opaqueIn),
    records: records.map((r) => ({ ...r, parents: [...r.parents], files: [...r.files] })) }
}

export class Replayer {
  constructor(path, budget = 3_000) { this.path = path; this.budget = budget }
  start() {
    this.worker = new Worker(new URL("./replay-worker.mjs", import.meta.url), { workerData: this.path, execArgv: [] })
    this.worker.unref()
    this.ready = this.next()
    return this.ready
  }
  next() {
    return new Promise((resolve) => {
      const worker = this.worker
      const done = (v) => { worker.off("message", done); worker.off("error", failed); resolve(v) }
      const failed = (e) => done({ error: String(e.message) })
      worker.on("message", done)
      worker.on("error", failed)
    })
  }
  /** An edit can loop forever, so the thread is replaced once the budget is spent. */
  async ask(message, budget = this.budget) {
    if (!this.worker) await this.start()
    await this.ready
    const reply = this.next()
    this.worker.postMessage(message)
    let timer
    const late = new Promise((resolve) => { timer = setTimeout(() => resolve({ error: "no answer within " + budget + " ms" }), budget) })
    const answer = await Promise.race([reply, late])
    clearTimeout(timer)
    if (answer.error) { await this.worker.terminate(); this.start() }
    return answer
  }
  close() { return this.worker?.terminate() }
}

const has = (o, k) => Object.hasOwn(o, k) ? o[k] : []

export class Engine {
  constructor(root, project, data, recordsPath) {
    this.root = root
    this.project = project
    this.data = data
    this.tests = Object.keys(data.files).sort()
    this.byFn = new Map()
    this.callers = new Map()
    for (const r of data.records) { if (!this.byFn.has(r.id)) this.byFn.set(r.id, []); this.byFn.get(r.id).push(r) }
    this.users = this.usersOf(project)
    this.replayer = new Replayer(recordsPath)
  }
  /** key -> the declarations and statements that name it directly. */
  usersOf(project) {
    const users = new Map()
    const add = (t, user) => {
      if (!t?.decl) return
      const k = key(t.module.path, t.decl.name)
      if (!users.has(k)) users.set(k, [])
      users.get(k).push(user)
    }
    const note = (m, refs, user) => {
      for (const [name, uses] of refs) {
        const hit = project.resolve(m, name)
        if (!hit?.namespace) { add(hit, user); continue }
        for (const use of uses) {
          // Passing a whole namespace around uses everything in it.
          const names = use[0] === "." ? [use.slice(1)] : project.find(hit.namespace)?.exports.keys() ?? []
          for (const n of names) add(project.exported(hit.namespace, n), user)
        }
      }
    }
    for (const m of project.modules.values()) {
      for (const d of m.decls.values()) note(m, d.refs, { path: m.path, decl: d })
      for (const r of m.rest) note(m, r.refs, { path: m.path })
    }
    return users
  }

  /** Every file whose recorded run loaded a module: the file-level answer, and the fallback for anything unusual. */
  loaders(path) { return this.tests.filter((t) => t === path || this.data.files[t].modules.includes(path) || this.data.files[t].reads.includes(path)) }

  /** Calls recorded under a mock say nothing about the real module. */
  mocked(test) { return /\bvi(?:test)?\s*\.\s*(?:mock|doMock|stubGlobal|importMock)\b/.test(this.project.modules.get(test)?.code ?? "vi.mock") }

  compare(before, after) {
    const changed = { fns: [], consts: [] }
    const why = (reason) => ({ ...changed, module: reason })
    if (!before) return why("new module")
    if (before.order.join() !== after.order.join()) {
      const a = before.order.filter((x) => !x.startsWith("const "))
      const b = after.order.filter((x) => !x.startsWith("const "))
      const kept = after.order.filter((x) => before.order.includes(x))
      if (a.join() !== b.join() || kept.join() !== before.order.join()) return why("module-level statements changed")
    }
    for (const [name, i] of before.imports) {
      const j = after.imports.get(name)
      if (j && (j.spec !== i.spec || j.name !== i.name)) return why("import " + name + " points elsewhere")
    }
    const specs = new Set([...before.imports.values()].map((i) => i.spec))
    for (const i of after.imports.values()) if (!specs.has(i.spec)) return why("imports " + i.spec)
    const names = (m) => JSON.stringify([[...m.exports].sort(([a], [b]) => a < b ? -1 : 1), m.stars])
    if (names(before) !== names(after)) return why("exports changed")
    for (const [name, d] of after.decls) {
      const old = before.decls.get(name)
      if (!old) { if (d.kind === "other") return why("new " + name); continue }
      if (old.hash === d.hash) continue
      if (old.kind !== d.kind || d.kind === "other") return why(name + " changed")
      changed[d.kind === "fn" ? "fns" : "consts"].push(name)
    }
    for (const [name, d] of before.decls) if (!after.decls.has(name) && d.kind === "other") return why(name + " was removed")
    return changed
  }

  /** `edits` maps a path to its new analyzed module. With `replay: false` this is plain function coverage. */
  async verdict(edits, { replay = true } = {}) {
    const selected = new Map()
    const select = (file, why) => { if (!selected.has(file)) selected.set(file, why) }
    const project = this.project.with(edits)
    const dirty = new Set()
    const fresh = new Set()
    const functionEdits = new Set()
    const changedPaths = []

    for (const [path, after] of edits) {
      const before = this.project.modules.get(path)
      const c = this.compare(before, after)
      if (!c.module && !c.fns.length && !c.consts.length) {
        for (const t of this.tests) if (this.data.files[t].reads.includes(path)) select(t, "reads the text of " + path)
        continue
      }
      changedPaths.push(path)
      if (c.module || !path.startsWith("src/")) { for (const t of this.loaders(path)) select(t, path + ": " + (c.module ?? "test code changed")); continue }
      for (const name of c.fns) functionEdits.add(key(path, name))
      const consts = c.consts.map((n) => key(path, n))
      for (const k of consts) {
        fresh.add(k)
        const at = k.lastIndexOf("#")
        const d = after.decls.get(k.slice(at + 1))
        const t = project.targets(after, d.refs)
        const pure = !d.issues.size && !t.why && t.out.every((x) => x.decl.kind === "const" || (x.decl.kind === "fn" && !project.eligibility().get(key(x.module.path, x.decl.name)).why))
        if (!pure) { for (const f of this.loaders(path)) select(f, k + " changed"); continue }
        for (const u of [...this.users.get(k) ?? []]) {
          if (u.decl?.kind === "fn" && u.path.startsWith("src/")) functionEdits.add(key(u.path, u.decl.name))
          else for (const f of this.loaders(u.path)) select(f, k + " is used while loading " + u.path)
        }
      }
    }
    if (changedPaths.length) {
      for (const t of this.tests) {
        const f = this.data.files[t]
        if (this.mocked(t) && changedPaths.some((p) => f.modules.includes(p))) select(t, "replaces modules or globals")
        else if (f.spawned) select(t, "starts child processes")
        else if (changedPaths.some((p) => f.reads.includes(p))) select(t, "reads the text of a changed file")
      }
    }
    const nodes = project.eligibility()
    for (const k of functionEdits) {
      const n = nodes.get(k)
      const before = this.project.eligibility().get(k)
      if (!n) { for (const t of this.loaders(k.slice(0, k.lastIndexOf("#")))) select(t, k + " was removed"); continue }
      const d = this.project.modules.get(k.slice(0, k.lastIndexOf("#"))).decls.get(k.slice(k.lastIndexOf("#") + 1))
      if (d.issues.has("this") || d.node.generator) { for (const t of this.loaders(k.slice(0, k.lastIndexOf("#")))) select(t, k + " cannot be observed"); continue }
      if (before.why) { for (const t of this.tests) if (this.data.files[t].hits.includes(k)) select(t, k + " ran and " + before.why); continue }
      if (n.why) { for (const t of this.callersOf(k)) select(t, k + " now " + n.why); continue }
      if (replay) dirty.add(k)
      else for (const t of this.callersOf(k)) select(t, k + " ran")
    }

    // Replay outward from the edit. A caller whose own outcome is unchanged stops the search there.
    const done = new Set()
    let queue = new Set()
    const escalate = (id) => {
      for (const t of has(this.data.opaqueRoot, id)) select(t, id + " was called with values that cannot be recorded")
      for (const n of has(this.data.opaqueIn, id)) if (!done.has(n)) queue.add(n)
    }
    for (const k of dirty) { for (const r of this.byFn.get(k) ?? []) queue.add(r.n); escalate(k) }
    const examples = []
    let replayed = 0
    let replayMs = 0
    let load
    const needed = new Set(dirty)
    if (queue.size) {
      const ids = new Set([...queue].map((n) => this.data.records[n].id))
      for (const id of ids) for (const p of this.recordedCallers(id)) ids.add(p)
      ids.forEach((id) => needed.add(id))
      load = this.world(project, [...needed], fresh)
    }
    while (queue.size) {
      const batch = [...queue].filter((n) => !done.has(n) && this.useful(n, selected))
      queue = new Set()
      if (!batch.length) break
      batch.forEach((n) => done.add(n))
      const stable = batch.filter((n) => !this.data.records[n].unstable)
      const lost = batch.filter((n) => this.data.records[n].unstable).map((n) => [n, "unstable"])
      const answer = load?.error ? load : await this.replayer.ask({ load, replay: stable })
      if (answer.error) {
        for (const k of [...dirty]) for (const t of this.callersOf(k)) select(t, "replay stopped: " + answer.error)
        return this.report(selected, examples, replayed, replayMs)
      }
      load = undefined
      replayed += stable.length
      replayMs += answer.ms
      for (const [n, now] of [...answer.diverged, ...lost]) {
        const r = this.data.records[n]
        for (const t of r.files) select(t, r.id + " answers differently")
        if (examples.length < 200) examples.push({ id: r.id, input: r.in.map((b) => this.data.blobs[b]), before: this.data.blobs[r.out], after: now, tests: r.files })
        for (const p of r.parents) if (!done.has(p)) queue.add(p)
      }
    }
    return this.report(selected, examples, replayed, replayMs)
  }
  useful(n, selected) {
    // Skip a call when everything it could reach is already going to run.
    if (!this.reach) this.reach = new Map()
    let files = this.reach.get(n)
    if (!files) {
      files = new Set()
      const seen = new Set([n])
      for (const k of seen) { const r = this.data.records[k]; r.files.forEach((f) => files.add(f)); r.parents.forEach((p) => seen.add(p)) }
      this.reach.set(n, files)
    }
    for (const f of files) if (!selected.has(f)) return true
    return false
  }
  recordedCallers(id) {
    let out = this.callers.get(id)
    if (!out) {
      out = new Set()
      for (const r of this.byFn.get(id) ?? []) for (const p of r.parents) out.add(this.data.records[p].id)
      for (const p of has(this.data.opaqueIn, id)) out.add(this.data.records[p].id)
      this.callers.set(id, out)
    }
    return out
  }
  /** Every test file that reached a function at all. */
  callersOf(id) {
    const files = new Set(has(this.data.opaqueRoot, id))
    const seen = new Set([...(this.byFn.get(id) ?? []).map((r) => r.n), ...has(this.data.opaqueIn, id)])
    for (const n of seen) { const r = this.data.records[n]; r.files.forEach((f) => files.add(f)); r.parents.forEach((p) => seen.add(p)) }
    return files
  }
  world(project, ids, fresh) {
    const nodes = project.eligibility()
    const blocked = ids.find((id) => nodes.get(id)?.why || !nodes.has(id))
    if (blocked) return { error: blocked + " " + (nodes.get(blocked)?.why ?? "is gone") }
    const { fns, consts } = project.closure(ids)
    // A new constant's own inputs must be in the world too.
    for (const c of consts) {
      if (!fresh.has(c)) continue
      const at = c.lastIndexOf("#")
      const m = project.modules.get(c.slice(0, at))
      for (const t of project.targets(m, m.decls.get(c.slice(at + 1)).refs).out) {
        const k = key(t.module.path, t.decl.name)
        if (t.decl.kind === "const") consts.add(k)
        else { const inner = project.closure([k]); inner.fns.forEach((x) => fns.add(x)); inner.consts.forEach((x) => consts.add(x)) }
      }
    }
    const old = [...consts].filter((c) => !fresh.has(c))
    const missing = old.filter((c) => !Object.hasOwn(this.data.constants, c))
    // An added constant has no recorded value. Evaluate its definition like an edited one.
    const added = new Set()
    for (const c of missing) {
      const at = c.lastIndexOf("#")
      if (this.project.modules.get(c.slice(0, at))?.decls.has(c.slice(at + 1))) return { error: c + " is not plain data" }
      added.add(c)
    }
    const all = new Set([...fresh, ...added].filter((c) => consts.has(c)))
    for (const c of added) {
      const at = c.lastIndexOf("#")
      const m = project.modules.get(c.slice(0, at))
      const d = m.decls.get(c.slice(at + 1))
      const t = project.targets(m, d.refs)
      if (d.issues.size || t.why || t.out.length) return { error: c + " is a new constant with inputs" }
    }
    const closures = Object.fromEntries(ids.map((id) => [id, [...project.closure([id]).consts]]))
    return { code: slice(project, fns, consts, all), consts: old.filter((c) => !added.has(c)), fresh: [...all], closures }
  }
  report(selected, examples, replayed, replayMs) {
    return { selected: [...selected.keys()].sort(), why: Object.fromEntries(selected), examples, replayed, replayMs }
  }

  /** Replay everything once with no edit. A call that does not repeat itself is not evidence. */
  async calibrate() {
    const nodes = this.project.eligibility()
    const ids = [...this.byFn.keys()]
    let unstable = 0
    const usable = []
    for (const id of ids) {
      const w = this.world(this.project, [id], new Set())
      if (w.error) { for (const r of this.byFn.get(id)) { r.unstable = true; unstable++ } } else usable.push(id)
    }
    const load = this.world(this.project, usable, new Set())
    const answer = await this.replayer.ask({ load, replay: usable.flatMap((id) => this.byFn.get(id).map((r) => r.n)) }, 120_000)
    if (answer.error) throw new Error("Calibration failed: " + answer.error)
    for (const [n] of answer.diverged) { this.data.records[n].unstable = true; unstable++ }
    return { records: this.data.records.length, functions: ids.length, unstable, ms: answer.ms, diverged: answer.diverged }
  }
}

export function writeRecords(root, data) {
  const path = join(root, ".behavior/records.json")
  writeFileSync(path, JSON.stringify({ constants: data.constants, blobs: data.blobs, records: data.records.map(({ id, in: i, out }) => ({ id, in: i, out })) }))
  return path
}

