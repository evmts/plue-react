/**
 * The real hosts: workerd without `nodejs_compat`, Node and Bun.
 *
 * Nothing here lists what a host has. `HostProfile` asks the running host, for
 * exactly the names a bundle uses, and remembers the answers.
 */
import { spawn } from "node:child_process"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { workerdBinary } from "./toolchain.mjs"

export const compatibilityDate = "2026-10-01"
const marker = "@@hostproof@@"

const execute = (command, args, ms) =>
  new Promise((settle) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] })
    let output = ""
    const timer = setTimeout(() => child.kill("SIGKILL"), ms)
    child.stdout.on("data", (data) => output += data)
    child.stderr.on("data", (data) => output += data)
    child.on("error", (error) => {
      clearTimeout(timer)
      settle({ code: -1, output: String(error) })
    })
    child.on("close", (code) => {
      clearTimeout(timer)
      settle({ code, output })
    })
  })

/**
 * Each host runs one ES module and calls the function it exports as `hostproof`, if any.
 * The outcome is `{ loaded, value }`, or `{ loaded: false, error }` when the
 * module did not load, `{ loaded: true, error }` when that function threw. On
 * workerd the subject may import a second module, given as `entry`, by that name.
 */
const workerdHost = () => ({
  name: "workerd",
  async run(code, entry) {
    const directory = await mkdtemp(join(tmpdir(), "hostproof-"))
    await writeFile(join(directory, "subject.js"), code)
    if (entry !== undefined) await writeFile(join(directory, "entry.js"), entry)
    await writeFile(
      join(directory, "main.js"),
      `import * as subject from "subject.js"
export default { async test() {
  let out
  try { out = { loaded: true, value: await subject.hostproof?.() } } catch (error) { out = { loaded: true, error: String(error?.name) + ": " + String(error?.message ?? error) } }
  console.log(${JSON.stringify(marker)} + JSON.stringify(out) + ${JSON.stringify(marker)})
} }`
    )
    await writeFile(
      join(directory, "config.capnp"),
      `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (services = [(name = "main", worker = (modules = [
  (name = "main.js", esModule = embed "main.js"), (name = "subject.js", esModule = embed "subject.js")${
        entry === undefined ? "" : ", (name = \"entry.js\", esModule = embed \"entry.js\")"
      }
], compatibilityDate = "${compatibilityDate}"))]);`
    )
    const { output } = await execute(workerdBinary(), ["test", join(directory, "config.capnp")], 60_000)
    const reported = output.split(marker)[1]
    if (reported !== undefined) return JSON.parse(reported)
    const at = /subject\.js:(\d+):(\d+)/.exec(output)
    return {
      loaded: false,
      error: /(?:Uncaught |service main: )([^\n]*)/.exec(output)?.[1]?.replace(/^Uncaught /, "") ?? output.slice(0, 300),
      ...(at === null ? {} : { line: Number(at[1]), column: Number(at[2]) })
    }
  }
})

/** Node and Bun run the subject as a program would import it. */
const processHost = (name, command) => ({
  name,
  async run(code) {
    const directory = await mkdtemp(join(tmpdir(), "hostproof-"))
    await writeFile(join(directory, "subject.mjs"), code)
    await writeFile(
      join(directory, "main.mjs"),
      `const text = (error) => String(error?.name) + ": " + String(error?.message ?? error)
let out
try {
  const subject = await import("./subject.mjs")
  try { out = { loaded: true, value: await subject.hostproof?.() } } catch (error) { out = { loaded: true, error: text(error) } }
} catch (error) { out = { loaded: false, error: text(error) } }
console.log(${JSON.stringify(marker)} + JSON.stringify(out) + ${JSON.stringify(marker)})
process.exit(0)`
    )
    const { output } = await execute(command, [join(directory, "main.mjs")], 60_000)
    const reported = output.split(marker)[1]
    return reported === undefined ? { loaded: false, error: output.slice(0, 300) } : JSON.parse(reported)
  }
})

const hosts = {
  workerd: workerdHost,
  node: () => processHost("node", process.execPath),
  bun: () => processHost("bun", process.env.BUN || "bun")
}

export const hostNames = Object.keys(hosts)

export const openHost = (name) => hosts[name]()

const probe = (paths, modules) => `export const hostproof = async () => {
  const types = ${JSON.stringify(paths)}.map((path) => {
    try { return typeof path.reduce((base, key) => base[key], globalThis) } catch { return "undefined" }
  })
  const can = {}
  try { new Function("return 1")(); can.codegen = true } catch { can.codegen = false }
  try { new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])); can.wasmCompile = true } catch { can.wasmCompile = false }
  const modules = await Promise.all(${JSON.stringify(modules)}.map((name) => import(name).then(() => true, () => false)))
  return { types, can, modules }
}`

/** What one host has, measured. Unasked names are recorded and answered by the next `measure`. */
export class HostProfile {
  constructor(host) {
    this.host = host
    this.types = new Map()
    this.modules = new Map()
    this.asked = new Map()
    this.askedModules = new Set()
    this.capabilities = undefined
  }
  typeof(path) {
    const key = path.join("\u0000")
    if (!this.types.has(key)) this.asked.set(key, path)
    return this.types.get(key)
  }
  can(capability) {
    return this.capabilities?.[capability]
  }
  module(name) {
    if (!this.modules.has(name)) this.askedModules.add(name)
    return this.modules.get(name)
  }
  get pending() {
    return this.asked.size + this.askedModules.size > 0 || this.capabilities === undefined
  }
  async measure() {
    const paths = [...this.asked.values()]
    const names = [...this.askedModules]
    const outcome = await this.host.run(probe(paths, names))
    if (outcome.value === undefined) throw new Error(`probing ${this.host.name} failed: ${outcome.error}`)
    paths.forEach((path, index) => this.types.set(path.join("\u0000"), outcome.value.types[index]))
    names.forEach((name, index) => this.modules.set(name, outcome.value.modules[index]))
    this.capabilities = outcome.value.can
    this.asked.clear()
    this.askedModules.clear()
  }
}
