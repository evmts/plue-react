/** What identity costs on this repository, next to the scan every command already pays for. */
import { readFileSync } from "node:fs"
import { cpus, loadavg } from "node:os"
import { join } from "node:path"
import { defaultHost } from "../src/approvals.ts"
import { base, Effect, ExecutionSnapshot, Path, platform, Registry } from "../src/base.ts"
import { locate, measuring, merged, queryOf } from "../src/dependencies.ts"
import { read } from "../src/lockGraph.ts"
import { parseYaml } from "../test/reference.ts"

const run = (effect) => Effect.runPromise(effect.pipe(Effect.provide(platform)))
const scan = () =>
  run(
    Effect.gen(function* () {
      return yield* (yield* Registry.Registry).list()
    }).pipe(Effect.provide(Registry.layerProject({ root: base })))
  )
const found = await scan()
const path = await run(Path.Path)
const text = readFileSync(join(base, "pnpm-lock.yaml"), "utf8")

// Installed trees and committed lockfiles are both measured from cold.
const cold = async (policy) => {
  const located = await run(locate(base))
  const measure = measuring(located)
  const queries = found.map((descriptor) => queryOf(descriptor, located, defaultHost, path, "ignored"))
  // The project variant asks one shared question, so it is measured once.
  return [...new Set(policy === "project" ? merged(queries, measure) : queries)].map(measure)
}
// Packages these three directories really declare, so that no query ends early.
const directories = [".smithers/flows", "packages/smithers", "apps/mvp"]
const { nodes } = read("pnpm-lock.yaml", text)
const names = [
  ...new Set(directories.flatMap((directory) => nodes.get(`project:${directory}`).edges.map(([name]) => name)))
].sort()
const many = async () => {
  const located = {
    ...(await run(locate(base))),
    project: "",
    installed: undefined,
    files: new Map([["pnpm-lock.yaml", new TextEncoder().encode(text)]])
  }
  const measure = measuring(located)
  let seed = 7
  const next = () => (seed = (seed * 48271) % 2147483647) / 2147483647
  const identities = new Set()
  let declined = 0
  for (let flow = 0; flow < 1000; flow++) {
    const specifiers = Array.from({ length: 10 }, () => names[Math.floor(next() * names.length)])
    const measured = measure({ directories, specifiers, host: defaultHost, project: "" })
    if (measured._tag === "Closure") identities.add(measured.closure.digest)
    else declined++
  }
  return { distinct: identities.size, declined }
}

const cases = {
  "scan, every command today": scan,
  "identity today: hash the lockfiles": () => run(ExecutionSnapshot.measureLockfiles(base)),
  "identity, one per project": () => cold("project"),
  "identity, one per flow (94 flows)": () => cold("flow"),
  "identity, 1000 flows with random imports": many,
  "read the lockfile, this reader": () => read("pnpm-lock.yaml", text),
  "read the lockfile, yaml library": () => parseYaml(text)
}
const rounds = Number(process.argv[2] ?? 7)
const times = Object.fromEntries(Object.keys(cases).map((name) => [name, []]))
console.log(
  `${cpus()[0].model}, ${cpus().length} cores, Node ${process.versions.node}, load ${loadavg()
    .map((load) => load.toFixed(1))
    .join(" ")}`
)
for (let round = -1; round < rounds; round++) {
  for (const [name, work] of Object.entries(cases)) {
    const began = performance.now()
    await work()
    if (round >= 0) times[name].push(performance.now() - began)
  }
}
console.table(
  Object.fromEntries(
    Object.entries(times).map(([name, found]) => {
      found.sort((left, right) => left - right)
      return [
        name,
        {
          "median ms": +found[found.length >> 1].toFixed(1),
          "min ms": +found[0].toFixed(1),
          "max ms": +found.at(-1).toFixed(1)
        }
      ]
    })
  )
)
const closures = await cold("flow")
const receipt = Buffer.byteLength(JSON.stringify(closures[0].closure))
console.log({
  load: loadavg()[0].toFixed(1),
  "1000 flows": await many(),
  "receipt bytes": receipt,
  "lockfile bytes": text.length
})
