// Open what `cli.mjs index` wrote.
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { analyzeModule, Project } from "./analyze.mjs"
import { Engine } from "./engine.mjs"

const read = (root, name) => JSON.parse(readFileSync(join(root, ".behavior", name), "utf8"))
export function openProject(root) {
  const saved = read(root, "modules.json")
  return {
    project: new Project(new Map(saved.map(([p, , code]) => [p, analyzeModule(p, code)]))),
    digests: new Map(saved.map(([p, d]) => [p, d]))
  }
}
export async function openEngine(root, project) {
  const { records, inputs, ...rest } = read(root, "index.json")
  const stored = read(root, "records.json")
  const data = { ...rest, blobs: stored.blobs, records: records.map(([id, parents, files, unstable], n) =>
    ({ n, id, parents, files, unstable: !!unstable, in: stored.records[n].in, out: stored.records[n].out })) }
  const engine = new Engine(root, project, data, join(root, ".behavior/records.json"))
  await engine.replayer.start()
  return { engine, inputs }
}
