// Holds every recorded call and replays the ones an edit could have changed. Loads no project module.
import { readFileSync } from "node:fs"
import vm from "node:vm"
import { parentPort, workerData } from "node:worker_threads"
import { decode, encode, observe, Seen } from "./codec.mjs"

const { records, constants, blobs } = JSON.parse(readFileSync(workerData, "utf8"))
let world

function shared(ids, k) {
  const at = new Map()
  for (const id of ids) {
    const seen = new Seen(2_000)
    seen.prefix = "K" + JSON.stringify(id) + "/"
    encode(k[id], seen)
    for (const [o, n] of seen.at) at.set(o, n)
  }
  at.back = new Map([...at].map(([o, n]) => [n, o]))
  return at
}

parentPort.on("message", ({ load, replay }) => {
  try {
    if (load) {
      const w = vm.runInThisContext(load.code)
      for (const id of load.consts) w.k[id] = decode(constants[id])
      w.link()
      w.init()
      const values = Object.fromEntries([...load.consts, ...load.fresh].map((id) => [id, encode(w.k[id])]))
      world = { ...w, closures: load.closures, values, at: new Map() }
    }
    const start = performance.now()
    const diverged = []
    for (const n of replay) {
      const r = records[n]
      let at = world.at.get(r.id)
      if (!at) world.at.set(r.id, at = shared(world.closures[r.id], world.k))
      const input = "[:" + r.in.map((b) => blobs[b]).join("") + "]"
      const { out } = observe(world.f[r.id], decode(input, at.back), input, at)
      if (out !== blobs[r.out]) diverged.push([n, out ?? "not plain data"])
    }
    // A constant that moved means some call wrote hidden state, so no comparison above can be trusted.
    for (const id in world.values) if (encode(world.k[id]) !== world.values[id]) throw new Error("a replay changed constant " + id)
    parentPort.postMessage({ diverged, ms: performance.now() - start })
  } catch (e) {
    parentPort.postMessage({ error: String(e?.message ?? e) })
  }
})
parentPort.postMessage({ ready: true })
