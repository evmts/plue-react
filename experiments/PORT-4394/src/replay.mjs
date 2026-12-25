// Call the new version of a pure function with every recorded input and
// compare what the caller would see. Only the function and the declarations
// it reaches are evaluated, in an empty realm with no host access.
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads"
import vm from "node:vm"
import { makeCodec } from "./codec.mjs"

const budget = { perFunction: 1000, total: 3000 }

export async function replay(wanted, read, pure, transpile) {
  const jobs = []
  const out = new Map()
  for (const [key, w] of wanted) {
    const program = link(w, read, pure)
    if (!program) { out.set(key, { failed: "cannot be linked on its own" }); continue }
    jobs.push({ key, code: transpile(program), rows: Object.entries(w.table).map(([id, [input, output]]) => [id, input, output]) })
  }
  if (!jobs.length) return out
  const worker = new Worker(new URL(import.meta.url), { workerData: { jobs, budget }, resourceLimits: { maxOldGenerationSizeMb: 512 }, env: {}, execArgv: [] })
  await new Promise(done => {
    const timer = setTimeout(done, budget.total)
    worker.on("message", ([key, r]) => { out.set(key, { ...r, same: new Set(r.same) }) })
    worker.once("error", done).once("exit", () => { clearTimeout(timer); done() })
  })
  await worker.terminate()
  for (const { key } of jobs) if (!out.has(key)) out.set(key, { failed: "did not finish" })
  return out
}

// One scope per module, in dependency order. An import cycle has no such order.
function link({ path, name }, read, pure) {
  const closure = pure(path, name)
  if (!closure) return undefined
  const modules = new Map()
  for (const c of closure.values()) { if (!modules.has(c.module)) modules.set(c.module, []); modules.get(c.module).push(c) }
  const order = []
  const state = new Map()
  const visit = m => {
    if (state.get(m) === 1) return false
    if (state.get(m) === 2) return true
    state.set(m, 1)
    for (const c of modules.get(m)) if (c.import && !visit(c.import.module)) return false
    state.set(m, 2)
    order.push(m)
    return true
  }
  if (!visit(path)) return undefined
  const id = m => "$m" + order.indexOf(m)
  let text = "const $own = [];\n"
  for (const m of order) {
    const { analysis, text: source } = read(m)
    const members = modules.get(m)
    const pieces = members.filter(c => !c.import).map(c => [analysis.decls[c.name], c.name]).sort((x, y) => x[0].range[0] - y[0].range[0])
    text += "const " + id(m) + " = (() => {\n"
    for (const c of members) if (c.import) text += "const " + c.name + " = " + id(c.import.module) + "." + c.import.name + ";\n"
    for (const [d, n] of pieces) {
      const body = source.slice(...d.range)
      text += d.kind === "function" ? body.replace(/^export\s+(?:default\s+)?/, "") + "\n" : "const " + n + " = " + body + ";\n"
      if (d.pure.data && d.pure.data !== "primitive") text += "$own.push(" + n + ");\n"
    }
    text += "return {" + members.map(c => c.name).join(", ") + "}\n})();\n"
  }
  return text + "globalThis.$fn = " + id(path) + "." + name + "; globalThis.$owned = $own;"
}

if (!isMainThread && workerData?.jobs) {
  const drive = `(rows) => {
    const shared = new WeakSet()
    const own = v => { if (v === null || typeof v !== "object" || shared.has(v)) return
      shared.add(v)
      if (v instanceof Map) for (const [k, x] of v) { own(k); own(x) }
      if (v instanceof Set) for (const x of v) own(x)
      for (const k of Reflect.ownKeys(v)) own(v[k]) }
    $owned.forEach(own)
    const codec = (${makeCodec})(() => false, shared)
    const same = [], differ = []
    for (const [id, input, output] of JSON.parse(rows)) {
      const [args] = codec.decode(input)
      const { text } = codec.outcome(args, () => $fn(...args))
      if (text === output) same.push(id)
      else differ.push([id, input, output, text === undefined ? null : text])
    }
    return JSON.stringify({ same, differ })
  }`
  for (const { key, code, rows } of workerData.jobs) {
    try {
      const context = vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } })
      vm.runInContext('"use strict";\n' + code, context, { timeout: workerData.budget.perFunction })
      context.$rows = JSON.stringify(rows)
      const text = vm.runInContext("(" + drive + ")($rows)", context, { timeout: workerData.budget.perFunction })
      parentPort.postMessage([key, JSON.parse(text)])
    } catch (error) {
      parentPort.postMessage([key, { same: [], differ: [], failed: error?.code === "ERR_SCRIPT_EXECUTION_TIMEOUT" ? "did not finish in time" : "threw while loading" }])
    }
  }
}
