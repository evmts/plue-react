// Runs one flow in its own process. It reports nothing: the parent looks at the effects itself.
import { mkdir, readdir, readFile, unlink, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"

const { flowUrl, seedUrl, seed, root, remotes } = JSON.parse(process.env.FLOW_PILOT_JOB)
// Tells the study that a seeded write never landed, so that run cannot count as evidence.
const seedFailed = 70
process.umask(0o022)
const at = (path) => join(root, path)
const request = async (name, key, options) => {
  const response = await fetch(remotes[name] + encodeURIComponent(key), options)
  if (response.status === 404) return undefined
  if (!response.ok) throw new Error(`${name} refused ${key}: ${response.status}`)
  return response.text()
}
const list = async (dir) => {
  const entries = (await readdir(at(dir), { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1))
  const nested = await Promise.all(entries.map((entry) =>
    entry.isDirectory() ? list(`${dir}/${entry.name}`) : [`${dir}/${entry.name}`]))
  return nested.flat()
}
const io = {
  list,
  read: (path) => readFile(at(path), "utf8"),
  write: async (path, content) => {
    await mkdir(dirname(at(path)), { recursive: true })
    await writeFile(at(path), content)
  },
  remove: (path) => unlink(at(path)),
  remoteList: async (name) => JSON.parse(await request(name, "")),
  remoteGet: (name, key) => request(name, key),
  remotePut: (name, key, body) => request(name, key, { method: "PUT", body }),
  remoteDelete: (name, key) => request(name, key, { method: "DELETE" })
}
const { default: flow } = await import(flowUrl)
try {
  await flow.run(io)
} catch {
  process.exitCode = 1
}
if (seed) {
  try {
    await (await import(seedUrl)).seeds[seed].write({ at, io, flow: flow.name })
  } catch {
    process.exitCode = seedFailed
  }
}
